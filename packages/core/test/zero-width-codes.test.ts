// 使っていない字の幅を 0 と書いた書体（埋め込まれていない Arial など）で、その字を打つ：次の字に重ねない。本当の幅が書体の名前から
// 分かれば /Widths を直して書き、分からなければ、書体にない字として断る。
import { describe, expect, it } from "vitest";
import { DocumentEditor, FillError, PdfDocument, lineText } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { contentOf, open } from "./helpers/edit";
import { empty, font as program, simple, square } from "./helpers/truetype";

/** コード 32〜126 の幅。"abe" の幅だけを書き、ほかは 0（known で足す） */
const widths = (known: Record<string, number> = { a: 556, b: 556, e: 556, " ": 278 }) =>
  Array.from({ length: 95 }, (_, i) => known[String.fromCharCode(32 + i)] ?? 0);
const font = (name: string, list: readonly number[], extra = "") =>
  `<< /Type /Font /Subtype /TrueType /BaseFont /${name} /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 /Widths [${list.join(" ")}] ${extra}>>`;
const page = (name: string, text = "(abe abe) Tj", list = widths()) =>
  open(`BT /F9 10 Tf 100 700 Td ${text} ET`, { 20: font(name, list) }, "<< /Font << /F9 20 0 R >> >>");
const type = (editor: DocumentEditor, text: string, index = 1) => editor.page(0).edit({ line: 0, index }, { line: 0, index }, text);
const starts = (editor: DocumentEditor) => editor.page(0).text.chars.map((c) => [c.text, Math.round(c.matrix[4] * 100) / 100]);

describe("letters whose width is written as 0", () => {
  it("writes the real width of the named typeface, so that the next letter is not drawn over", () => {
    const editor = page("ArialMT");
    const before = contentOf(editor);
    expect(type(editor, "w")).toMatchObject({ changed: true, supplied: ["w"] });
    // w は 722：次の b は 7.22 先
    expect(starts(editor).slice(0, 3)).toEqual([["a", 100], ["w", 105.56], ["b", 112.78]]);
    // 続けて打つ・1回の取り消しで戻る
    expect(type(editor, "w", 2)).toMatchObject({ changed: true });
    expect(editor.undo()).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(contentOf(editor)).toBe(before);
    expect(editor.canUndo).toBe(false);
  });

  it("refuses, instead of drawing letters over each other, when the real width is not known", () => {
    // 知らない書体と、名前は Arial でも幅が違う（詰めた）書体
    for (const editor of [page("Tahoma"), page("ArialMT", undefined, widths({ a: 456, b: 456, e: 456, " ": 228 }))]) {
      const before = contentOf(editor);
      expect(type(editor, "w")).toMatchObject({ changed: false, rejected: ["w"] });
      expect(contentOf(editor)).toBe(before);
    }
  });

  it("does not change a width that the document already draws with", () => {
    // w を幅 0 のまま使っている：直すと、前からの字が動く
    const editor = page("ArialMT", "(abe w) Tj");
    const before = starts(editor);
    expect(type(editor, "w")).toMatchObject({ changed: false, rejected: ["w"] });
    expect(starts(editor)).toEqual(before);
  });

  it("still types letters whose width is written", () => {
    const editor = page("Tahoma");
    expect(type(editor, "ea")).toMatchObject({ changed: true });
    expect(lineText(editor.page(0).lines[0]!)).toBe("aeabe abe");
  });

  describe("in an embedded font", () => {
    /** A・B だけの書体を埋め込み、B の幅を 0 と書いて「AAA」を描いた文書。advance は、プログラムの B の送り */
    const embedded = (advance: number) => {
      const prog = program({ glyphs: [empty, simple([square(10, 0, 600, 700)]), simple([square(20, 0, 560, 700)])], advances: [500, 667, advance], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
      const b = new PdfBuilder();
      b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
      b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
      b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> >>");
      b.stream(4, "", enc("BT /F1 10 Tf 100 700 Td (AAA) Tj ET"));
      b.obj(10, "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 0] /Encoding /WinAnsiEncoding /FontDescriptor 11 0 R >>");
      b.obj(11, "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 12 0 R >>");
      b.stream(12, `/Length1 ${prog.length}`, prog);
      b.xrefTable("<< /Size 13 /Root 1 0 R >>");
      return new DocumentEditor(PdfDocument.load(b.bytes()));
    };

    it("takes the width from the font program", () => {
      const editor = embedded(600);
      expect(type(editor, "B")).toMatchObject({ changed: true, supplied: ["B"] });
      expect(starts(editor)).toEqual([["A", 100], ["B", 106.67], ["A", 112.67], ["A", 119.34]]);
    });

    it("keeps a width of 0 that the font program also has (marks placed at Latin codes)", () => {
      const editor = embedded(0);
      const r = type(editor, "B");
      expect(r).toMatchObject({ changed: true });
      expect(r.supplied).toBeUndefined();
      expect(starts(editor)).toEqual([["A", 100], ["B", 106.67], ["A", 106.67], ["A", 113.34]]);
    });
  });

  it("fills a form field with another typeface for such a letter", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] /DA (/F9 10 Tf 0 g) /DR << /Font << /F9 20 0 R >> >> >> >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [10 0 R] >>");
    b.obj(10, "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [72 700 272 720] /P 3 0 R >>");
    b.obj(20, font("Tahoma", widths()));
    b.xrefTable("<< /Size 21 /Root 1 0 R >>");
    const editor = new DocumentEditor(PdfDocument.load(b.bytes()));
    expect(editor.fill("name", "abe").fallback?.size ?? 0).toBe(0);
    expect(() => editor.fill("name", "awe")).toThrow(FillError);
    const w = program({ glyphs: [empty, simple([square(10, 0, 600, 700)])], advances: [500, 722], cmap: [[3, 1, { 0x77: 1 }]] });
    expect(editor.addSimilarFont("other", "Other", w)).toBe(true);
    expect([...editor.fill("name", "awe", undefined, ["other"]).fallback!]).toEqual([["w", "Other"]]);
  });
});
