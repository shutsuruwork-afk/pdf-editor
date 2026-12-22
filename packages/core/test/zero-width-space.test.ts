// 空白の幅を 0 と書き、語の間を字の位置で空ける文書で、空白を打つ：間が空き、字の並びが崩れない（空白の字のない書体と同じ）
import { describe, expect, it } from "vitest";
import { type DocumentEditor, type Position } from "../src";
import { drawn, open } from "./helpers/edit";

/** 空白だけ幅 0、ほかは 500 の書体（標準14書体でない名前） */
const FONT = `<< /Type /Font /Subtype /TrueType /BaseFont /Mono /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 /Widths [0 ${"500 ".repeat(94)}] >>`;
const page = (tj: string) => open(`BT /F9 10 Tf 100 700 Td ${tj} ET`, { 20: FONT }, "<< /Font << /F9 20 0 R >> >>");
/** 1字ずつ打つ */
const type = (editor: DocumentEditor, text: string, index: number) => {
  let at: Position = { line: 0, index };
  for (const ch of text) {
    const r = editor.page(0).edit(at, at, ch);
    // 行の終わりの空白は、次の字を打つまで文書に書かれない（changed は false）
    expect(r).toMatchObject({ rejected: [] });
    expect(r.refused).toBeUndefined();
    at = r.position!;
  }
};
/** 保存して読み直した、見える字と始まり */
const letters = (editor: DocumentEditor) => drawn(editor)[0]!.filter(([t]) => t.trim() !== "").map(([t, x]) => [t, Math.round(x * 100) / 100] as const);

describe("typing a space in a font whose space is written with a width of 0", () => {
  it("opens a gap between the words, typed one by one or at once", () => {
    const one = page("[(abc) -300 (de)] TJ");
    type(one, " x y", 3);
    const all = page("[(abc) -300 (de)] TJ");
    const at = { line: 0, index: 3 };
    expect(all.page(0).edit(at, at, " x y")).toMatchObject({ changed: true });
    for (const editor of [one, all]) {
      const read = letters(editor);
      expect(read.map(([t]) => t).join("")).toBe("abcxyde");
      const x = read.map(([, v]) => v);
      // c → x と x → y の間に、行の語の間（0.3 em）。字の幅は 5
      expect(x[3]! - x[2]!).toBeCloseTo(8, 1);
      expect(x[4]! - x[3]!).toBeCloseTo(8, 1);
    }
  });

  it("opens the gap at the end of the line too, and undo brings the document back", () => {
    const editor = page("(abc) Tj");
    const before = letters(editor);
    type(editor, " d", 3);
    const read = letters(editor);
    expect(read.map(([t]) => t).join("")).toBe("abcd");
    expect(read[3]![1] - read[2]![1]).toBeGreaterThan(5 + 2);
    while (editor.undo());
    expect(letters(editor)).toEqual(before);
  });

  it("writes such a space as before where the document itself draws it", () => {
    const editor = page("(ab cd) Tj");
    const at = { line: 0, index: 1 };
    expect(editor.page(0).edit(at, at, " ")).toMatchObject({ changed: true });
    expect(drawn(editor)[0]!.map(([t]) => t).filter((t) => t === " ")).toHaveLength(2);
  });
});
