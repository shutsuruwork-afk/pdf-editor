// PDFのコピーの権限を、紙面の選択を変えずに、通常のコピー・切り取り・数式のコピーで同じに扱う。
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { PdfDocument, copyMath, linePoint, pageView } from "@pdf-editor/core";
import { SessionClient, type DocWorker } from "../src/edit/client";
import { EditSession } from "../src/edit/session";

const fixture = () => PdfDocument.load(readFileSync(new URL("../../../packages/core/test/fixtures/aes-128-user.pdf", import.meta.url)));
const word = "Hello, encrypted world";
afterEach(() => vi.restoreAllMocks());

function select(doc: PdfDocument) {
  const model = new EditSession(doc);
  const pdf = model.page(0)!;
  const l = pdf.lines[0]!;
  model.press(0, linePoint(l, l.stops[1]!, l.baseline - l.ascent / 2), 1, "paragraph");
  const initial = model.getSnapshot();
  const link: Pick<DocWorker, "send" | "onSession"> = { send: () => {}, onSession: null };
  const session = new SessionClient(link, initial);
  link.onSession?.({ type: "view", index: 0, view: { ...pageView(pdf, []), base: null, version: 1 } });
  return { model, session, initial };
}
function authorDeniedCopy(doc: PdfDocument) {
  // 実際の文書からは鍵・本文・他の権限を変えず、単体試験でコピーを許すビットだけ拒否する。
  // 暗号化の権限値自体を検査する読み直し・実ブラウザの試験はこの模擬では行わない。
  const security = doc.security!;
  const allows = security.allows.bind(security);
  vi.spyOn(security, "allows").mockImplementation((bit) => bit === 5 ? false : allows(bit));
}

it("keeps document copy blocked until the document has been opened with an authorized password", () => {
  const doc = fixture();
  expect(doc.needsPassword).toBe(true);
  expect(doc.mayCopy).toBe(false);
  expect(doc.unlock("test-incorrect")).toBe(false);
  expect(doc.mayCopy).toBe(false);
  expect(doc.unlock("secret")).toBe(true);
  expect(doc.mayCopy).toBe(true);
});

it("does not treat permission to edit or access content as permission to copy", () => {
  const doc = fixture();
  expect(doc.unlock("secret")).toBe(true);
  authorDeniedCopy(doc);
  expect(doc.mayModify).toBe(true);
  expect(doc.security!.allows(10)).toBe(true);
  const { model, session, initial } = select(doc);
  const s = initial.selection!;
  expect(s.anchor).not.toEqual(s.focus);
  expect(initial.copyRestricted).toBe(true);
  expect(session.selectedText()).toBe("");
  expect(model.selectedText()).toBe("");
  expect(copyMath(model.editor, 0, { kind: "text", anchor: s.anchor, focus: s.focus })).toEqual({ status: "unavailable", reason: "permission" });
  // コピーの拒否は選択・履歴・版を動かさず、許可された通常の内容編集も止めない。
  expect(model.getSnapshot().selection).toEqual(s);
  expect(model.getSnapshot().revision).toBe(0);
  model.insert("Allowed edit");
  expect(model.getSnapshot().revision).toBeGreaterThan(0);
});

it.each(["secret", "owner"])("keeps a legitimate user's selection and copy text (%s)", (password) => {
  const doc = fixture();
  expect(doc.unlock(password)).toBe(true);
  expect(doc.mayCopy).toBe(true);
  const { model, session, initial } = select(doc);
  expect(initial.copyRestricted).not.toBe(true);
  expect(model.selectedText()).toBe(word);
  expect(session.selectedText()).toBe(word);
});
