// Flate の展開（src/filters/inflate.ts。符号を表で一度に引く）が、前の実装（1ビットずつ読む：helpers/inflate-reference.ts）と、
// 壊れた・途中で切れたデータも含めて同じ結果を返すこと。gate でだけ走る。結果とは：展開したバイト列、「形式に合わない」・
// 「zlib のヘッダーがない」の印（notes）、上限を越えたときの誤り。
// 1. 乱数で作ったデータを、Node の zlib（圧縮の強さ・方式を変えて）と自前の deflate で圧縮し、そのまま・途中で切って・
//    1バイトを変えて・ビットを反転して展開する。
// 2. コーパスの暗号化のないファイルの、最初のフィルターが FlateDecode のストリームを、同じように展開する。
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { constants, deflateRawSync, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfError, PdfName, PdfStream, deflate, inflate } from "../src";
import { pdfDir } from "./helpers/corpus";
import { referenceInflate } from "./helpers/inflate-reference";
import { rng } from "./helpers/random";

type Outcome = { data: string; notes: string[] } | { error: string };

function run(f: typeof inflate, input: Uint8Array, max?: number): Outcome {
  const notes: string[] = [];
  try {
    const out = f(input, max, notes);
    return { data: Buffer.from(out).toString("base64"), notes };
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    return { error: e.message };
  }
}

/** そのまま・途中で切ったもの・1バイトを変えたもの・ビットを反転したもの */
function variants(z: Uint8Array, r: () => number): Uint8Array[] {
  const out = [z];
  for (let k = 0; k < 4; k++) out.push(z.slice(0, Math.floor(r() * z.length)));
  for (let k = 0; k < 4; k++) {
    if (z.length === 0) break;
    const b = z.slice();
    b[Math.floor(r() * b.length)] = Math.floor(r() * 256);
    out.push(b);
    const c = z.slice();
    const i = Math.floor(r() * c.length);
    c[i] = c[i]! ^ (1 << Math.floor(r() * 8));
    out.push(c);
  }
  return out;
}

function compare(input: Uint8Array, where: string, max?: number): void {
  expect(run(inflate, input, max), where).toEqual(run(referenceInflate, input, max));
}

describe("inflate matches the bit-by-bit reference", () => {
  it("on random data compressed every way, cut short and damaged", () => {
    const r = rng(20261207);
    for (let round = 0; round < 400; round++) {
      const n = Math.floor(r() ** 3 * 60_000);
      const data = new Uint8Array(n);
      let i = 0;
      while (i < n) {
        const k = r();
        const len = Math.min(n - i, 1 + Math.floor(r() ** 2 * 400));
        if (k < 0.3 || i === 0) for (let j = 0; j < len; j++) data[i + j] = Math.floor(r() * 256);
        else if (k < 0.5) data.fill(Math.floor(r() * 256), i, i + len);
        else if (k < 0.7) for (let j = 0; j < len; j++) data[i + j] = 0x41 + Math.floor(r() * 4);
        else {
          const dist = 1 + Math.floor(r() ** 2 * Math.min(i, 30_000));
          for (let j = 0; j < len; j++) data[i + j] = data[i + j - dist]!;
        }
        i += len;
      }
      const level = Math.floor(r() * 10);
      const strategy = [constants.Z_DEFAULT_STRATEGY, constants.Z_FILTERED, constants.Z_HUFFMAN_ONLY, constants.Z_RLE, constants.Z_FIXED][Math.floor(r() * 5)]!;
      const forms = [new Uint8Array(deflateSync(data, { level, strategy })), new Uint8Array(deflateRawSync(data, { level, strategy })), deflate(data)];
      for (const [f, z] of forms.entries()) {
        for (const [v, input] of variants(z, r).entries()) compare(input, `round ${round}, form ${f}, variant ${v}`);
      }
      // 展開の上限を越える
      compare(forms[0]!, `round ${round}, limited`, Math.max(1, Math.floor(n / 2)));
    }
    // 乱数のバイト列（ほとんどは形式に合わない）
    for (let round = 0; round < 2000; round++) {
      const z = Uint8Array.from({ length: Math.floor(r() * 64) }, () => Math.floor(r() * 256));
      compare(z, `noise ${round}`);
    }
  }, 900_000);

  it("on the Flate streams of the corpus, whole, cut short and damaged", () => {
    const r = rng(7);
    let streams = 0;
    let bytes = 0;
    let fast = 0;
    let slow = 0;
    for (const file of readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort()) {
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))));
      } catch (e) {
        if (e instanceof PdfError) continue;
        throw e;
      }
      if (doc.security) continue; // 暗号化されたストリームの生のバイト列は、展開の前に復号が要る
      let perFile = 0;
      for (const [num, gen] of doc.reachableObjects()) {
        if (perFile >= 12) break;
        const s = doc.getObject(num, gen);
        if (!(s instanceof PdfStream)) continue;
        const filter = doc.resolve(s.dict.get("Filter"));
        const first = Array.isArray(filter) ? doc.resolve(filter[0]) : filter;
        if (!(first instanceof PdfName) || first.name !== "FlateDecode" || !(s.dict instanceof PdfDict)) continue;
        const raw = s.raw;
        perFile++;
        streams++;
        bytes += raw.length;
        let t = performance.now();
        const a = run(inflate, raw);
        fast += performance.now() - t;
        t = performance.now();
        const b = run(referenceInflate, raw);
        slow += performance.now() - t;
        expect(a, `${file} ${num} ${gen}`).toEqual(b);
        for (const [v, input] of variants(raw, r).slice(1).entries()) compare(input, `${file} ${num} ${gen}, variant ${v}`);
      }
    }
    expect(streams).toBeGreaterThan(3000);
    // 速さ（報告のため）：表で引く実装は、1ビットずつの実装より速い
    process.stderr.write(`inflate: ${streams} streams, ${(bytes / 1048576).toFixed(1)} MB compressed; table ${fast.toFixed(0)} ms, bit-by-bit ${slow.toFixed(0)} ms\n`);
    expect(fast).toBeLessThan(slow);
  }, 1_800_000);
});
