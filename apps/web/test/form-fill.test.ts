// 記入欄（core の edit/form.ts）を、編集の窓口（EditSession）から埋める：人の記入と AI の直しの同じ入口・同じ取り消し、
// 提案の帳面にも載る。タブの側（tab_fields・tab_fill）は tab-bridge.gate
import { expect, it } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

/** 印刷された見出し「Name」の右に文字の欄、その下にチェック */
function open() {
  return new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R 7 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R 7 0 R] >>",
    { dict: "", stream: "BT /F1 10 Tf 20 150 Td (Name) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [60 146 200 162] /P 3 0 R >>",
    "<< /Type /Annot /Subtype /Widget /FT /Btn /T (agree) /V /Off /AS /Off /Rect [60 120 72 132] /P 3 0 R /AP << /N << /Yes 8 0 R /Off 9 0 R >> >> >>",
    { dict: "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", stream: "0 0 12 12 re f" },
    { dict: "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", stream: "" },
  ])));
}

it("lists fields with the printed caption beside them", () => {
  const s = open();
  const fields = s.fields();
  expect(fields).not.toBe("copy");
  expect((fields as Exclude<typeof fields, "copy">).map((f) => [f.name, f.kind, f.caption])).toEqual([["name", "text", "Name"], ["agree", "checkbox", null]]);
});

it("fills a field as one undo step, and the page text shows it", () => {
  const s = open();
  expect(s.fill("name", "Hanako")).toMatchObject({ status: "filled", field: { value: "Hanako" } });
  const snap = s.getSnapshot();
  expect(snap.revision).toBe(1);
  expect(snap.dirty).toBe(true);
  expect(snap.canUndo).toBe(true);
  expect(s.pageText(0)).toContain("Hanako");
  expect(s.fill("name", "Hanako")).toMatchObject({ status: "same" });
  // 似た書体で補う切り替えを切っていれば、欄の書体にない字は断る（入っていれば、同梱のゴシック体を取り寄せて書く：gate）
  s.similar = false;
  expect(s.fill("name", "山田")).toEqual({ status: "refused", reason: "font", detail: "山田" });
  s.similar = true;
  expect(s.getSnapshot().revision).toBe(1);
  s.undo();
  expect(s.getSnapshot().canUndo).toBe(false);
  expect(s.pageText(0)).not.toContain("Hanako");
  s.redo();
  expect(s.pageText(0)).toContain("Hanako");
});

it("tells the AI which part of a value the field cannot show (the value keeps it)", () => {
  const s = open();
  expect(s.fill("name", "Hanako")).toMatchObject({ status: "filled" });
  expect(s.aiEffect()).toBeNull();
  // 自動の大きさでも 4pt より小さくしない：それでも幅に入らない字は描かれない
  const long = "Hanako Yamada ".repeat(12).trim();
  expect(s.fill("name", long)).toMatchObject({ status: "filled", field: { value: long } });
  const hidden = s.aiEffect()?.hiddenText;
  expect(hidden && long.endsWith(hidden) && hidden.length > 10 && hidden.length < long.length).toBe(true);
  expect(s.pageText(0)).not.toContain(long);
});

it("has no unsaved changes once undone back to the opened content, and again after a save", () => {
  const s = open();
  s.fill("name", "Hanako");
  expect(s.getSnapshot().dirty).toBe(true);
  s.undo();
  expect(s.getSnapshot().dirty).toBe(false);
  s.redo();
  expect(s.getSnapshot().dirty).toBe(true);
  s.saved(s.getSnapshot().revision);
  expect(s.getSnapshot().dirty).toBe(false);
  s.fill("name", "Kim");
  s.undo();
  expect(s.getSnapshot().dirty).toBe(false);
  s.undo();
  expect(s.getSnapshot().dirty).toBe(true);
});

it("lists fills as proposals without touching the document, and checks them first", () => {
  const s = open();
  expect(s.propose("Agent", [{ field: "name", value: "Kim" }, { field: "agree", value: "Maybe" }])).toEqual({ refused: { index: 1, code: "option" } });
  expect(s.propose("Agent", [{ field: "name", value: "Kim" }, { field: "agree", value: true }])).toEqual({ request: 1, ids: [1, 2] });
  const snap = s.getSnapshot();
  expect(snap.revision).toBe(0);
  expect(snap.canUndo).toBe(false);
  expect(snap.proposals).toMatchObject([
    { kind: "field", field: "name", shown: "Kim", was: "", at: { page: 0, rect: [60, 146, 200, 162] } },
    { kind: "field", field: "agree", shown: "✓", was: "" },
  ]);
  expect(s.proposalEdits([1, 2])).toEqual([{ id: 1, field: "name", value: "Kim" }, { id: 2, field: "agree", value: true }]);
});
