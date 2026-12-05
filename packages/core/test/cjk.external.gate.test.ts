// 定義済みの CMap と文字集合の CID → Unicode を、独立した実装（pdf.js の getTextContent・poppler の pdftotext と
// poppler-data）と突き合わせる。埋め込まない合成フォント（ToUnicode なし）で字を1つずつ升目に置いたPDFを作り、
// 升目ごとに取り出した字（こちらは字の CID から文字集合の表で引いた字）を比べる：
// - 文字集合ごとに Identity-H で全 CID（CID → Unicode の表どうしの比較）
// - 表 116 の CMap ごとに、その CMap（usecmap の先も）が対応を持つ全コード（コード → CID → Unicode）
// 比べる前に、空白と結合文字（\p{M}）を除く：pdf.js と poppler は結合文字を隣の升目の字に付け直し、poppler は
// 空白を語にしない。今の Adobe-Japan1-UCS2 は異体字セレクタ（IVS）を付けるが、両者の古い表にはない。
// 表の版が違うので、CID → Unicode は食い違ってよい（数を基準 test/corpus/cjk.tsv に残す。こちらの表が元データの
// とおりであることは cjk-data.gate.test.ts が確かめる）。コード → CID は、各コードについて次のどれかが要る：
// - どちらかの実装がこちらと同じ字を出す、または Identity-H で同じ CID に同じ食い違いを出す（＝同じ CID を引いた）
// - poppler-data の同じ名前の CMap がそのコードを別の CID に対応させる・持たない（元データのほうが新しい版）
// 知られている実装の癖（どちらももう一方の実装がこちらと合う）：pdf.js は縦書きのフォントの字を縦書き用の形
// （U+FE10 など）に変え、4バイトのコード（GBK2K の一部・UTF-16 のサロゲート対）を正しく読まず、自分の表にない
// コードはコードの下位16ビットを字にする。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COLLECTIONS, readCMaps, readCollectionUnicode, readSourceCMap, sourceDir, type SourceCMap } from "../scripts/cmap-data";
import { PdfDocument, TextExtractor, collectionUnicode, loadPredefined } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { effectiveCMap, hexCode } from "./helpers/cjk";
import { pdfjsText, type PdfjsPage } from "./helpers/text-compare";

const POPPLER_DATA = process.env.POPPLER_DATA_DIR ?? "/usr/share/poppler";
const baselinePath = fileURLToPath(new URL("./corpus/cjk.tsv", import.meta.url));

// 升目：1ページに 10 列 × 250 行。字の大きさ 10、列は 110、行は 40 離す（縦書きの字のずれより十分に大きく）
const W = 1200;
const H = 10100;
const COLS = 10;
const ROWS = 250;
const PER = COLS * ROWS;
const at = (k: number) => ({ x: 20 + 110 * (k % COLS), y: H - 40 - 40 * Math.floor((k % PER) / COLS) });
/** 字の中心（上から測る）の升目。外なら -1 */
function cellAt(x: number, fromTop: number): number {
  const col = Math.round((x - 25) / 110);
  const row = Math.round((fromTop - 40) / 40);
  return col >= 0 && col < COLS && row >= 0 && row < ROWS ? row * COLS + col : -1;
}

interface Job {
  name: string;
  collection: string;
  /** 升目ごとのコード（16進）と CID */
  cells: { hex: string; cid: number }[];
  path: string;
}

function draw(job: Job, encoding: string, info: SourceCMap): void {
  const b = new PdfBuilder();
  const pages = Math.ceil(job.cells.length / PER);
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, p) => `${10 + p * 2} 0 R`).join(" ")}] /Count ${pages} >>`);
  b.obj(3, `<< /Type /Font /Subtype /Type0 /BaseFont /TestCID /Encoding /${encoding} /DescendantFonts [4 0 R] >>`);
  b.obj(4, `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /TestCID /CIDSystemInfo << /Registry (${info.registry}) /Ordering (${info.ordering}) /Supplement ${info.supplement} >> /FontDescriptor 5 0 R /DW 1000 >>`);
  b.obj(5, "<< /Type /FontDescriptor /FontName /TestCID /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>");
  for (let p = 0; p < pages; p++) {
    // 命令は BT・Tf のあと、升目ごとに Tm・Tj（升目 k の Tj は 3 + 2k 番目）
    let s = "BT\n/F1 10 Tf\n";
    for (let k = p * PER; k < Math.min(job.cells.length, (p + 1) * PER); k++) s += `1 0 0 1 ${at(k).x} ${at(k).y} Tm <${job.cells[k]!.hex}> Tj\n`;
    s += "ET\n";
    b.obj(10 + p * 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${11 + p * 2} 0 R >>`);
    b.stream(11 + p * 2, "", enc(s));
  }
  b.xrefTable(`<< /Size ${11 + pages * 2} /Root 1 0 R >>`);
  writeFileSync(job.path, b.bytes());
}

const visible = (s: string) => s.replace(/[\s\p{M}]/gu, "");

/** 升目ごとの字：[こちら, pdf.js, poppler]（空白と結合文字を除いたもの）。升目の外に字があれば stray に */
function read(job: Job, pdfjs: PdfjsPage[] | null | undefined, stray: string[]): [string, string, string][] {
  const n = job.cells.length;
  // こちらの字は、抽出した字の CID から文字集合の表で（Unicode の CMap では、字はコードそのものになるため。
  // ここで確かめたいのはコード → CID → Unicode の道筋）
  const unicode = collectionUnicode(job.collection)!;
  const out = Array.from({ length: n }, () => ["", "", ""] as [string, string, string]);
  const doc = PdfDocument.load(new Uint8Array(readFileSync(job.path)));
  const x = new TextExtractor(doc);
  doc.getPages().forEach((page, p) => {
    for (const ch of x.page(page.dict).chars) out[p * PER + (ch.source.op - 3) / 2]![0] += unicode(ch.glyph.cid ?? -1);
  });
  if (!pdfjs) stray.push(`${job.name}: pdf.js could not open`);
  (pdfjs ?? []).forEach((page, p) => {
    if (page.error) stray.push(`${job.name} page ${p + 1}: pdf.js ${page.error}`);
    for (const item of page.items ?? []) {
      const k = cellAt(item[5] + 5, H - item[6] - 3.5);
      if (k >= 0 && p * PER + k < n) out[p * PER + k]![1] += item[0];
      else if (visible(item[0])) stray.push(`${job.name}: pdf.js ${JSON.stringify(item.slice(0, 7))}`);
    }
  });
  const r = spawnSync("pdftotext", ["-tsv", "-enc", "UTF-8", job.path, "-"], { maxBuffer: 1 << 28, timeout: 300_000 });
  if (r.error) throw r.error;
  for (const line of r.stdout.toString("utf8").split("\n").slice(1)) {
    const c = line.split("\t");
    if (c[0] !== "5") continue; // 語
    const [page, left, top, width, height] = [c[1], c[6], c[7], c[8], c[9]].map(Number) as [number, number, number, number, number];
    const k = cellAt(left + width / 2, top + height / 2);
    if (k >= 0 && (page - 1) * PER + k < n) out[(page - 1) * PER + k]![2] += c[11] ?? "";
    else stray.push(`${job.name}: poppler ${line}`);
  }
  for (const cell of out) for (let i = 0; i < 3; i++) cell[i] = visible(cell[i]!);
  return out;
}

/** poppler-data の CMap（同じ形式。usecmap は poppler-data の中で辿る） */
function popplerCMap(collection: string, name: string): Map<number, number> {
  const cmaps = new Map<string, SourceCMap>();
  for (let n: string | null = name; n && !cmaps.has(n); ) {
    const path = join(POPPLER_DATA, "cMap", collection, n);
    if (!existsSync(path)) break;
    const c = readSourceCMap(readFileSync(path, "latin1"));
    cmaps.set(n, c);
    n = c.useCMap;
  }
  if (!cmaps.has(name)) return new Map();
  return new Map(effectiveCMap(cmaps, name).codes.map((c) => [c.code, c.cid]));
}

describe("CJK CMaps and CID → Unicode", () => {
  it("agree with pdf.js and poppler, apart from the versions of their tables", async () => {
    expect(existsSync(join(POPPLER_DATA, "cMap", "Adobe-Japan1", "UniJIS-UTF16-H")), `poppler-data in ${POPPLER_DATA}`).toBe(true);
    await loadPredefined("all");
    const dir = mkdtempSync(join(tmpdir(), "pdf-editor-cjk-"));
    try {
      const cmaps = readCMaps(sourceDir());
      const identity: Job[] = [];
      const jobs: { job: Job; codes: number[] }[] = [];
      for (const collection of COLLECTIONS) {
        // CMap が引く最大の CID まで
        const sources = [...cmaps.values()].filter((c) => `${c.registry}-${c.ordering}` === collection);
        const max = Math.max(...readCollectionUnicode(sourceDir(), collection, cmaps).keys(), ...sources.flatMap((c) => c.cids.map((r) => r[2] + r[1] - r[0])));
        const job = { name: `Identity-${collection}`, collection, cells: Array.from({ length: max + 1 }, (_, cid) => ({ hex: cid.toString(16).padStart(4, "0"), cid })), path: join(dir, `Identity-${collection}.pdf`) };
        const info = { ...sources[0]!, supplement: Math.max(...sources.map((c) => c.supplement)) };
        draw(job, "Identity-H", info);
        identity.push(job);
      }
      for (const [name, source] of cmaps) {
        const e = effectiveCMap(cmaps, name);
        const job = { name, collection: `${source.registry}-${source.ordering}`, cells: e.codes.map((c) => ({ hex: hexCode(c), cid: c.cid })), path: join(dir, `${name}.pdf`) };
        draw(job, name, source);
        jobs.push({ job, codes: e.codes.map((c) => c.code) });
      }
      const pdfjs = pdfjsText([...identity, ...jobs.map((j) => j.job)].map((j) => j.path), () => "");
      const rows: string[] = [];
      const stray: string[] = [];
      const unconfirmed: string[] = [];
      const byCid = new Map<string, [string, string, string][]>();
      for (const job of identity) {
        const cells = read(job, pdfjs.get(job.path), stray);
        byCid.set(job.collection, cells);
        const pj = cells.filter((c) => c[0] !== c[1]).length;
        const pp = cells.filter((c) => c[0] !== c[2]).length;
        rows.push([job.name, cells.length, pj, pp, "-"].join("\t"));
      }
      for (const { job, codes } of jobs) {
        const cells = read(job, pdfjs.get(job.path), stray);
        const ids = byCid.get(job.collection)!;
        const theirs = popplerCMap(job.collection, job.name);
        let pj = 0;
        let pp = 0;
        let uj = 0;
        let up = 0;
        let newer = 0;
        cells.forEach((c, k) => {
          const { hex, cid } = job.cells[k]!;
          const id = ids[cid];
          // その実装が同じ CID を引いたか：同じ字、または Identity-H で同じ CID に同じ字
          const confirms = (i: 1 | 2) => c[0] === c[i] || (id !== undefined && id[0] === c[0] && id[i] === c[i]);
          if (c[0] !== c[1]) pj++;
          if (c[0] !== c[2]) pp++;
          if (!confirms(1)) uj++;
          if (!confirms(2)) up++;
          if (confirms(1) || confirms(2)) return;
          if (theirs.get(codes[k]!) !== cid) newer++;
          else unconfirmed.push(`${job.name} <${hex}> CID ${cid}: ${JSON.stringify(c)}, Identity ${JSON.stringify(id)}`);
        });
        rows.push([job.name, cells.length, `${pj}/${uj}`, `${pp}/${up}`, newer].join("\t"));
      }
      expect(stray.slice(0, 10)).toEqual([]);
      expect(`${unconfirmed.length} 件のコードをどの実装も確かめない\n${unconfirmed.slice(0, 20).join("\n")}`).toBe("0 件のコードをどの実装も確かめない\n");
      const header = ["name", "cells", "pdfjs differ/unconfirmed", "poppler differ/unconfirmed", "newer than poppler-data"].join("\t");
      if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, `${[header, ...rows].join("\n")}\n`);
      else {
        const baseline = existsSync(baselinePath) ? readFileSync(baselinePath, "utf8").trimEnd().split("\n").slice(1) : [];
        const changed = rows.filter((r, i) => r !== baseline[i]);
        expect(`${changed.length} 件が基準と違う\n${changed.join("\n")}`).toBe("0 件が基準と違う\n");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 1_800_000);
});
