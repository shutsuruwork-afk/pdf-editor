// グリフ名から Unicode（§9.10.2）。Adobe Glyph List の仕様（AGL Specification の
// "Mapping a glyph name to a Unicode character sequence"）どおりに読む。

import { AGL, ZAPF_DINGBATS } from "./data/glyphlist";

let agl: Map<string, string> | null = null;
let dingbats: Map<string, string> | null = null;

function table(src: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of src.split("\n")) {
    const i = line.indexOf(";");
    if (i < 0) continue;
    out.set(line.slice(0, i), String.fromCodePoint(...line.slice(i + 1).split(" ").map((h) => Number.parseInt(h, 16))));
  }
  return out;
}

const UNI = /^uni((?:[0-9A-F]{4})+)$/;
const U = /^u([0-9A-F]{4,6})$/;

/**
 * グリフ名の Unicode。分からなければ ""。zapfDingbats は ZapfDingbats 書体（a1 などの名前）のとき。
 * - 最初の "." から後ろは捨てる（"a.sc" は "a"）。"_" で区切ったそれぞれを読んでつなぐ（"f_f_i" は "ffi"）。
 * - 表にない名前は "uniXXXX…"（4桁ずつ）・"uXXXX"〜"uXXXXXX"。16進は大文字だけ、サロゲートの範囲は無効。
 */
export function glyphUnicode(name: string, zapfDingbats = false): string {
  const dot = name.indexOf(".");
  const base = dot < 0 ? name : name.slice(0, dot);
  let out = "";
  for (const part of base.split("_")) out += componentUnicode(part, zapfDingbats);
  return out;
}

/** 名前を Adobe Glyph List の表だけで引いた Unicode（"." や "_" で区切らず、"uniXXXX" も読まない）。なければ "" */
export function aglUnicode(name: string): string {
  agl ??= table(AGL);
  return agl.get(name) ?? "";
}

function componentUnicode(part: string, zapfDingbats: boolean): string {
  if (part === "") return "";
  if (zapfDingbats) {
    dingbats ??= table(ZAPF_DINGBATS);
    const d = dingbats.get(part);
    if (d !== undefined) return d;
  }
  agl ??= table(AGL);
  const a = agl.get(part);
  if (a !== undefined) return a;
  let m = UNI.exec(part);
  if (m) {
    let s = "";
    for (let i = 0; i < m[1]!.length; i += 4) {
      const v = Number.parseInt(m[1]!.slice(i, i + 4), 16);
      if (v >= 0xd800 && v <= 0xdfff) return "";
      s += String.fromCharCode(v);
    }
    return s;
  }
  m = U.exec(part);
  if (m) {
    const v = Number.parseInt(m[1]!, 16);
    if ((v >= 0xd800 && v <= 0xdfff) || v > 0x10ffff) return "";
    return String.fromCodePoint(v);
  }
  return "";
}

let names: Map<string, string> | null = null;

/**
 * 字（Unicode の1字）のグリフ名：Adobe Glyph List の名前（同じ字に名前が複数あれば表の最初のもの）、なければ
 * "uniXXXX"（基本多言語面）・"uXXXXX"。どれも glyphUnicode で同じ字に戻る。
 */
export function glyphNameOf(ch: string): string {
  const point = ch.codePointAt(0);
  if (point === undefined || ch.length !== (point > 0xffff ? 2 : 1)) throw new Error("glyphNameOf: not one character");
  if (!names) {
    agl ??= table(AGL);
    names = new Map();
    for (const [name, u] of agl) if (!names.has(u) && glyphUnicode(name) === u) names.set(u, name);
  }
  const hex = point.toString(16).toUpperCase().padStart(4, "0");
  return names.get(ch) ?? (point <= 0xffff ? `uni${hex}` : `u${hex}`);
}
