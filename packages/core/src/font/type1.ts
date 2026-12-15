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
  /** Private の /Subrs（暗号を解く前のバイト列。番号の順。ない番号は空） */
  readonly subrs: readonly Uint8Array[];
  readonly fontMatrix: readonly number[] | null;
  /** ライセンスの印（FontInfo の /FSType。OpenType の fsType を写したもの。src/font/license.ts）。なければ null */
  readonly fsType: number | null;
  readonly problems: readonly string[];
}

const EEXEC_KEY = 55665;
export const CHARSTRING_KEY = 4330;

export function parseType1(input: Uint8Array): Type1Program {
  return readType1(input, false);
}

/** 起動時のライセンス通知専用。平文だけから制限なしと言い切れる Type 1 では、字形を読まない。
 * 実際に字を読む・編集に使うフォントでは必ず parseType1 の全処理を使う。 */
export function parseType1ForNotice(input: Uint8Array): Type1Program | null {
  return readType1(input, true);
}

function readType1(input: Uint8Array, onlyNotice: false): Type1Program;
function readType1(input: Uint8Array, onlyNotice: true): Type1Program | null;
function readType1(input: Uint8Array, onlyNotice: boolean): Type1Program | null {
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

  // /FSType is interpreted only from this very same clear prefix below. Do
  // not shortcut an ambiguous statement, a different format, or a prefix
  // without the conventional currentfile eexec boundary and a cipher body.
  if (onlyNotice && eexec && /^%!(?:PS-AdobeFont-1\.0:|FontType1-1\.0:)/.test(clear) &&
      /\bcurrentfile[\x09-\x0d ]+$/.test(clear)) {
    const marks = clear.match(/\/FSType\b/g)?.length ?? 0;
    const at = privateOffset(data, eexec.index);
    if ((marks === 0 || (marks === 1 && fsType === 0)) && at + (isHex(data, at) ? 8 : 4) <= data.length) return null;
  }

  let privatePart = "";
  if (!eexec) problems.push("no eexec section");
  else {
    const at = privateOffset(data, eexec.index);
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
  const subrs = readSubrs(privatePart);
  return { name, encoding, charStrings, lenIV, subrs, fontMatrix, fsType, problems };
}

function privateOffset(data: Uint8Array, eexecAt: number): number {
  let at = eexecAt + 5;
  while (at < data.length && (data[at] === 0x20 || data[at] === 0x0d || data[at] === 0x0a || data[at] === 0x09)) at++;
  return at;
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
  // 名前は空でもよい（"/" だけ。PostScript の名前として正しく、コーパスにある）
  const entry = /\/([^\s/[\]{}()<>%]*)\s+(\d+)\s+(\S+) /y;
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

/** /Subrs n array  dup <番号> <長さ> RD <バイト列> NP … */
function readSubrs(text: string): Uint8Array[] {
  const start = /\/Subrs\s+(\d+)\s+array\b/.exec(text);
  if (!start) return [];
  const count = Math.min(Number(start[1]), 65536);
  const out: Uint8Array[] = Array.from({ length: count }, () => new Uint8Array(0));
  const entry = /dup\s+(\d+)\s+(\d+)\s+(\S+) /y;
  let at = start.index + start[0].length;
  for (;;) {
    const next = text.indexOf("dup", at);
    if (next < 0) break;
    // 間に /CharStrings などが来たら終わり
    if (/\/CharStrings\b|\bend\b|\bdef\b|\breadonly\b/.test(text.slice(at, next)) && out.some((s) => s.length > 0)) break;
    entry.lastIndex = next;
    const m = entry.exec(text);
    if (!m) {
      at = next + 3;
      continue;
    }
    const index = Number(m[1]);
    const length = Number(m[2]);
    const from = next + m[0].length;
    if (from + length > text.length) break;
    if (index < count) out[index] = Uint8Array.from(text.slice(from, from + length), (ch) => ch.charCodeAt(0));
    at = from + length;
  }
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
  return hexSpan(data, at).bytes;
}

/** 16進で書いた部分のバイト列と、その終わり（16進の数字でも空白でもない最初の位置） */
function hexSpan(data: Uint8Array, at: number): { bytes: Uint8Array; end: number } {
  const out: number[] = [];
  let high = -1;
  let i = at;
  for (; i < data.length; i++) {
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
  return { bytes: Uint8Array.from(out), end: i };
}

/**
 * プログラムを、平文の部分（eexec と続く空白まで）・暗号化した部分（2進。16進なら直したもの）・終わりの部分（0 の並びと
 * cleartomark）に分ける（字形を書き足すため：type1-write.ts）。lengths はストリームの /Length1・/Length2：平文の部分の
 * 長さが eexec の位置と合えば、暗号化した部分の終わりをそれで決める。合わなければ、終わりの 0 の並びを探す
 */
export function type1Sections(input: Uint8Array, lengths?: { readonly length1?: number; readonly length2?: number }): { clear: Uint8Array; encrypted: Uint8Array; trailer: Uint8Array; hex: boolean } {
  const pfb = input[0] === 0x80 && input[1] === 0x01;
  const data = pfb ? fromPfb(input) : input;
  const text = latin1(data);
  const eexec = /\beexec\b/.exec(text);
  if (!eexec) throw new FontFormatError("Type 1: no eexec section");
  let at = eexec.index + 5;
  while (at < data.length && (data[at] === 0x20 || data[at] === 0x0d || data[at] === 0x0a || data[at] === 0x09)) at++;
  // 終わりの部分：最後の cleartomark の前の、0 と空白の並び（16進の部分は、0 の並びを数字と読まないよう、その前まで）
  const mark = text.lastIndexOf("cleartomark");
  let trailerStart = data.length;
  if (mark > at) {
    trailerStart = mark;
    while (trailerStart > at && "0\r\n\t ".includes(text[trailerStart - 1]!)) trailerStart--;
  }
  if (isHex(data, at)) {
    const { bytes, end } = hexSpan(data.subarray(0, trailerStart), at);
    return { clear: data.subarray(0, at), encrypted: bytes, trailer: data.subarray(end), hex: true };
  }
  // 暗号化した部分の始まりは、読むとき（parseType1）と同じ：eexec と続く空白のあと。終わりは /Length1 + /Length2
  // （平文の部分の長さが eexec の位置と合うとき）
  const { length1, length2 } = lengths ?? {};
  if (!pfb && length1 !== undefined && length2 !== undefined && length1 >= eexec.index + 5 && length1 <= at && length2 > 0 && length1 + length2 > at && length1 + length2 <= data.length) {
    return { clear: data.subarray(0, at), encrypted: data.subarray(at, length1 + length2), trailer: data.subarray(length1 + length2), hex: false };
  }
  return { clear: data.subarray(0, at), encrypted: data.subarray(at, trailerStart), trailer: data.subarray(trailerStart), hex: false };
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
