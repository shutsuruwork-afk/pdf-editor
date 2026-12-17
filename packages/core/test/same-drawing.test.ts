// DocumentEditor.sameDrawing：ほかのページを直しても、まだ描き直していないページの画を、今の版の画として使えるか
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { HELVETICA, lineOf } from "./helpers/edit";

function twoPages(): DocumentEditor {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 600 800] /Resources << /Font << /F1 10 0 R >> >> >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>")
    .stream(5, "", enc("BT /F1 12 Tf 72 700 Td (First page line) Tj ET"))
    .stream(6, "", enc("BT /F1 12 Tf 72 700 Td (Second page line) Tj ET"))
    .obj(10, HELVETICA);
  b.xrefTable("<< /Root 1 0 R /Size 11 >>");
  return new DocumentEditor(PdfDocument.load(b.bytes()));
}

describe("sameDrawing", () => {
  it("tells that a page another edit did not touch is drawn as before, and the edited one is not", () => {
    const e = twoPages();
    const start = e.historyPoint;
    const page = e.page(0);
    const line = lineOf(page, "First page line");
    const at = { line, index: page.lines[line]!.elements.length };
    expect(page.edit(at, at, "s").changed).toBe(true);
    expect(e.sameDrawing(1, start)).toBe(true);
    expect(e.sameDrawing(0, start)).toBe(false);
    const edited = e.historyPoint;
    e.undo();
    // 取り消すと、直したページも、直す前と同じ描き方に戻る（直した後の印とは違う）
    expect(e.sameDrawing(0, start)).toBe(true);
    expect(e.sameDrawing(0, edited)).toBe(false);
    expect(e.sameDrawing(1, edited)).toBe(true);
  });

  it("does not know a point that is not one of its own", () => {
    expect(twoPages().sameDrawing(0, {})).toBe(false);
  });
});
