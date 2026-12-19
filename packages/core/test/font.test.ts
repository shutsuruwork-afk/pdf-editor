// フォントの読み込み（§9.5〜§9.10）：文字コードの区切り、字幅、Unicode。
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { FontLoader, PdfDocument, PdfRef, canonicalStandard14, glyphUnicode, parseCMap, type PdfFont } from "../src";
import { PdfBuilder, enc } from "./helpers/build";

/** 1: カタログ、2: ページ木、ほかは objects（文字列はそのまま、Uint8Array は Flate のストリーム）。 */
function docWith(objects: Record<number, string | [dict: string, data: string]>): PdfDocument {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [] /Count 0 >>");
  for (const [n, o] of Object.entries(objects)) {
    if (typeof o === "string") b.obj(Number(n), o);
    else b.stream(Number(n), `${o[0]} /Filter /FlateDecode`, deflateSync(enc(o[1])));
  }
  b.xrefTable(`<< /Size ${Math.max(...Object.keys(objects).map(Number)) + 1} /Root 1 0 R >>`);
  return PdfDocument.load(b.bytes());
}

const font = (objects: Record<number, string | [string, string]>, num = 10): PdfFont => new FontLoader(docWith(objects)).load(new PdfRef(num, 0));
const text = (f: PdfFont, s: string | Uint8Array) => f.decode(typeof s === "string" ? enc(s) : s).map((g) => g.unicode).join("");
const widths = (f: PdfFont, s: string | Uint8Array) => f.decode(typeof s === "string" ? enc(s) : s).map((g) => g.width);
const hex = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => Number.parseInt(x, 16));

describe("large CID width tables", () => {
  const ranges = Array.from({ length: 70 }, (_, i) => [i * 731 + 11, i * 731 + 95, i * 17] as const);
  const singles = [11, 12, 771, 0xffff];
  const codes = new Uint8Array(0x20000);
  for (let cid = 0; cid < 0x10000; cid++) {
    codes[cid * 2] = cid >>> 8;
    codes[cid * 2 + 1] = cid & 0xff;
  }
  it.each([
    ["ordered disjoint ranges", ranges],
    ["unsorted, reversed and overlapping ranges", [...ranges, [800, 780, 123], [11, 15, 89], [10, 11, 51]]],
  ] as const)("preserves advance and declared-width semantics for every CID: %s", (_description, input) => {
    const f = font({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /Identity-H /DescendantFonts [11 0 R] >>",
      11: `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Test /DW 987 /W [${input.flat().join(" ")} ${singles.map((x) => `${x} [${x % 16}]`).join(" ")}] >>`,
    });
    const glyphs = f.decode(codes);
    expect(glyphs.length).toBe(0x10000);
    expect(f.widthDeclared({ ...glyphs[11]!, cid: Number.NaN })).toBe(false);
    for (let cid = 0; cid < glyphs.length; cid++) {
      const direct = singles.includes(cid);
      let declared: number | undefined;
      for (const [lo, hi, width] of input) if (lo <= cid && cid <= hi) declared = width;
      const g = glyphs[cid]!;
      if (g.width !== (direct ? cid % 16 : (declared ?? 987)) || f.widthDeclared(g) !== (direct || declared !== undefined)) {
        throw new Error(`CID ${cid}: width or whether it was declared changed`);
      }
    }
  });
});

const cmap = (body: string) => `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CMapName /Test def /CMapType 2 def
${body}
endcmap CMapName currentdict /CMap defineresource pop end end`;

describe("glyph names", () => {
  it("follow the Adobe Glyph List specification", () => {
    expect(glyphUnicode("A")).toBe("A");
    expect(glyphUnicode("Euro")).toBe("€");
    expect(glyphUnicode("Lcommaaccent_uni20AC0308_u1040C.alternate")).toBe("Ļ€̈\u{1040C}");
    expect(glyphUnicode("f_f_i")).toBe("ffi");
    expect(glyphUnicode("a.sc")).toBe("a");
    expect(glyphUnicode("dalethatafpatah")).toBe("דֲ");
    expect(glyphUnicode("uni20AC")).toBe("€");
    expect(glyphUnicode("uni20ac")).toBe(""); // 16進は大文字だけ
    expect(glyphUnicode("uniD800")).toBe(""); // サロゲート
    expect(glyphUnicode("uni004")).toBe("");
    expect(glyphUnicode("u1F600")).toBe("😀");
    expect(glyphUnicode("u110000")).toBe("");
    expect(glyphUnicode(".notdef")).toBe("");
    expect(glyphUnicode("g12")).toBe("");
    expect(glyphUnicode("a1")).toBe("");
    expect(glyphUnicode("a1", true)).toBe("✁");
    expect(glyphUnicode("space", true)).toBe(" ");
    expect(glyphUnicode("constructor")).toBe("");
  });
});

describe("standard 14 font names", () => {
  it("normalize subset prefixes, aliases and style suffixes", () => {
    expect(canonicalStandard14("Helvetica")).toBe("Helvetica");
    expect(canonicalStandard14("ABCDEF+Helvetica-Bold")).toBe("Helvetica-Bold");
    expect(canonicalStandard14("Arial,Bold")).toBe("Helvetica-Bold");
    expect(canonicalStandard14("ArialMT")).toBe("Helvetica");
    expect(canonicalStandard14("Arial-BoldItalicMT")).toBe("Helvetica-BoldOblique");
    expect(canonicalStandard14("TimesNewRomanPS-BoldItalicMT")).toBe("Times-BoldItalic");
    expect(canonicalStandard14("TimesNewRoman")).toBe("Times-Roman");
    expect(canonicalStandard14("Times,Italic")).toBe("Times-Italic");
    expect(canonicalStandard14("CourierNewPSMT")).toBe("Courier");
    expect(canonicalStandard14("Courier-Oblique")).toBe("Courier-Oblique");
    expect(canonicalStandard14("Symbol")).toBe("Symbol");
    expect(canonicalStandard14("Symbol,Bold")).toBeNull();
    expect(canonicalStandard14("Arial,Black")).toBeNull();
    expect(canonicalStandard14("Verdana")).toBeNull();
    expect(canonicalStandard14("constructor")).toBeNull();
    expect(canonicalStandard14("toString")).toBeNull();
  });
});

describe("simple fonts", () => {
  it("use the standard 14 widths and encoding when the font gives none", () => {
    const f = font({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" });
    expect(f.kind).toBe("Type1");
    expect(f.standard14).toBe("Helvetica");
    expect(text(f, "AV x")).toBe("AV x");
    expect(widths(f, "AV x")).toEqual([667, 667, 278, 500]);
    expect(f.decode(enc(" a")).map((g) => g.space)).toEqual([true, false]);
    // StandardEncoding：0x27 は quoteright、0x60 は quoteleft、0xA4 は fraction
    expect(text(f, "\x27\x60\xa4")).toBe("’‘⁄");
    expect(f.problems).toEqual([]);
  });

  it("read WinAnsiEncoding with the Annex D notes", () => {
    const f = font({ 10: "<< /Type /Font /Subtype /TrueType /BaseFont /Arial /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 34 /Widths [250 300 400] /FontDescriptor 11 0 R >>", 11: "<< /Type /FontDescriptor /Flags 32 /MissingWidth 77 >>" });
    expect(text(f, "\x80\xa0\xad\x7f\x81\xe9")).toBe("€ -••é");
    expect(widths(f, ' !"#')).toEqual([250, 300, 400, 77]);
    expect(f.standard14).toBeNull(); // /Widths があれば表は使わない
  });

  it("apply /Differences over the base encoding", () => {
    const f = font({
      10: "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding << /BaseEncoding /MacRomanEncoding /Differences [65 /B /uni00410301 /f_i 128 /a.sc /u1F600 /g12 300 /x] >> >>",
    });
    expect(text(f, "ABC\x80\x81\x82D\xca")).toBe("BÁfia😀D ");
    // 標準14書体の字幅はグリフ名で引く（A の位置の B は B の幅 667、A は 722。表にないグリフ名は 0）
    expect(widths(f, "AB")).toEqual([667, 0]);
    expect(widths(f, "\xcb")).toEqual([722]); // MacRoman の Agrave
    expect(widths(f, "\x82")).toEqual([0]); // 表にないグリフ名
  });

  it("use the built-in encodings of Symbol and ZapfDingbats", () => {
    const symbol = font({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>" });
    expect(text(symbol, "abp\xa5")).toBe("αβπ∞");
    expect(widths(symbol, "a")).toEqual([631]);
    const dingbats = font({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /ZapfDingbats >>" });
    expect(text(dingbats, "!\x80 ")).toBe("✁❨ ");
    // 埋め込まれたプログラムが読めなくても、組み込みのエンコーディングはふつう標準のものと同じ：そう見なし、そう言う
    const embedded = font({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Symbol /FontDescriptor 11 0 R >>", 11: "<< /Flags 4 /FontFile 12 0 R >>", 12: ["", "%!"] });
    expect(text(embedded, "ab")).toBe("αβ");
    expect(embedded.problems).toEqual(["no eexec section", "no /Encoding", "built-in encoding of the embedded font not read; that of Symbol assumed"]);
  });

  it("prefer /ToUnicode, and fall back to the encoding for codes it does not map", () => {
    const tu = cmap(`1 begincodespacerange <00> <FF> endcodespacerange
2 beginbfchar <41> <0058> <42> <D83DDE00> endbfchar
2 beginbfrange <61> <63> <0410> <70> <72> [<0066> <00660069> <>] endbfrange`);
    const f = font({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 11 0 R >>", 11: ["", tu] });
    expect(text(f, "ABCabcpqrs")).toBe("X😀CАБВffis");
    expect(f.decode(enc("r"))[0]!.unicode).toBe("");
    // 非文字・置換文字への対応は「分からない」の意味：エンコーディングに戻る
    const unknown = cmap(`1 begincodespacerange <00> <FF> endcodespacerange
3 beginbfchar <41> <FFFF> <42> <FFFD> <43> <0043FFFF> endbfchar`);
    const g = font({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 11 0 R >>", 11: ["", unknown] });
    expect(text(g, "ABC")).toBe("ABC\uffff");
  });

  it("scale Type 3 widths by the font matrix", () => {
    const f = font({
      10: "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 100 100] /FontMatrix [0.01 0 0 0.01 0 0] /CharProcs << >> /Encoding << /Differences [65 /filledbox /circle] >> /FirstChar 65 /LastChar 66 /Widths [100 80] /Resources << >> >>",
    });
    expect(f.kind).toBe("Type3");
    expect(f.fontMatrix).toEqual([0.01, 0, 0, 0.01, 0, 0]);
    expect(widths(f, "ABC")).toEqual([100, 80, 0]);
    expect(text(f, "AB")).toBe("■○");
  });

  it("say what they could not read, instead of failing", () => {
    const f = font({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Unknown /Encoding /Foo /Widths [500] /FontDescriptor 11 0 R /ToUnicode 12 0 R >>", 11: "<< /Flags 4 /FontFile 13 0 R >>", 12: "<< /Length 3 /Filter /Bogus >>\nstream\nabc\nendstream", 13: "<< >>" });
    expect(f.embedded).toBe(true);
    expect(f.problems.join("\n")).toMatch(/unknown encoding Foo/);
    expect(f.problems.join("\n")).toMatch(/symbolic font not read/);
    expect(f.problems.join("\n")).toMatch(/Widths without \/FirstChar/);
    expect(f.problems.join("\n")).toMatch(/ToUnicode cannot be decoded/);
    expect(widths(f, "\x00\x01")).toEqual([500, 0]);
    expect(text(f, "A")).toBe("");
    const broken = new FontLoader(docWith({ 10: "42" })).load(new PdfRef(10, 0));
    expect(broken.problems).toEqual(["the font is not a dictionary"]);
    expect(broken.decode(enc("ab")).map((g) => g.code)).toEqual([0x61, 0x62]);
  });

  it("are loaded once per reference", () => {
    const loader = new FontLoader(docWith({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>" }));
    expect(loader.load(new PdfRef(10, 0))).toBe(loader.load(new PdfRef(10, 0)));
  });
});

describe("composite fonts", () => {
  it("read Identity-H codes as CIDs, with /W widths", () => {
    const tu = cmap(`1 begincodespacerange <0000> <FFFF> endcodespacerange
1 beginbfrange <0001> <0003> <3042> endbfrange`);
    const f = font({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Gothic /Encoding /Identity-H /DescendantFonts [11 0 R] /ToUnicode 12 0 R >>",
      11: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Gothic /DW 900 /W [1 [500 600] 10 20 300 30 [1 2 3]] /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>",
      12: ["", tu],
    });
    expect(f.kind).toBe("Type0");
    expect(f.vertical).toBe(false);
    const g = f.decode(hex("00010002000f00630020"));
    expect(g.map((x) => x.cid)).toEqual([1, 2, 15, 99, 32]);
    expect(g.map((x) => x.width)).toEqual([500, 600, 300, 900, 3]);
    expect(g.map((x) => x.unicode).join("")).toBe("あぃ");
    expect(g.map((x) => x.space)).toEqual([false, false, false, false, false]); // 2バイトの 32 には語間がかからない
    expect(widths(f, hex("001e001f00200021"))).toEqual([1, 2, 3, 900]);
    expect(f.decode(hex("0001ff"))).toHaveLength(2); // 末尾の半端な1バイトも1つのコードとして読む
  });

  it("split codes by the codespace of an embedded CMap, including codes that match none", () => {
    const enc8 = cmap(`2 begincodespacerange <00> <80> <8140> <9FFC> endcodespacerange
2 begincidrange <20> <7e> 1 <8140> <817e> 633 endcidrange
1 beginnotdefrange <00> <1f> 7 endnotdefrange`);
    const f = font({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /Mincho /Encoding 12 0 R /DescendantFonts [11 0 R] >>",
      11: "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /Mincho /W [1 1 500] >>",
      12: ["/Type /CMap", enc8],
    });
    // 20（1バイト） 8141（2バイト） A0（どの範囲の先頭にも合わない：最短の1バイト） 8130（先頭だけ合う：その範囲の2バイト） 05（notdef）
    const g = f.decode(hex("208141a0813005"));
    expect(g.map((x) => [x.code, x.length])).toEqual([[0x20, 1], [0x8141, 2], [0xa0, 1], [0x8130, 2], [0x05, 1]]);
    expect(g.map((x) => x.cid)).toEqual([1, 634, 0, 0, 7]);
    expect(g.map((x) => x.space)).toEqual([true, false, false, false, false]);
    expect(g[0]!.width).toBe(500);
    expect(f.problems).toContain("no /ToUnicode, and no Unicode for the CIDs"); // 文字集合が分からない
  });

  it("read vertical metrics for Identity-V", () => {
    const f = font({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /V /Encoding /Identity-V /DescendantFonts [11 0 R] >>",
      11: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /V /DW 1000 /W [5 [600]] /DW2 [900 -1100] /W2 [5 [-500 300 800] 10 12 -700 400 850] >>",
    });
    expect(f.vertical).toBe(true);
    const g = f.decode(hex("00050006000b"));
    expect(g.map((x) => x.vertical)).toEqual([
      { w1: -500, vx: 300, vy: 800 },
      { w1: -1100, vx: 500, vy: 900 },
      { w1: -700, vx: 400, vy: 850 },
    ]);
  });

  it("inherit from a CMap named by /UseCMap", () => {
    const parent = cmap(`1 begincodespacerange <0000> <FFFF> endcodespacerange
1 begincidrange <0000> <00ff> 100 endcidrange`);
    const child = cmap(`1 begincidchar <0041> 5 endcidchar`);
    const f = font({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding 12 0 R /DescendantFonts [11 0 R] >>",
      11: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X >>",
      12: ["/Type /CMap /UseCMap 13 0 R", child],
      13: ["/Type /CMap", parent],
    });
    expect(f.decode(hex("00410042")).map((g) => g.cid)).toEqual([5, 166]);
  });

  it("do not expand huge ranges", () => {
    const tu = cmap(`1 begincodespacerange <00000000> <FFFFFFFF> endcodespacerange
1 beginbfrange <00000000> <FFFFFFFF> <0041> endbfrange
1 begincidrange <00000000> <FFFFFFFF> 0 endcidrange`);
    const parsed = parseCMap(enc(tu));
    expect(parsed.unicode.get(5)).toBe("F");
    expect(parsed.cid(0xfffffffe)).toBe(0xfffffffe);
    const f = font({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [11 0 R] /ToUnicode 12 0 R >>",
      11: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /W [0 4294967295 250] >>",
      12: ["", tu],
    });
    expect(f.decode(hex("0002")).map((g) => [g.width, g.unicode])).toEqual([[250, "C"]]);
  });

  it("read a predefined CMap name it does not know yet as Identity, and say so", () => {
    const f = font({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /UniJIS-UCS2-V /DescendantFonts [11 0 R] >>",
      11: "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /X >>",
    });
    expect(f.vertical).toBe(true);
    expect(f.problems[0]).toMatch(/predefined CMap UniJIS-UCS2-V/);
    expect(f.decode(hex("3042")).map((g) => g.cid)).toEqual([0x3042]);
  });
});

describe("parseCMap", () => {
  it("reads names, writing mode and tolerates broken programs", () => {
    const c = parseCMap(enc("/CMapName /Foo-V def /WMode 1 def /Bar usecmap 1 begincodespacerange <00> <ff> <0000> endcodespacerange 2 beginbfchar <41> <0042> <43> endbfchar [<01> begincidrange <02> <01> 5 endcidrange"));
    expect(c.name).toBe("Foo-V");
    expect(c.vertical).toBe(true);
    expect(c.useCMap).toBe("Bar");
    expect(c.codespace).toHaveLength(1);
    expect(c.unicode.get(0x41)).toBe("B");
    expect(c.unicode.get(0x43)).toBeUndefined();
    expect(c.cids.size).toBe(0);
  });
});
