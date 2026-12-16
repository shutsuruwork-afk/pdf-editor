// 行が元の字の範囲の外へ伸びる編集：伸びた所が、ほかの字・図形に重なるか、ページの外へ出るなら、何も変えずに断る
// （pdf-editor#44：表の右寄せの数が欄の罫線を越えた。#30：1行が右へ伸びてページの端を越えた）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText } from "../src";
import { lineOf, open } from "./helpers/edit";

const table = () => new DocumentEditor(PdfDocument.load(readFileSync(new URL("./fixtures/layout/table-en.pdf", import.meta.url))));
const xs = (editor: DocumentEditor, text: string) => {
  const page = editor.page(0);
  const line = page.lines[lineOf(page, text)]!;
  return line.elements.filter((e) => e.kind === "cell").map((e) => (e.kind === "cell" ? page.text.chars[e.chars[0]!]!.matrix[4] : 0));
};

describe("a line that grows past what it covered", () => {
  it("reads a number in a ruled column as right-aligned, and grows it to the left", () => {
    const editor = table();
    const before = xs(editor, "1977");
    const page = editor.page(0);
    const i = lineOf(page, "1977");
    const at = { line: i, index: page.lines[i]!.elements.length };
    expect(page.edit(at, at, "00")).toMatchObject({ changed: true });
    const after = xs(editor, "197700");
    // 右端はそのまま（字の幅がそろった数字：最後の字の位置が同じ）
    expect(after[after.length - 1]).toBeCloseTo(before[before.length - 1]!, 3);
    expect(after[0]!).toBeLessThan(before[0]!);
  });

  it("refuses a number that would cross the rule of its column, and changes nothing", () => {
    const editor = table();
    const page = editor.page(0);
    const i = lineOf(page, "1977");
    const at = { line: i, index: page.lines[i]!.elements.length };
    const r = page.edit(at, at, "000000");
    expect(r).toMatchObject({ changed: false, refused: "room", overlap: true });
    expect(editor.page(0).lines.map(lineText)).toContain("1977");
    expect(editor.canUndo).toBe(false);
  });

  it("refuses a line that would run off the right edge of the page", () => {
    // 1行だけの、ページの端の近くまで届く行
    const editor = open("BT /F1 12 Tf 400 700 Td (Short line near the edge) Tj ET");
    const page = editor.page(0);
    const at = { line: 0, index: page.lines[0]!.elements.length };
    const r = page.edit(at, at, " and many more words than the page can hold");
    expect(r).toMatchObject({ changed: false, refused: "room" });
    expect(editor.canUndo).toBe(false);
    // 収まる分は打てる
    const ok = editor.page(0).edit(at, at, "!");
    expect(ok).toMatchObject({ changed: true });
  });
});
