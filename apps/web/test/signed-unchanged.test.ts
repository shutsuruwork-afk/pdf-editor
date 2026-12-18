// 署名の生きている文書は、中身が開いたときのままなら保存で書き直さない（EditSession.unchangedSigned）。
import { expect, it } from "vitest";
import { PdfDocument, linePoint } from "@pdf-editor/core";
import { signedPdf } from "../../../packages/core/test/helpers/signed";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

const HELLO = { content: "BT /F1 12 Tf 100 700 Td (Hello World) Tj ET", resources: "<< /Font << /F1 7 0 R >> >>", objects: ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"] };

it("is unchanged until a change is made, and again once it is undone", () => {
  const s = new EditSession(PdfDocument.load(signedPdf(HELLO)));
  s.verifySignatures();
  expect(s.unchangedSigned()).toBe(true);
  const line = s.page(0)!.lines[0]!;
  s.press(0, linePoint(line, line.stops[5]!, line.baseline - line.ascent / 2) as [number, number], 2, "caret");
  s.insert("!");
  // 署名が無効になると確かめるまでは、何も変えていない
  expect(s.unchangedSigned()).toBe(true);
  s.acceptSignature();
  expect(s.unchangedSigned()).toBe(false);
  s.undo();
  expect(s.unchangedSigned()).toBe(true);
});

it("does not apply to a document without a signature", () => {
  const s = new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] >>",
  ])));
  expect(s.unchangedSigned()).toBe(false);
});
