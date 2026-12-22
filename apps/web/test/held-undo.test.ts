// 空白の字のない書体で打った空白は、文書に書けるまで編集器が覚える：取り消し・やり直しの後も、続けて打てる
import { expect, it } from "vitest";
import { PdfDocument, lineText } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

/** 字は A〜z だけ（幅 500）で、空白の字のない書体の1行。キャレットは行の終わり */
function open(): EditSession {
  const s = new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 10 Tf 20 150 Td [(Some)-300(words)] TJ ET" },
    `<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /FirstChar 65 /LastChar 122 /Widths [${Array(58).fill(500).join(" ")}] >>`,
  ])));
  s.press(0, [68, 152], 5, "caret");
  return s;
}
const type = (s: EditSession, text: string) => { for (const c of text) s.insert(c); };
const text = (s: EditSession) => lineText(s.page(0)!.lines[0]!);
const caret = (s: EditSession) => s.getSnapshot().selection?.focus.index;

it("keeps the caret after a space when the word after it is undone, so another word can be typed", () => {
  const s = open();
  type(s, "on an");
  expect(text(s)).toBe("Some wordson an");
  s.undo();
  expect(text(s)).toBe("Some wordson ");
  expect(caret(s)).toBe(13);
  type(s, "te");
  expect(text(s)).toBe("Some wordson te");
});

it("redoes a word with the space typed after it, and goes on after the space", () => {
  const s = open();
  type(s, "on ");
  s.undo();
  expect(text(s)).toBe("Some words");
  s.redo();
  expect(text(s)).toBe("Some wordson ");
  expect(caret(s)).toBe(13);
  type(s, "an");
  expect(text(s)).toBe("Some wordson an");
});
