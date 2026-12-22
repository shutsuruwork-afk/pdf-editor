// 文書に書けていない隙間（空白の字のない書体で、行の終わりに打った空白）は、取り消し・やり直しで、その時のとおりに戻る
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText } from "../src/index";
import { PdfBuilder, enc } from "./helpers/build";

/** 字は A〜z だけ（どれも幅 500）で、空白の字のない書体の、1行のページ */
function open(): DocumentEditor {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F3 5 0 R >> >> >>");
  b.stream(4, "", enc("BT /F3 10 Tf 100 700 Td [(Some)-300(words)] TJ ET"));
  b.obj(5, `<< /Type /Font /Subtype /Type1 /BaseFont /Words /FirstChar 65 /LastChar 122 /Widths [${Array(58).fill(500).join(" ")}] >>`);
  b.xrefTable("<< /Size 6 /Root 1 0 R >>");
  return new DocumentEditor(PdfDocument.load(b.bytes()));
}
const text = (e: DocumentEditor) => lineText(e.page(0).lines[0]!);
/** 行の終わりに、1字を打つ */
function type(e: DocumentEditor, ch: string): void {
  const at = { line: 0, index: e.page(0).lines[0]!.elements.length };
  e.page(0).edit(at, at, ch);
}

describe("a space that is not in the document yet", () => {
  it("comes back when the letter after it is undone", () => {
    const e = open();
    for (const ch of "x y") type(e, ch);
    expect(text(e)).toBe("Some wordsx y");
    e.undo();
    expect(text(e)).toBe("Some wordsx ");
    type(e, "z");
    expect(text(e)).toBe("Some wordsx z");
  });

  it("goes with the letters before it, and comes back with them", () => {
    const e = open();
    for (const ch of "x y") type(e, ch);
    e.undo();
    e.undo();
    expect(text(e)).toBe("Some words");
    e.redo();
    expect(text(e)).toBe("Some wordsx ");
    e.redo();
    expect(text(e)).toBe("Some wordsx y");
    e.undo();
    expect(text(e)).toBe("Some wordsx ");
  });

  it("does not come back when it was deleted before the undo", () => {
    const e = open();
    for (const ch of "x ") type(e, ch);
    e.page(0).erase({ line: 0, index: e.page(0).lines[0]!.elements.length }, -1);
    expect(text(e)).toBe("Some wordsx");
    e.undo();
    e.redo();
    expect(text(e)).toBe("Some wordsx");
  });

  it("stays when two edits are joined into one", () => {
    const e = open();
    for (const ch of "x yz") type(e, ch);
    expect(e.joinLast()).toBe(true);
    e.undo();
    expect(text(e)).toBe("Some wordsx ");
  });
});
