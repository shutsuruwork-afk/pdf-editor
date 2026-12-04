import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfStream, PdfString } from "../src";

// fixtures/ は qpdf（独立した実装）で暗号化したもの。作り方は fixtures/make.mjs。
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);

/** 暗号を解いた中身が元の文書と一致することを確かめる。 */
function expectReadable(doc: PdfDocument) {
  const pages = doc.getPages();
  expect(pages).toHaveLength(1);
  const info = doc.resolve(doc.trailer.get("Info")) as PdfDict;
  expect(text((info.get("Title") as PdfString).bytes)).toBe("Fixture Title");
  const content = doc.resolve(pages[0]!.dict.get("Contents")) as PdfStream;
  expect(text(doc.decodeStream(content))).toContain("(Hello, encrypted world) Tj");
  const meta = doc.resolve(doc.catalog!.get("Metadata")) as PdfStream;
  expect(text(doc.decodeStream(meta))).toContain("pdf-editor-fixture");
}

describe("encrypted documents (empty user password)", () => {
  for (const [name, revision] of [
    ["rc4-40.pdf", 2],
    ["rc4-128.pdf", 3],
    ["aes-128.pdf", 4],
    ["aes-128-cleartext-metadata.pdf", 4],
    ["aes-256-r5.pdf", 5],
    ["aes-256.pdf", 6],
    ["aes-256-objstm.pdf", 6],
  ] as const) {
    it(`${name} (R${revision})`, () => {
      const doc = PdfDocument.load(fixture(name));
      expect(doc.recovered).toBe(false);
      expect(doc.isEncrypted).toBe(true);
      expect(doc.needsPassword).toBe(false);
      expect(doc.security?.revisionNumber).toBe(revision);
      expectReadable(doc);
    });
  }

  it("plain.pdf is not encrypted", () => {
    const doc = PdfDocument.load(fixture("plain.pdf"));
    expect(doc.isEncrypted).toBe(false);
    expectReadable(doc);
  });
});

describe("encrypted documents with a user password", () => {
  for (const [name, user] of [
    ["rc4-40-user.pdf", "secret"],
    ["aes-128-user.pdf", "secret"],
    ["aes-256-user.pdf", "pässwörd"], // R6 は UTF-8
    ["aes-256-edge.pdf", "edge-7"], // Algorithm 2.B の終了条件の境界に当たる
  ] as const) {
    it(`${name}: needs a password, accepts the user and owner passwords`, () => {
      const doc = PdfDocument.load(fixture(name));
      expect(doc.needsPassword).toBe(true);
      expect(() => doc.decodeStream(doc.resolve(doc.getPages()[0]!.dict.get("Contents")) as PdfStream)).toThrow(/password/);
      expect(doc.unlock("wrong")).toBe(false);
      expect(doc.unlock(user)).toBe(true);
      expect(doc.security?.isOwner).toBe(false);
      expectReadable(doc);
      expect(doc.unlock("owner")).toBe(true);
      expect(doc.security?.isOwner).toBe(true);
      expectReadable(doc);
    });
  }

  it("accepts the password at load time", () => {
    const doc = PdfDocument.load(fixture("aes-256-user.pdf"), { password: "pässwörd" });
    expect(doc.needsPassword).toBe(false);
    expectReadable(doc);
  });
});

describe("encrypted documents with a damaged xref", () => {
  it("recovers and still decrypts, including objects in encrypted object streams", () => {
    for (const name of ["aes-128.pdf", "aes-256-objstm.pdf", "rc4-40.pdf"]) {
      const bytes = fixture(name);
      const cut = text(bytes).lastIndexOf("startxref");
      const doc = PdfDocument.load(bytes.subarray(0, cut));
      expect(doc.recovered, name).toBe(true);
      expectReadable(doc);
    }
  });
});
