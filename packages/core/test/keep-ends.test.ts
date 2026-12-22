// 範囲を文字列で置き換えるとき、頭と終わりの同じ字は、元のまま残す（line.ts の keepEnds）：行をまたいでも、書体の違う
// 字・文字の分からない字があっても
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText } from "../src/index";
import { keepEnds } from "../src/edit/line";
import { PdfBuilder, enc } from "./helpers/build";

describe("keepEnds", () => {
  /** 列 items（"/" は行の切れ目で空白、"-/" は何もない切れ目）の全体を text に */
  const keep = (items: string[], text: string) => {
    const r = keepEnds(0, items.length, text, (i) => (items[i] === "/" ? " " : items[i] === "-/" ? "" : items[i]!), (i) => items[i]!.endsWith("/"));
    return [r.from, r.to, r.text];
  };
  it("keeps a break only between characters that both stay", () => {
    expect(keep(["a", "/", "b", "c"], "a bx")).toEqual([3, 4, "x"]);
    expect(keep(["a", "-/", "b", "c"], "xbc")).toEqual([0, 2, "x"]);
    expect(keep(["a", "/", "b"], "a c")).toEqual([1, 3, " c"]);
    expect(keep(["a", "/", "b"], "c b")).toEqual([0, 2, "c "]);
    expect(keep(["a", "/", "b"], "a b")).toEqual([3, 3, ""]);
  });
  it("takes unknown characters for the same only when none of them is removed", () => {
    expect(keep(["�", "a", "b"], "�ac")).toEqual([2, 3, "c"]);
    expect(keep(["�", "�", "a"], "�a")).toEqual([0, 2, "�"]);
    expect(keep(["�", "a"], "��a")).toEqual([0, 1, "��"]);
  });
});

/** 3行の段落。太字の句が、2行目にある。書体 F3 の「*」は、文字の分からない字（ToUnicode のない、番号だけの字） */
function open(content: string): DocumentEditor {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R /F4 8 0 R >> >> >>");
  b.stream(4, "", enc(content));
  b.obj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>");
  b.obj(6, "<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>");
  b.obj(7, "<< /Type /Font /Subtype /Type1 /BaseFont /Marks /FirstChar 42 /LastChar 42 /Widths [600] /Encoding << /Differences [42 /g77] >> >>");
  b.obj(8, `<< /Type /Font /Subtype /Type1 /BaseFont /Courier /FirstChar 0 /LastChar 126 /Widths [${"600 ".repeat(127)}] /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [2 /f_i] >> >>`);
  b.xrefTable("<< /Size 9 /Root 1 0 R >>");
  return new DocumentEditor(PdfDocument.load(b.bytes()));
}
/** 行ごとの文。太字は [ ] で囲む */
const shown = (e: DocumentEditor) => e.page(0).lines.map((l) => {
  let out = "", bold = false;
  for (const x of l.elements) {
    if (x.kind !== "cell") { out += " "; continue; }
    const now = e.page(0).text.chars[x.chars[0]!]!.font.name === "Courier-Bold";
    if (now !== bold) out += now ? "[" : "]";
    bold = now;
    out += x.text;
  }
  return (out + (bold ? "]" : "")).trimEnd();
});
const PARAGRAPH = "BT 12 TL 100 700 Td /F1 10 Tf (You must pay the whole of) Tj T* (the ) Tj /F2 10 Tf (full amount) Tj /F1 10 Tf ( due by Friday) Tj T* (to our office.) Tj ET";

describe("replacing a range over a line break", () => {
  it("leaves the characters after the break that do not change as they are drawn", () => {
    const e = open(PARAGRAPH);
    expect(shown(e)).toEqual(["You must pay the whole of", "the [full amount] due by Friday", "to our office."]);
    // 「whole of / the full amount due by Friday」：変わるのは最後の語だけ
    const r = e.page(0).edit({ line: 0, index: 17 }, { line: 1, index: 29 }, "whole of the full amount due by Monday");
    expect(r).toMatchObject({ changed: true });
    expect(shown(e)).toEqual(["You must pay the whole of", "the [full amount] due by Monday", "to our office."]);
    e.undo();
    // 頭だけ：「must pay … full」
    expect(e.page(0).edit({ line: 0, index: 4 }, { line: 1, index: 8 }, "shall pay the whole of the full")).toMatchObject({ changed: true });
    expect(shown(e)).toEqual(["You shall pay the whole of", "the [full amount] due by Friday", "to our office."]);
  });

  it("leaves a phrase in another font between two changes as it is drawn", () => {
    const at = [{ line: 0, index: 17 }, { line: 1, index: 29 }] as const;
    const after = (text: string) => {
      const e = open(PARAGRAPH);
      const old = e.page(0).lines[1]!.elements[4]!;
      expect(e.page(0).edit(...at, text)).toMatchObject({ changed: true, rejected: [] });
      const out = shown(e);
      e.undo();
      expect(shown(e)).toEqual(["You must pay the whole of", "the [full amount] due by Friday", "to our office."]);
      expect(e.page(0).lines[1]!.elements[4]).toMatchObject({ start: old.start });
      return out;
    };
    expect(after("sum of the full amount due by Monday")).toEqual(["You must pay the sum of", "the [full amount] due by Monday", "to our office."]);
    // 太字の句だけを残す
    expect(after("full amount")).toEqual(["You must pay the [full amount]", "to our office."]);
    // 句そのものを変えた・2つに増えた・別の語の途中に当たる：これまでどおり、変わる所をひと続きで打ち直す
    expect(after("sum of the whole amount due by Monday").join(" ")).not.toContain("[");
    expect(after("full amount or full amount due by Monday").join(" ")).not.toContain("[");
    expect(after("sum of the full amounts due by Monday").join(" ")).not.toContain("[");
  });

  it("leaves a word with one glyph for two letters between two changes as it is drawn", () => {
    // 番号 2 の字形は「fi」の2文字（ToUnicode のない合字の名前）
    const e = open("BT 100 700 Td /F4 10 Tf (we \\002nd it here) Tj ET");
    const glyphs = () => e.page(0).text.chars.map((c) => c.glyph.code);
    expect(e.page(0).lines[0]!.elements.map((x) => (x.kind === "cell" ? x.text : " ")).join("|")).toBe("w|e| |fi|n|d| |i|t| |h|e|r|e");
    expect(e.page(0).edit({ line: 0, index: 0 }, { line: 0, index: 14 }, "he find it there")).toMatchObject({ changed: true });
    expect(lineText(e.page(0).lines[0]!)).toBe("he find it there");
    expect(glyphs()).toContain(2);
  });

  it("keeps the underline of the phrase it keeps", () => {
    // 句の下に、下線（塗った四角）：句は (124, 688) から 11 字
    const e = open(`${PARAGRAPH} 124 685 66 0.6 re f`);
    const line = () => e.page(0).text.shapes.map((s) => s.box.map((v) => Math.round(v)));
    const [before] = line();
    expect(e.page(0).edit({ line: 0, index: 17 }, { line: 1, index: 29 }, "sum of the full amount due by Monday")).toMatchObject({ changed: true });
    expect(shown(e)[1]).toBe("the [full amount] due by Monday");
    expect(line()).toEqual([before]);
  });

  it("changes nothing when the text put in is the text that is there", () => {
    const e = open(PARAGRAPH);
    expect(e.page(0).edit({ line: 0, index: 4 }, { line: 2, index: 6 }, e.page(0).textBetween({ line: 0, index: 4 }, { line: 2, index: 6 }))).toMatchObject({ changed: false, rejected: [] });
    expect(e.canUndo).toBe(false);
  });

  it("keeps a character whose text is unknown", () => {
    const e = open("BT 12 TL 100 700 Td /F3 10 Tf (*) Tj /F1 10 Tf ( one item) Tj ET");
    expect(lineText(e.page(0).lines[0]!)).toBe("� one item");
    expect(e.page(0).edit({ line: 0, index: 0 }, { line: 0, index: 10 }, "� one items")).toMatchObject({ changed: true, rejected: [] });
    expect(lineText(e.page(0).lines[0]!)).toBe("� one items");
    expect(e.page(0).text.chars[0]!.font.name).toBe("Marks");
  });
});
