import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, TextExtractor, parseSfnt, rewriteWithAdditions } from "../src";
import { sha256 } from "../src/crypto";
import { trueTypeOutline } from "../src/font/truetype-write";
import { font, empty, simple, square } from "./helpers/truetype";
import { PdfBuilder, basicObjects } from "./helpers/build";

const words = "ABCDEFGH";
const u16 = (x: number) => [(x >>> 8) & 255, x & 255];
const u32 = (x: number) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
const axis = [...u32(0x10000), ...u16(16), ...u16(2), ...u16(1), ...u16(20), ...u16(0), ...u16(8),
  ...[..."wght"].map(c => c.charCodeAt(0)), ...u32(100 * 65536), ...u32(400 * 65536), ...u32(900 * 65536), ...u16(0), ...u16(256)];

const use = (r: number, f: number) => ([r, f, true] as [number, number, boolean]);

function tuple(x: readonly number[]) {
  const dx = [...x, 0, 0, 0, 0], dy = [0x80 + dx.length - 1];
  const packed = [dx.length - 1, ...dx, ...dy];
  return [...u16(1), ...u16(10), ...u16(packed.length), ...u16(0x8000), ...u16(0x4000), ...packed];
}
function variable(flags = 0, hiddenOverlap = false) {
  const anchors = [...words].map((_, i) => simple([square(10, 0, 295 + 3 * i, 680)], []));
  const unseen = simple([[use(10, 0), [58, 710, false], [111, 711, false], use(300, 0)]], []);
  if (hiddenOverlap) unseen[14]! |= 0x40;
  const invariant = simple([square(10, 5, 225, 610)], []);
  const delta = [[], ...anchors.map(() => tuple([0, 0, 50, 50])), tuple([0, 0, 120, 120]), [], []];
  let offset = 0;
  const stops = [0, ...delta.map(d => offset += d.length)];
  const gvar = [...u32(0x10000), ...u16(1), ...u16(0), ...u32(0), ...u16(delta.length), ...u16(1),
    ...u32(20 + 4 * stops.length), ...stops.flatMap(u32), ...delta.flat()];
  const glyphs = [empty, ...anchors, unseen, invariant, invariant];
  const cmap = Object.fromEntries([..."ABCDEFGHIJK"].map((c, i) => [c.charCodeAt(0), i + 1]));
  const os2 = [...new Array<number>(8).fill(0), ...u16(flags)];
  return font({ glyphs, advances: glyphs.map(() => 600), cmap: [[3, 1, cmap]], extra: { fvar: axis, gvar, "OS/2": os2 } });
}

function pdf(arbitrary = false, overlap: "no" | "all" | "mixed" = "no") {
  const glyphs = [empty, ...[...words].map((_, i) => {
    const glyph = simple([square(10, 0, 310 + 3 * i + (i === 2 && arbitrary ? 85 : 0), 680)], []);
    if (overlap === "all" || (overlap === "mixed" && i > 1)) glyph[14]! |= 0x40;
    return glyph;
  })];
  const cmap = Object.fromEntries([...words].map((c, i) => [c.charCodeAt(0), i + 1]));
  const known = font({ glyphs, advances: glyphs.map(() => 600), cmap: [[3, 1, cmap]] });
  const plain = basicObjects(new PdfBuilder());
  plain.xrefTable("<< /Root 1 0 R /Size 5 >>");
  const doc = PdfDocument.load(plain.bytes());
  const result = rewriteWithAdditions(doc, [{ page: 0, items: [{ kind: "text", text: words, x: 30, y: 180, font: known, size: 16 }] }]);
  if (!result.ok) throw new Error(result.message);
  return PdfDocument.load(result.bytes);
}
function editorFor(doc = pdf()) {
  const extractor = new TextExtractor(doc), chars = extractor.page(doc.getPages()[0]!.dict).chars;
  return { editor: new DocumentEditor(doc), ref: extractor.fonts.refOf(chars[0]!.font)!, old: chars };
}
const variedPoint = [147, 711, false] as const;
const change = (ed: DocumentEditor, ch: string, index = 3) => ed.page(0).replace(0, { from: index, to: index + 1, text: ch }, { similar: false });
const stable = { randomBytes: (n: number) => new Uint8Array(n).fill(17) };

describe("authoritatively supplied original variable font", () => {
  it("does not mutate a PDF at registration; does not guess an ambiguous glyph without the original weight", () => {
    const { editor, ref } = editorFor();
    const src = variable(), before = editor.doc.rewrite(stable);
    expect(editor.addOriginalFontSource(ref, src, new Uint8Array(32))).toBe(false);
    expect(editor.addOriginalFontSource(ref, src, sha256(src), 510)).toBe(false);
    expect(editor.addOriginalFontSource(ref, src, sha256(src))).toBe(true);
    expect(editor.doc.rewrite(stable)).toEqual(before);
    expect(editor.revision).toBe(0);
    expect(change(editor, "I").changed).toBe(false);
    expect(editor.doc.rewrite(stable)).toEqual(before);
    expect(change(editor, "J")).toMatchObject({ changed: true, supplied: ["J"] });
  });

  it("retains explicit control points and bearings through write, Undo/Redo and a second edit", () => {
    const { editor, ref, old } = editorFor();
    const src = variable(), digest = sha256(src), before = editor.doc.rewrite(stable);
    expect(editor.addOriginalFontSource(ref, src, digest, 550)).toBe(true);
    src.fill(0); // 登録のあとに渡したバッファを書き換えても、使用する原本は変わらない。
    expect(change(editor, "I")).toMatchObject({ changed: true, supplied: ["I"] });
    const after = editor.doc.rewrite(stable), saved = PdfDocument.load(after);
    const afterChars = new TextExtractor(saved).page(saved.getPages()[0]!.dict).chars;
    const glyph = afterChars[3]!;
    const gid = glyph.font.trueType!.glyph(glyph.glyph);
    const outline = trueTypeOutline(glyph.font.trueType!.sfnt, gid);
    expect(outline.kind).toBe("simple");
    if (outline.kind !== "simple") throw new Error("not a stored Simple TrueType glyph");
    expect(outline.contours[0]!.map((p) => [p.x, p.y, p.on])).toEqual([[10, 0, true], [58, 710, false], variedPoint, [336, 0, true]]);
    expect(glyph.font.trueType!.sfnt.advance(gid)).toBe(600);
    const neighbors = (list: typeof afterChars) => list.flatMap((c, i) => i === 3 ? [] : [[c.text, c.matrix, c.glyph.width]]);
    expect(neighbors(afterChars)).toEqual(neighbors(old));
    expect(editor.undo()).toBe(true);
    expect(editor.doc.rewrite(stable)).toEqual(before);
    expect(editor.redo()).toBe(true);
    expect(editor.doc.rewrite(stable)).toEqual(after);
    expect(change(editor, "K", 4).changed).toBe(true); // 書体・取り寄せ元を読み直したあとも、元の同じ符号に限り使える。
    expect(editor.removeOriginalFontSource(ref)).toBe(true);
    expect(change(editor, "J", 5).changed).toBe(false);
  });

  it("follows a demonstrably applied overlap convention and rejects unexplained mixtures", () => {
    const src = variable(), digest = sha256(src);
    const { editor, ref } = editorFor(pdf(false, "all"));
    expect(editor.addOriginalFontSource(ref, src, digest, 550)).toBe(true);
    expect(change(editor, "I").changed).toBe(true);
    const saved = PdfDocument.load(editor.doc.rewrite(stable));
    const g = new TextExtractor(saved).page(saved.getPages()[0]!.dict).chars[3]!;
    expect(trueTypeOutline(g.font.trueType!.sfnt, g.font.trueType!.glyph(g.glyph))).toMatchObject({ kind: "simple", overlap: true });
    const mixed = editorFor(pdf(false, "mixed"));
    expect(mixed.editor.addOriginalFontSource(mixed.ref, src, digest, 550)).toBe(false);
  });

  it("does not infer how a hidden overlap flag was handled from unmarked observations", () => {
    const src = variable(0, true);
    const { editor, ref } = editorFor();
    expect(editor.addOriginalFontSource(ref, src, sha256(src), 550)).toBe(true);
    expect(change(editor, "I").changed).toBe(false);
    expect(change(editor, "J").changed).toBe(true);
  });

  it.each([0x2, 0x4, 0x100, 0x200])("does not register an original with restricted embedding 0x%s", (flag) => {
    const { editor, ref } = editorFor(), src = variable(flag);
    expect(editor.addOriginalFontSource(ref, src, sha256(src), 550)).toBe(false);
  });

  it("refuses contradicting stored observations even with a caller-provided original digest", () => {
    const { editor, ref } = editorFor(pdf(true)), src = variable();
    expect(editor.addOriginalFontSource(ref, src, sha256(src), 550)).toBe(false);
    expect(editor.addOriginalFontSource(ref, src, sha256(src))).toBe(false);
    expect(editor.revision).toBe(0);
  });
});

describe("selecting an original font in the shared editor", () => {
  const position = (revision: number, from = 3, to = 4) =>
    ({ revision, page: 0, anchor: { line: 0, index: from }, focus: { line: 0, index: to } });

  it("hands the same original to the authorized source and changes nothing until the existing edit runs", () => {
    const { editor } = editorFor();
    const source = variable(), before = editor.doc.rewrite(stable);
    const offer = editor.prepareOriginalFont(position(0, 4, 3))!;
    expect(offer).not.toBeNull();
    expect(editor.supplyOriginalFont({ ...offer }, source, sha256(source), 550)).toBe(false);
    expect(editorFor().editor.supplyOriginalFont(offer, source, sha256(source), 550)).toBe(false);
    expect(editor.supplyOriginalFont(offer, source, sha256(source), 550)).toBe(true);
    expect(editor.supplyOriginalFont(offer, source, sha256(source), 550)).toBe(false);
    expect(editor.doc.rewrite(stable)).toEqual(before);
    expect(editor.revision).toBe(0);
    expect(change(editor, "I")).toMatchObject({ changed: true, supplied: ["I"] });
    expect(editor.undo()).toBe(true);
    expect(editor.doc.rewrite(stable)).toEqual(before);
  });

  it("discards a failed or old offer and will not reinterpret a different selection", () => {
    const { editor } = editorFor(), source = variable();
    const offer = editor.prepareOriginalFont(position(0, 4, 4))!;
    expect(offer).not.toBeNull();
    expect(editor.supplyOriginalFont(offer, source, new Uint8Array(32), 550)).toBe(false);
    expect(editor.supplyOriginalFont(offer, source, sha256(source), 550)).toBe(false);
    const old = editor.prepareOriginalFont(position(0))!;
    expect(change(editor, "G").changed).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(editor.supplyOriginalFont(old, source, sha256(source), 550)).toBe(false);
    expect(editor.prepareOriginalFont(position(0))).toBeNull();
    expect(editor.prepareOriginalFont(position(editor.revision, 7, 99))).toBeNull();
    expect(editor.prepareOriginalFont({ ...position(editor.revision), focus: { line: 1, index: 2 } })).toBeNull();
    expect(editor.prepareOriginalFont(position(editor.revision))).not.toBeNull();
  });
});
