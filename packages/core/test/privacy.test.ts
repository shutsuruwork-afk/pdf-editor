import { expect, test } from "vitest";
import { auditRemovedText, latin1, PdfDict, PdfDocument, PdfName, PdfRef, PdfString, rewriteAfterRemoval } from "../src";
import { PdfBuilder } from "./helpers/build";

const deleted = [{ text: "Secret-Zephyr", page: 0 }];

function simple(info: string, extras = ""): PdfDocument {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + extras + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 216 144] /Resources << >> >>")
    .obj(4, "<< /Author (Keep) " + info + " >>");
  b.xrefTable("<< /Size 5 /Root 1 0 R /Info 4 0 R >>");
  return PdfDocument.load(b.bytes());
}

test("現行の文書情報の一致を消し、別の項目と編集中の文書を変えない", () => {
  const doc = simple("/Title (Secret-Zephyr)");
  const fixed = { randomBytes: (n: number) => new Uint8Array(n) };
  const before = doc.rewrite(fixed);
  const audit = auditRemovedText(doc, deleted);
  expect(audit.hidden).toEqual([{ area: "info", target: 0, object: 4 }]);
  expect(JSON.stringify(audit)).not.toContain("Secret-Zephyr");
  const out = rewriteAfterRemoval(doc, deleted);
  expect(out.status).toBe("text-checked");
  if (out.status !== "text-checked") return;
  expect(latin1(out.bytes)).not.toContain("Secret-Zephyr");
  expect(latin1(out.bytes)).toContain("Keep");
  expect(doc.rewrite(fixed)).toEqual(before);
});

test("前の版の削除は、現行に残る文字の検出とは別", () => {
  const doc = simple("/Title (Secret-Zephyr)");
  doc.setObject(new PdfRef(4, 0), new PdfDict());
  const incremental = doc.save();
  expect(latin1(incremental)).toContain("Secret-Zephyr");
  const out = rewriteAfterRemoval(PdfDocument.load(incremental), deleted);
  expect(out.removed).toHaveLength(0);
  expect(out.status).toBe("text-checked");
  if (out.status === "text-checked") expect(latin1(out.bytes)).not.toMatch(/Secret-Zephyr|\/Prev/);
});

test("部分一致は文脈を自動で消さず、明示したときだけ検討用のコピーが取れる", () => {
  const doc = simple("/Title (Not-Secret-Zephyr-Again)");
  const result = rewriteAfterRemoval(doc, deleted);
  expect(result.status).toBe("review");
  expect(result).not.toHaveProperty("bytes");
  expect(result).not.toHaveProperty("reviewCopy");
  expect(result.audit.unverified).toContainEqual({ area: "info", target: 0, object: 4, reason: "partial" });
  const copy = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  if (copy.status !== "review") throw new Error();
  expect(latin1(copy.reviewCopy!)).toContain("Not-Secret-Zephyr-Again");
});

test("署名済みの文書は検査だけ。無効な要求も通さない", () => {
  const doc = simple("", "/AcroForm << /Fields [<< /FT /Sig /V << /Type /Sig /ByteRange [0 2 10 4] >> >>] >>");
  expect(auditRemovedText(doc, deleted).unverified).toContainEqual({ reason: "signature", area: "document" });
  expect(() => rewriteAfterRemoval(doc, deleted)).toThrow();
  expect(() => auditRemovedText(doc, [])).toThrow();
  expect(() => auditRemovedText(doc, [{ text: " ", page: 0 }])).toThrow();
  expect(() => auditRemovedText(doc, [{ text: "A", page: 1 }])).toThrow();
});

test("UTF-16BE・UTF-8 の BOM と欧文の PDFDocEncoding を読み分ける。壊れた符号列は残す", () => {
  for (const [hex, text] of [["feff79d85bc6", "秘密"], ["efbbbfe7a798e5af86", "秘密"], ["8093a0", "•ﬁ€"]] as const) {
    const out = rewriteAfterRemoval(simple("/Title <" + hex + ">"), [{ page: 0, text }]);
    expect(out.status).toBe("text-checked");
    expect(out.removed).toContainEqual({ area: "info", target: 0, object: 4 });
  }
  for (const hex of ["fffeD879C65B", "feff00", "e7a798e5af86"]) {
    const out = rewriteAfterRemoval(simple("/Title <" + hex + ">"), [{ page: 0, text: "秘密" }]);
    expect(out.status).toBe("review");
    expect(out.removed).toHaveLength(0);
  }
});

test("しおりは行き先を保ち、構造は代替文字だけ取り除き、注釈は Hidden と NoView を区別", () => {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /StructTreeRoot 6 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 216 144] /Annots [8 0 R 9 0 R] >>")
    .obj(4, "<< /Type /Outlines /First 5 0 R /Last 5 0 R /Count 1 >>")
    .obj(5, "<< /Title (Secret-Zephyr) /Parent 4 0 R /Dest [3 0 R /Fit] >>")
    .obj(6, "<< /Type /StructTreeRoot /K [7 0 R] >>")
    .obj(7, "<< /Type /StructElem /P 6 0 R /S /Span /ActualText (Secret-Zephyr) /Alt (Keep) >>")
    .obj(8, "<< /Type /Annot /Subtype /Text /Rect [1 1 10 10] /F 2 /Contents (Secret-Zephyr) /T (Author) >>")
    .obj(9, "<< /Type /Annot /Subtype /Text /Rect [1 1 10 10] /F 36 /Contents (Secret-Zephyr) >>");
  b.xrefTable("<< /Size 10 /Root 1 0 R >>");
  const out = rewriteAfterRemoval(PdfDocument.load(b.bytes()), deleted, { includeReviewCopy: true });
  expect(out.removed.map(m => m.area)).toEqual(["outline", "structure", "annotation"]);
  expect(out.audit.visible).toContainEqual({ area: "annotation", target: 0, page: 0, object: 9 });
  if (out.status !== "review") throw new Error();
  const saved = PdfDocument.load(out.reviewCopy!);
  const at = (id: number) => saved.getObject(id, 0) as PdfDict;
  expect(at(5).get("Dest")).toEqual([new PdfRef(3, 0), new PdfName("Fit")]);
  expect(at(5).get("Title")).toEqual(new PdfString(new Uint8Array(), false));
  expect(at(7).get("ActualText")).toBeUndefined();
  expect(at(7).get("Alt")).toBeDefined();
  expect(at(8).get("Contents")).toBeUndefined();
  expect(at(8).get("T")).toBeDefined();
  expect(at(9).get("Contents")).toBeDefined();
});
