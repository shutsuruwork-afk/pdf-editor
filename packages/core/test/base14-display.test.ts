import { expect, test } from "vitest";
import { FontLoader, PdfDocument, PdfRef } from "../src";
import { PdfBuilder, enc } from "./helpers/build";

function face(name: string, more = "", direct = false) {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [] /Count 0 >>");
  b.obj(3, "<< /Type /Font /Subtype /Type1 /BaseFont /" + name + " " + more + " >>");
  b.xrefTable("<< /Size 4 /Root 1 0 R >>");
  const doc = PdfDocument.load(b.bytes());
  const ref = new PdfRef(3, 0);
  return new FontLoader(doc).load(direct ? doc.resolve(ref)! : ref);
}

test("display names follow the actual encoding, without changing glyph presence", () => {
  for (const direct of [false, true]) {
    const plain = face("Helvetica", "", direct);
    const ansi = face("Helvetica", "/Encoding /WinAnsiEncoding", direct);
    const empty = face("Helvetica", "/Encoding null", direct); // §7.3.7: absent
    const a = plain.decode(enc("'"))[0]!;
    const b = ansi.decode(enc("'"))[0]!;
    expect(plain.standardGlyphName?.(a)).toBe("quoteright");
    expect(empty.standardGlyphName?.(a)).toBe("quoteright");
    expect(ansi.standardGlyphName?.(b)).toBe("quotesingle");
    expect(ansi.standardGlyphName?.(a)).toBeNull();
    expect(plain.presence(a)).toBe("external");
    expect(ansi.trueType).toBeNull();
    expect(ansi.cff).toBeNull();
    expect(ansi.embedded).toBe(false);
  }
});

test("name matching alone never authorizes a guessed display program", () => {
  for (const name of ["Arial", "Symbol", "ZapfDingbats", "ABCDEF+Helvetica", "other"]) {
    expect(face(name).standardGlyphName, name).toBeUndefined();
  }
  for (const extra of [
    "/Encoding << /Differences [65 /B] >>", "/Encoding /MacRomanEncoding", "/Encoding 19",
    "/FirstChar 65 /LastChar 65 /Widths [500]", "/ToUnicode 99 0 R", "/FontDescriptor << /Flags 4 >>",
  ]) expect(face("Helvetica", extra).standardGlyphName, extra).toBeUndefined();
});
