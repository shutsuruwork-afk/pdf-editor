// フォントに字を足す（src/edit/supplement.ts）：TrueType の書体の辞書とプログラムを、前からのコードを変えずに広げる。
// 描画の確かめ（poppler が足した字を取り寄せ元と同じに描く）は、コーパスの gate にある。
import { describe, expect, it } from "vitest";
import { EditError, FontEncoders, FontLoader, PdfDict, textSpacePath, PdfDocument, PdfName, PdfRef, PdfStream, extendFont, parseSfnt, pdfjsGlyphs, popplerGlyphs, trueTypeOutline, type PdfObject } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { empty, font, simple, square } from "./helpers/truetype";

const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
/** 足す字形の取り寄せ元：1 = Ç、2 = Ā の形のつもりの字形 */
const source = parseSfnt(font({ glyphs: [empty, simple([square(40, -200, 560, 720)]), simple([square(30, 0, 640, 900)])], advances: [500, 611, 667] }));
/** 文書のフォントのプログラム：A（1）と B（2）だけの部分集合 */
const program = (cmap: [number, number, Record<number, number>][]) =>
  font({ glyphs: [empty, simple([square(10, 0, 600, 700)]), simple([square(20, 0, 560, 700)])], advances: [500, 667, 667], cmap, post: [".notdef", "A", "B"] });

/** 1: カタログ、2: ページ木、3: ページ、4: 内容、10: フォント、11: 記述子、12: プログラム。ほかは extra */
function pdf(fontDict: string, prog: Uint8Array, descriptor = "/Flags 32", extra: Record<number, string | [string, Uint8Array]> = {}): PdfDocument {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> >>");
  b.stream(4, "", enc("BT /F1 12 Tf 100 700 Td (AB) Tj ET"));
  b.obj(10, fontDict);
  b.obj(11, `<< /Type /FontDescriptor /FontName /ABCDEF+Test ${descriptor} /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 12 0 R >>`);
  b.stream(12, `/Length1 ${prog.length}`, prog);
  for (const [n, o] of Object.entries(extra)) {
    if (typeof o === "string") b.obj(Number(n), o);
    else b.stream(Number(n), o[0], o[1]);
  }
  b.xrefTable(`<< /Size 30 /Root 1 0 R >>`);
  return PdfDocument.load(b.bytes());
}
const ref = new PdfRef(10, 0);
const apply = (doc: PdfDocument, changes: readonly { ref: PdfRef; after: PdfObject }[]) => {
  for (const c of changes) doc.setObject(c.ref, c.after);
};
const read = (doc: PdfDocument, bytes: Uint8Array) => {
  const f = new FontLoader(doc).load(ref);
  return f.decode(bytes).map((g) => ({ unicode: g.unicode, width: Math.round(g.width * 1000) / 1000, presence: f.presence(g), declared: f.widthDeclared(g) }));
};
const newProgram = (doc: PdfDocument) => {
  const d = doc.resolve(doc.resolve(ref) instanceof PdfDict ? (doc.resolve(ref) as PdfDict).get("FontDescriptor") : undefined) as PdfDict;
  return parseSfnt(doc.decodeStream(doc.resolve(d.get("FontFile2")) as PdfStream));
};

describe("extending a simple TrueType font", () => {
  const winAnsi = "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 11 0 R >>";

  it("uses the code the encoding already names, so no Differences are needed", () => {
    const doc = pdf(winAnsi, program([[3, 1, { 65: 1, 66: 2 }]]));
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    expect([...r.codes]).toEqual([["Ç", Uint8Array.of(0xc7)]]);
    expect(r.changes.map((c) => c.ref)).toEqual([ref]);
    apply(doc, r.changes);
    expect(read(doc, Uint8Array.of(0xc7, 65, 66))).toEqual([
      { unicode: "Ç", width: 611, presence: "present", declared: true },
      { unicode: "A", width: 667, presence: "present", declared: true },
      { unicode: "B", width: 667, presence: "present", declared: true },
    ]);
    const dict = doc.resolve(ref) as PdfDict;
    expect(dict.get("Encoding")).toEqual(new PdfName("WinAnsiEncoding"));
    expect([dict.get("FirstChar"), dict.get("LastChar")]).toEqual([65, 0xc7]);
    // 足した字形は取り寄せ元と同じ輪郭。(3,1) は字の Unicode で引ける
    const p = newProgram(doc);
    expect(trueTypeOutline(p, 3)).toEqual(trueTypeOutline(source, 1));
    expect(p.cmaps.find((c) => c.platform === 3 && c.encoding === 1)!.glyph(0xc7)).toBe(3);
    // 元のプログラムと記述子は変えない（共有されていてもよいように、新しいオブジェクト）
    expect((doc.resolve(new PdfRef(11, 0)) as PdfDict).get("FontFile2")).toEqual(new PdfRef(12, 0));
    expect(dict.get("FontDescriptor")).not.toEqual(new PdfRef(11, 0));
  });

  it("takes a free code and names it in Differences when the encoding has no code for the character", () => {
    const doc = pdf(winAnsi, program([[3, 1, { 65: 1, 66: 2 }]]));
    const r = extendFont(doc, ref, [{ text: "Ā", glyph: { format: "TrueType", sfnt: source, gid: 2 } }, { text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    const codes = new Map([...r.codes].map(([t, b]) => [t, b[0]!]));
    // 基本の表に名前のないコードを先に、なければ大きいコードから（WinAnsi の空きは bullet が埋めている）
    expect(codes.get("Ā")).toBe(0xff);
    expect(codes.get("Ç")).toBe(0xc7);
    apply(doc, r.changes);
    const encoding = (doc.resolve(ref) as PdfDict).get("Encoding") as PdfDict;
    expect(encoding.get("BaseEncoding")).toEqual(new PdfName("WinAnsiEncoding"));
    expect(encoding.get("Differences")).toEqual([0xff, new PdfName("Amacron")]);
    expect(read(doc, Uint8Array.of(0xff, 0xc7)).map((g) => [g.unicode, g.width, g.presence])).toEqual([["Ā", 667, "present"], ["Ç", 611, "present"]]);
  });

  it("refuses when a code in use would start to show the new glyph", () => {
    // 内容が 0xC7（WinAnsi の Ccedilla）をこのフォントで描いている。字形がないので今は何も（または .notdef を）描くが、
    // Ç の字形を足すと、名前から同じ字形に着いて、そこに Ç が現れる（ほかの場所の見え方が変わる）
    const doc = pdf(winAnsi, program([[3, 1, { 65: 1, 66: 2 }]]));
    expect(() => extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66, 0xc7]))).toThrow(/code 199, which the document draws/);
  });

  it("maps codes through the (3,0) cmap for a symbolic font, and writes a /ToUnicode for the new code only", () => {
    const symbolic = "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /FontDescriptor 11 0 R >>";
    const doc = pdf(symbolic, program([[3, 0, { 65: 1, 66: 2 }]]), "/Flags 4");
    const before = read(doc, Uint8Array.of(65, 66));
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    const code = r.codes.get("Ç")![0]!;
    apply(doc, r.changes);
    const dict = doc.resolve(ref) as PdfDict;
    expect(dict.get("Encoding")).toBeUndefined();
    expect(newProgram(doc).cmaps.find((c) => c.platform === 3 && c.encoding === 0)!.glyph(0xf000 + code)).toBe(3);
    expect(read(doc, Uint8Array.of(code))).toEqual([{ unicode: "Ç", width: 611, presence: "present", declared: true }]);
    expect(read(doc, Uint8Array.of(65, 66))).toEqual(before);
  });

  it("adds no cmap subtable to a font that has some, because viewers would then look every code up in it", () => {
    // 記号の書体に /Encoding（/Differences）がある：poppler は (3,1) があれば、どのコードも (3,1) で引く。pdf.js は (3,0)
    const dict = "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /g1 /g2] >> /FontDescriptor 11 0 R >>";
    const fonts = (cmaps: [number, number, Record<number, number>][]) => ({ sfnt: parseSfnt(program(cmaps)), flags: 4, baseEncoding: "WinAnsiEncoding", differences: new Map([[65, "g1"], [66, "g2"]]), toUnicode: null });
    const withUnicode = fonts([[1, 0, { 65: 1, 66: 2 }], [3, 0, { 65: 1, 66: 2 }], [3, 1, { 0xc7: 3 }]]);
    expect([popplerGlyphs(withUnicode)[65], pdfjsGlyphs(withUnicode)[65]]).toEqual([0, 1]);
    const doc = pdf(dict, program([[1, 0, { 65: 1, 66: 2 }], [3, 0, { 65: 1, 66: 2 }]]), "/Flags 4");
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    const code = r.codes.get("Ç")![0]!;
    apply(doc, r.changes);
    const after = newProgram(doc);
    expect(after.cmaps.map((c) => [c.platform, c.encoding])).toEqual([[1, 0], [3, 0]]);
    const viewer = { ...fonts([]), sfnt: after, differences: new Map([[65, "g1"], [66, "g2"], [code, "Ccedilla"]]) };
    for (const glyphs of [popplerGlyphs(viewer), pdfjsGlyphs(viewer)]) expect([glyphs[65], glyphs[66], glyphs[code]]).toEqual([1, 2, 3]);
  });

  it("names the new glyph apart from a post name it would share, and uses the code that names it", () => {
    // 部分集合の空のグリフ（3）が post に Ccedilla の名前を持つ：pdf.js は名前で引き直すと、最初の Ccedilla を取る
    const prog = font({ glyphs: [empty, simple([square(10, 0, 600, 700)]), simple([square(20, 0, 560, 700)]), empty], advances: [500, 667, 667, 0], cmap: [[0, 3, { 65: 1, 66: 2, 0xc7: 3 }]], post: [".notdef", "A", "B", "Ccedilla"] });
    const doc = pdf(winAnsi, prog);
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    expect([...r.codes]).toEqual([["Ç", Uint8Array.of(0xc7)]]);
    apply(doc, r.changes);
    const after = newProgram(doc);
    expect(after.glyphNames![4]).toBe("Ccedilla.1");
    const encoding = (doc.resolve(ref) as PdfDict).get("Encoding") as PdfDict;
    expect(encoding.get("Differences")).toEqual([0xc7, new PdfName("Ccedilla.1")]);
    const viewer = { sfnt: after, flags: 32, baseEncoding: "WinAnsiEncoding", differences: new Map([[0xc7, "Ccedilla.1"]]), toUnicode: () => "Ç" };
    for (const glyphs of [popplerGlyphs(viewer), pdfjsGlyphs(viewer)]) expect([glyphs[65], glyphs[66], glyphs[0xc7]]).toEqual([1, 2, 4]);
    expect(read(doc, Uint8Array.of(0xc7))).toEqual([{ unicode: "Ç", width: 611, presence: "present", declared: true }]);
  });

  it("writes the real advance of a glyph that the widened /Widths newly covers", () => {
    // @（4）と C（3）は字形があるが /Widths（A・B）の外で描かれていない：どのコードを選んでも、広げた /Widths が
    // どちらかを覆う。Ç を 0xC7 に足すと、間の C にも本当の幅が書かれる
    const square4 = simple([square(30, 0, 500, 700)]);
    const prog = font({ glyphs: [empty, simple([square(10, 0, 600, 700)]), simple([square(20, 0, 560, 700)]), square4, square4], advances: [500, 667, 667, 590, 800], cmap: [[3, 1, { 64: 4, 65: 1, 66: 2, 67: 3 }]], post: [".notdef", "A", "B", "C", "at"] });
    const doc = pdf(winAnsi, prog);
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    expect([...r.codes]).toEqual([["Ç", Uint8Array.of(0xc7)]]);
    apply(doc, r.changes);
    expect(read(doc, Uint8Array.of(67, 0xc7))).toEqual([
      { unicode: "C", width: 590, presence: "present", declared: true },
      { unicode: "Ç", width: 611, presence: "present", declared: true },
    ]);
  });

  it("does not offer a code that the viewers draw with another glyph than ours", () => {
    // 記号の書体で、コード 200 は名前 A（字幅はコード 66 と 200 にだけ書いてある）。こちらの読み取りは名前の MacRoman の
    // コード（65）で (1,0) を引いて A に着くが、poppler・pdf.js は記号の書体をコードそのままで引く（200 は (1,0) になく、
    // post の名前もない）
    const dict = "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 66 /LastChar 200 /Widths [667" + " 0".repeat(133) + " 667] /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [200 /A] >> /FontDescriptor 11 0 R >>";
    const prog = font({ glyphs: [empty, simple([square(10, 0, 600, 700)]), simple([square(20, 0, 560, 700)])], advances: [500, 667, 667], cmap: [[1, 0, { 65: 1, 66: 2 }]], post: null });
    const doc = pdf(dict, prog, "/Flags 4");
    const f = new FontLoader(doc).load(ref);
    const [a, b] = f.decode(Uint8Array.of(200, 66));
    expect([f.trueType!.glyph(a!), f.presence(a!), f.widthDeclared(a!)]).toEqual([1, "present", true]);
    expect([f.drawnAlike(a!), f.drawnAlike(b!)]).toEqual([false, true]);
    expect(new FontEncoders().of(f).encode("A")).toBeNull();
    expect(new FontEncoders().of(f).encode("B")?.bytes).toEqual(Uint8Array.of(66));
  });

  it("gives a glyph's outline in text space, for drawing typed characters at once", () => {
    const doc = pdf(winAnsi, program([[3, 1, { 65: 1, 66: 2 }]]));
    const f = new FontLoader(doc).load(ref);
    const path = textSpacePath(f, f.decode(Uint8Array.of(65))[0]!)!;
    const xs = path.map((s) => s.x);
    const ys = path.map((s) => s.y);
    expect([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map((v) => Math.round(v * 1000) / 1000)).toEqual([0.01, 0, 0.6, 0.7]);
    // 字形のないコード（ここでは 67）は null
    expect(textSpacePath(f, f.decode(Uint8Array.of(67))[0]!)).toBeNull();
  });

  it("adds to an existing /ToUnicode, after what it already maps", () => {
    const cmap = enc("/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfchar <41> <0041> <42> <0042> endbfchar endcmap end end");
    const doc = pdf(winAnsi.replace(">>", "/ToUnicode 13 0 R >>"), program([[3, 1, { 65: 1, 66: 2 }]]), "/Flags 32", { 13: ["", cmap] });
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    apply(doc, r.changes);
    const text = latin1(doc.decodeStream(doc.resolve((doc.resolve(ref) as PdfDict).get("ToUnicode")) as PdfStream));
    expect(text).toContain("<41> <0041> <42> <0042> endbfchar \n1 beginbfchar\n<C7> <00C7>\nendbfchar\nendcmap end end");
    expect(read(doc, Uint8Array.of(0xc7, 65))).toMatchObject([{ unicode: "Ç" }, { unicode: "A" }]);
  });

  it("writes a one-byte code into a /ToUnicode that declares a two-byte codespace but maps one-byte codes (as Word writes)", () => {
    const cmap = enc("/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <41> <0041> endbfchar endcmap end end");
    const doc = pdf(winAnsi.replace(">>", "/ToUnicode 13 0 R >>"), program([[3, 1, { 65: 1, 66: 2 }]]), "/Flags 32", { 13: ["", cmap] });
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    apply(doc, r.changes);
    expect(latin1(doc.decodeStream(doc.resolve((doc.resolve(ref) as PdfDict).get("ToUnicode")) as PdfStream))).toContain("<C7> <00C7>");
    expect(read(doc, Uint8Array.of(0xc7, 65))).toMatchObject([{ unicode: "Ç" }, { unicode: "A" }]);
  });

  it("keeps the /ToUnicode's own keys and does not take a word in a comment for its end", () => {
    // 以前は終わりを文字列の最後の endcmap で探し、ストリームの辞書も作り直していた（/UseCMap・/WMode が落ちる）
    const cmap = enc("/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <0041> endbfchar endcmap end end\n% endcmap\n");
    const doc = pdf(winAnsi.replace(">>", "/ToUnicode 13 0 R >>"), program([[3, 1, { 65: 1, 66: 2 }]]), "/Flags 32", { 13: ["/WMode 0 /UseCMap /Identity-H", cmap] });
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    apply(doc, r.changes);
    const stream = doc.resolve((doc.resolve(ref) as PdfDict).get("ToUnicode")) as PdfStream;
    expect(stream.dict.get("UseCMap")).toEqual(new PdfName("Identity-H"));
    expect(stream.dict.get("WMode")).toBe(0);
    const text = latin1(doc.decodeStream(stream));
    expect(text).toContain("endbfchar \n1 beginbfchar\n<C7> <00C7>\nendbfchar\nendcmap end end\n% endcmap\n");
    expect(read(doc, Uint8Array.of(0xc7, 65))).toMatchObject([{ unicode: "Ç" }, { unicode: "A" }]);
  });

  it("does not widen /Widths over a code that has a glyph but no width", () => {
    // 0xA9（WinAnsi の copyright）は字形があるが、/Widths（65〜66）の外。0xC7 まで広げると、0xA9 に MissingWidth を書くことになる
    const doc = pdf(winAnsi, program([[3, 1, { 65: 1, 66: 2, 0xa9: 2 }]]));
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([65, 66]));
    // 0xA9 を挟まない、いちばん大きいコード
    expect([...r.codes]).toEqual([["Ç", Uint8Array.of(0xa8)]]);
    apply(doc, r.changes);
    expect(((doc.resolve(ref) as PdfDict).get("Encoding") as PdfDict).get("Differences")).toEqual([0xa8, new PdfName("Ccedilla")]);
    expect(read(doc, Uint8Array.of(0xa9))).toMatchObject([{ presence: "present", declared: false }]);
  });

  it("refuses when every code is taken", () => {
    const doc = pdf(winAnsi, program([[3, 1, { 65: 1, 66: 2 }]]));
    const all = new Set([...Array(256).keys()]);
    expect(() => extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], all)).toThrow(EditError);
  });
});

describe("extending a TrueType CID font", () => {
  const type0 = (toUnicode = "") => `<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Test /Encoding /Identity-H /DescendantFonts [20 0 R] ${toUnicode} >>`;
  const cidFont = (extra = "") => `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Test /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 11 0 R /DW 1000 /W [1 [667 667]] ${extra} >>`;

  it("gives the new glyph the CID of its glyph number, with its width, Unicode and CIDSet bit", () => {
    const toUnicode = enc("begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <0041> <0002> <0042> endbfchar endcmap");
    const doc = pdf(type0("/ToUnicode 13 0 R"), program([]), "/Flags 32 /CIDSet 14 0 R", { 20: cidFont(), 13: ["", toUnicode], 14: ["", Uint8Array.of(0b0110_0000)] });
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([1, 2]));
    expect([...r.codes]).toEqual([["Ç", Uint8Array.of(0, 3)]]);
    expect(r.changes.map((c) => `${c.ref.num}`)).toEqual(["10", "20"]);
    apply(doc, r.changes);
    expect(read(doc, Uint8Array.of(0, 3, 0, 1, 0, 2))).toEqual([
      { unicode: "Ç", width: 611, presence: "present", declared: true },
      { unicode: "A", width: 667, presence: "present", declared: true },
      { unicode: "B", width: 667, presence: "present", declared: true },
    ]);
    const cid = doc.resolve(new PdfRef(20, 0)) as PdfDict;
    expect(cid.get("W")).toEqual([1, [667, 667], 3, [611]]);
    const descriptor = doc.resolve(cid.get("FontDescriptor")) as PdfDict;
    expect([...doc.decodeStream(doc.resolve(descriptor.get("CIDSet")) as PdfStream)]).toEqual([0b0111_0000]);
  });

  it("extends a /CIDToGIDMap, taking a CID after its end", () => {
    // CID 1, 2 → グリフ 1, 2
    const map = Uint8Array.of(0, 0, 0, 1, 0, 2);
    const doc = pdf(type0(), program([]), "/Flags 32", { 20: cidFont("/CIDToGIDMap 15 0 R"), 15: ["", map] });
    const r = extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([1, 2]));
    expect([...r.codes]).toEqual([["Ç", Uint8Array.of(0, 3)]]);
    apply(doc, r.changes);
    const cid = doc.resolve(new PdfRef(20, 0)) as PdfDict;
    expect([...doc.decodeStream(doc.resolve(cid.get("CIDToGIDMap")) as PdfStream)]).toEqual([0, 0, 0, 1, 0, 2, 0, 3]);
    // ToUnicode がなくても、プログラムの (3,1) から字が分かる
    expect(read(doc, Uint8Array.of(0, 3))).toEqual([{ unicode: "Ç", width: 611, presence: "present", declared: true }]);
  });

  it("refuses an encoding other than Identity", () => {
    const doc = pdf(type0().replace("/Identity-H", "/UniJIS-UCS2-H"), program([]), "/Flags 32", { 20: cidFont() });
    expect(() => extendFont(doc, ref, [{ text: "Ç", glyph: { format: "TrueType", sfnt: source, gid: 1 } }], new Set([1]))).toThrow(/Identity/);
  });
});
