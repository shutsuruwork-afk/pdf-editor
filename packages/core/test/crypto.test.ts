import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cbcDecrypt, cbcEncrypt, md5, rc4, sha256, sha384, sha512 } from "../src/crypto";

const lengths = [0, 1, 55, 56, 63, 64, 65, 111, 112, 127, 128, 129, 1000, 5000];

describe("hashes match node:crypto", () => {
  for (const [name, fn] of [["md5", md5], ["sha256", sha256], ["sha384", sha384], ["sha512", sha512]] as const) {
    it(name, () => {
      for (const n of lengths) {
        const data = randomBytes(n);
        expect(Buffer.from(fn(data)).toString("hex")).toBe(createHash(name).update(data).digest("hex"));
      }
    });
  }
});

describe("AES-CBC matches node:crypto", () => {
  for (const bits of [128, 256]) {
    it(`AES-${bits}`, () => {
      for (const n of [0, 1, 15, 16, 17, 100, 4096]) {
        const key = randomBytes(bits / 8);
        const iv = randomBytes(16);
        const data = randomBytes(n);
        const c = createCipheriv(`aes-${bits}-cbc`, key, iv);
        const expected = Buffer.concat([c.update(data), c.final()]);
        expect(Buffer.from(cbcEncrypt(key, iv, data, true))).toEqual(expected);
        expect(Buffer.from(cbcDecrypt(key, iv, expected, true))).toEqual(data);
        if (n % 16 === 0) {
          const raw = createCipheriv(`aes-${bits}-cbc`, key, iv).setAutoPadding(false);
          const enc = Buffer.concat([raw.update(data), raw.final()]);
          expect(Buffer.from(cbcEncrypt(key, iv, data, false))).toEqual(enc);
          const d = createDecipheriv(`aes-${bits}-cbc`, key, iv).setAutoPadding(false);
          expect(Buffer.from(cbcDecrypt(key, iv, enc, false))).toEqual(Buffer.concat([d.update(enc), d.final()]));
        }
      }
    });
  }
});

describe("RC4", () => {
  it("matches the classic test vector and is its own inverse", () => {
    const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
    expect(Buffer.from(rc4(enc("Key"), enc("Plaintext"))).toString("hex")).toBe("bbf316e8d940af0ad3");
    const key = randomBytes(16);
    const data = randomBytes(300);
    expect(Buffer.from(rc4(key, rc4(key, data)))).toEqual(data);
  });
});
