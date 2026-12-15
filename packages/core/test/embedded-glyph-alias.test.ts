import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, TextExtractor } from "../src";
import { FontEncoders } from "../src/edit/encode";
import { GlyphSources } from "../src/edit/sources";
import { glyphNameOf } from "../src/font/glyphs";
import { enc, PdfBuilder } from "./helpers/build";
import { empty, font, simple, square } from "./helpers/truetype";

const ALIAS = "uni03BC";
const WORD = "ABBA";
const CHARACTER = "μ";
const seed = { randomBytes: (n: number) => new Uint8Array(n).fill(77) };

function sample({
  aliases = [ALIAS],
  conflictingCmap = false,
  conflictingPdf = false,
  restricted = false,
}: {
  aliases?: string[];
  conflictingCmap?: boolean;
  conflictingPdf?: boolean;
  restricted?: boolean;
} = {}) {
  const extra = restricted ? { "OS/2": [0, 0, 0, 0, 0, 0, 0, 0, 0, 4] } : undefined;
  const drawing = (i: number) => simple([square(13 + 2 * i, i >= 3 ? -160 : 0, 300 + 9 * i, 600 + 31 * i)], []);
  const glyphs = [empty, ...Array.from({ length: 2 + aliases.length }, (_, i) => drawing(i + 1))];
  const cmap: Record<number, number> = { 65: 1, 66: 2 };
  if (conflictingCmap) cmap[67] = 3;
  const binary = font({
    glyphs, advances: [500, 600, 620, ...aliases.map(() => 470)],
    cmap: [[3, 1, cmap]],
    post: [".notdef", "A", "B", ...aliases],
    ...(extra ? { extra } : {}),
  });
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 4 0 R >>");
  b.stream(4, "", enc("BT /F1 24 Tf 50 700 Td (" + WORD + ") Tj ET"));
  b.obj(6, "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Synthetic /FirstChar 65 /LastChar " +
    (conflictingPdf ? "66 /Widths [600 620] /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [67 /uni03BC] >> /ToUnicode 9 0 R" :
      "66 /Widths [600 620] /Encoding /WinAnsiEncoding") + " /FontDescriptor 7 0 R >>");
  b.obj(7, "<< /Type /FontDescriptor /FontName /ABCDEF+Synthetic /Flags 32 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 750 /StemV 80 /FontFile2 8 0 R >>");
  b.stream(8, "", binary);
  if (conflictingPdf) b.stream(9, "", enc("1 begincodespacerange <00> <FF> endcodespacerange 3 beginbfchar <41> <0041> <42> <0042> <43> <00B5> endbfchar"));
  b.xrefTable("<< /Root 1 0 R /Size 10 >>");
  return { pdf: PdfDocument.load(b.bytes()), binary };
}

function findSource(pdf: PdfDocument) {
  const te = new TextExtractor(pdf);
  const ch = te.page(pdf.getPages()[0]!.dict).chars[0]!;
  const ref = te.fonts.refOf(ch.font)!;
  const encoded = new FontEncoders();
  return new GlyphSources(pdf, te.fonts, encoded).find(ref, CHARACTER);
}

describe("recovering a Unicode alias in the PDF's own glyph program", () => {
  it("writes the existing outline and bearing without modifying the embedded program or other characters", () => {
    const { pdf, binary } = sample();
    expect(glyphNameOf(CHARACTER)).not.toBe(ALIAS);
    expect(findSource(pdf)).toMatchObject({ own: true, kind: "document", format: "TrueType", gid: 3 });
    const ed = new DocumentEditor(pdf), before = pdf.rewrite(seed);
    const change = ed.page(0).replace(0, { from: 1, to: 2, text: CHARACTER }, { similar: false });
    expect(change).toMatchObject({ changed: true, supplied: [CHARACTER], rejected: [] });
    const bytes = pdf.rewrite(seed), reopened = PdfDocument.load(bytes), text = new TextExtractor(reopened);
    const drawn = text.page(reopened.getPages()[0]!.dict).chars;
    expect(drawn.map(c => c.text).join("")).toBe("AμBA");
    const glyph = drawn[1]!, face = glyph.font.trueType!;
    expect(face.glyph(glyph.glyph)).toBe(3);
    expect(face.sfnt.data).toEqual(binary);
    expect(glyph.glyph.width).toBe(470);
    expect(glyph.font.drawnAlike(glyph.glyph)).toBe(true);
    expect(ed.undo()).toBe(true);
    expect(pdf.rewrite(seed)).toEqual(before);
    expect(ed.redo()).toBe(true);
    expect(pdf.rewrite(seed)).toEqual(bytes);
  });

  it.each([
    { aliases: [ALIAS + ".vert"] },
    { aliases: [ALIAS, "u03BC"] },
    { conflictingCmap: true },
    { conflictingPdf: true },
    { restricted: true },
  ])("does not use variant/competing or contradictory names or a restricted program: %o", (options) => {
    const { pdf } = sample(options), encrypted = pdf.rewrite(seed);
    expect(findSource(pdf)).toBeNull();
    expect(pdf.rewrite(seed)).toEqual(encrypted);
  });
});
