// 表示するソフトの規則の写しのうち、PDFium（Chrome の描画。src/font/viewers.ts の pdfiumGlyphs）を、PDFium の実際の
// 描画と突き合わせる。gate でだけ走る。pypdfium2（test/tools/requirements.txt。描くのは test/tools/pdfium_render.py。
// Python は PDF_EDITOR_PYTHON）が要る。poppler・pdf.js の突き合わせ（viewers.external.gate.test.ts）と同じ作り：
//
// コーパスの単純な TrueType のフォント（辞書ごと）それぞれで、PDFium の規則が、こちらの読み取り・poppler・pdf.js の
// 規則のどれかと食い違うコードのすべて（48 まで）と、合うコードを 4 つ、元のフォントの辞書のまま大きく升目に描く。
// 同じページの別の升目に、PDFium の規則が引くグリフの輪郭を塗る（左の余白に合わせた位置と、glyf の座標のままの位置）。
// PDFium で描いた画で、字の升目と規則の升目のインクの上下左右の端が1画素以内で同じことを確かめる（着くグリフがない
// ＝グリフ 0 のときは、.notdef を描いても何も描かなくてもよい。こちらで輪郭を読めないグリフは比べない）。
// 写しは FreeType がプログラムを開けるかも決める（src/font/freetype.ts。開けなければ PDFium は代わりの書体で描く）ので、
// PDFium が埋め込みのまま使ったか（pdfium_render.py が報告する）とも、すべてのフォントで突き合わせる。
// 合わないコード（規則の写しが外れた所）は、理由を確かめてから基準 test/corpus/viewers-pdfium.tsv に残す：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test viewers-pdfium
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
  type Sfnt,
  type PdfObject,
} from "../src";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { fillGlyph, inkBoxIn, readPpm, type Image } from "./helpers/ink";
import { randomBytesFrom, rng } from "./helpers/random";

const baselinePath = fileURLToPath(new URL("corpus/viewers-pdfium.tsv", import.meta.url));
const python = process.env.PDF_EDITOR_PYTHON ?? "python3";
/** 升目の大きさと字の大きさ（pt）。150 dpi で升目は 200 画素ちょうど */
const CELL = 96;
const SIZE = 48;
const COLUMNS = 8;
const DPI = 150;
const PX = (CELL * DPI) / 72;
const MAX_DIFFERING = 48;
const AGREEING = 4;
/** 升目の帯：字・PDFium の規則（左の余白に合わせた位置）・PDFium の規則（glyf の座標のまま） */
const BANDS = 3;

interface Target {
  file: string;
  ref: PdfRef;
  font: PdfFont;
  codes: number[];
  /** PDFium の規則のグリフ。FreeType がプログラムを開けない（代わりの書体で描く）なら null */
  pdfium: number[] | null;
  /** こちらの読み取り・poppler・pdf.js のどれかと食い違うか */
  differs: (code: number) => boolean;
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
      const [poppler, js, pdfium] = [popplerGlyphs(input), pdfjsGlyphs(input), pdfiumGlyphs(input)];
      const ours = Array.from({ length: 256 }, (_, c) => font.trueType!.glyph(font.decode(Uint8Array.of(c))[0]!));
      const drawn = (c: number) => ours[c]! > 0 || poppler[c]! > 0 || js[c]! > 0 || (pdfium?.[c] ?? 0) > 0;
      // 代わりの書体で描くフォントは、規則が食い違うとみなす（埋め込みのまま使われないことだけ確かめる）
      const differs = (c: number) => !pdfium || !(pdfium[c] === ours[c] && pdfium[c] === poppler[c] && pdfium[c] === js[c]);
      const differing = [...Array(256).keys()].filter((c) => drawn(c) && differs(c)).slice(0, MAX_DIFFERING);
      const agreeing = [...Array(256).keys()].filter((c) => c >= 33 && drawn(c) && !differs(c)).slice(0, AGREEING);
      const codes = [...differing, ...agreeing].sort((a, b) => a - b);
      if (codes.length > 0) out.push({ file, ref, font, codes, pdfium, differs });
    }
  }
  return out;
}

/** グリフの輪郭を塗る内容。raw なら glyf の座標のまま、ほかは左の余白に左端を合わせた位置。読めない輪郭は null */
const outline = (sfnt: Sfnt, gid: number, raw = false) => (size: number, ox: number, oy: number): string | null => {
  try {
    const glyph = raw ? { path: trueTypeRawPath(sfnt, gid), advance: 0, em: sfnt.unitsPerEm, clockwise: true } : trueTypeGlyphOutline(sfnt, gid);
    return fillGlyph(glyph, size, ox, oy);
  } catch (e) {
    if (e instanceof PdfError) return null;
    throw e;
  }
};

/** 元の文書の1ページ目を、字の升目と、規則の引くグリフの輪郭の升目のページに替える */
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
    for (const [band, raw] of [[1, false], [2, true]] as const) {
      const [ox, oy] = origin(i, band);
      if (t.pdfium) content += `${outline(sfnt, t.pdfium[code]!, raw)(SIZE, ox, oy) ?? ""}\n`;
    }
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

describe("the copied PDFium rule for simple TrueType fonts", () => {
  it("picks the glyphs that PDFium draws", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const check = spawnSync(python, ["-I", "-c", "import pypdfium2"]);
    expect(check.status, `pypdfium2 がない（${python}）：pip install -r packages/core/test/tools/requirements.txt`).toBe(0);
    const all = targets();
    const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-pdfium-"));
    const rows: string[] = [];
    let compared = 0;
    let differing = 0;
    let refused = 0;
    try {
      const jobs: { t: Target; rows: number; pdf: string; image: string }[] = [];
      all.forEach((t, k) => {
        const p = page(t);
        const pdf = join(tmp, `${k}.pdf`);
        writeFileSync(pdf, p.pdf);
        jobs.push({ t, rows: p.rows, pdf, image: join(tmp, `${k}.ppm`) });
      });
      const tool = fileURLToPath(new URL("tools/pdfium_render.py", import.meta.url));
      const r = spawnSync(python, ["-I", tool], { input: jobs.map((j) => `${j.pdf}\t0\t${DPI / 72}\t${j.image}\n`).join(""), maxBuffer: 1 << 26, timeout: 1_800_000 });
      if (r.error) throw r.error;
      const embedded = new Map(r.stdout.toString().split("\n").filter((l) => l.includes("\t")).map((l) => l.split("\t") as [string, string]));
      for (const j of jobs) {
        const t = j.t;
        const where = `${t.file}\t${t.ref.num} ${t.ref.gen}\t${t.font.name}`;
        if (!existsSync(j.image)) {
          rows.push(`${where}\t-\tPDFium did not draw the page`);
          continue;
        }
        // FreeType が開けるかの写しを、PDFium が埋め込みのまま使ったかと突き合わせる
        const kept = embedded.get(j.image);
        if (kept !== (t.pdfium ? "1" : "0")) rows.push(`${where}\t-\tPDFium ${kept === "1" ? "keeps" : kept === "0" ? "replaces" : "reports nothing on"} the embedded program; the copied rule says it ${t.pdfium ? "keeps" : "replaces"} it`);
        const pdfium = t.pdfium;
        if (!pdfium) {
          refused++;
          continue;
        }
        const image: Image = readPpm(j.image);
        t.codes.forEach((code, i) => {
          const [col, row] = [i % COLUMNS, Math.floor(i / COLUMNS)];
          const cell = (b: number) => inkBoxIn(image, col * PX, (b * j.rows + row) * PX, (col + 1) * PX, (b * j.rows + row + 1) * PX);
          const drawn = cell(0);
          const expected = [cell(1), cell(2)];
          if (outline(t.font.trueType!.sfnt, pdfium[code]!)(SIZE, 0, 0) === null) return;
          compared++;
          if (t.differs(code)) differing++;
          const alike = (e: [number, number, number, number] | null) => (drawn === null || e === null ? drawn === e : drawn.every((v, n) => Math.abs(v - e[n]!) <= 1));
          const same = (pdfium[code] === 0 && drawn === null) || expected.some(alike);
          if (!same) rows.push(`${where}\t${code}\tPDFium draws ${JSON.stringify(drawn)}, its rule says glyph ${pdfium[code]} at ${JSON.stringify(expected[0])}`);
        });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    rows.push(`compared ${compared} codes of ${all.length} fonts; the PDFium rule differs from ours or another viewer on ${differing}; ${refused} fonts are drawn with a substitute`);
    const text = `${["file\tfont\tname\tcode\tdifference", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(all.length).toBeGreaterThan(300);
    expect(compared).toBeGreaterThan(1500);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
