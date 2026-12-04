import { describe, expect, it } from "vitest";
import { PdfSyntaxError, parseObject } from "../src";

// 決まった種で再現できる乱数（mulberry32）
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEEDS = [
  "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>",
  "[ (a\\(b\\)c) <48656C6C6F> /N#20ame 1.5 -2 true false null ]",
  "<< /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 4 >> >>",
  "(nested (parens) \\101 \\\r\n continued)",
];

/** 正しいPDF断片を壊す：置換・挿入・削除・区間の複製。 */
function mutate(src: Uint8Array, r: () => number): Uint8Array {
  const out = Array.from(src);
  const n = 1 + Math.floor(r() * 8);
  for (let i = 0; i < n; i++) {
    const at = Math.floor(r() * (out.length + 1));
    const op = r();
    if (op < 0.3) out[at] = Math.floor(r() * 256);
    else if (op < 0.55) out.splice(at, 0, Math.floor(r() * 256));
    else if (op < 0.8) out.splice(at, 1);
    else {
      const len = Math.floor(r() * 32);
      out.splice(at, 0, ...out.slice(at, at + len));
    }
  }
  return Uint8Array.from(out);
}

describe("parseObject fuzz", () => {
  it("only ever returns a value or throws PdfSyntaxError", () => {
    const r = rng(20261204);
    const seeds = SEEDS.map((s) => Uint8Array.from(s, (c) => c.charCodeAt(0)));
    for (let i = 0; i < 50_000; i++) {
      const input =
        i % 4 === 0
          ? Uint8Array.from({ length: Math.floor(r() * 64) }, () => Math.floor(r() * 256))
          : mutate(seeds[i % seeds.length]!, r);
      try {
        parseObject(input);
      } catch (e) {
        if (!(e instanceof PdfSyntaxError)) {
          throw new Error(`case ${i}: ${String(e)}\ninput: ${Array.from(input, (b) => b.toString(16).padStart(2, "0")).join("")}`);
        }
      }
    }
    expect(true).toBe(true);
  }, 300_000);
});
