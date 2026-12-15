// 署名・時刻印のある作成PDFは、作成機能（作成画面・MCP・CLI）では直さない。決め方は通常の編集と同じ isSigned
// （docs/decisions.md 2026-12-15）。画面は通常の編集で開き、本人が確かめてから直して別名で保存する。
import { expect, it } from "vitest";
import { AuthorSession, PdfDict, PdfDocument, PdfName, type AuthorResult } from "../src";
import { proofFace } from "./helpers/author";

function ok<T>(r: AuthorResult<T>): T {
  if (!r.ok) throw Error(JSON.stringify(r.issue));
  return r.value;
}
const fonts = { body: proofFace() };

it("refuses a signed authored PDF as signed, and points to the ordinary editor", () => {
  const pdf = ok(AuthorSession.create({ blocks: [{ kind: "paragraph", id: "lead", text: "Hello World" }] }, { fonts })).save();
  const doc = PdfDocument.load(pdf);
  const sig = doc.createObject(new PdfDict(new Map<string, never>([["Type", new PdfName("DocTimeStamp") as never], ["ByteRange", [0, 1, 2, 3] as never]])));
  const catalog = new PdfDict(new Map(doc.catalog!.map));
  catalog.map.set("Stamp", sig);
  doc.setObject(doc.trailer.get("Root") as never, catalog);
  const signed = doc.save();
  const r = AuthorSession.open(signed, { fonts });
  expect(r).toMatchObject({ ok: false, issue: { code: "signed" } });
  if (!r.ok) {
    expect(r.issue.message).toMatch(/署名のあとの文書は開けません/);
    expect(r.issue.next).toMatch(/通常の編集画面/);
  }
});
