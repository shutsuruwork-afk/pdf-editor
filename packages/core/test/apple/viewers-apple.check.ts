// Apple の描画（Quartz・CoreGraphics。プレビュー・Safari・PDFKit）が、単純な TrueType のフォントのコードに、どの規則と
// 同じグリフを描くかを調べる。Apple の規則はソースが公開されていないので写せない。代わりに、こちらの読み取り・poppler・
// pdf.js・PDFium の規則（src/font/viewers.ts）が引くグリフのどれと同じに描くかを、コーパスで数える。
// macOS でだけ動く（描くのは test/apple/quartz_render.swift を swiftc で組んだもの。パスは QUARTZ_RENDER）。gate の外の
// 検査：.github/workflows/apple.yml が macOS の機械で回す（vitest --config vitest.apple.config.ts）。
//
// 作りは viewers-pdfium.external.gate.test.ts と同じ：規則が食い違うコードのすべて（48 まで）と、合うコードを 4 つ、
// 元のフォントの辞書のまま大きく升目に描き、同じページの別の帯に、規則が引くグリフ（.notdef も。違うものごとに）の輪郭を
// 塗る（左の余白に合わせた位置と、glyf の座標のままの位置）。Apple の描いた字の升目のインクの端が、どのグリフの升目と
// 1画素以内で同じかで、どの規則と同じに描いたかを決める。
// 結果は test/apple/viewers-apple.tsv（こちらの読み取りと違うグリフを描くコードの行と、規則ごとの合う数）。変われば
// 失敗する。理由を確かめてから基準を書き直す（CI では、結果の表は APPLE_REPORT のパスにも書き、ログに出す）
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
  pdfiumGlyphs,
  pdfjsGlyphs,
  popplerGlyphs,
  simpleTrueTypeInput,
  trueTypeGlyphOutline,
  trueTypeRawPath,
  type PdfFont,
  type PdfObject,
  type Sfnt,
} from "../../src";
import { passwords, pdfDir } from "../helpers/corpus";
import { fillGlyph, inkBoxIn, readPpm, type Image } from "../helpers/ink";
import { randomBytesFrom, rng } from "../helpers/random";

const baselinePath = fileURLToPath(new URL("viewers-apple.tsv", import.meta.url));
const tool = process.env.QUARTZ_RENDER ?? "";
const CELL = 96;
const SIZE = 48;
const COLUMNS = 8;
const DPI = 150;
const PX = (CELL * DPI) / 72;
const MAX_DIFFERING = 48;
const AGREEING = 4;
/** 規則の名前（rules の並び） */
const RULES = ["ours", "poppler", "pdf.js", "PDFium"] as const;
/** 1つのコードの、規則が引くグリフ（違うもの）の数の上限。帯は字 + グリフごとに2つ */
const CANDIDATES = 4;
const BANDS = 1 + CANDIDATES * 2;

interface Target {
  file: string;
  ref: PdfRef;
  font: PdfFont;
  codes: number[];
  /** 規則ごとの、コードのグリフ（PDFium が代わりの書体で描くなら、その規則は null） */
  rules: (number[] | null)[];
  /** コードごとの、規則が引く違うグリフ（0 の .notdef も） */
  candidates: Map<number, number[]>;
}

function targets(): Target[] {
  const pw = passwords();
  const out: Target[] = [];
  for (const file of readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort()) {
    if (pw.has(file)) continue;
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
      const ours = Array.from({ length: 256 }, (_, c) => font.trueType!.glyph(font.decode(Uint8Array.of(c))[0]!));
      const rules = [ours, popplerGlyphs(input), pdfjsGlyphs(input), pdfiumGlyphs(input)];
      const glyphsOf = (c: number) => [...new Set(rules.flatMap((r) => (r ? [r[c]!] : [])))];
      const differs = (c: number) => new Set(rules.map((r) => (r ? r[c] : -1))).size > 1;
      const drawn = (c: number) => rules.some((r) => r && r[c]! > 0);
      const differing = [...Array(256).keys()].filter((c) => drawn(c) && differs(c)).slice(0, MAX_DIFFERING);
      const agreeing = [...Array(256).keys()].filter((c) => c >= 33 && drawn(c) && !differs(c)).slice(0, AGREEING);
      const codes = [...differing, ...agreeing].sort((a, b) => a - b);
      if (codes.length === 0) continue;
      out.push({ file, ref, font, codes, rules, candidates: new Map(codes.map((c) => [c, glyphsOf(c).slice(0, CANDIDATES)])) });
    }
  }
  return out;
}

const outline = (sfnt: Sfnt, gid: number, raw: boolean) => (size: number, ox: number, oy: number): string | null => {
  try {
    const glyph = raw ? { path: trueTypeRawPath(sfnt, gid), advance: 0, em: sfnt.unitsPerEm, clockwise: true } : trueTypeGlyphOutline(sfnt, gid);
    return fillGlyph(glyph, size, ox, oy);
  } catch (e) {
    if (e instanceof PdfError) return null;
    throw e;
  }
};

function page(t: Target): { pdf: Uint8Array; rows: number } {
  const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, t.file))));
  const sfnt = t.font.trueType!.sfnt;
  const rows = Math.ceil(t.codes.length / COLUMNS);
  const [w, h] = [COLUMNS * CELL, BANDS * rows * CELL];
  const origin = (i: number, band: number): [number, number] => {
    const [col, row] = [i % COLUMNS, Math.floor(i / COLUMNS)];
    return [col * CELL + CELL / 4, h - (band * rows + row + 1) * CELL + CELL / 3];
  };
  let content = "0 g\n";
  t.codes.forEach((code, i) => {
    const [x, y] = origin(i, 0);
    content += `BT /F ${SIZE} Tf ${x} ${y} Td <${code.toString(16).padStart(2, "0")}> Tj ET\n`;
    t.candidates.get(code)!.forEach((gid, k) => {
      for (const raw of [false, true]) {
        const [ox, oy] = origin(i, 1 + k * 2 + (raw ? 1 : 0));
        content += `${outline(sfnt, gid, raw)(SIZE, ox, oy) ?? ""}\n`;
      }
    });
  });
  const pageRef = doc.getPages()[0]!.ref!;
  const stream = doc.createObject(new PdfStream(new PdfDict(new Map([["Filter", new PdfName("FlateDecode")]])), deflate(new TextEncoder().encode(content)), 0));
  doc.setObject(
    pageRef,
    new PdfDict(
      new Map<string, PdfObject>([
        ["Type", new PdfName("Page")],
        ["Parent", (doc.getPages()[0]!.dict.get("Parent") ?? null) as PdfObject],
        ["MediaBox", [0, 0, w, h]],
        ["Contents", stream],
        ["Resources", new PdfDict(new Map([["Font", new PdfDict(new Map([["F", t.ref]]))]]))],
      ]),
    ),
  );
  return { pdf: doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) }), rows };
}

describe("Apple's drawing of simple TrueType fonts", () => {
  it("matches the copied rules as recorded", () => {
    expect(process.platform, "macOS でだけ動く").toBe("darwin");
    expect(existsSync(tool), `Quartz の道具がない（QUARTZ_RENDER=${tool}）：swiftc -O test/apple/quartz_render.swift`).toBe(true);
    const all = targets();
    const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-apple-"));
    const rows: string[] = [];
    const agree = RULES.map(() => 0);
    let compared = 0;
    let unexplained = 0;
    try {
      const jobs = all.map((t, k) => {
        const p = page(t);
        const pdf = join(tmp, `${k}.pdf`);
        writeFileSync(pdf, p.pdf);
        return { t, rows: p.rows, pdf, image: join(tmp, `${k}.ppm`) };
      });
      const r = spawnSync(tool, [], { input: jobs.map((j) => `${j.pdf}\t0\t${DPI / 72}\t${j.image}\n`).join(""), maxBuffer: 1 << 26, timeout: 1_800_000 });
      if (r.error) throw r.error;
      for (const j of jobs) {
        const t = j.t;
        const where = `${t.file}\t${t.ref.num} ${t.ref.gen}\t${t.font.name}`;
        if (!existsSync(j.image)) {
          rows.push(`${where}\t-\tApple did not draw the page`);
          continue;
        }
        const image: Image = readPpm(j.image);
        const sfnt = t.font.trueType!.sfnt;
        t.codes.forEach((code, i) => {
          const [col, row] = [i % COLUMNS, Math.floor(i / COLUMNS)];
          const cell = (b: number) => inkBoxIn(image, col * PX, (b * j.rows + row) * PX, (col + 1) * PX, (b * j.rows + row + 1) * PX);
          const candidates = t.candidates.get(code)!;
          if (candidates.some((g) => outline(sfnt, g, false)(SIZE, 0, 0) === null)) return;
          compared++;
          const drawn = cell(0);
          const alike = (e: [number, number, number, number] | null) => (drawn === null || e === null ? drawn === e : drawn.every((v, n) => Math.abs(v - e[n]!) <= 1));
          // Apple の描いたものと同じ輪郭のグリフ（中身の空のグリフは、何も描かないのと同じ）。何も描かなければ、0 の規則も
          // （着くグリフがないコードは、.notdef を描いても何も描かなくてもよい）
          const matched = new Set<number>(candidates.filter((_, k) => alike(cell(1 + k * 2)) || alike(cell(2 + k * 2))));
          if (drawn === null) matched.add(0);
          const like = RULES.filter((_, n) => {
            const g = t.rules[n]?.[code];
            return g !== undefined && matched.has(g);
          });
          RULES.forEach((name, n) => {
            if (like.includes(name)) agree[n]!++;
          });
          if (like.length === 0) unexplained++;
          if (!like.includes("ours")) {
            const glyphs = RULES.map((name, n) => `${name} ${t.rules[n] ? t.rules[n]![code] : "-"}`).join(", ");
            rows.push(`${where}\t${code}\tApple draws ${like.length ? `like ${like.join(", ")}` : `${JSON.stringify(drawn)}, like none`} (${glyphs})`);
          }
        });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    rows.push(`compared ${compared} codes of ${all.length} fonts; Apple draws like ${RULES.map((name, n) => `${name} ${agree[n]}`).join(", ")}; like none ${unexplained}`);
    const text = `${["file\tfont\tname\tcode\tApple", ...rows].join("\n")}\n`;
    if (process.env.APPLE_REPORT) writeFileSync(process.env.APPLE_REPORT, text);
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
