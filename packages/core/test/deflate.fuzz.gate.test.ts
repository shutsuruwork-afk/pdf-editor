// Flate の圧縮の乱数検査（決まった種で再現できる）。繰り返し・遠い写し・乱数を混ぜたデータを圧縮し、
// 独立した実装（Node の zlib）と自前の inflate で展開して元に戻ることを確かめる。
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { deflate, inflate } from "../src";
import { rng } from "./helpers/random";

describe("deflate fuzz", () => {
  it("random structured data round-trips", () => {
    const r = rng(20261205);
    for (let round = 0; round < 1500; round++) {
      const n = Math.floor(r() ** 3 * 120_000);
      const data = new Uint8Array(n);
      let i = 0;
      while (i < n) {
        const k = r();
        const len = Math.min(n - i, 1 + Math.floor(r() ** 2 * 600));
        if (k < 0.3 || i === 0) {
          for (let j = 0; j < len; j++) data[i + j] = Math.floor(r() * 256);
        } else if (k < 0.5) {
          data.fill(Math.floor(r() * 256), i, i + len);
        } else if (k < 0.7) {
          for (let j = 0; j < len; j++) data[i + j] = 0x41 + Math.floor(r() * 4);
        } else {
          // 前の位置からの写し（近いものから窓の端を超えるものまで）
          const dist = 1 + Math.floor(r() ** 2 * Math.min(i, 40_000));
          for (let j = 0; j < len; j++) data[i + j] = data[i + j - dist]!;
        }
        i += len;
      }
      const z = deflate(data);
      expect(Buffer.compare(inflateSync(z), Buffer.from(data)), `round ${round}`).toBe(0);
      expect(Buffer.compare(Buffer.from(inflate(z, n + 1)), Buffer.from(data)), `round ${round}`).toBe(0);
    }
  }, 600_000);
});
