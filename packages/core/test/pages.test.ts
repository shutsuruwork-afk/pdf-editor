import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfError, PdfName, PdfRef, PdfStream, latin1, rotatePages } from "../src";
import { PdfBuilder, enc } from "./helpers/build";

function sample(more = "", tail?: (b: PdfBuilder) => void): PdfDocument {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + more + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 3 /MediaBox [0 0 240 360] /Resources << >> >>")
    .obj(3, "<< /Type /Pages /Parent 2 0 R /Kids [5 0 R 6 0 R] /Count 2 /Rotate 90 /CropBox [5 5 230 350] >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /Contents 7 0 R /Rotate -90 >>")
    .obj(5, "<< /Type /Page /Parent 3 0 R /Contents 8 0 R >>")
    .obj(6, "<< /Type /Page /Parent 3 0 R /Contents 9 0 R >>")
    .stream(7, "", enc("0 0 5 5 re f % last"))
    .stream(8, "", enc("1 2 3 4 re f % first"))
    .stream(9, "", enc("6 7 8 9 re f % middle"))
    .obj(10, "(unreferenced)");
  tail?.(b);
  b.xrefTable("<< /Root 1 0 R /Size " + (Math.max(...b.offsets.keys()) + 1) + " >>");
  return PdfDocument.load(b.bytes());
}

function reopened(bytes: Uint8Array): PdfDocument {
  const doc = PdfDocument.load(bytes);
  expect(doc.recovered).toBe(false);
  expect(doc.trailer.get("Prev")).toBeUndefined();
  expect(latin1(bytes)).not.toContain("unreferenced");
  return doc;
}

function ink(doc: PdfDocument): string[] {
  return doc.getPages().map(p => latin1(doc.decodeStream(doc.resolve(p.dict.get("Contents")) as PdfStream)).split("% ")[1]!);
}

describe("rotatePages", () => {
  it("adds to inherited and negative rotations without changing contents or sibling pages", () => {
    const doc = sample();
    const out = reopened(rotatePages(doc, [0, 2], -450));
    expect(out.getPages().map(p => p.dict.get("Rotate"))).toEqual([0, undefined, 180]);
    expect(ink(out)).toEqual(["first", "middle", "last"]);
    expect(doc.hasChanges).toBe(false);
    expect(doc.getPages()[0]!.dict.get("Rotate")).toBeUndefined();
  });

  it("uses the current edits and rolls back even when a later page is invalid", () => {
    const doc = sample();
    const last = doc.getPages()[2]!;
    const bad = new PdfDict(new Map(last.dict.map));
    bad.map.set("Rotate", new PdfName("Landscape"));
    doc.setObject(last.ref!, bad);
    const before = doc.changeMark();
    expect(() => rotatePages(doc, [0, 2], 90)).toThrow(PdfError);
    expect(doc.changeMark()).toEqual(before);
    expect(reopened(rotatePages(doc, [1], 90)).getPages()[2]!.dict.get("Rotate")).toEqual(new PdfName("Landscape"));
  });

  it("rejects invalid angles and invalid or repeated page indices", () => {
    for (const angle of [89, Infinity, NaN]) expect(() => rotatePages(sample(), [0], angle)).toThrow(PdfError);
    for (const list of [[0, 0], [-1], [1.5], [3]]) expect(() => rotatePages(sample(), list, 90)).toThrow(PdfError);
  });

  it("does not silently invalidate signatures or ignore assembly restrictions", () => {
    const signed = sample("/AcroForm << /Fields [11 0 R] >>", b => b.obj(11, "<< /FT /Sig /V << /ByteRange [0 1 2 3] >> >>"));
    expect(() => rotatePages(signed, [0], 90)).toThrow(/signature/);
    expect(ink(reopened(rotatePages(signed, [0], 90, { allowInvalidatingSignatures: true })))).toHaveLength(3);
    const encrypted = (file: string) => PdfDocument.load(readFileSync(new URL("fixtures/" + file, import.meta.url)));
    for (const file of ["aes-256-no-modify.pdf", "rc4-40-no-modify.pdf"]) {
      expect(() => rotatePages(encrypted(file), [0], 90)).toThrow(/not permitted/);
    }
    expect(() => rotatePages(encrypted("aes-128-user.pdf"), [0], 90)).toThrow(/password/);
    expect(reopened(rotatePages(encrypted("aes-128.pdf"), [0], 90)).isEncrypted).toBe(true);
  });
});
