// 改行・打った字を消して、文が元に戻ったとき、キャレットも元の所に戻る（DocumentEditor.settle）。ずれると、続けて打った字が
// 違う所に入る
import { describe, expect, it } from "vitest";
import { lineText, type DocumentEditor, type Position } from "../src";
import { open } from "./helpers/edit";

const PARAGRAPH = "BT /F2 10 Tf 12 TL 100 700 Td (the machine code on the) Tj T* (fly is specialized for) Tj T* (the actual types) Tj ET";
const text = (editor: DocumentEditor) => editor.page(0).lines.map(lineText);
/** 改行してから、行の頭で後退（画面の Enter と Backspace） */
const breakAndBack = (editor: DocumentEditor, at: Position) => {
  const broken = editor.page(0).edit(at, at, "\n");
  expect(broken).toMatchObject({ changed: true });
  expect(broken.position!.index).toBe(0);
  return editor.page(0).erase(broken.position!, -1);
};

describe("the caret after a change is taken back", () => {
  it("returns between the letters where a word was broken and joined again", () => {
    const editor = open(PARAGRAPH);
    const before = text(editor);
    const at = { line: 0, index: 14 }; // the machine co|de
    const back = breakAndBack(editor, at);
    expect(text(editor)).toEqual(before);
    expect(back.position).toEqual(at);
    // 続けて打った字は、改行した所に入る
    editor.page(0).edit(back.position!, back.position!, "X");
    expect(text(editor).join(" ")).toContain("machine coXde");
  });

  it("returns to either side of a space", () => {
    for (const index of [11, 12]) {
      const editor = open(PARAGRAPH); // the machine| code・the machine |code
      const before = text(editor);
      const back = breakAndBack(editor, { line: 0, index });
      expect(text(editor)).toEqual(before);
      editor.page(0).edit(back.position!, back.position!, "X");
      expect(text(editor).join(" ")).toMatch(/machine ?X ?code/);
    }
  });

  it("returns after typing and erasing in the middle of a word", () => {
    const editor = open(PARAGRAPH);
    const at = { line: 1, index: 9 };
    const typed = editor.page(0).edit(at, at, "abc");
    const from = { line: typed.position!.line, index: typed.position!.index - 3 };
    expect(editor.page(0).edit(from, typed.position!, "").position).toEqual(at);
  });
});
