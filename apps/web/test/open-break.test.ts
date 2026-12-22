// 段落の終わりで打った改行は、次の字が来るまで文書に書かない：打つのをやめて別の所を直しても、その編集に響かない
import { expect, it } from "vitest";
import { PdfDocument, lineText } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

/** 間を空けて置いた、2つの段落 */
const open = () => new EditSession(PdfDocument.load(makePdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  { dict: "", stream: "BT /F1 10 Tf 20 250 Td (First one) Tj 0 -40 Td (Second one) Tj ET" },
  "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
])));
const text = (s: EditSession) => s.pageText(0);
/** 1つめの段落の終わり・2つめの段落の頭を押す */
const end = (s: EditSession) => s.press(0, [74, 252], 5, "caret");
const second = (s: EditSession) => s.press(0, [20, 212], 5, "caret");
const shown = (s: EditSession) => s.page(0)!.lines.map((l) => lineText(l).trimEnd());

it("joins two paragraphs after a line break that was typed at the end of the first and then given up", () => {
  const s = open();
  expect(text(s)).toBe("First one\nSecond one");
  end(s);
  s.insert("\n");
  // 次の字を打たずに、後ろの段落の頭で Backspace
  second(s);
  s.remove(-1);
  expect(text(s)).toBe("First one Second one");
  expect(shown(s)).toEqual(["First one Second one"]);
  s.undo();
  expect(text(s)).toBe("First one\nSecond one");
});
