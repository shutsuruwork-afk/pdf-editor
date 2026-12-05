// Type 1 のフォントのプログラム（Adobe Type 1 Font Format）。PDF の FontFile（平文の部分と eexec で暗号化した部分）。
// 平文の部分から FontName・FontMatrix・組み込みのエンコーディング（/Encoding）を、復号した部分から
// /lenIV と CharStrings（グリフ名と、暗号化したままの字形の命令）を読む。

import { FontFormatError } from "./binary";

export interface Type1Program {
  readonly name: string | null;
  /** 組み込みのエンコーディング：256 個のグリフ名（ないところは ""）。StandardEncoding なら "Standard" */
  readonly encoding: readonly string[] | "Standard" | null;
  /** CharStrings のグリフ名と、字形の命令（charstring の暗号を解く前のバイト列） */
  readonly charStrings: ReadonlyMap<string, Uint8Array>;
  /** charstring の先頭の乱数のバイト数（§7.2 の lenIV。既定 4。-1 は暗号化なし） */
  readonly lenIV: number;
  readonly fontMatrix: readonly number[] | null;
  /** ライセンスの印（FontInfo の /FSType。OpenType の fsType を写したもの。src/font/license.ts）。なければ null */
  readonly fsType: number | null;
  readonly problems: readonly string[];
}

const EEXEC_KEY = 55665;
export const CHARSTRING_KEY = 4330;

export function parseType1(input: Uint8Array): Type1Program {
  const problems: string[] = [];
  const data = input[0] === 0x80 && input[1] === 0x01 ? fromPfb(input) : input;
  const text = latin1(data);
  const eexec = /\beexec\b/.exec(text);
  const clear = eexec ? text.slice(0, eexec.index) : text;
  if (!/^%!|\/FontName|\/CharStrings|\/Encoding/.test(clear)) throw new FontFormatError("Type 1: not a Type 1 font program");

  const name = /\/FontName\s*\/([^\s/[\]{}()<>%]+)/.exec(clear)?.[1] ?? null;
  const matrix = /\/FontMatrix\s*[[{]([^\]}]{0,200})[\]}]/.exec(clear)?.[1]?.trim().split(/\s+/).map(Number);
  const fontMatrix = matrix && matrix.length === 6 && matrix.every(Number.isFinite) ? matrix : null;
  const fs = /\/FSType\s+(\d+)\s+def\b/.exec(clear)?.[1];
  const fsType = fs !== undefined && Number(fs) <= 0xffff ? Number(fs) : null;

  let privatePart = "";
  if (!eexec) problems.push("no eexec section");
  else {
    let at = eexec.index + 5;
    while (at < data.length && (data[at] === 0x20 || data[at] === 0x0d || data[at] === 0x0a || data[at] === 0x09)) at++;
    privatePart = latin1(decrypt(isHex(data, at) ? fromHex(data, at) : data.subarray(at), EEXEC_KEY).subarray(4));
  }

  // 組み込みのエンコーディングは、ふつう平文の部分にある。なければ復号した部分を探す。
  // 何度も定義していれば、PostScript として実行したときと同じく最後のもの
  let encoding = readEncoding(clear);
  if (encoding === null && privatePart) encoding = readEncoding(privatePart);
  if (encoding === null) problems.push("no /Encoding");

  const lenIVMatch = /\/lenIV\s+(-?\d+)/.exec(privatePart);
  const lenIV = lenIVMatch ? Number(lenIVMatch[1]) : 4;
  const charStrings = readCharStrings(privatePart, problems);
  return { name, encoding, charStrings, lenIV, fontMatrix, fsType, problems };
}

/** /Encoding StandardEncoding def、または 256 array … dup <コード> /<名前> put … def。最後の定義 */
function readEncoding(text: string): string[] | "Standard" | null {
  // 各定義は次の /Encoding の手前まで（何度現れても、読むのは全体で1度ずつ）
  const starts = Array.from(text.matchAll(/\/Encoding\b/g), (m) => m.index + 9);
  let last: string[] | "Standard" | null = null;
  starts.forEach((from, i) => {
    last = readEncodingAt(text.slice(from, starts[i + 1] ?? text.length)) ?? last;
  });
  return last;
}

function readEncodingAt(rest: string): string[] | "Standard" | null {
  if (/^\s*StandardEncoding\b/.test(rest)) return "Standard";
  const out = new Array<string>(256).fill("");
  let found = false;
  // dup の列の終わり（def）まで。0 1 255 {1 index exch /.notdef put} for の手続きは飛ばす
  const tokens = /\{[^{}]*\}|dup\s+(\d+(?:#[0-9A-Za-z]+)?)\s*\/([^\s/[\]{}()<>%]*)\s*put|\bdef\b|\breadonly\b|\bcurrentdict\b|\bend\b/g;
  for (const m of rest.matchAll(tokens)) {
    if (m[0].startsWith("{")) continue;
    if (m[1] === undefined) {
      if (m[0] === "readonly") continue;
      break;
    }
    const code = radix(m[1]);
    if (code !== null && code >= 0 && code < 256) {
      out[code] = m[2] === ".notdef" ? "" : m[2]!;
      found = true;
    }
  }
  return found ? out : /^\s*\d+\s+array/.test(rest) ? out : null;
}

/** 8#40 のような基数つきの数 */
function radix(s: string): number | null {
  const m = /^(\d+)#([0-9A-Za-z]+)$/.exec(s);
  if (!m) return Number(s);
  const base = Number(m[1]);
  const v = Number.parseInt(m[2]!, base);
  return base >= 2 && base <= 36 && Number.isFinite(v) ? v : null;
}

/** /CharStrings n dict dup begin  /<名前> <長さ> RD <バイト列> ND … end */
function readCharStrings(text: string, problems: string[]): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const start = /\/CharStrings\s+\d+\s+dict\b[^/]*/.exec(text);
  if (!start) {
    if (text) problems.push("no /CharStrings");
    return out;
  }
  const entry = /\/([^\s/[\]{}()<>%]+)\s+(\d+)\s+(\S+) /y;
  let at = start.index + start[0].length;
  while (at < text.length) {
    entry.lastIndex = at;
    const m = entry.exec(text);
    if (!m) break;
    const length = Number(m[2]);
    const from = at + m[0].length;
    if (from + length > text.length) {
      problems.push(`charstring ${m[1]} is cut short`);
      break;
    }
    out.set(m[1]!, Uint8Array.from(text.slice(from, from + length), (ch) => ch.charCodeAt(0)));
    // 後ろの ND（|- や noaccess def）を飛ばし、次の / まで
    const next = text.indexOf("/", from + length);
    const end = text.slice(from + length, next < 0 ? text.length : next);
    if (next < 0 || /\bend\b/.test(end)) break;
    at = next;
  }
  if (out.size === 0) problems.push("no glyphs in /CharStrings");
  return out;
}

/** eexec と charstring の暗号（§7.1）を解く */
export function decrypt(data: Uint8Array, key: number): Uint8Array {
  const out = new Uint8Array(data.length);
  let r = key;
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!;
    out[i] = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

const HEX = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/** eexec の部分が16進で書かれているか（最初の4バイトが16進の数字） */
function isHex(data: Uint8Array, at: number): boolean {
  for (let i = at; i < at + 4; i++) if (i >= data.length || !HEX(data[i]!)) return false;
  return true;
}

function fromHex(data: Uint8Array, at: number): Uint8Array {
  const out: number[] = [];
  let high = -1;
  for (let i = at; i < data.length; i++) {
    const c = data[i]!;
    if (c === 0x20 || c === 0x0d || c === 0x0a || c === 0x09) continue;
    if (!HEX(c)) break;
    const v = Number.parseInt(String.fromCharCode(c), 16);
    if (high < 0) high = v;
    else {
      out.push((high << 4) | v);
      high = -1;
    }
  }
  return Uint8Array.from(out);
}

/** PFB（区切りの見出しつき）を、見出しを除いてつなぐ */
function fromPfb(data: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let at = 0;
  while (at + 6 <= data.length && data[at] === 0x80 && (data[at + 1] === 1 || data[at + 1] === 2)) {
    const n = data[at + 2]! | (data[at + 3]! << 8) | (data[at + 4]! << 16) | (data[at + 5]! << 24);
    parts.push(data.subarray(at + 6, Math.min(data.length, at + 6 + n)));
    at += 6 + n;
  }
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const latin1 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
};
