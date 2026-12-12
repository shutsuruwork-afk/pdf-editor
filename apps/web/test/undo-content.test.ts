// 取り消し・やり直しで前の中身にそっくり戻ったら、編集の状態の content が、その中身が初めて表れた版になる（画面は、
// その版で描いた画をすぐ見せる）。中身が同じ版の書き直しは、ID の後ろ半分のほか同じバイト列
import { expect, it } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession, type Snapshot } from "../src/edit/session";
import { SessionClient, type DocWorker } from "../src/edit/client";
import { makePdf } from "./helpers/app";

function fixture() {
  const doc = PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 16 Tf 30 150 Td (DRAFT) Tj 0 -65 Td (UNCHANGED) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ]));
  const session = new EditSession(doc);
  session.press(0, [67, 153], 5, "caret");
  session.moveToEdge("end", false);
  return { doc, session };
}

/** ID（書くたびに後ろ半分が変わる）を除いたバイト列 */
const withoutId = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes).replace(/\/ID\s*\[[^\]]*\]/, "");

it("undo and redo return to the content of the revision they restore", () => {
  const { doc, session } = fixture();
  const at = () => session.getSnapshot();
  expect(at().content).toBe(0);
  const first = withoutId(doc.rewrite());
  session.insert("X");
  expect(at()).toMatchObject({ revision: 1, content: 1 });
  const typed = withoutId(doc.rewrite());
  session.moveToEdge("start", false);
  session.remove(1);
  expect(at()).toMatchObject({ revision: 2, content: 2 });
  const erased = withoutId(doc.rewrite());

  // 取り消す・やり直すと戻る中身の版は、戻ったあとの content と同じ
  expect(at()).toMatchObject({ undoContent: 1, redoContent: null });
  session.undo();
  expect(at()).toMatchObject({ revision: 3, content: 1, undoContent: 0, redoContent: 2 });
  expect(withoutId(doc.rewrite())).toBe(typed);
  session.undo();
  expect(at()).toMatchObject({ revision: 4, content: 0, undoContent: null, redoContent: 1 });
  expect(withoutId(doc.rewrite())).toBe(first);
  session.redo();
  expect(at()).toMatchObject({ revision: 5, content: 1 });
  session.redo();
  expect(at()).toMatchObject({ revision: 6, content: 2, undoContent: 1, redoContent: null });
  expect(withoutId(doc.rewrite())).toBe(erased);

  // 新しい編集は、新しい中身
  session.undo();
  session.insert("Y");
  expect(at().content).toBe(at().revision);
  expect(at()).toMatchObject({ undoContent: 1, redoContent: null });
  // 選択を動かしただけ（版は変わらない）なら、中身もそのまま
  const content = at().content;
  session.moveToEdge("start", false);
  expect(at().content).toBe(content);
});

const idle: Snapshot = { revision: 2, content: 2, undoContent: 1, redoContent: null, selection: null, ghost: null, notice: null, canUndo: true, canRedo: false, dirty: true, echo: null, divided: [] };

function client(first = idle) {
  const sent: { seq: number; method: string }[] = [];
  const link: Pick<DocWorker, "send" | "onSession"> = { onSession: null, send: (m) => sent.push(m as never) };
  return { session: new SessionClient(link, first), link, sent };
}

it("shows the content undo restores before the worker answers, and drops it on the answer", () => {
  const { session, link, sent } = client();
  session.undo();
  // 履歴は worker の一つ：操作は送り、画面は戻る先の中身だけを先に見せる
  expect(sent).toMatchObject([{ seq: 1, method: "undo" }]);
  expect(session.getSnapshot()).toMatchObject({ revision: 2, content: 2, foreseen: 1 });
  const answer = { ...idle, revision: 3, content: 1, undoContent: 0, redoContent: 2 };
  link.onSession!({ type: "snapshot", seq: 1, snapshot: answer, stale: [], views: [] });
  expect(session.getSnapshot()).toBe(answer);
  session.redo();
  expect(session.getSnapshot().foreseen).toBe(2);
});

it("drops the foreseen content at once when the undo is refused", () => {
  const { session, link } = client();
  session.undo();
  expect(session.getSnapshot().foreseen).toBe(1);
  link.onSession!({ type: "ack", seq: 1 });
  expect(session.getSnapshot().foreseen).toBeUndefined();
  expect(session.getSnapshot().revision).toBe(2);
});

it("does not foresee while an earlier operation is unanswered, or when the content is unknown", () => {
  const { session } = client();
  session.remove(-1);
  session.undo();
  expect(session.getSnapshot().foreseen).toBeUndefined();
  const unknown = client({ ...idle, undoContent: null });
  unknown.session.undo();
  expect(unknown.session.getSnapshot().foreseen).toBeUndefined();
});
