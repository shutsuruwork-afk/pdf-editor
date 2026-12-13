// 可変長の文字コード・CID・グリフ番号を意図して別々にする。前のコードの区切りも、共有している表も変えない。
import { describe, expect, it } from "vitest";
import { DocumentEditor, EditError, FontEncoders, FontLoader, PdfDict, PdfDocument, PdfRef, PdfStream, extendFont, parseCMap, parseSfnt } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { randomBytesFrom, rng } from "./helpers/random";
import { empty, font, simple, square } from "./helpers/truetype";

const first = new PdfRef(10, 0), other = new PdfRef(11, 0);
const donor = parseSfnt(font({ glyphs: [empty, simple([square(30, 0, 560, 750)]), simple([square(100, 100, 500, 600)]), simple([square(10, 0, 570, 660)])], advances: [500, 611, 611, 611] }));
const glyph = { format: "TrueType", sfnt: donor, gid: 1 } as const;
const save = (doc: PdfDocument) => doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) });
const mixed = "<00010000> <0001ffff> <01> <7F> <8100> <81FF> <C280> <DFBF> <E08080> <EFBFBF> <F0908080> <F3BFBFBF>";
const cidSystem = "<< /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>";
const program = font({
  glyphs: [empty, simple([square(40, 0, 570, 700)]), simple([square(30, 0, 600, 700)]), empty, simple([square(20, 0, 600, 690)])],
  advances: [500, 667, 667, 667, 713],
  cmap: [[3, 1, { 65: 1, 66: 2, 67: 3, 81: 4 }]],
  post: [".notdef", "A", "B", "C", "Q"],
});

interface Options {
  space?: string;
  table?: string;
  unicode?: string;
  widths?: string;
  mode?: number;
  gid?: number[] | null;
  content?: string;
}
function example({
  space = mixed, table = "2 begincidchar <41> 5 <8102> 6 endcidchar",
  unicode = "2 beginbfchar <41> <0041> <8102> <0042> endbfchar",
  widths = "5 [667 667]", mode = 0, gid = [0, 0, 0, 0, 0, 1, 2],
  content = "418102",
}: Options = {}) {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F 10 0 R /G 11 0 R >> >> >>");
  b.stream(4, "", enc(`BT /F 20 Tf 60 700 Td <${content}> Tj ET`));
  for (const n of [10, 11]) b.obj(n, `<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Test /Encoding 12 0 R /DescendantFonts [14 0 R] ${unicode ? "/ToUnicode 13 0 R" : ""} >>`);
  const body = `begincmap\n/CMapName /Mixed def\n/WMode ${mode} def\n${space.split(" ").length / 2} begincodespacerange\n${space}\nendcodespacerange\n`;
  b.stream(12, `/Type /CMap /CMapName /Mixed /WMode ${mode} /CIDSystemInfo ${cidSystem}`, enc(body + table + "\nendcmap\n% endcmap\n"));
  if (unicode) b.stream(13, "", enc(body + unicode + "\nendcmap\n% endcmap\n"));
  b.obj(14, `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Test /CIDSystemInfo ${cidSystem} /FontDescriptor 15 0 R /DW 1000 /W [${widths}] /DW2 [880 -1000] /CIDToGIDMap ${gid ? "17 0 R" : "/Identity"} >>`);
  b.obj(15, "<< /Type /FontDescriptor /FontName /ABCDEF+Test /FontFile2 16 0 R /Flags 32 /FontBBox [0 -200 710 900] /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /ItalicAngle 0 /CIDSet 18 0 R >>");
  b.stream(16, `/Length1 ${program.length}`, program);
  if (gid) b.stream(17, "", Uint8Array.from(gid.flatMap((g) => [g >> 8, g & 255])));
  b.stream(18, "", Uint8Array.of(6));
  b.xrefTable("<< /Size 19 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

describe("character codes in non-Identity composite fonts", () => {
  it.each([0, 1])("preserves 1 to 4 byte boundaries, WMode=%i, CIDSet, and a second parent's dictionaries", (mode) => {
    const doc = example({ mode });
    const additions = ["Ç", "あ", "𐐀"].map((text, i) => ({ text, glyph: { ...glyph, gid: i + 1 } }));
    const change = extendFont(doc, first, additions, new Set([65, 0x8102]));
    expect(change.changes.map((c) => c.ref.num)).toEqual([10]);
    for (const c of change.changes) doc.setObject(c.ref, c.after);
    const saved = PdfDocument.load(save(doc));
    const loader = new FontLoader(saved), f = loader.load(first), g = loader.load(other);
    const encoder = new FontEncoders().of(f);
    // UTF-8 の F0 90 90 80 は poppler が読めないので、同じ4バイトの 00 01 00 00 が選ばれる。
    const joined = Uint8Array.from([65, ...new TextEncoder().encode("Çあ"), 0, 1, 0, 0, 0x81, 2]);
    const gs = f.decode(joined);
    expect(gs.map((c) => c.length)).toEqual([1, 2, 3, 4, 2]);
    expect(gs.map((c) => c.unicode).join("")).toBe("AÇあ𐐀B");
    expect(gs.map((c) => f.trueType!.glyph(c))).toEqual([1, 5, 6, 7, 2]);
    expect(gs.map((c) => c.width)).toEqual([667, 611, 611, 611, 667]);
    expect(gs[2]!.vertical).toEqual(mode ? { w1: -1000, vx: 305.5, vy: 880 } : undefined);
    const dict = saved.resolve(first) as PdfDict;
    const tu = parseCMap(saved.decodeStream(saved.resolve(dict.get("ToUnicode")) as PdfStream));
    for (const [text, bytes] of change.codes) {
      expect(bytes).toEqual(text === "𐐀" ? Uint8Array.of(0, 1, 0, 0) : new TextEncoder().encode(text));
      expect(encoder.encode(text)?.bytes).toEqual(bytes);
      const added = f.decode(bytes)[0]!;
      expect(tu.unicode.get(added.code)).toBe(text);
      expect(tu.unicode.get(added.cid!)).toBeUndefined();
      expect(g.presence(g.decode(bytes)[0]!)).toBe("missing");
    }
    const old = saved.resolve(other) as PdfDict;
    expect(old.get("DescendantFonts")).toEqual([new PdfRef(14, 0)]);
    expect(old.get("Encoding")).toEqual(new PdfRef(12, 0));
    expect(old.get("ToUnicode")).toEqual(new PdfRef(13, 0));
    const child = saved.resolve((dict.get("DescendantFonts") as PdfRef[])[0]) as PdfDict;
    const desc = saved.resolve(child.get("FontDescriptor")) as PdfDict;
    const bits = saved.decodeStream(saved.resolve(desc.get("CIDSet")) as PdfStream);
    for (const cid of gs.map((c) => c.cid!)) expect(bits[cid >> 3]! & (128 >> (cid & 7))).toBeTruthy();
  });

  it("uses a glyph in the existing program, reopens and undoes the actual edit", () => {
    const doc = example(), original = save(doc);
    const editor = new DocumentEditor(doc);
    const result = editor.page(0).replace(0, { from: 2, to: 2, text: "Q" }, { anchor: "start" });
    expect(result.supplied).toEqual(["Q"]);
    const saved = new DocumentEditor(PdfDocument.load(save(doc)));
    expect(saved.page(0).text.chars.map((c) => c.text).join("")).toBe("ABQ");
    const f = saved.extractor.fonts.load(first);
    expect(f.trueType!.sfnt.numGlyphs).toBe(5);
    expect(f.trueType!.glyph(f.decode(enc("Q"))[0]!)).toBe(4);
    expect(editor.undo()).toBe(true);
    expect(Buffer.from(save(doc)).equals(original)).toBe(true);
  });

  it("extends a one-byte codespace without changing an existing byte or using the Tw code", () => {
    const doc = example({ space: "<41> <42>", table: "1 begincidrange <41> <42> 5 endcidrange", unicode: "", content: "4142" });
    const result = extendFont(doc, first, [{ text: "Ω", glyph }], new Set([65, 66]));
    for (const c of result.changes) doc.setObject(c.ref, c.after);
    const bytes = result.codes.get("Ω")!;
    expect(bytes.length).toBe(1);
    expect([0, 32, 65, 66]).not.toContain(bytes[0]);
    const f = new FontLoader(PdfDocument.load(save(doc))).load(first);
    expect(f.decode(Uint8Array.of(65, bytes[0]!, 66)).map((g) => g.unicode)).toEqual(["A", "Ω", "B"]);
  });

  it("preserves the fallback for an unmapped original code when there was no ToUnicode", () => {
    const doc = example({ unicode: "", content: "03418102" });
    const original = save(doc);
    expect(() => extendFont(doc, first, [{ text: "Ω", glyph }], new Set([3, 65, 0x8102]))).toThrow(/ToUnicode/);
    expect(Buffer.from(save(doc)).equals(original)).toBe(true);
  });

  it("fills the missing glyph of an unused CID and splits an existing width range only there", () => {
    const doc = example({ space: "<00> <ff>", table: "3 begincidchar <01> 1 <02> 2 <43> 3 endcidchar", unicode: "3 beginbfchar <01> <0041> <02> <0042> <43> <0043> endbfchar", widths: "1 7 667", gid: [0, 1, 2, 3], content: "0102" });
    const result = extendFont(doc, first, [{ text: "C", glyph }], new Set([1, 2]));
    for (const c of result.changes) doc.setObject(c.ref, c.after);
    const saved = PdfDocument.load(save(doc));
    const f = new FontLoader(saved).load(first);
    const added = f.decode(result.codes.get("C")!)[0]!;
    expect([added.cid, added.width]).toEqual([3, 611]);
    expect(f.trueType!.glyph(added)).toBe(5);
    expect(f.decode(Uint8Array.of(1, 2)).map((g) => g.width)).toEqual([667, 667]);
  });

  it("never takes a CID from another code, even if it cannot be drawn yet", () => {
    const doc = example({ table: "3 begincidchar <41> 1 <42> 5 <43> 5 endcidchar", gid: null, content: "4142" });
    const original = save(doc);
    expect(() => extendFont(doc, first, [{ text: "Q", glyph }], new Set([65, 66]))).toThrow(/CID/);
    expect(Buffer.from(save(doc)).equals(original)).toBe(true);
  });

  it("will not enumerate a four-billion-entry range, or write a code hidden behind a shorter prefix", () => {
    const huge = example({ space: "<00000000> <ffffffff>", table: "1 begincidrange <00000000> <ffffffff> 0 endcidrange" });
    expect(() => extendFont(huge, first, [{ text: "Z", glyph }], new Set())).toThrow(EditError);
    const prefix = example({ space: "<81> <81> <8100> <81ff>", table: "1 begincidchar <81> 1 endcidchar" });
    expect(() => extendFont(prefix, first, [{ text: "Z", glyph }], new Set([129]))).toThrow(EditError);
  });
});
