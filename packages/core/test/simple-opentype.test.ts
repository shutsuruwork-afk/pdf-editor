// §9.6.2・9.9：単純フォントの OpenType。CFF の名前で引くものと、glyf の cmap で引くものの両方。
import { describe, expect, it } from "vitest";
import {
  DocumentEditor, EditError, FontLoader, PdfDict, PdfDocument, PdfName, PdfRef, PdfStream,
  extendFont, parseSfnt, writeSfnt, type PdfObject,
} from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { cffFont, rect } from "./helpers/cff";
import { empty, font, simple, square } from "./helpers/truetype";
import { randomBytesFrom, rng } from "./helpers/random";

const ref = new PdfRef(10, 0);
const squareGlyph = simple([square(20, 0, 550, 700)]);
const source = parseSfnt(font({ glyphs: [empty, squareGlyph, simple([square(60, 0, 400, 620)])], advances: [500, 601, 601] }));
const glyph = { format: "TrueType", sfnt: source, gid: 1 } as const;

function program(ot: boolean) {
  const names = [".notdef", "A", "B", "Ccaron"];
  const advances = [500, 601, 552, 615];
  const sfnt = font({
    glyphs: [empty, squareGlyph, squareGlyph, squareGlyph], advances, cmap: [[3, 1, { 65: 1, 66: 2, 268: 3 }]], post: names,
  });
  if (!ot) return sfnt;
  const t = parseSfnt(sfnt);
  const tables = new Map(["head", "hhea", "hmtx", "cmap", "post"].map((tag) => [tag, t.table(tag)!]));
  tables.set("maxp", Uint8Array.of(0, 0, 0x50, 0, 0, 4));
  tables.set("CFF ", cffFont({ glyphs: names.map((name, i) => ({ name, width: advances[i]!, path: i ? rect(20, 0, 550, 700) : [] })) }));
  return writeSfnt(enc("OTTO"), tables);
}

function example(ot = true, encoding = "/WinAnsiEncoding", data = program(ot)) {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F 10 0 R >> >> >>");
  b.stream(4, "", enc("BT /F 12 Tf 40 700 Td (AB) Tj ET"));
  b.obj(10, `<< /Type /Font /Subtype /${ot ? "Type1" : "TrueType"} /BaseFont /Test /FirstChar 65 /LastChar 66 /Widths [601 552] /Encoding ${encoding} /FontDescriptor 11 0 R >>`);
  b.obj(11, "<< /Type /FontDescriptor /FontName /Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile3 12 0 R >>");
  b.stream(12, "/Subtype /OpenType", data);
  b.xrefTable("<< /Size 13 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

describe("a simple font with an OpenType program", () => {
  it.each([true, false])("grows the program, not the old glyphs (CFF: %s)", (ot) => {
    const doc = example(ot);
    const before = new FontLoader(doc).load(ref);
    const result = extendFont(doc, ref, [{ text: "Ů", glyph }, { text: "𐐀", glyph: { ...glyph, gid: 2 } }], new Set([32, 65, 66]));
    for (const c of result.changes) doc.setObject(c.ref, c.after);
    const saved = PdfDocument.load(doc.rewrite());
    const after = new FontLoader(saved).load(ref);
    const dict = saved.resolve(ref) as PdfDict;
    const descriptor = saved.resolve(dict.get("FontDescriptor")) as PdfDict;
    const stream = saved.resolve(descriptor.get("FontFile3")) as PdfStream;
    expect(stream.dict.get("Subtype")).toEqual(new PdfName("OpenType"));
    const grown = parseSfnt(saved.decodeStream(stream));
    expect(grown.version === "OTTO").toBe(ot);
    expect(grown.numGlyphs).toBe(6);
    expect(after.decode(enc("AB"))).toEqual(before.decode(enc("AB")));
    if (ot) {
      expect(grown.table("cmap")).toEqual(before.cff!.openType!.table("cmap"));
      expect(after.cff!.cff.charStrings.slice(0, 4)).toEqual(before.cff!.cff.charStrings);
      expect(after.cff!.cff.glyphNames!.slice(-2)).toEqual(["Uring", "u10400"]);
    }
    for (const [ch, bytes] of result.codes) {
      expect([32, 65, 66]).not.toContain(bytes[0]);
      const g = after.decode(bytes)[0]!;
      expect([g.unicode, g.width, after.presence(g), after.drawnAlike(g)]).toEqual([ch, 601, "present", true]);
    }
  });

  it("uses the original CFF glyph for a character not in the PDF encoding, including through editing and undo", () => {
    const doc = example();
    const rewritten = () => doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) });
    const original = rewritten();
    const editor = new DocumentEditor(doc);
    const page = editor.page(0);
    const pos = { line: 0, index: 2 };
    const result = page.edit(pos, pos, "Č");
    expect(result.supplied).toEqual(["Č"]);
    const saved = PdfDocument.load(doc.rewrite());
    const chars = new DocumentEditor(saved).page(0).text.chars;
    expect(chars.map((c) => c.text).join("")).toBe("ABČ");
    const c = chars[2]!;
    expect(c.font.cff!.glyph(c.glyph)).toBe(3);
    expect((saved.resolve(ref) as PdfDict).get("FontDescriptor")).toEqual(new PdfRef(11, 0));
    expect(editor.undo()).toBe(true);
    expect(Buffer.from(rewritten()).equals(original)).toBe(true);
  });

  it("does not change an unpainted but used name; it refuses if no unused slot remains", () => {
    const doc = example(true, "<< /BaseEncoding /WinAnsiEncoding /Differences [90 /Z] >>");
    const used = new Set([65, 66, 90]);
    const change = extendFont(doc, ref, [{ text: "Z", glyph }], used);
    for (const c of change.changes) doc.setObject(c.ref, c.after as PdfObject);
    const f = new FontLoader(doc).load(ref);
    expect(f.presence(f.decode(enc("Z"))[0]!)).toBe("missing");
    expect(f.cff!.cff.glyphNames!.at(-1)).toBe("Z.1");
    expect(() => extendFont(doc, ref, [{ text: "X", glyph }], new Set(Array.from({ length: 256 }, (_, i) => i)))).toThrow(EditError);
  });
});
