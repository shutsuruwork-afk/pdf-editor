// 文書の字詰め（Phase 3：新しく打った字の字詰めを、元の組みに合わせる）。
//
// ページの字から、書体ごとに、同じ命令（Tj・TJ の1回）の中で続けて描いた2字の字詰めを集める：字の送り（字幅・
// 文字間・水平の倍率）とペンの動きの差を、TJ の数（1000 分の 1 em。正なら詰める）で。組版ソフト（pdfTeX・InDesign
// など）は、字の組ごとの字詰めを TJ の数で書くので、同じ字の組は、ページの中でいつも同じ値になる。
// 表に入れるのは、ページの中のどこでも同じ値（±2 まで）の組だけ：行の幅をそろえるために字間を変えた行・字ごとに
// 位置を決めた文書（字詰めでない丸めのずれ）の組は、値がばらつくので入らない。語の間（pdfTeX は、語の間も TJ の数で
// 書く：−250〜−500）は字詰めではないので、大きさが 200 を超える値は数えない。大きさ 3 未満は字詰めなし（0）。
// 調べ（docs/fonts.md）：論文と IRS の様式で、語の中の字の組の 10〜20% に字詰めがある（±27.8・Ve 100・Ta 111 など）。

import type { PdfFont } from "../font/font";
import type { TextChar } from "../text/extract";

/** 書体 → 字の組（"コード,コード"）→ 字詰め（TJ の数） */
export type KerningTable = ReadonlyMap<PdfFont, ReadonlyMap<string, number>>;

/** 字詰めとして数える大きさの上限（これより大きい値は語の間・位置の決め直し） */
const MAX_KERN = 200;
/** 同じ組の値のばらつきの許容 */
const SPREAD = 2;
/** これ未満は字詰めなし */
const MIN_KERN = 3;

const WHITESPACE = /^\s*$/u;
const known = new WeakMap<readonly TextChar[], KerningTable>();

/** ページの字 chars から、書体ごとの字詰めの表を作る（同じ配列には、作った表を返す） */
export function pageKerning(chars: readonly TextChar[]): KerningTable {
  const cached = known.get(chars);
  if (cached) return cached;
  const seen = new Map<PdfFont, Map<string, number[]>>();
  for (let i = 1; i < chars.length; i++) {
    const a = chars[i - 1]!;
    const b = chars[i]!;
    const run = a.run;
    if (b.run !== run || a.font !== b.font || a.font.vertical || WHITESPACE.test(a.text) || WHITESPACE.test(b.text)) continue;
    const scale = run.fontSize * run.hScale;
    if (!(Math.abs(scale) > 0)) continue;
    // 字の送り（字間を含む。語間は空白の字にだけ付くので、ここでは足さない）
    const expected = ((a.glyph.width / 1000) * run.fontSize + run.charSpacing) * run.hScale;
    const kern = Math.round((((expected - (b.pen[0] - a.pen[0])) / scale) * 1000) * 10) / 10;
    if (!Number.isFinite(kern) || Math.abs(kern) > MAX_KERN) continue;
    const byFont = seen.get(a.font) ?? seen.set(a.font, new Map()).get(a.font)!;
    const key = `${a.glyph.code},${b.glyph.code}`;
    (byFont.get(key) ?? byFont.set(key, []).get(key)!).push(kern);
  }
  const table = new Map<PdfFont, Map<string, number>>();
  for (const [font, pairs] of seen) {
    const out = new Map<string, number>();
    for (const [key, values] of pairs) {
      const lo = Math.min(...values);
      const hi = Math.max(...values);
      if (hi - lo > SPREAD) continue;
      const mean = values.reduce((s, v) => s + v, 0) / values.length;
      if (Math.abs(mean) >= MIN_KERN) out.set(key, Math.round(mean * 10) / 10);
    }
    if (out.size > 0) table.set(font, out);
  }
  known.set(chars, table);
  return table;
}

/** 書体 font で、コード a のすぐ後に b を描くときの字詰め（TJ の数。正なら詰める）。表になければ 0 */
export function kernOf(table: KerningTable, font: PdfFont, a: number, b: number): number {
  return table.get(font)?.get(`${a},${b}`) ?? 0;
}
