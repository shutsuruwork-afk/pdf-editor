import { readFileSync } from "node:fs";
import { test, expect } from "vitest";
import { latin1, PdfDocument, prepareTextSave, rewriteAfterRemoval, textEditRestriction } from "../src";
import { enc, PdfBuilder } from "./helpers/build";

const erased = [{ text: "Orchid", page: 0 }];
const fixture = (name: string) => readFileSync(new URL("./fixtures/" + name + ".pdf", import.meta.url));

function make(label = "Orchid", extra = "", visible = "", image = false, count = 1) {
  const pdf = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + extra + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count " + count + " >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 5 0 R /Resources << /Font << /F 6 0 R >> " +
      (image ? "/XObject << /Im 7 0 R >>" : "") + " >> >>")
    .obj(4, "<< /Title (" + label + ") /Author (Keep) >>")
    .stream(5, "", enc("BT /F 11 Tf 10 130 Td (" + (visible || "Public") + ") Tj ET" + (image ? " q 10 0 0 10 20 20 cm /Im Do Q" : "")))
    .obj(6, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  if (image) pdf.stream(7, "/Type /XObject /Subtype /Image /BitsPerComponent 8 /ColorSpace /DeviceGray /Width 1 /Height 1", new Uint8Array([60]));
  pdf.xrefTable("<< /Size " + (image ? 8 : 7) + " /Root 1 0 R /Info 4 0 R >>");
  return PdfDocument.load(pdf.bytes());
}

test("元の API と同じ書き直し。再検査で一致しない物は通常保存に流れない", () => {
  const randomBytes = (n: number) => new Uint8Array(n);
  const doc = make();
  const prior = rewriteAfterRemoval(doc, erased, { randomBytes });
  const plan = prepareTextSave(doc, erased, { randomBytes });
  if (prior.status !== "text-checked" || plan.status !== "ready") throw new Error();
  expect(plan.bytes).toEqual(prior.bytes);
  expect(plan.audit).toEqual(prior.audit);
  expect(plan.removed).toEqual(prior.removed);
  expect(latin1(plan.bytes)).not.toContain("Orchid");
  expect(latin1(doc.rewrite())).toContain("Orchid");

  const partial = prepareTextSave(make("Title with Orchid"), erased);
  expect(partial.status).toBe("blocked");
  expect(partial).not.toHaveProperty("bytes");
  expect(partial).not.toHaveProperty("acceptNotices");
  expect(partial.audit?.unverified).toContainEqual({ area: "info", object: 4, reason: "partial", target: 0 });
});

test("画像も見える同文も黙って渡さない。確認しても非表示の複製は消したものだけ", () => {
  for (const visible of [true, false]) {
    const doc = make("Orchid", "", visible ? "Orchid" : "Public", !visible);
    const plan = prepareTextSave(doc, erased);
    expect(plan.status).toBe("confirm");
    if (plan.status !== "confirm") throw new Error();
    expect(plan).not.toHaveProperty("bytes");
    expect(plan.audit.visible.length > 0).toBe(visible);
    expect(plan.audit.unverified.length > 0).toBe(!visible);
    const bytes = latin1(plan.acceptNotices());
    expect(bytes).not.toContain("/Title");
    expect(bytes).toContain("(Keep)");
    expect(bytes.includes("(Orchid) Tj")).toBe(visible);
    expect(bytes.includes("/Subtype /Image")).toBe(!visible);
    expect(rewriteAfterRemoval(doc, erased)).not.toHaveProperty("reviewCopy");
  }
});

test("本文の削除の有無を問わず既存署名・変更禁止は保存しない。署名のない空欄や所有者とは区別", () => {
  for (const extra of ["/Perms << /DocMDP << >> >>", "/AcroForm << /Fields [<< /FT /Sig /V << >> >>] >>",
    "/Other << /ByteRange [0 10 20 5] >>"]) {
    const doc = make("Orchid", extra);
    expect(textEditRestriction(doc)).toBe("signature");
    expect(() => prepareTextSave(doc, [])).toThrow();
    expect(() => prepareTextSave(doc, erased)).toThrow();
  }
  expect(textEditRestriction(make("", "/AcroForm << /Fields [<< /FT /Sig >>] >>"))).toBeNull();
  for (const name of ["rc4-40-no-modify", "aes-128-annotate-only", "aes-256-no-modify"]) {
    const data = fixture(name);
    const restricted = PdfDocument.load(data);
    expect(textEditRestriction(restricted)).toBe("permission");
    expect(() => prepareTextSave(restricted, [])).toThrow();
    const owner = PdfDocument.load(data, { password: "owner" });
    expect(textEditRestriction(owner)).toBeNull();
    const plan = prepareTextSave(owner, [], { password: "owner" });
    if (plan.status !== "ready") throw new Error();
    expect(PdfDocument.load(plan.bytes).mayModify).toBe(false);
  }
});

test("数の合わないページ木を、文字を足しただけのときも通常の保存に通さない", () => {
  const doc = make("Orchid", "", "", false, 2);
  expect(textEditRestriction(doc)).toBe("unreadable");
  expect(() => prepareTextSave(doc, [])).toThrow();
  expect(() => prepareTextSave(doc, erased)).toThrow();
});
