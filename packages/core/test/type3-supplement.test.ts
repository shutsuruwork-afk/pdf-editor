// Type 3（§9.6.4）：辞書と字形を一緒に確かめる。画像マスク、下向きの座標、別の辞書との共有を含む。
import { describe, expect, it } from "vitest";
import {
  DocumentEditor, EditError, FontLoader, PdfDict, PdfDocument, PdfRef, PdfStream,
  extendFont, parseContent, parseSfnt, type GlyphOutline,
} from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { randomBytesFrom, rng } from "./helpers/random";
import { empty, font, simple, square } from "./helpers/truetype";

const ref = new PdfRef(10, 0);
const fixed = (doc: PdfDocument) => doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) });
const source = parseSfnt(font({ glyphs: [empty, simple([square(20, 0, 450, 680)])], advances: [500, 500] }));
const glyph = { format: "TrueType", sfnt: source, gid: 1 } as const;
const triangle: GlyphOutline = {
  path: [{ op: "move", x: 30, y: 0 }, { op: "line", x: 550, y: 0 }, { op: "quad", x1: 500, y1: 800, x: 30, y: 500 }],
  advance: 585, clockwise: false, em: 1000,
};

function example(matrix = "0.001 0 0 0.001 0 0", proc = "600 0 100 0 500 600 d1 100 0 400 600 re f") {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F 10 0 R /G 11 0 R >> >> >>");
  b.stream(4, "", enc("BT /F 20 Tf 60 700 Td (AB) Tj ET"));
  for (const n of [10, 11]) b.obj(n, `<< /Type /Font /Subtype /Type3 /FontMatrix [${matrix}] /FontBBox [-10 -200 620 700] /FirstChar 65 /LastChar 66 /Widths [600 500] /CharProcs 12 0 R /Encoding 13 0 R /Resources << >> >>`);
  b.obj(12, "<< /A 14 0 R /B 15 0 R /Q 16 0 R >>");
  b.obj(13, "<< /Type /Encoding /Differences [65 /A /B] >>");
  b.stream(14, "", enc(proc));
  b.stream(15, "", enc("500 0 10 0 480 660 d1 10 0 470 660 re f"));
  b.stream(16, "", enc("550 0 20 -100 480 660 d1 20 -100 460 760 re f"));
  b.xrefTable("<< /Size 17 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

describe("Type 3 CharProcs", () => {
  it.each([1, -1])("uses the vertical design unit and an uncoloured d1 with the exact width (up: %s)", (up) => {
    const doc = example(`0.0005 0 0 ${0.0005 * up} 0 0`);
    const used = new Set([32, 64, 65, 66]);
    const result = extendFont(doc, ref, [{ text: "𐐀", glyph: { format: "outline", outline: triangle } }, { text: "Ω", glyph }], used);
    for (const c of result.changes) doc.setObject(c.ref, c.after);
    const saved = PdfDocument.load(fixed(doc));
    const loader = new FontLoader(saved), f = loader.load(ref);
    expect(f.decode(enc("AB")).map((g) => g.width)).toEqual([600, 500]);
    const dict = saved.resolve(ref) as PdfDict;
    const shared = saved.resolve(new PdfRef(11, 0)) as PdfDict;
    expect(shared.get("Encoding")).toEqual(new PdfRef(13, 0));
    expect(shared.get("CharProcs")).toEqual(new PdfRef(12, 0));
    const procs = saved.resolve(dict.get("CharProcs")) as PdfDict;
    expect(procs.get("A")).toEqual(new PdfRef(14, 0));
    expect(procs.get("B")).toEqual(new PdfRef(15, 0));
    expect(procs.map.size).toBe(5);
    for (const [text, bytes] of result.codes) {
      const g = f.decode(bytes)[0]!;
      expect(used.has(g.code)).toBe(false);
      expect([g.unicode, f.presence(g), f.widthDeclared(g), g.width]).toEqual([text, "present", true, text === "Ω" ? 1000 : 1170]);
      const proc = saved.resolve(procs.get(f.type3!.name(g.code))) as PdfStream;
      const ops = parseContent(saved.decodeStream(proc));
      expect(ops[0]!.operator).toBe("d1");
      expect(ops[0]!.operands.slice(0, 2)).toEqual([g.width, 0]);
      expect(ops.at(-1)!.operator).toBe("f");
      if (text === "𐐀") {
        const curve = ops.find((op) => op.operator === "c")!;
        expect(curve.operands.slice(-2)).toEqual([60, up * 1000]);
        expect(f.type3!.outline(g.code)?.path.at(-1)?.y).toBe(1000);
      }
    }
  });

  it("uses an unencoded glyph by name, edits through the paragraph entry point, and undoes all changes", () => {
    const doc = example(), original = fixed(doc);
    const editor = new DocumentEditor(doc), pos = { line: 0, index: 2 };
    const result = editor.page(0).edit(pos, pos, "Q");
    expect(result.supplied).toEqual(["Q"]);
    const saved = PdfDocument.load(fixed(doc));
    const page = new DocumentEditor(saved).page(0);
    expect(page.text.chars.map((c) => c.text).join("")).toBe("ABQ");
    expect(page.text.chars[2]!.glyph.width).toBe(550);
    expect(editor.undo()).toBe(true);
    expect(Buffer.from(fixed(doc)).equals(original)).toBe(true);
  });

  it("uses a one-bit mask as a sample, not as a reusable vector, and refuses recursive content", () => {
    const doc = example(undefined, "600 0 0 0 400 600 d1 q 400 0 0 600 0 0 cm BI /W 2 /H 2 /IM true /D [1 0] ID\n\x80\x80\nEI Q");
    const t = new FontLoader(doc).load(ref).type3!;
    expect(t.outline(65)).toBeNull();
    expect(t.outline(65, true)?.path).toEqual([
      { op: "move", x: 0, y: 0 }, { op: "line", x: 200, y: 0 }, { op: "line", x: 200, y: 600 }, { op: "line", x: 0, y: 600 },
    ]);
    const nested = example(undefined, "600 0 d0 BT /F 12 Tf (A) Tj ET");
    expect(new FontLoader(nested).load(ref).type3!.outline(65, true)).toBeNull();
  });

  it("retains clockwise outlines, including curved subpaths, and declines an empty one", () => {
    const curved = example(undefined, "600 0 d0 10 10 m 10 500 510 500 510 10 c h f");
    expect(new FontLoader(curved).load(ref).type3!.outline(65)?.clockwise).toBe(true);
    const emptyShape: GlyphOutline = { ...triangle, path: [{ op: "move", x: 0, y: 0 }, { op: "line", x: 500, y: 600 }] };
    expect(() => extendFont(example(), ref, [{ text: "B", glyph: { format: "outline", outline: emptyShape } }], new Set())).toThrow(EditError);
  });

  it("does not guess the origin with a translated matrix or repair a misleading old FontBBox", () => {
    expect(() => extendFont(example("0.001 0 0 0.001 0.5 0"), ref, [{ text: "Q", glyph }], new Set())).toThrow(EditError);
    for (const box of [[0, 0, 1, -1], [0, 0, 1000, 1000]]) {
      const doc = example("0.01 0 0 -0.01 0 0");
      const d = new Map((doc.resolve(ref) as PdfDict).map);
      d.set("FontBBox", box);
      d.set("Widths", [50, 50]);
      doc.setObject(ref, new PdfDict(d));
      expect(() => extendFont(doc, ref, [{ text: "Z", glyph }], new Set())).toThrow(/FontBBox/);
    }
  });

  it("does not guess how to rotate glyphs or reassign a code when the font is full", () => {
    expect(() => extendFont(example("0 1 -1 0 0 0"), ref, [{ text: "Z", glyph }], new Set())).toThrow(EditError);
    const full = new Set(Array.from({ length: 256 }, (_, i) => i));
    expect(() => extendFont(example(), ref, [{ text: "Z", glyph }], full)).toThrow(/no free/);
  });
});
