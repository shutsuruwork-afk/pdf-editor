// 改行した直後の後退（Backspace）は、つなぐ編集が断られるときも、改行を取り消して元に戻す（EditSession.justBroke）
import { expect, it } from "vitest";
import { PdfDocument, lineText } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

/** 200×50 の紙に、右の端を越えて続く1行（実在の文書の bug920426 と同じ形）：改行すると、後ろは続きのページに載って見える */
const open = () => new EditSession(PdfDocument.load(makePdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 50] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  { dict: "", stream: "BT /F1 20 Tf 10 20 Td (Checkliste Service) Tj ET" },
  "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
])));
const lines = (s: EditSession) => s.page(0)!.lines.map(lineText);
const caret = (s: EditSession) => s.getSnapshot().selection?.focus;
const at = { line: 0, index: 9 };

it("takes back the line break just typed when joining the lines is refused", () => {
  const s = open();
  s.press(0, [118, 25], 5, "caret");
  expect(caret(s)).toEqual(at);
  s.insert("\n");
  expect(lines(s)).toEqual(["Checklist", "e Service"]);
  // つなぐ編集そのものは、断られる
  expect(s.page(0)!.erase(caret(s)!, -1)).toMatchObject({ changed: false });
  s.remove(-1);
  expect(lines(s)).toEqual(["Checkliste Service"]);
  expect(caret(s)).toEqual(at);
  expect(s.getSnapshot().notice).toBeNull();
  expect(s.getSnapshot().dirty).toBeFalsy();
  // 改行は、やり直せる
  s.redo();
  expect(lines(s)).toEqual(["Checklist", "e Service"]);
});

it("still refuses, and says why, once something else was typed after the break", () => {
  const s = open();
  s.press(0, [118, 25], 5, "caret");
  expect(caret(s)).toEqual(at);
  s.insert("\n");
  s.insert("x");
  s.move(-1, false);
  expect(caret(s)).toEqual({ line: 1, index: 0 });
  const before = lines(s);
  s.remove(-1);
  expect(lines(s)).toEqual(before);
  expect(s.getSnapshot().notice).not.toBeNull();
});
