// 表示するソフトの規則の写し（src/font/viewers.ts）を、そのソフトの実際の描画と突き合わせる。gate でだけ走る。
// poppler-utils（pdftoppm）と、Node の中の pdf.js（pdfjs-dist。描画は @napi-rs/canvas：test/tools/pdfjs_render.mjs）が要る。
//
// コーパスの単純な TrueType のフォント（辞書ごと）それぞれで、こちらの読み取り・poppler の規則・pdf.js の規則のどれかが
// 字形を引くコードのうち、規則どうしの食い違うコードのすべて（48 まで）と、合うコードを 4 つ、元のフォントの辞書の
// まま大きく升目に描く。同じページの別の升目に、poppler の規則が引くグリフと、pdf.js の規則が引くグリフの輪郭を
// 塗る（pdf.js は glyf の座標のまま描くので、その位置のものも）。poppler で描いた画では字の升目と poppler の規則の
// 升目を、pdf.js で描いた画では字の升目と pdf.js の規則の升目を比べ、インクの上下左右の端が1画素以内で同じことを確かめる（形が同じなら、引いたグリフも同じとみなす。着くグリフが
// ない＝グリフ 0 のときは、.notdef を描いても何も描かなくてもよい。こちらで輪郭を読めないグリフは比べない）。
// 合わないコード（規則の写しが外れた所）は、理由を確かめてから基準 test/corpus/viewers.tsv に残す：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test viewers
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FontLoader,
  PdfDict,
  PdfDocument,
  PdfError,
  PdfName,
  PdfRef,
  PdfStream,
  deflate,
  pdfjsGlyphs,
  popplerGlyphs,
  simpleTrueTypeInput,
  trueTypeGlyphOutline,
  trueTypeRawPath,
  type PdfFont,
  type Sfnt,
  type PdfObject,
} from "../src";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { fillGlyph, inkBoxIn, readPpm, type Image } from "./helpers/ink";
import { randomBytesFrom, rng } from "./helpers/random";

const baselinePath = fileURLToPath(new URL("corpus/viewers.tsv", import.meta.url));
/** 升目の大きさと字の大きさ（pt）。150 dpi で升目は 200 画素ちょうど（どちらのソフトも、升目の境が画素の境に来る） */
const CELL = 96;
const SIZE = 48;
const COLUMNS = 8;
const DPI = 150;
const PX = (CELL * DPI) / 72;
const MAX_DIFFERING = 48;
const AGREEING = 4;
/** 升目の帯：字・poppler の規則・pdf.js の規則・pdf.js の規則（glyf の座標のまま） */
const BANDS = 4;

/** 描いて比べるフォント：文書・フォントの辞書の参照・読んだフォント */
interface Target {
  file: string;
  ref: PdfRef;
  font: PdfFont;
  codes: number[];
  ours: number[];
  poppler: number[];
  pdfjs: number[];
}

function targets(): Target[] {
  const pw = passwords();
  const out: Target[] = [];
  for (const file of readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort()) {
    if (pw.has(file)) continue; // 描く道具にパスワードを渡さない
    let doc: PdfDocument;
    try {
      doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))));
    } catch (e) {
      if (e instanceof PdfError) continue;
      throw e;
    }
    const loader = new FontLoader(doc);
    for (const [num, gen] of doc.reachableObjects()) {
      const dict = doc.getObject(num, gen);
      if (!(dict instanceof PdfDict)) continue;
      const type = doc.resolve(dict.get("Type"));
      const subtype = doc.resolve(dict.get("Subtype"));
      if (!(type instanceof PdfName) || type.name !== "Font" || !(subtype instanceof PdfName) || subtype.name !== "TrueType") continue;
      const ref = new PdfRef(num, gen);
      let font: PdfFont;
      try {
        font = loader.load(ref);
      } catch (e) {
        if (e instanceof PdfError) continue;
        throw e;
      }
      if (!font.trueType) continue;
      const input = simpleTrueTypeInput(doc, dict, font.trueType.sfnt);
      const [poppler, js] = [popplerGlyphs(input), pdfjsGlyphs(input)];
      const ours = Array.from({ length: 256 }, (_, c) => font.trueType!.glyph(font.decode(Uint8Array.of(c))[0]!));
      const drawn = (c: number) => ours[c]! > 0 || poppler[c]! > 0 || js[c]! > 0;
      const differing = [...Array(256).keys()].filter((c) => drawn(c) && !(ours[c] === poppler[c] && ours[c] === js[c])).slice(0, MAX_DIFFERING);
      const agreeing = [...Array(256).keys()].filter((c) => c >= 33 && drawn(c) && ours[c] === poppler[c] && ours[c] === js[c]).slice(0, AGREEING);
      const codes = [...differing, ...agreeing].sort((a, b) => a - b);
      if (codes.length > 0) out.push({ file, ref, font, codes, ours, poppler, pdfjs: js });
    }
  }
  return out;
}

/**
 * グリフの輪郭を塗る内容。raw なら glyf の座標のまま（pdf.js は、左の余白で詰めずに描く）、ほかは描かれる位置
 * （左の余白に左端を合わせる。FreeType・poppler）。こちらで読めない輪郭は null（比べない）
 */
const outline = (sfnt: Sfnt, gid: number, raw = false) => (size: number, ox: number, oy: number): string | null => {
  try {
    const glyph = raw ? { path: trueTypeRawPath(sfnt, gid), advance: 0, em: sfnt.unitsPerEm, clockwise: true } : trueTypeGlyphOutline(sfnt, gid);
    return fillGlyph(glyph, size, ox, oy);
  } catch (e) {
    if (e instanceof PdfError) return null;
    throw e;
  }
};

/** 元の文書の1ページ目を、字の升目と、規則の引くグリフの輪郭の升目（BANDS の帯）のページに替える */
function page(t: Target): { pdf: Uint8Array; rows: number } {
  const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, t.file))));
  const sfnt = t.font.trueType!.sfnt;
  const rows = Math.ceil(t.codes.length / COLUMNS);
  const [w, h] = [COLUMNS * CELL, BANDS * rows * CELL];
  /** 升目の左下と、字の原点（左から 1/4、下から 1/3） */
  const origin = (i: number, band: number): [number, number] => {
    const [col, row] = [i % COLUMNS, Math.floor(i / COLUMNS)];
    return [col * CELL + CELL / 4, h - (band * rows + row + 1) * CELL + CELL / 3];
  };
  let content = "0 g\n";
  t.codes.forEach((code, i) => {
    const [x, y] = origin(i, 0);
    content += `BT /F ${SIZE} Tf ${x} ${y} Td <${code.toString(16).padStart(2, "0")}> Tj ET\n`;
    for (const [band, gid, raw] of [[1, t.poppler[code]!, false], [2, t.pdfjs[code]!, false], [3, t.pdfjs[code]!, true]] as const) {
      const [ox, oy] = origin(i, band);
      content += `${outline(sfnt, gid, raw)(SIZE, ox, oy) ?? ""}\n`;
    }
  });
  const pageRef = doc.getPages()[0]!.ref!;
  const stream = doc.createObject(new PdfStream(new PdfDict(new Map([["Filter", new PdfName("FlateDecode")]])), deflate(new TextEncoder().encode(content)), 0));
  doc.setObject(pageRef, new PdfDict(new Map<string, PdfObject>([
    ["Type", new PdfName("Page")],
    ["Parent", (doc.getPages()[0]!.dict.get("Parent") ?? null) as PdfObject],
    ["MediaBox", [0, 0, w, h]],
    ["Contents", stream],
    ["Resources", new PdfDict(new Map([["Font", new PdfDict(new Map([["F", t.ref]]))]]))],
  ])));
  return { pdf: doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) }), rows };
}

describe("the copied viewer rules for simple TrueType fonts", () => {
  it("pick the glyphs that poppler and pdf.js draw", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const all = targets();
    const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-viewers-"));
    const rows: string[] = [];
    let compared = 0;
    let differing = 0;
    try {
      // 描く：poppler は1つずつ、pdf.js はまとめて1つの道具に
      const jobs: { t: Target; rows: number; pdf: string; poppler: string; pdfjs: string }[] = [];
      all.forEach((t, k) => {
        const p = page(t);
        const pdf = join(tmp, `${k}.pdf`);
        writeFileSync(pdf, p.pdf);
        const prefix = join(tmp, `${k}-poppler`);
        spawnSync("pdftoppm", ["-r", String(DPI), "-f", "1", "-l", "1", "-singlefile", pdf, prefix], { timeout: 120_000 });
        jobs.push({ t, rows: p.rows, pdf, poppler: `${prefix}.ppm`, pdfjs: join(tmp, `${k}-pdfjs.ppm`) });
      });
      const tool = fileURLToPath(new URL("tools/pdfjs_render.mjs", import.meta.url));
      const r = spawnSync(process.execPath, [tool], { input: jobs.map((j) => `${j.pdf}\t0\t${DPI / 72}\t${j.pdfjs}\n`).join(""), maxBuffer: 1 << 26, timeout: 1_800_000 });
      if (r.error) throw r.error;

      for (const j of jobs) {
        const t = j.t;
        const where = `${t.file}\t${t.ref.num} ${t.ref.gen}\t${t.font.name}`;
        for (const [viewer, path, band, rule] of [["poppler", j.poppler, 1, t.poppler], ["pdf.js", j.pdfjs, 2, t.pdfjs]] as const) {
          if (!existsSync(path)) {
            rows.push(`${where}\t-\t${viewer} did not draw the page`);
            continue;
          }
          const image: Image = readPpm(path);
          t.codes.forEach((code, i) => {
            const [col, row] = [i % COLUMNS, Math.floor(i / COLUMNS)];
            const cell = (b: number) => inkBoxIn(image, col * PX, (b * j.rows + row) * PX, (col + 1) * PX, (b * j.rows + row + 1) * PX);
            const drawn = cell(0);
            const expected = band === 1 ? [cell(1)] : [cell(2), cell(3)];
            // こちらで読めない輪郭（ソフトは寛容に描く）は比べない
            if (outline(t.font.trueType!.sfnt, rule[code]!)(SIZE, 0, 0) === null) return;
            compared++;
            if (t.ours[code] !== t.poppler[code] || t.ours[code] !== t.pdfjs[code]) differing++;
            const alike = (e: [number, number, number, number] | null) => (drawn === null || e === null ? drawn === e : drawn.every((v, n) => Math.abs(v - e[n]!) <= 1));
            // グリフ 0（コードに着くグリフがない）：.notdef を描くソフトも、何も描かないソフトもある
            const same = (rule[code] === 0 && drawn === null) || expected.some(alike);
            if (!same) rows.push(`${where}\t${code}\t${viewer} draws ${JSON.stringify(drawn)}, its rule says glyph ${rule[code]} at ${JSON.stringify(expected[0])}`);
          });
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    rows.push(`compared ${compared} codes of ${all.length} fonts; the rules and ours differ on ${differing}`);
    const text = `${["file\tfont\tname\tcode\tdifference", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(all.length).toBeGreaterThan(300);
    expect(differing).toBeGreaterThan(100);
    expect(compared).toBeGreaterThan(2000);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});

