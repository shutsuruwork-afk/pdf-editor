import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  addToPage, inherited, pageContent, parseContent, PdfDict, PdfDocument, PdfName, PdfStream,
  rewriteWithAdditions, type AddedStroke,
} from "../src";
import { PdfBuilder, enc } from "./helpers/build";

const stroke: AddedStroke = { kind: "stroke", paths: [[[20, 30], [25, 40]], [[60, 50]]], width: 4, color: [1, 0, 0] };

function sample(extra = "") {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + extra + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Rotate 90 /MediaBox [-30 -10 200 160] /Resources 5 0 R >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 6 0 R /CropBox [-10 10 125 100] >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>")
    .obj(5, "<< /XObject 7 0 R >>")
    .obj(6, "[8 0 R]")
    .obj(7, "<< /Add1 9 0 R >>")
    .stream(8, "", enc("q 2 0 0 2 10 10 cm 0 0 1 1 re W n /Add1 Do 0 0 m % tail"))
    .stream(9, "/Type /XObject /Subtype /Form /BBox [0 0 1 1]", enc("0 0 1 1 re f"));
  b.xrefTable("<< /Root 1 0 R /Size 10 >>");
  return PdfDocument.load(b.bytes());
}

function objects(doc: PdfDocument, page: number) {
  const d = doc.getPages()[page]!.dict;
  const resources = doc.resolve(inherited(doc, d, "Resources")) as PdfDict;
  return doc.resolve(resources.get("XObject")) as PdfDict;
}

describe("page additions", () => {
  it("isolates the original graphics state, shared arrays, and inherited resources", () => {
    const doc = sample();
    const original = pageContent(doc, doc.getPages()[0]!.dict).data;
    const written = rewriteWithAdditions(doc, [{ page: 0, items: [stroke] }]);
    expect(doc.hasChanges).toBe(false);
    expect([...objects(doc, 0).map.keys()]).toEqual(["Add1"]);
    if (!written.ok) throw Error(written.message);
    expect(written.areas).toEqual([{ page: 0, kind: "stroke", bounds: [18, 28, 62, 52] }]);
    const reloaded = PdfDocument.load(written.bytes);
    expect([...objects(reloaded, 1).map.keys()]).toEqual(["Add1"]);
    expect(pageContent(reloaded, reloaded.getPages()[1]!.dict).data).toEqual(original);
    const ops = parseContent(pageContent(reloaded, reloaded.getPages()[0]!.dict).data);
    expect(ops.map(o => o.operator)).toEqual(["q", "q", "cm", "re", "W", "n", "Do", "m", "n", "Q", "Q", "Do"]);
    expect(ops.at(-1)!.operands[0]).toEqual(new PdfName("Add2"));
    const mark = reloaded.resolve(objects(reloaded, 0).get("Add2")) as PdfStream;
    expect(mark.dict.get("BBox")).toEqual(written.areas[0]!.bounds);
    expect(parseContent(reloaded.decodeStream(mark)).filter(o => o.operator === "S")).toHaveLength(2);
    expect(mark.dict.get("Resources")).toEqual(new PdfDict());
  });

  it("rolls back every object and its number, without reverting previous work", () => {
    const doc = sample();
    expect(addToPage(doc, 0, [stroke]).ok).toBe(true);
    const mark = doc.changeMark();
    const outside = { ...stroke, paths: [[[0, 10]]] } as const;
    const failed = rewriteWithAdditions(doc, [{ page: 1, items: [stroke] }, { page: 0, items: [outside] }]);
    expect(failed).toMatchObject({ ok: false, reason: "bounds" });
    expect(doc.changeMark()).toEqual(mark);
    const ok = rewriteWithAdditions(doc, [{ page: 0, items: [stroke] }, { page: 0, items: [stroke] }]);
    expect(doc.changeMark()).toEqual(mark);
    if (!ok.ok) throw Error(ok.message);
    expect([...objects(PdfDocument.load(ok.bytes), 0).map.keys()]).toEqual(["Add1", "Add2", "Add3", "Add4"]);
    expect([...objects(doc, 0).map.keys()]).toEqual(["Add1", "Add2"]);
  });

  it.each([
    "/Perms << /DocMDP 99 0 R >>", "/Perms << /UR3 << >> >>",
    "/AcroForm << /Fields [ << /FT /Sig /V << /Contents (signed) >> >> ] >>",
    "/AcroForm << /Fields [ << /Parent << /FT /Sig >> /V << >> >> ] >>",
    "/AcroForm << /Fields [ << /V << /Type /DocTimeStamp >> >> ] >>",
    "/AcroForm << /Fields [ << /V << /ByteRange [0 5 100 10] /Contents (x) >> >> ] >>",
  ])("refuses a signature anywhere, not only the target page: %s", extra => {
    const doc = sample(extra);
    expect(addToPage(doc, 0, [stroke])).toMatchObject({ ok: false, reason: "signed", message: expect.stringContaining("署名") });
    expect(rewriteWithAdditions(doc, [{ page: 1, items: [stroke] }])).toMatchObject({ ok: false, reason: "signed" });
    expect(doc.hasChanges).toBe(false);
  });

  it("does not confuse an empty field or signature-like text with a signature", () => {
    const doc = sample("/AcroForm << /SigFlags 1 /Fields [ << /FT /Sig /V null /T (/Type /Sig /ByteRange) >> ] >>");
    expect(addToPage(doc, 0, [stroke]).ok).toBe(true);
  });

  it("keeps an unlocked file encrypted and leaves a locked one alone", () => {
    const doc = PdfDocument.load(new Uint8Array(readFileSync(new URL("fixtures/aes-128-user.pdf", import.meta.url))));
    expect(addToPage(doc, 0, [stroke])).toMatchObject({ ok: false, reason: "locked" });
    expect(doc.hasChanges).toBe(false);
    expect(doc.unlock("owner")).toBe(true);
    const r = rewriteWithAdditions(doc, [{ page: 0, items: [stroke] }]);
    if (!r.ok) throw Error(r.message);
    const again = PdfDocument.load(r.bytes);
    expect(again.needsPassword).toBe(true);
    expect(again.unlock("secret")).toBe(true);
    expect(again.resolve(objects(again, 0).get("Add1"))).toBeInstanceOf(PdfStream);
  });

  it("rejects invalid pages, geometry and color before saving", () => {
    const doc = sample();
    expect(addToPage(doc, 0.5, [stroke])).toMatchObject({ ok: false, reason: "page" });
    for (const item of [{ ...stroke, width: -1 }, { ...stroke, paths: [[]] },
      { ...stroke, paths: [[[NaN, 0]]] } as const, { ...stroke, color: [1, -1, 1] } as const]) {
      expect(addToPage(doc, 0, [item])).toMatchObject({ ok: false, reason: "input" });
    }
    expect(doc.hasChanges).toBe(false);
  });
});
