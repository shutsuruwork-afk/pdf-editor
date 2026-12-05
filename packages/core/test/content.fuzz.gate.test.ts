// コンテンツストリームの解析を、壊した入力と乱数の命令で確かめる。
// - 例外を投げない。範囲は重ならず順に並び、範囲だけを読み直すと同じ命令になる。
// - 書き出して読み直すと同じ命令の列になる（インライン画像の /L は、書き出しが足すことがあるので除く）。
import { describe, expect, it } from "vitest";
import { PdfDict, PdfName, PdfString, parseContent, writeContent, type ContentOp, type PdfObject } from "../src";
import { concat, enc } from "./helpers/build";
import { opKey, writtenKey } from "./helpers/content";
import { rng } from "./helpers/random";

/** コンテンツストリームの被演算子になる値（参照はない）。辞書の値に null は入れない（書くと項目ごと消える）。 */
function operand(r: () => number, depth = 0): PdfObject {
  const bytes = (max: number) => Uint8Array.from({ length: Math.floor(r() * max) }, () => Math.floor(r() * 256));
  const k = r() * (depth > 3 ? 6 : 8);
  if (k < 1) return r() < 0.5 ? null : r() < 0.5;
  if (k < 3) return r() < 0.5 ? Math.floor(r() * 2000) - 1000 : Math.round((r() - 0.5) * 1e7) / 1e4;
  if (k < 4) return new PdfName(String.fromCharCode(...bytes(10)));
  if (k < 6) return new PdfString(bytes(30), r() < 0.3);
  if (k < 7) return Array.from({ length: Math.floor(r() * 5) }, () => operand(r, depth + 1));
  const d = new PdfDict();
  for (let i = Math.floor(r() * 4); i > 0; i--) {
    const v = operand(r, depth + 1);
    if (v !== null) d.map.set(String.fromCharCode(...bytes(6)), v);
  }
  return d;
}

const SEEDS = [
  "q 1 0 0 1 10 20 cm BT /F1 12 Tf (a\\)b) Tj [(x) -20 <4142>] TJ ET Q",
  "/P <</MCID 3>> BDC 0 0 m 10 10 l S EMC % comment\n1 1 1 rg 0 0 5 5 re f",
  "BI /W 2 /H 2 /BPC 8 /CS /G ID \x01\x02\x03\x04\nEI Q BI /F /AHx /W 1 /H 1 ID 0a> EI",
  "BI /F /Fl /W 4 /H 4 ID x\x9c EI \xff\x00 EI\nBT 1e2 Tf T* (z) ' 1 2 (w) \" ET",
];

function mutate(src: Uint8Array, r: () => number): Uint8Array {
  const out = Array.from(src);
  const n = 1 + Math.floor(r() * 8);
  for (let i = 0; i < n; i++) {
    const at = Math.floor(r() * (out.length + 1));
    const op = r();
    if (op < 0.3) out[at] = Math.floor(r() * 256);
    else if (op < 0.5) out.splice(at, 0, Math.floor(r() * 256));
    else if (op < 0.7) out.splice(at, 1);
    else if (op < 0.85) out.splice(at, 0, ...Array.from(enc([" EI ", "BI ", " ID ", "[", "<<", ">>", "]", "(", ")"][Math.floor(r() * 9)]!)));
    else {
      const len = Math.floor(r() * 32);
      out.splice(at, 0, ...out.slice(at, at + len));
    }
  }
  return Uint8Array.from(out);
}

function check(data: Uint8Array, label: string) {
  const ops = parseContent(data);
  let last = 0;
  for (const op of ops) {
    if (op.start < last || op.end <= op.start) throw new Error(`${label}: bad range ${op.start}-${op.end}`);
    last = op.end;
    const again = parseContent(data.subarray(op.start, op.end));
    if (again.length !== 1 || opKey(again[0]!) !== opKey(op)) throw new Error(`${label}: range of ${op.operator} reads back differently`);
  }
  const back = parseContent(writeContent(ops)).map(writtenKey);
  expect(back, label).toEqual(ops.map(writtenKey));
}

describe("content stream fuzz", () => {
  it("reads damaged content without throwing, consistently", () => {
    const r = rng(20261205);
    const seeds = SEEDS.map((s) => enc(s));
    for (let i = 0; i < 20_000; i++) {
      const input =
        i % 5 === 0 ? Uint8Array.from({ length: Math.floor(r() * 200) }, () => Math.floor(r() * 256)) : mutate(seeds[i % seeds.length]!, r);
      const label = `case ${i}: ${Buffer.from(input).toString("hex")}`;
      check(input, label);
    }
  }, 300_000);

  it("writes random operations that read back the same", () => {
    const r = rng(7);
    for (let i = 0; i < 2_000; i++) {
      const ops: ContentOp[] = [];
      const n = 1 + Math.floor(r() * 10);
      for (let k = 0; k < n; k++) {
        if (r() < 0.15) {
          const dict = new PdfDict(new Map([["W", 1 + Math.floor(r() * 4)], ["H", 1 + Math.floor(r() * 4)]]));
          if (r() < 0.5) dict.map.set("F", new PdfName("Fl"));
          const data = Uint8Array.from({ length: Math.floor(r() * 12) }, () => (r() < 0.3 ? [0x45, 0x49, 0x20, 0x0a][Math.floor(r() * 4)]! : Math.floor(r() * 256)));
          ops.push({ operator: "BI", operands: [dict], start: 0, end: 0, data });
          continue;
        }
        const operands = Array.from({ length: Math.floor(r() * 4) }, () => operand(r));
        ops.push({ operator: ["Tj", "TJ", "cm", "BDC", "foo", "'", '"', "T*"][Math.floor(r() * 8)]!, operands, start: 0, end: 0 });
      }
      const back = parseContent(writeContent(ops)).map(writtenKey);
      expect(back, `case ${i}`).toEqual(ops.map(writtenKey));
      check(concat([writeContent(ops)]), `written case ${i}`);
    }
  }, 300_000);
});
