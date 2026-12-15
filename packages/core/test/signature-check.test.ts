// 署名・時刻印が署名した時点のバイト列のままかを確かめる（src/signature-check.ts）。CMS は手で組む（署名者の鍵による
// 計算は確かめないので、署名の値は仮のもの）。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PdfDocument, checkSignatures } from "../src";
import { sha1 } from "../src/crypto/sha1";
import { enc } from "./helpers/build";
import { cms, octet, sha256, signAppended, signedPdf as build, timestamp } from "./helpers/signed";

const signedPdf = (make: (c: Uint8Array) => Uint8Array, sigType?: string) => build({ make, ...(sigType ? { sigType } : {}) });
const states = (pdf: Uint8Array) => checkSignatures(PdfDocument.load(pdf)).map((c) => c.state);

describe("checkSignatures", () => {
  it("finds an untouched signature intact", () => {
    expect(states(signedPdf((c) => cms(sha256(c))))).toEqual(["intact"]);
  });
  it("finds a changed byte inside the signed range", () => {
    const pdf = signedPdf((c) => cms(sha256(c)));
    const i = new TextDecoder().decode(pdf).indexOf("/MediaBox [0 0 600 800]") + 15;
    pdf[i] = "7".charCodeAt(0);
    expect(states(pdf)).toEqual(["broken"]);
  });
  it("finds a whole-file rewrite by another editor (the range no longer fits)", () => {
    const pdf = signedPdf((c) => cms(sha256(c)));
    expect(states(PdfDocument.load(pdf).rewrite())).toEqual(["broken"]);
  });
  it("tells a later addition apart from a change: the signed version is still intact", () => {
    const doc = PdfDocument.load(signedPdf((c) => cms(sha256(c))));
    const pages = doc.getPages();
    expect(pages).toHaveLength(1);
    doc.createObject(7);
    // 増分保存（元のバイト列を残して追記）
    const appended = doc.save();
    expect(states(appended)).toEqual(["added"]);
  });
  it("checks a time stamp by its message imprint", () => {
    expect(checkSignatures(PdfDocument.load(signedPdf((c) => timestamp(sha256(c)), "/Type /DocTimeStamp /SubFilter /ETSI.RFC3161")))).toEqual([{ state: "intact", timestamp: true }]);
    expect(states(signedPdf((c) => timestamp(new Uint8Array(32)), "/Type /DocTimeStamp /SubFilter /ETSI.RFC3161"))).toEqual(["broken"]);
  });
  it("uses the digest algorithm the signer named, and says when it cannot check", () => {
    expect(states(signedPdf((c) => cms(sha1(c), "1.3.14.3.2.26")))).toEqual(["intact"]);
    // SHA-224 は確かめない（あまり使われない）
    expect(states(signedPdf((c) => cms(new Uint8Array(28), "2.16.840.1.101.3.4.2.4")))).toEqual(["unchecked"]);
    // 生の RSA 署名（要約値を見るには署名者の鍵の計算が要る）
    expect(states(signedPdf(() => octet(new Uint8Array(128)), "/Type /Sig /SubFilter /adbe.x509.rsa_sha1"))).toEqual(["unchecked"]);
  });
  it("reads the value from the bytes the range leaves out, as the hex string it is", () => {
    // 16進文字列の中の空白は読み飛ばす（§7.3.4.3）：範囲の間を1つの16進文字列が埋めていれば、署名の値として読む
    const pdf = signedPdf((c) => cms(sha256(c)));
    const close = new TextDecoder("latin1").decode(pdf).indexOf("00> >>\nendobj") + 2;
    pdf.set(enc("\n "), close - 2);
    expect(states(pdf)).toEqual(["intact"]);
    // 範囲の間が、1つの16進文字列でない
    pdf.set(enc("><"), close - 2);
    expect(states(pdf)).toEqual(["broken"]);
  });
  // 暗号化された文書でも、署名辞書の /Contents は暗号化されない（§7.6.2）。qpdf で暗号化した文書に署名を足して確かめる
  // （前は、ほかの文字列と一緒に復号した値を見て、AES では書き換えられた（broken）、RC4 では確かめられないと答えた）
  it.each(["rc4-128.pdf", "aes-128.pdf", "aes-256.pdf"])("checks a signature in an encrypted document: %s", (name) => {
    const pdf = signAppended(new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url))));
    const doc = PdfDocument.load(pdf);
    expect(doc.isEncrypted && !doc.needsPassword).toBe(true);
    expect(checkSignatures(doc)).toEqual([{ state: "intact", timestamp: false }]);
    pdf[20] = pdf[20]! ^ 1;
    expect(states(pdf)).toEqual(["broken"]);
  });
  it("matches a known SHA-1", () => {
    expect(Buffer.from(sha1(enc("abc"))).toString("hex")).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    const big = new Uint8Array(1_000_003).map((_, i) => i * 31);
    expect(Buffer.from(sha1(big)).toString("hex")).toBe(createHash("sha1").update(big).digest("hex"));
  });
});

/** 手元に openssl があれば、実際の署名ソフトが書く CMS でも確かめる（なければ飛ばす） */
const openssl = (() => { try { execFileSync("openssl", ["version"]); return true; } catch { return false; } })();
describe.skipIf(!openssl)("signatures written by OpenSSL", () => {
  const dir = mkdtempSync(join(tmpdir(), "sig-"));
  const key = join(dir, "key.pem"), cert = join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=test", "-days", "1"], { stdio: "ignore" });
  const sign = (args: string[]) => (covered: Uint8Array) => {
    const input = join(dir, "in.bin"), out = join(dir, "out.der");
    writeFileSync(input, covered);
    execFileSync("openssl", [...args, "-in", input, "-signer", cert, "-inkey", key, "-binary", "-outform", "DER", "-out", out], { stdio: "ignore" });
    return new Uint8Array(readFileSync(out));
  };
  it.each([["cms", "sha256"], ["cms", "sha512"], ["cms", "sha1"], ["smime", "sha256"]])("%s with %s", (tool, md) => {
    const pdf = signedPdf(sign([tool, "-sign", "-md", md]));
    expect(states(pdf)).toEqual(["intact"]);
    pdf[20] = pdf[20]! ^ 1;
    expect(states(pdf)).toEqual(["broken"]);
  });
  it("cleans up", () => rmSync(dir, { recursive: true, force: true }));
});
