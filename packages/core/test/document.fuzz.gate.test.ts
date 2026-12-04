import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PdfDocument, PdfError, PdfStream, inflate } from "../src";
import { PdfBuilder, basicObjects, enc } from "./helpers/build";

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mutate(src: Uint8Array, r: () => number): Uint8Array {
  const out = Array.from(src);
  const n = 1 + Math.floor(r() * 6);
  for (let i = 0; i < n; i++) {
    const at = Math.floor(r() * (out.length + 1));
    const op = r();
    if (op < 0.35) out[at] = Math.floor(r() * 256);
    else if (op < 0.55) out.splice(at, 0, Math.floor(r() * 256));
    else if (op < 0.75) out.splice(at, 1 + Math.floor(r() * 4));
    else if (op < 0.9) out.splice(at, 0, ...out.slice(at, at + Math.floor(r() * 40)));
    else out[at] = "0123456789"[Math.floor(r() * 10)]!.charCodeAt(0); // 数字（位置や番号）を狙う
  }
  return Uint8Array.from(out);
}

function seeds(): Uint8Array[] {
  const classic = basicObjects(new PdfBuilder());
  classic.stream(5, "/Filter /FlateDecode", deflateSync(enc("BT /F1 12 Tf (hello) Tj ET")));
  classic.xrefTable("<< /Size 6 /Root 1 0 R >>");

  const streamed = new PdfBuilder("%PDF-1.5\n");
  streamed.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  streamed.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
  streamed.objStm(5, [
    [3, "<< /Type /Page /Parent 2 0 R >>"],
    [4, "<< /Type /Page /Parent 2 0 R /Contents 7 0 R >>"],
  ]);
  streamed.stream(7, "/Length 8 0 R", enc("q Q"), { length: "8 0 R" });
  streamed.obj(8, "3");
  const rows = streamed.rows();
  rows.set(3, [2, 5, 0]);
  rows.set(4, [2, 5, 1]);
  streamed.xrefStream(6, "/Root 1 0 R", rows);
  // 暗号化された文書（qpdf で作ったもの）も壊して読ませる
  const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));
  return [classic.bytes(), streamed.bytes(), fixture("rc4-128.pdf"), fixture("aes-128.pdf"), fixture("aes-256-objstm.pdf")];
}

/** 読めるところは全部読む：全オブジェクト、ストリームの展開、ページ木。 */
function exercise(doc: PdfDocument): void {
  for (const num of [...doc.entries.keys()]) {
    const e = doc.entries.get(num);
    const v = doc.getObject(num, e?.type === 1 ? e.gen : 0);
    if (v instanceof PdfStream) doc.decodeStream(v);
  }
  doc.getPages();
}

describe("PdfDocument fuzz", () => {
  it("only ever succeeds or throws PdfError on damaged files", () => {
    const r = rng(4242);
    const base = seeds();
    let slowest = 0;
    for (let i = 0; i < 5000; i++) {
      const input = mutate(base[i % base.length]!, r);
      const start = performance.now();
      try {
        exercise(PdfDocument.load(input, { maxOutput: 1 << 20 }));
      } catch (e) {
        if (!(e instanceof PdfError)) {
          throw new Error(`case ${i}: ${String(e)}\n${(e as Error).stack}\ninput: ${Buffer.from(input).toString("latin1")}`);
        }
      }
      slowest = Math.max(slowest, performance.now() - start);
      // 壊れた入力で処理時間が爆発しないこと（1件あたりの上限）
      if (slowest > 2000) throw new Error(`case ${i} took ${slowest.toFixed(0)} ms`);
    }
    expect(slowest).toBeLessThan(2000);
  }, 300_000);
});

describe("inflate fuzz", () => {
  it("never throws on corrupted compressed data except for the output limit", () => {
    const r = rng(777);
    const base = deflateSync(enc("The quick brown fox jumps over the lazy dog. ".repeat(50)));
    for (let i = 0; i < 20000; i++) {
      const input = i % 5 === 0 ? Uint8Array.from({ length: Math.floor(r() * 200) }, () => Math.floor(r() * 256)) : mutate(base, r);
      inflate(input, 1 << 20);
    }
    expect(true).toBe(true);
  }, 300_000);
});
