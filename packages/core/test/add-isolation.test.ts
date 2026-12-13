import { describe, expect, it } from "vitest";
import {
  addToPage, pageContent, parseContent, PdfDict, PdfDocument, PdfName, PdfRef, PdfStream, rewriteWithAdditions,
  type AddedStroke,
} from "../src";
import { enc, PdfBuilder } from "./helpers/build";

const line: AddedStroke = { kind: "stroke", width: 2, paths: [[[40, 30], [80, 70]]] };

function sample(src: string, extra = "", root = "/Kids [3 0 R] /Count 1") {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages " + root + " /MediaBox [0 0 200 190] >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources 5 0 R " + extra + " >>")
    .stream(4, "", enc(src))
    .obj(5, "<< /XObject << /A 6 0 R /Original 7 0 R >> >>")
    .stream(6, "/Type /XObject /Subtype /Form /BBox [0 0 90 90] /Resources 5 0 R", enc("/A Do"))
    .stream(7, "/Type /XObject /Subtype /Form /BBox [0 0 90 90] /Resources 5 0 R", enc("0 0 1 1 re f"));
  b.xrefTable("<< /Size 8 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

describe("separate an addition from a damaged page", () => {
  it.each(["/A Do", "q BT undefined 10 Tf ET Q", "BT /F1 24 Tf ETBT /F1 1e2 Tf ET"])(
    "isolates %s without modifying the original instructions", src => {
      const r = rewriteWithAdditions(sample(src), [{ page: 0, items: [line] }]);
      if (!r.ok) throw Error(r.message);
      const doc = PdfDocument.load(r.bytes);
      const p = doc.getPages()[0]!.dict;
      const ops = parseContent(pageContent(doc, p).data);
      expect(ops.map(o => o.operator)).toEqual(["Do", "Do"]);
      expect(ops[0]!.operands).toEqual([new PdfName("Original_")]);
      expect(ops[1]!.operands).toEqual([new PdfName("Add1")]);
      const resources = doc.resolve(p.get("Resources")) as PdfDict;
      const objects = doc.resolve(resources.get("XObject")) as PdfDict;
      const under = doc.resolve(objects.get("Original_")) as PdfStream;
      expect(doc.decodeStream(under)).toEqual(enc(src));
      expect(objects.get("Original")).toEqual(new PdfRef(7, 0));
      const original = doc.resolve(under.dict.get("Resources")) as PdfDict;
      expect([...((doc.resolve(original.get("XObject")) as PdfDict).map.keys())]).toEqual(["A", "Original"]);
    },
  );

  it("does not mistake a shared dictionary for a call, or add extra saves to a balanced stream", () => {
    const d = sample("q /Original Do Q");
    expect(addToPage(d, 0, [line]).ok).toBe(true);
    const page = d.getPages()[0]!.dict;
    expect((page.get("Contents") as PdfRef[])[0]).toEqual(new PdfRef(4, 0));
    expect(parseContent(pageContent(d, page).data).map(o => o.operator)).toEqual(["q", "Do", "Q", "n", "Do"]);
  });

  it("keeps a tagged page untouched if isolating it would break MCID ownership", () => {
    const d = sample("BT undefined 10 Tf ET", "/StructParents 0");
    const mark = d.changeMark();
    expect(addToPage(d, 0, [line])).toMatchObject({ ok: false, reason: "content" });
    expect(d.changeMark()).toEqual(mark);
  });

  it.each(["/Kids 3 0 R /Count 1", "/Kids [3 0 R] /Count 9000000000", "/Kids [3 0 R] /Count 4 0 R"])(
    "refuses an inconsistent page tree: %s", tree => {
      const d = sample("", "", tree);
      expect(addToPage(d, 0, [line])).toMatchObject({ ok: false, reason: "page" });
      expect(d.hasChanges).toBe(false);
    },
  );

  it("will not erase a stamp to make a new line visible, and reports overlap on each item", () => {
    const d = sample("", "/Annots [ << /Subtype /Stamp /Rect [120 80 20 10] >> << /F 2 /Rect [0 0 190 190] >> ]");
    const result = addToPage(d, 0, [line, { ...line, paths: [[[80, 30], [180, 90]]] },
      { ...line, paths: [[[150, 30], [180, 90]]] }, { kind: "note", x: 10, y: 90, contents: "確認" }]);
    if (!result.ok) throw Error(result.message);
    expect(result.areas.map(a => a.warning?.coverage)).toEqual(["full", "partial", undefined, undefined]);
    expect(result.areas[0]?.warning).toMatchObject({ reason: "annotation-overlap", message: expect.stringContaining("隠れ") });
    expect(d.getPages()[0]!.dict.get("Annots")).toHaveLength(3);
  });
});

it("refuses an annotation array that a reader would discard, before touching the page", () => {
  const d = sample("", "/Annots [" + "8 0 R ".repeat(32767) + "]");
  const mark = d.changeMark();
  expect(addToPage(d, 0, [{ kind: "note", contents: "追記", x: 23, y: 30 }]))
    .toMatchObject({ ok: false, reason: "content", message: expect.stringContaining("注釈") });
  expect(d.changeMark()).toEqual(mark);
});

it("will not allocate an unreadable object number even for a recovered input", () => {
  const bytes = enc("%PDF-1.7\n1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj\n" +
    "2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj\n" +
    "3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 200 190]>> endobj\n" +
    "2147483647 0 obj <</Root 1 0 R>> endobj\n%%EOF\n");
  const doc = PdfDocument.load(bytes);
  expect(doc.recovered).toBe(true);
  const r = rewriteWithAdditions(doc, [{ page: 0, items: [line] }]);
  expect(r).toMatchObject({ ok: false, reason: "rewrite", message: expect.stringContaining("番号") });
  expect(doc.hasChanges).toBe(false);
});
