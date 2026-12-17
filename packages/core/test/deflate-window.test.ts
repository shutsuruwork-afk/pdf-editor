// PDF の索引・オブジェクトの圧縮で、探し方だけを変えて一致の選び方は変えない。
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { deflate } from "../src/filters/deflate";
import { inflate } from "../src/filters/inflate";

describe("Flate の最長一致（RFC 1951 §3.2）", () => {
  for (const fast of [false, true]) {
    it(`部分配列の外に続きがあっても、末尾までの一致だけを使う（fast=${fast}）`, () => {
      const text = new TextEncoder().encode("abbabbabbabcabbaabca".repeat(28));
      for (const length of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 257, 258, 259, 517, 518, 519]) {
        const slice = text.subarray(5, 5 + length);
        const bytes = deflate(slice, { fast });
        expect(bytes).toEqual(deflate(slice.slice(), { fast }));
        expect(inflateSync(bytes).equals(slice)).toBe(true);
      }
    });

    it(`先頭と長さの境目が同じでも、途中の違う候補を採らない（fast=${fast}）`, () => {
      // 「abc…」と「Abc…」は先頭の3バイトのハッシュが衝突する。短い一致・同長・重なり・
      // 32 KiB 窓の端を含む列。展開だけでなく、変更前の圧縮列（SHA-256）と同一かを確認する。
      const lines = Array.from({ length: 320 }, (_, i) =>
        (i % 7 === 0 ? "Abc" : "abc") + "p".repeat(i % 241) + (i % 3) + "xyz",
      );
      const data = new TextEncoder().encode(lines.join("/") + "/abcpxyz/abcpxyz");
      const bytes = deflate(data, { fast });
      expect(inflateSync(bytes).equals(data)).toBe(true);
      expect(inflate(bytes)).toEqual(data);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(fast
        ? "48acc24952c65f14ebd30befec32416fab4d391f383b2276b0dfa2e3e17eef80"
        : "8c1c007ae6fe22ef40e8ac055a75aa7388b489ada077bb047880f8abb93c5c02");
    });
  }
});
