// 書き足す形式ごとの実在のPDF。既存の supplement-corpus は、埋め込みを列挙するとき
// FontFile3 の OpenType や CharProcs を拾わず、行のないフォームも試せない。書体だけを
// 書き足した状態で元のページを描いて、違いが1画素でもあれば失敗。次に足したコードだけを
// 大きく描き、取り寄せ元の輪郭を塗った画と比べる。fontTools はプログラムの中身を見る。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DocumentEditor, FontLoader, PdfDict, PdfDocument, PdfName, PdfRef, PdfStream, extendFont, parseSfnt, trueTypeGlyphOutline,
  type PdfFont, type PdfObject,
} from "../src";
import { fontsDir, pdfDir } from "./helpers/corpus";
import { compareFontPrograms, fontToolsDump } from "./helpers/font-compare";
import { fillGlyph, inkBoxIn, readPpm } from "./helpers/ink";
import { outlineLines, trueTypeLines } from "./helpers/outline-lines";
import { randomBytesFrom, rng } from "./helpers/random";

const donor = join(fontsDir, "arimo", "Arimo[wght].ttf");
const load = (file: string) => PdfDocument.load(new Uint8Array(readFileSync(file)));
const rewrite = (d: PdfDocument) => d.rewrite({ randomBytes: randomBytesFrom(rng(1)) });
const tool = (f: string) => fileURLToPath(new URL(`tools/${f}`, import.meta.url));
const python = process.env.PDF_EDITOR_PYTHON ?? "python3";

function run(command: string, args: string[], input = "") {
  const r = spawnSync(command, args, { input, timeout: 180_000, maxBuffer: 1 << 25 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${command}: ${r.status} ${r.stderr.toString().slice(0, 500)}`);
  return r.stdout.toString();
}

const qpdf = (path: string) => {
  const r = spawnSync("qpdf", ["--check", path], { timeout: 60_000 });
  if (r.error) throw r.error;
  return r.status === 0 ? 0 : r.status === 3 ? 1 : 2;
};

function digest(lines: string[]) {
  return { count: lines.length, hash: createHash("sha1").update(lines.join("\n")).digest("hex") };
}

function comparePrograms(file: string, before: PdfFont, after: PdfFont) {
  if (after.kind === "Type3") return; // 書体のプログラムではない。取り寄せ元のみを fontTools で確かめる
  const doc = load(file);
  const dumps = fontToolsDump([file], () => "", ["--outlines", "--tt-outlines"]).get(file)!;
  const compared = compareFontPrograms(doc, dumps);
  expect(compared.compared, file).toBeGreaterThan(0);
  expect(compared.details, file).toEqual([]);
  const lines = (f: PdfFont) => f.cff ? outlineLines(f.cff.cff) : trueTypeLines(f.trueType!.sfnt);
  const a = lines(before), b = lines(after);
  expect(b.length, file).toBeGreaterThan(a.length);
  expect(digest(b.slice(0, a.length)), file).toEqual(digest(a));
  expect(dumps.map((d) => d.cff?.outlines ?? d.outlines ?? d.ttOutlines), file).toContainEqual(digest(b));
}

function proof(doc: PdfDocument, ref: PdfRef, bytes: Uint8Array, outline: string, size: number) {
  const page = doc.getPages()[0]!;
  const hex = Buffer.from(bytes).toString("hex");
  const content = new TextEncoder().encode(`BT /F ${size.toFixed(8)} Tf 36 56 Td <${hex}> Tj ET\n${outline}`);
  doc.setObject(page.ref!, new PdfDict(new Map<string, PdfObject>([
    ["Type", new PdfName("Page")], ["Parent", page.dict.get("Parent")!], ["MediaBox", [0, 0, 400, 200]], ["Rotate", 0],
    ["Resources", new PdfDict(new Map([["Font", new PdfDict(new Map([["F", ref]]))]]))],
    ["Contents", doc.createObject(new PdfStream(new PdfDict(new Map()), content, 0))],
  ])));
  return rewrite(doc);
}

type Sample = readonly [file: string, font: number, character: string];

/** 元のページを同じソフトの前後で比較。左は字、右は輪郭。字の形の確かめは両方を同じソフトで描いた画で。 */
function check(samples: readonly Sample[]) {
  const dir = mkdtempSync(join(tmpdir(), "font-formats-"));
  try {
    const sfnt = parseSfnt(new Uint8Array(readFileSync(donor)));
    const cmap = sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 1)!;
    expect(fontToolsDump([donor], () => "", ["--raw", "--tt-outlines"]).get(donor)![0]!.ttOutlines).toEqual(digest(trueTypeLines(sfnt)));
    const cases = samples.map(([name, n, text]) => {
      const doc = load(join(pdfDir, name));
      const ref = new PdfRef(n, 0);
      const before = new FontLoader(doc).load(ref);
      const editor = new DocumentEditor(doc);
      const used = new Set<number>();
      for (let p = 0; p < editor.pageCount; p++) {
        for (const c of editor.page(p).text.chars) if (editor.extractor.fonts.refOf(c.font)?.num === n) used.add(c.glyph.code);
      }
      const write = (kind: string, data: Uint8Array) => {
        const path = join(dir, `${name}.${n}.${kind}.pdf`);
        writeFileSync(path, data);
        return path;
      };
      const original = write("original", rewrite(doc));
      const gid = cmap.glyph(text.codePointAt(0)!);
      expect(gid, name).toBeGreaterThan(0);
      const glyph = { format: "TrueType" as const, sfnt, gid };
      const r = extendFont(doc, ref, [{ text, glyph }], used);
      for (const c of r.changes) doc.setObject(c.ref, c.after);
      const extended = write("extended", rewrite(doc));
      expect(qpdf(extended), name).toBeLessThanOrEqual(qpdf(original));
      const saved = load(extended);
      const after = new FontLoader(saved).load(ref);
      const bytes = r.codes.get(text)!;
      const [g] = after.decode(bytes);
      expect([g!.unicode, g!.length, after.presence(g!), after.widthDeclared(g!), after.drawnAlike(g!)], name).toEqual([text, bytes.length, "present", true, true]);
      expect(used.has(g!.code), name).toBe(false);
      comparePrograms(extended, before, after);
      // /FontMatrix が単位行列で、1 em が画素数という Type 3 もある。取り寄せ元を 120pt に揃える。
      const size = before.type3 ? 120 / (before.type3.em * Math.abs(before.fontMatrix[3]!)) : 120;
      const added = write("proof", proof(saved, ref, bytes, fillGlyph(trueTypeGlyphOutline(sfnt, gid), 120, 236, 56), size));
      return { original, extended, added, text, name };
    });
    const paths = cases.flatMap((c) => [c.original, c.extended, c.added]);
    const input = (viewer: string) => paths.map((p) => `${p}\t0\t1\t${p}.${viewer}.ppm\n`).join("");
    run(process.execPath, [tool("pdfjs_render.mjs")], input("pdfjs"));
    run(python, [tool("pdfium_render.py")], input("pdfium"));
    const extracted = run(process.execPath, [tool("pdfjs_text.mjs")], paths.map((path) => `${path}\t\n`).join(""));
    const byName = new Map<string, string>();
    for (const line of extracted.trim().split("\n")) {
      const item = JSON.parse(line);
      byName.set(item.file, item.pages[0].items.map((s: string[]) => s[0]).join(""));
    }
    for (const path of paths) run("pdftoppm", ["-f", "1", "-l", "1", "-singlefile", "-r", "72", path, path + ".poppler"]);
    for (const c of cases) {
      expect(byName.get(c.added), c.name).toBe(c.text);
      expect(byName.get(c.extended), c.name + " pdf.js").toBe(byName.get(c.original));
      const lines = (path: string) => run("pdftotext", ["-f", "1", "-l", "1", "-raw", path, "-"]);
      expect(lines(c.extended), c.name + " poppler").toBe(lines(c.original));
      expect(run("pdftotext", ["-f", "1", "-l", "1", "-raw", c.added, "-"]).trim(), c.name).toBe(c.text);
      for (const viewer of ["poppler", "pdfjs", "pdfium"]) {
        const where = `${c.name} ${viewer}`;
        const ppm = (path: string) => readPpm(`${path}.${viewer}.ppm`);
        const left = ppm(c.original), right = ppm(c.extended);
        expect([left.width, left.height], where).toEqual([right.width, right.height]);
        expect(Buffer.from(left.pixels).equals(right.pixels), where).toBe(true);
        const image = ppm(c.added);
        const ink = inkBoxIn(image, 0, 0, 200, 200);
        const expected = inkBoxIn(image, 200, 0, 400, 200);
        expect(expected, where).not.toBeNull();
        expect(ink, where).not.toBeNull();
        expect(Math.max(...ink!.map((x, i) => Math.abs(x - expected![i]!))), `${where}: ${ink} / ${expected}`).toBeLessThanOrEqual(1);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("writing a missing glyph in the original font", () => {
  it("types a missing letter in a Type 3 font through the actual editor, with a nearby typeface", () => {
    const doc = load(join(pdfDir, "issue5039.pdf")), original = rewrite(doc);
    const editor = new DocumentEditor(doc);
    editor.addSimilarFont("arimo", "Arimo", new Uint8Array(readFileSync(donor)));
    const at = editor.page(0).lines[0]!.elements.length;
    const result = editor.page(0).replace(0, { from: at, to: at, text: "Q" }, { anchor: "start", similar: true });
    expect(result.supplied, editor.supplementProblem ?? "").toEqual(["Q"]);
    const saved = new DocumentEditor(PdfDocument.load(rewrite(doc)));
    expect(saved.page(0).text.chars.some((c) => c.text === "Q" && c.font.kind === "Type3")).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(Buffer.from(rewrite(doc)).equals(original)).toBe(true);
  }, 30_000);

  it("extends Type 3 dictionaries without changing any of the previous drawings", () => {
    check([
      ["issue5039.pdf", 543, "Q"], ["issue19971.pdf", 40, "Q"],
      ["bug1513120_reduced.pdf", 126, "Q"], ["issue18768_type3.pdf", 5, "Q"],
      ["issue6605.pdf", 1247, "Q"], ["issue918.pdf", 80, "Q"],
    ]);
    const doc = load(join(pdfDir, "bug1001080.pdf")), ref = new PdfRef(17, 0);
    const sfnt = parseSfnt(new Uint8Array(readFileSync(donor)));
    expect(() => extendFont(doc, ref, [{ text: "Q", glyph: { format: "TrueType", sfnt, gid: 1 } }], new Set())).toThrow(/FontBBox/);
  }, 180_000);

  it("types a glyph from the OpenType program, even in a dictionary labelled TrueType", () => {
    const fixed = load(join(pdfDir, "issue215.pdf"));
    const original = rewrite(fixed);
    const editor = new DocumentEditor(fixed);
    const at = editor.page(0).lines[0]!.elements.length;
    const result = editor.page(0).replace(0, { from: at, to: at, text: "Q" }, { anchor: "start" });
    expect(result.supplied).toEqual(["Q"]);
    const saved = new DocumentEditor(PdfDocument.load(rewrite(fixed)));
    expect(saved.page(0).text.chars.some((ch) => ch.text === "Q")).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(Buffer.from(rewrite(fixed)).equals(original)).toBe(true);
  }, 30_000);

  it("extends four simple OpenType fonts and refuses the fifth (print only)", () => {
    check([
      ["annotation-choice-widget.pdf", 60, "Č"], ["annotation-text-widget.pdf", 19, "Č"],
      ["issue14130.pdf", 15, "Č"], ["issue215.pdf", 1982, "Ж"],
    ]);
    const doc = load(join(pdfDir, "issue7598.pdf")), ref = new PdfRef(7, 0);
    const sfnt = parseSfnt(new Uint8Array(readFileSync(donor)));
    expect(() => extendFont(doc, ref, [{ text: "Č", glyph: { format: "TrueType", sfnt, gid: 1 } }], new Set())).toThrow(/licence/);
  }, 180_000);
});
