// 決まった種で再現できる乱数（mulberry32）と、それを使う乱数オブジェクト。
import { PdfDict, PdfName, PdfRef, PdfString, type PdfObject } from "../../src";

export function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** save() の randomBytes に渡す、再現できる乱数バイト列 */
export function randomBytesFrom(r: () => number): (n: number) => Uint8Array {
  return (n) => Uint8Array.from({ length: n }, () => Math.floor(r() * 256));
}

function randomBytes(r: () => number, max: number): Uint8Array {
  return Uint8Array.from({ length: Math.floor(r() * max) }, () => Math.floor(r() * 256));
}

function randomNumber(r: () => number): number {
  const k = r();
  if (k < 0.4) return Math.floor(r() * 2000) - 1000;
  if (k < 0.7) return Math.round((r() - 0.5) * 1e6) / 1000;
  if (k < 0.85) return (r() - 0.5) * 10 ** Math.floor(r() * 40 - 20);
  return Math.floor(r() * 2 ** 53) * (r() < 0.5 ? -1 : 1);
}

/** 乱数で直接オブジェクトを作る。辞書の値に null は入れない（書くと項目ごと消えるため）。 */
export function randomObject(r: () => number, depth = 0): PdfObject {
  const k = r() * (depth > 4 ? 7 : 9);
  if (k < 1) return r() < 0.5 ? null : r() < 0.5;
  if (k < 3) return randomNumber(r);
  if (k < 4) return new PdfName(String.fromCharCode(...randomBytes(r, 12)));
  if (k < 5.5) return new PdfString(randomBytes(r, 40), r() < 0.3);
  if (k < 7) return new PdfRef(1 + Math.floor(r() * 1000), Math.floor(r() * 3));
  if (k < 8) return Array.from({ length: Math.floor(r() * 6) }, () => randomObject(r, depth + 1));
  const d = new PdfDict();
  const n = Math.floor(r() * 6);
  for (let i = 0; i < n; i++) {
    const v = randomObject(r, depth + 1);
    if (v !== null) d.map.set(String.fromCharCode(...randomBytes(r, 8)), v);
  }
  return d;
}
