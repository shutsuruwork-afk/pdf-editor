// 切り取りは、クリップボードに置いた字と同じ所だけを消す。答えが遅れて選択が変わっていたら、コピーだけにする。
import { expect, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText } from "@pdf-editor/core";
import { EditSession, type CutSource } from "../src/edit/session";
import { makePdf } from "./helpers/app";

function paper(second?: string): EditSession {
  const page = (contents: number) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contents} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`;
  const pages = second ? "[4 0 R 6 0 R]" : "[4 0 R]";
  const doc = PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids ${pages} /Count ${second ? 2 : 1} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    page(5),
    { dict: "", stream: "BT /F1 16 Tf 30 150 Td (Orchid Keep) Tj ET" },
    page(7),
    { dict: "", stream: `BT /F1 16 Tf 30 150 Td (${second ?? "Other"}) Tj ET` },
  ]));
  const s = new EditSession(doc);
  s.similar = false;
  s.press(0, [40, 155], 5, "word");
  return s;
}
const copied = (s: EditSession): CutSource => {
  const { revision, selection } = s.getSnapshot();
  return { revision, selection: selection!, text: s.selectedText() };
};
const lines = (s: EditSession, page = 0) => new DocumentEditor(PdfDocument.load(s.doc.rewrite())).page(page).lines.map(lineText);

it("cuts the exact copied text, once, as one undo step", () => {
  const s = paper();
  const old = copied(s);
  expect(old.text).toBe("Orchid");
  s.remove(1, "element", old);
  expect(lines(s)).toEqual([" Keep"]);
  expect(s.getSnapshot().revision).toBe(old.revision + 1);
  // 同じ切り取りが遅れてもう一度届いても、隣の字を消す二つ目の編集にはならない
  s.remove(1, "element", old);
  expect(lines(s)).toEqual([" Keep"]);
  expect(s.getSnapshot().revision).toBe(old.revision + 1);
  s.undo();
  expect(lines(s)).toEqual(["Orchid Keep"]);
  expect(s.getSnapshot().canUndo).toBe(false);
});

it("does not erase anything when the selection was replaced before the cut arrives", () => {
  const s = paper();
  const old = copied(s);
  s.insert("Orbit");
  const { revision } = s.getSnapshot();
  expect(lines(s)).toEqual(["Orbit Keep"]);
  s.remove(1, "element", old);
  expect(lines(s)).toEqual(["Orbit Keep"]);
  expect(s.getSnapshot().revision).toBe(revision);
  expect(s.getSnapshot().notice?.text).toContain("切り取りませんでした");
});

it("does not cut the same word on another page of the same revision", () => {
  const s = paper("Orchid");
  const old = copied(s);
  s.press(1, [40, 155], 5, "word");
  expect(s.selectedText()).toBe(old.text);
  s.remove(1, "element", old);
  expect(s.getSnapshot().revision).toBe(old.revision);
  expect(lines(s, 1)).toEqual(["Orchid"]);
});

it("does not cut when the copied characters are not those selected", () => {
  const s = paper();
  const old = copied(s);
  s.remove(1, "element", { ...old, text: "Other" });
  expect(s.getSnapshot().revision).toBe(old.revision);
  expect(lines(s)).toEqual(["Orchid Keep"]);
});
