// 行の頭の Backspace が、ページの外（見えない所）の行とつなぐことになるとき（pdf-editor#70）：紙面は変えず、
// 未保存の印も付けず、つなぐ先が見えない所にあることを伝える
import { expect, it } from "vitest";
import { linePoint, PdfDocument } from "@pdf-editor/core";
import { lineString } from "../src/edit/lines";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

it("keeps the visible line and says why when Backspace would join it to an unseen line", () => {
  const session = new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    { dict: "", stream: "BT /F 10 Tf 40 798 Td (15.40) Tj ET BT /F 10 Tf 40 16 Td (All rights reserved.) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>",
  ])));
  const line = session.page(0)!.lines[1]!;
  session.press(0, linePoint(line, line.stops[0]!, line.baseline - line.ascent / 2), 1, "caret");
  expect(session.getSnapshot().selection?.focus).toEqual({ line: 1, index: 0 });
  session.remove(-1);
  const after = session.getSnapshot();
  expect(session.page(0)!.lines.map(lineString)).toEqual(["15.40", "All rights reserved."]);
  expect(after).toMatchObject({ revision: 0, dirty: false, canUndo: false });
  expect(after.notice?.text).toContain("見えている文字がページの外（見えない所）へ移り、紙面から消えるため");
});
