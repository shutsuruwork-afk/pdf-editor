// 署名・時刻印があるかの決め方（src/signature.ts）。書き足し・個人情報の消去・通常の編集が同じ規則を使う。
import { describe, expect, it } from "vitest";
import { PdfDocument, docMdpLevel, isSigned } from "../src";
import { PdfBuilder } from "./helpers/build";

function doc(catalogExtra: string, objects: Record<number, string> = {}): PdfDocument {
  const b = new PdfBuilder();
  b.obj(1, `<< /Type /Catalog /Pages 2 0 R ${catalogExtra} >>`);
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>");
  for (const [n, o] of Object.entries(objects)) b.obj(Number(n), o);
  b.xrefTable("<< /Size 20 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

describe("isSigned", () => {
  it("is false for a document with only an empty signature field", () => {
    expect(isSigned(doc("/AcroForm << /Fields [10 0 R] /SigFlags 3 >>", { 10: "<< /FT /Sig /T (s) >>" }))).toBe(false);
    expect(isSigned(doc(""))).toBe(false);
  });
  it("finds a signed field, also when /FT is inherited from its parent", () => {
    expect(isSigned(doc("/AcroForm << /Fields [10 0 R] >>", { 10: "<< /FT /Sig /T (s) /V 11 0 R >>", 11: "<< /Filter /Adobe.PPKLite >>" }))).toBe(true);
    expect(isSigned(doc("/AcroForm << /Fields [10 0 R] >>", { 10: "<< /FT /Sig /T (p) /Kids [12 0 R] >>", 12: "<< /Parent 10 0 R /V (x) >>" }))).toBe(true);
  });
  it("finds a signature dictionary without /Type by its /ByteRange, a time stamp and /Perms", () => {
    expect(isSigned(doc("/X 10 0 R", { 10: "<< /ByteRange [0 1 2 3] >>" }))).toBe(true);
    expect(isSigned(doc("/X 10 0 R", { 10: "<< /Type /DocTimeStamp >>" }))).toBe(true);
    expect(isSigned(doc("/Perms << /DocMDP 10 0 R >>", { 10: "<< /Filter /Adobe.PPKLite >>" }))).toBe(true);
  });
  it("does not take another kind of field's value for a signature", () => {
    expect(isSigned(doc("/AcroForm << /Fields [10 0 R] >>", { 10: "<< /FT /Tx /T (t) /V (hello) >>" }))).toBe(false);
  });
});

describe("docMdpLevel", () => {
  const certified = (params: string) => doc("/Perms << /DocMDP 10 0 R >>", {
    10: "<< /Type /Sig /Filter /Adobe.PPKLite /Reference [11 0 R] >>",
    11: `<< /Type /SigRef /TransformMethod /DocMDP ${params} >>`,
  });
  it("reads the level the certifying signature allows", () => {
    expect(docMdpLevel(certified("/TransformParams << /P 1 >>"))).toBe(1);
    expect(docMdpLevel(certified("/TransformParams << /P 3 >>"))).toBe(3);
    expect(docMdpLevel(certified("/TransformParams << /P 2 >>"))).toBe(2);
  });
  it("takes 2 when /P is left out, and null without a certifying signature", () => {
    expect(docMdpLevel(certified("/TransformParams << >>"))).toBe(2);
    expect(docMdpLevel(certified(""))).toBe(2);
    expect(docMdpLevel(doc(""))).toBe(null);
    expect(docMdpLevel(doc("/AcroForm << /Fields [10 0 R] >>", { 10: "<< /FT /Sig /T (s) /V 11 0 R >>", 11: "<< /Filter /Adobe.PPKLite >>" }))).toBe(null);
  });
});
