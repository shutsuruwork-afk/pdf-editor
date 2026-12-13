import { describe, expect, it } from "vitest";
import {
  addToPage, PdfDocument, PdfStream, rewriteWithAdditions, TextExtractor, type AddedText,
} from "../src";
import { basicObjects, PdfBuilder } from "./helpers/build";
import { empty, font, simple, square } from "./helpers/truetype";

function sample() {
  const b = basicObjects(new PdfBuilder());
  b.xrefTable("<< /Root 1 0 R /Size 5 >>");
  return PdfDocument.load(b.bytes());
}

function face(flags = 0) {
  return font({
    glyphs: [empty, simple([square(10, -30, 590, 700)]), empty, empty, simple([square(10, 0, 90, 90)])],
    advances: [500, 600, 320, 500, 700], cmap: [[3, 1, { 65: 1, 66: 1, 67: 2, 32: 3, 68: 4 }]],
    extra: { "OS/2": [0, 0, 0, 0, 0, 0, 0, 0, flags >> 8, flags & 255] },
  });
}

const letters: AddedText = { kind: "text", text: "AB A\nB", x: 20, y: 50, font: face(), size: 10, lineHeight: 15 };

describe("added text", () => {
  it("shares one embedded subset, retaining distinct characters even when they draw the same glyph", () => {
    const doc = sample();
    const source = Buffer.from(letters.font);
    const r = rewriteWithAdditions(doc, [
      { page: 0, items: [{ ...letters, font: source }] },
      { page: 1, items: [{ ...letters, font: source, text: "A" }] },
    ]);
    expect(source.equals(Buffer.from(letters.font))).toBe(true);
    if (!r.ok) throw Error(r.message);
    expect(r.areas[0]!.bounds).toEqual([20.1, 34.7, 42.9, 57]);
    const after = PdfDocument.load(r.bytes);
    const chars = new TextExtractor(after).page(after.getPages()[0]!.dict).chars;
    expect(chars.map(c => c.text).join("")).toBe("AB AB");
    expect(chars.map(c => c.matrix.slice(4))).toEqual([[20, 50], [26, 50], [32, 50], [37, 50], [20, 35]]);
    expect(chars.every(c => c.font.drawnAlike(c.glyph))).toBe(true);
    expect(chars.map(c => c.font.presence(c.glyph))).toEqual(["present", "present", "empty", "present", "present"]);
    expect(chars[0]!.font.trueType!.sfnt.numGlyphs).toBe(3);
    expect([...after.reachableObjects()].filter(([n, g]) => {
      const o = after.getObject(n, g);
      return o instanceof PdfStream && o.dict.get("Length1") !== undefined;
    })).toHaveLength(1);
  });

  it("honors an editable whole-font license", () => {
    const doc = sample();
    const full = face(0x108);
    expect(addToPage(doc, 0, [{ ...letters, font: full }]).ok).toBe(true);
    const chars = new TextExtractor(doc).page(doc.getPages()[0]!.dict).chars;
    expect(chars[0]!.font.trueType!.sfnt.data).toEqual(full);
  });

  it.each([0x02, 0x04, 0x200])("refuses prohibited embedding flags %i", flags => {
    expect(addToPage(sample(), 0, [{ ...letters, font: face(flags) }])).toMatchObject({ ok: false, reason: "license" });
  });

  it.each(["C", "無", "😀"])("does not replace a missing or empty glyph with .notdef: %s", text => {
    const doc = sample();
    expect(addToPage(doc, 0, [letters, { ...letters, text }])).toMatchObject({ ok: false, reason: "glyph" });
    expect(doc.hasChanges).toBe(false);
  });

  it("checks the face number and malformed input", () => {
    const doc = sample();
    expect(addToPage(doc, 0, [{ ...letters, faceIndex: 1 }])).toMatchObject({ ok: false, reason: "font" });
    expect(addToPage(doc, 0, [{ ...letters, font: Uint8Array.of(42) }])).toMatchObject({ ok: false, reason: "font" });
    expect(addToPage(doc, 0, [{ ...letters, text: "A\ud800" }])).toMatchObject({ ok: false, reason: "input" });
  });
});
