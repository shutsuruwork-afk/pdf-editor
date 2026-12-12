// 打つ字の書体の選び方（src/edit/script.ts と、段落の編集での使い方）：和文の字は和文の書体、欧文の字は欧文の書体で。
import { describe, expect, it } from "vitest";
import { scriptOf } from "../src";
import { lines, open } from "./helpers/edit";
import { empty, font, simple, square } from "./helpers/truetype";

const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
const hex = (s: string) => [...s].map((c) => c.codePointAt(0)!.toString(16).padStart(4, "0")).join("");

/** 和文の書体（Identity-H）：漢（CID 1）・字（2）・龍（3）。龍は文書で使っていない（書けるが、まだ描いていない） */
const mincho = font({ glyphs: [empty, simple([square(50, -100, 950, 850)]), simple([square(60, -100, 940, 850)]), simple([square(70, -100, 930, 850)])], advances: [1000, 1000, 1000, 1000] });
/** 欧文の書体（WinAnsi）：空白（32）と a（97） */
const century = font({ glyphs: [empty, empty, simple([square(40, 0, 420, 450)])], advances: [500, 250, 450], cmap: [[3, 0, { 0x20: 1, 0x61: 2 }]] });
const objects = {
  10: "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Mincho /Encoding /Identity-H /DescendantFonts [20 0 R] /ToUnicode 13 0 R >>",
  20: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Mincho /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 21 0 R /DW 1000 /W [1 [1000 1000 1000]] >>",
  21: "<< /Type /FontDescriptor /FontName /ABCDEF+Mincho /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 /FontFile2 22 0 R >>",
  22: ["", latin1(mincho)] as [string, string],
  13: ["", `/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 3 beginbfchar <0001> <${hex("漢")}> <0002> <${hex("字")}> <0003> <${hex("龍")}> endbfchar endcmap end`] as [string, string],
  11: "<< /Type /Font /Subtype /TrueType /BaseFont /GHIJKL+Century /FirstChar 32 /LastChar 97 /Widths [250 " + "0 ".repeat(64) + "450] /Encoding /WinAnsiEncoding /FontDescriptor 23 0 R >>",
  23: "<< /Type /FontDescriptor /FontName /GHIJKL+Century /Flags 32 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 24 0 R >>",
  24: ["", latin1(century)] as [string, string],
};
const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";

describe("the script of a character", () => {
  it("is Japanese for kanji, kana, CJK punctuation and full-width forms, and Western for the rest, spaces included", () => {
    for (const ch of ["漢", "あ", "ア", "。", "「", "Ａ", "ｱ"]) expect(scriptOf(ch)).toBe("cjk");
    for (const ch of ["a", "Z", "1", " ", ".", "é", "—"]) expect(scriptOf(ch)).toBe("other");
  });
});

describe("typing in a line of Japanese text set with a Western font for the spaces (as Word writes it)", () => {
  const fontOf = (e: ReturnType<typeof open>, ch: string) => e.page(0).text.chars.find((c) => c.text === ch)?.font.name;

  it("writes a kanji typed after the Western space with the Japanese font of the paragraph", () => {
    const e = open("BT /F1 10 Tf 100 700 Td <00010002> Tj /F2 10 Tf ( ) Tj ET", objects, resources);
    const page = e.page(0);
    const end = page.lines[0]!.elements.length;
    const r = page.edit({ line: 0, index: end }, { line: 0, index: end }, "龍");
    expect(r).toMatchObject({ changed: true, rejected: [] });
    expect(lines(e)[0]).toContain("龍");
    expect(fontOf(e, "龍")).toBe("ABCDEF+Mincho");
  });

  it("writes a Latin letter typed after Japanese text with the Western font of the paragraph", () => {
    const e = open("BT /F1 10 Tf 100 700 Td <00010002> Tj /F2 10 Tf (a ) Tj ET", objects, resources);
    const r = e.page(0).edit({ line: 0, index: 2 }, { line: 0, index: 2 }, "a");
    expect(r).toMatchObject({ changed: true, rejected: [] });
    expect(e.page(0).text.chars.filter((c) => c.text === "a").map((c) => c.font.name)).toEqual(["GHIJKL+Century", "GHIJKL+Century"]);
  });

  it("asks for the missing glyph in the font of the character's own script", () => {
    // 龍のない和文の書体でも、欧文の空白の後の漢字は、和文の書体に字形を足して書く（欧文の書体に足さない）
    const e = open("BT /F1 10 Tf 100 700 Td <00010002> Tj /F2 10 Tf ( ) Tj ET", objects, resources);
    const end = e.page(0).lines[0]!.elements.length;
    const r = e.page(0).edit({ line: 0, index: end }, { line: 0, index: end }, "鬱");
    expect(r).toMatchObject({ changed: false, rejected: ["鬱"], wantedFonts: ["Mincho"] });
  });

  it("keeps the font of the neighbouring character when the scripts are the same", () => {
    // 和文の字の後の漢字は、その字の書体のまま（ほかの和文の書体を探さない）
    const e = open("BT /F1 10 Tf 100 700 Td <00010002> Tj /F2 10 Tf ( ) Tj ET", objects, resources);
    const r = e.page(0).edit({ line: 0, index: 1 }, { line: 0, index: 1 }, "龍");
    expect(r).toMatchObject({ changed: true });
    expect(fontOf(e, "龍")).toBe("ABCDEF+Mincho");
  });
});
