// CFF の輪郭の OpenType（OTTO）のプログラム：合成フォント（CIDFontType0）での読み取りと、字形の書き足し
// （src/font/opentype-write.ts、src/edit/supplement.ts）。
import { describe, expect, it } from "vitest";
import { FontLoader, PdfDict, PdfDocument, PdfRef, PdfStream, appendOpenTypeGlyphs, extendFont, parseCff, parseSfnt, trueTypeGlyphOutline, writeSfnt, type PdfObject } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { cffFont, type CffGlyph } from "./helpers/cff";
import { empty, font, simple, square } from "./helpers/truetype";

const u16 = (v: number) => [(v >> 8) & 255, v & 255];
const box = (x0: number, y0: number, x1: number, y1: number): CffGlyph["path"] => [["m", x0, y0], ["l", x0, y1], ["l", x1, y1], ["l", x1, y0]];
const GLYPHS: CffGlyph[] = [
  { name: ".notdef", width: 500, path: [] },
  { name: "A", width: 667, path: box(10, 0, 600, 700) },
  { name: "B", width: 667, path: box(20, 0, 560, 700) },
];

/** CFF を包む OpenType：head・hhea・hmtx（すべて送り幅つき）・maxp（0.5 版）・post（3 版：名前なし） */
function otto(cff: Uint8Array, advances: readonly number[]): Uint8Array {
  const head = new Uint8Array(54);
  head.set([0, 1, 0, 0], 0);
  head.set(u16(1000), 18);
  const hhea = new Uint8Array(36);
  hhea.set([0, 1, 0, 0], 0);
  hhea.set(u16(advances.length), 34);
  const hmtx = Uint8Array.from(advances.flatMap((a) => [...u16(a), 0, 0]));
  const maxp = Uint8Array.of(0, 0, 0x50, 0, ...u16(advances.length));
  const post = new Uint8Array(32);
  post.set([0, 3, 0, 0], 0);
  return writeSfnt(Uint8Array.of(0x4f, 0x54, 0x54, 0x4f), new Map([["CFF ", cff], ["head", head], ["hhea", hhea], ["hmtx", hmtx], ["maxp", maxp], ["post", post]]));
}
const program = otto(cffFont({ glyphs: GLYPHS }), GLYPHS.map((g) => g.width));
/** 足す字形の取り寄せ元（TrueType）：1 = Ç のつもりの字形 */
const source = parseSfnt(font({ glyphs: [empty, simple([square(40, -200, 560, 720)])], advances: [500, 611] }));

/** 合成フォント（Identity-H）。子孫は CIDFontType0 で、プログラムは CIDFontType0C と名乗る OpenType（Ghostscript の書く形） */
function pdf(): PdfDocument {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> >>");
  b.stream(4, "", enc("BT /F1 12 Tf 100 700 Td <00010002> Tj ET"));
  b.obj(10, "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Test /Encoding /Identity-H /DescendantFonts [20 0 R] /ToUnicode 13 0 R >>");
  b.obj(20, "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /ABCDEF+Test /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 11 0 R /DW 1000 /W [1 [667 667]] >>");
  b.obj(11, "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile3 12 0 R >>");
  b.stream(12, "/Subtype /CIDFontType0C", program);
  b.stream(13, "", enc("begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <0041> <0002> <0042> endbfchar endcmap"));
  b.xrefTable("<< /Size 30 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}
const ref = new PdfRef(10, 0);

describe("an OpenType program with CFF outlines in a CID font", () => {
  it("is read through its CFF table, the CID being the glyph number of a name-keyed CFF", () => {
    const f = new FontLoader(pdf()).load(ref);
    expect(f.cff).not.toBeNull();
    const [a, b] = f.decode(Uint8Array.of(0, 1, 0, 2));
    expect([f.cff!.glyph(a!), f.cff!.glyph(b!)]).toEqual([1, 2]);
    expect([f.presence(a!), f.presence(b!)]).toEqual(["present", "present"]);
  });

  it("takes a new glyph in its CFF table, and grows the glyph count, metrics and directory with it", () => {
    const r = appendOpenTypeGlyphs(program, [{ outline: trueTypeGlyphOutline(source, 1), name: "Ccedilla" }]);
    expect(r.gids).toEqual([3]);
    expect(r.advances).toEqual([611]);
    const sfnt = parseSfnt(r.data);
    expect(sfnt.version).toBe("OTTO");
    expect(sfnt.numGlyphs).toBe(4);
    expect([0, 1, 2, 3].map((g) => sfnt.advance(g))).toEqual([500, 667, 667, 611]);
    const cff = parseCff(sfnt.table("CFF ")!);
    expect(cff.glyphNames).toEqual([".notdef", "A", "B", "Ccedilla"]);
    // 前からの表はそのまま
    expect(sfnt.table("post")).toEqual(parseSfnt(program).table("post"));
  });

  it("is extended in place: the program stays an OpenType under the name it had, and the new CID is the new glyph number", () => {
    const doc = pdf();
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([1, 2]));
    expect([...r.codes]).toEqual([["Ç", Uint8Array.of(0, 3)]]);
    for (const c of r.changes) doc.setObject(c.ref, c.after as PdfObject);
    const f = new FontLoader(doc).load(ref);
    const [c] = f.decode(Uint8Array.of(0, 3));
    expect([c!.unicode, Math.round(c!.width), f.presence(c!), f.widthDeclared(c!)]).toEqual(["Ç", 611, "present", true]);
    const cid = doc.resolve(new PdfRef(20, 0)) as PdfDict;
    expect(cid.get("W")).toEqual([1, [667, 667], 3, [611]]);
    const stream = doc.resolve((doc.resolve(cid.get("FontDescriptor")) as PdfDict).get("FontFile3")) as PdfStream;
    expect(doc.resolve(stream.dict.get("Subtype"))).toEqual(doc.resolve((doc.resolve(new PdfRef(12, 0)) as PdfStream).dict.get("Subtype")));
    const data = doc.decodeStream(stream);
    expect(String.fromCharCode(...data.subarray(0, 4))).toBe("OTTO");
    expect(parseSfnt(data).numGlyphs).toBe(4);
  });
});
