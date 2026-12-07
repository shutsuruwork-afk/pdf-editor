// 速い圧縮（deflate の fast）：zlib と自前の展開の両方で元に戻ること。コンテンツのような文では、ふつうの圧縮より
// 速く、大きさは少しだけ増えること
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { deflate } from "../src/filters/deflate";
import { inflate } from "../src/filters/inflate";
import { rng } from "./helpers/random";

/** コンテンツストリームのような文（字の命令・図形の命令） */
function content(rand: () => number, size: number): Uint8Array {
  const words = ["BT", "ET", "Tf", "Td", "TJ", "Tj", "re", "f", "S", "m", "l", "cm", "q", "Q", "/F1", "/F2", "rg", "RG", "w"];
  let s = "";
  while (s.length < size) {
    const r = rand();
    if (r < 0.4) s += `${(rand() * 600).toFixed(2)} ${(rand() * 800).toFixed(2)} `;
    else if (r < 0.7) s += `${words[Math.floor(rand() * words.length)]}\n`;
    else s += `[(${String.fromCharCode(...Array.from({ length: 1 + Math.floor(rand() * 12) }, () => 97 + Math.floor(rand() * 26)))})${Math.floor(rand() * 300) - 150}] TJ\n`;
  }
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

describe("fast deflate", () => {
  it("round-trips through zlib and our inflate", () => {
    const rand = rng(20261207);
    const inputs: Uint8Array[] = [new Uint8Array(0), new Uint8Array([1]), new Uint8Array(70_000).fill(7)];
    for (let k = 0; k < 60; k++) {
      const n = Math.floor(rand() * (k % 3 === 0 ? 200_000 : 5000));
      inputs.push(k % 2 ? content(rand, n) : Uint8Array.from({ length: n }, () => Math.floor(rand() * (k % 4 === 1 ? 4 : 256))));
    }
    for (const data of inputs) {
      const packed = deflate(data, { fast: true });
      expect(Buffer.compare(inflateSync(packed), Buffer.from(data))).toBe(0);
      expect(Buffer.compare(Buffer.from(inflate(packed)), Buffer.from(data))).toBe(0);
    }
  });

  it("is faster than the full compression and only a little larger on content", () => {
    const data = content(rng(7), 800_000);
    const time = (f: () => Uint8Array) => {
      f();
      const t0 = performance.now();
      const out = f();
      return { ms: performance.now() - t0, size: out.length };
    };
    const full = time(() => deflate(data));
    const fast = time(() => deflate(data, { fast: true }));
    expect(fast.ms).toBeLessThan(full.ms);
    expect(fast.size).toBeLessThan(full.size * 1.35);
    console.log(`full ${full.ms.toFixed(0)} ms ${full.size} B · fast ${fast.ms.toFixed(0)} ms ${fast.size} B`);
  });
});
