// Flate の圧縮。展開は独立した実装（Node の zlib）と、自前の inflate の両方で確かめる。
import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { codeLengths } from "../src/filters/deflate";
import { deflate, inflate } from "../src";
import { rng } from "./helpers/random";

function roundTrip(data: Uint8Array): Uint8Array {
  const z = deflate(data);
  expect(Buffer.compare(inflateSync(z), Buffer.from(data))).toBe(0);
  expect(Buffer.compare(Buffer.from(inflate(z, data.length + 1)), Buffer.from(data))).toBe(0);
  return z;
}

const random = (n: number, seed: number) => {
  const r = rng(seed);
  return Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
};

describe("deflate (RFC 1950, RFC 1951)", () => {
  it("round-trips edge cases", () => {
    roundTrip(new Uint8Array(0));
    roundTrip(Uint8Array.of(0));
    roundTrip(Uint8Array.from({ length: 256 }, (_, i) => i));
    roundTrip(new Uint8Array(1000).fill(7)); // 258 を超える繰り返し
    roundTrip(new TextEncoder().encode("abcabcabcabd".repeat(5000)));
  });

  it("finds matches as far back as the window allows (32768 bytes)", () => {
    const block = random(32768, 1);
    const data = new Uint8Array(65536);
    data.set(block);
    data.set(block, 32768);
    const z = roundTrip(data);
    expect(z.length).toBeLessThan(33500); // 後半は前半の写しとして書ける
  });

  it("stores incompressible data with little overhead", () => {
    // 無圧縮のブロックは 5 バイトの見出しがつく（ブロックは 16384 記号ごと）。zlib 形式の前後で 6 バイト。
    for (const n of [100, 16384, 200_000]) {
      const data = random(n, n);
      const z = roundTrip(data);
      expect(z.length).toBeLessThanOrEqual(n + 5 * Math.ceil(n / 16384) + 6);
    }
  });

  it("compresses about as well as zlib", () => {
    const text = new TextEncoder().encode(
      Array.from({ length: 20000 }, (_, i) => `<< /Type /Annot /Subtype /Link /Rect [${i % 600} ${(i * 7) % 800} 10 10] /P ${i} 0 R >>\n`).join(""),
    );
    expect(roundTrip(text).length).toBeLessThan(deflateSync(text).length * 1.035);
    // 文章に近いもの。一致の探し方を手抜きすると、ここで差が出る（遅延一致なしで約 3%、探索 1 回で約 13% 悪化）。
    const r = rng(5);
    const letters = "etaoinshrdlcumwfgypbvkjxqz";
    const vocab = Array.from({ length: 800 }, () => Array.from({ length: 2 + Math.floor(r() * 8) }, () => letters[Math.floor(r() ** 2 * 26)]).join(""));
    const prose = new TextEncoder().encode(
      Array.from({ length: 70000 }, () => vocab[Math.floor(vocab.length * r() ** 3)]! + (r() < 0.08 ? ".\n" : " ")).join(""),
    );
    expect(roundTrip(prose).length).toBeLessThan(deflateSync(prose).length * 1.015);
    expect(roundTrip(new Uint8Array(100_000)).length).toBeLessThan(200);
  });

  it("spans many blocks", () => {
    const r = rng(3);
    const data = Uint8Array.from({ length: 300_000 }, () => (r() < 0.5 ? 32 + Math.floor(r() * 4) : Math.floor(r() * 256)));
    roundTrip(data);
  });
});

describe("Huffman code lengths", () => {
  const kraft = (lengths: Uint8Array) => [...lengths].filter((l) => l > 0).reduce((s, l) => s + 2 ** -l, 0);

  it("limits code lengths and keeps the code complete, even for very skewed frequencies", () => {
    const fib = [1, 1];
    while (fib.length < 40) fib.push(fib[fib.length - 1]! + fib[fib.length - 2]!);
    for (const max of [7, 15]) {
      const lengths = codeLengths(fib.slice(0, 19 + (max === 15 ? 21 : 0)), max);
      expect(Math.max(...lengths)).toBeLessThanOrEqual(max);
      expect(kraft(lengths)).toBe(1);
    }
  });

  it("gives more frequent symbols codes no longer than less frequent ones", () => {
    const freq = [5, 900, 3, 40, 0, 41, 7, 1];
    const lengths = codeLengths(freq, 15);
    expect(lengths[4]).toBe(0);
    for (let a = 0; a < freq.length; a++) {
      for (let b = 0; b < freq.length; b++) {
        if (freq[a]! > freq[b]! && freq[b]! > 0) expect(lengths[a]).toBeLessThanOrEqual(lengths[b]!);
      }
    }
    expect(kraft(lengths)).toBe(1);
  });

  it("makes a complete code of two symbols when one or none is used", () => {
    expect([...codeLengths([0, 0, 9, 0], 15)]).toEqual([1, 0, 1, 0]);
    expect([...codeLengths([0, 0, 0], 7)]).toEqual([1, 1, 0]);
  });
});
