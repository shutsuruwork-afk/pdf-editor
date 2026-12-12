// 文書の字詰め（Phase 3：新しく打った字の字詰めを、元の組みに合わせる）。
//
// ページの字から、書体ごとに、同じ命令（Tj・TJ の1回）の中で続けて描いた2字の字詰めを集める：字の送り（字幅・
// 文字間・水平の倍率）とペンの動きの差を、TJ の数（1000 分の 1 em。正なら詰める）で。組版ソフト（pdfTeX・InDesign
// など）は、字の組ごとの字詰めを TJ の数で書くので、同じ字の組は、ページの中でいつも同じ値になる。
// 字詰めは、ふつうの字間（字ごとの間を TJ の数で空けた行では、その空け方。たいていは 0）からのずれとして測る。
// 表に入れるのは、ページの中のどこでも同じ値（±2 まで）の組だけ：行の幅をそろえるために字間を変えた行・字ごとに
// 位置を決めた文書（字詰めでない丸めのずれ）の組は、値がばらつくので入らない。語の間（pdfTeX は、語の間も TJ の数で
// 書く：−250〜−500）は字詰めではないので、大きさが 200 を超える値は数えない。行の推定（text/layout.ts）が空白の字のない
// 語の区切りとした隙間（TextLine.gaps）も数えない：狭い語間（−150 など）を TJ の数で空けた文書では、語の間が 200 より
// 小さい（その値を字詰めとして覚えると、語の間の隙間を消しても字が動かない）。大きさ 3 未満は字詰めなし（0）。
// 調べ（docs/fonts.md）：論文と IRS の様式で、語の中の字の組の 10〜20% に字詰めがある（±27.8・Ve 100・Ta 111 など）。

import type { PdfFont } from "../font/font";
import type { TextChar, TextRun } from "../text/extract";
import type { TextLayout } from "../text/layout";

/** 書体 → 字の組（"コード,コード"）→ 字詰め（TJ の数） */
export type KerningTable = ReadonlyMap<PdfFont, ReadonlyMap<string, number>>;

/** 字詰めとして数える大きさの上限（これより大きい値は語の間・位置の決め直し） */
const MAX_KERN = 200;
/** 同じ組の値のばらつきの許容 */
const SPREAD = 2;
/** これ未満は字詰めなし */
const MIN_KERN = 3;
/** 命令の中の組がこれだけあれば、その命令のふつうの字間（中央値）から測る。少なければ、書体の */
const RUN_PAIRS = 6;

const WHITESPACE = /^\s*$/u;
const known = new WeakMap<readonly TextChar[], Map<TextLayout | null, KerningTable>>();

/**
 * ページの字 chars から、書体ごとの字詰めの表を作る（同じ配列には、作った表を返す）。layout は、chars から推定した行：
 * 語の区切りとした隙間を挟む2字は数えない（なければ、大きさだけで分ける）
 */
export function pageKerning(chars: readonly TextChar[], layout?: TextLayout): KerningTable {
  const cache = known.get(chars) ?? known.set(chars, new Map()).get(chars)!;
  const cached = cache.get(layout ?? null);
  if (cached) return cached;
  // 語の区切りとした隙間の両側の字（"添字,添字"。行の字は見える順で、区切りの字は隙間の右の字）
  const breaks = new Set<string>();
  for (const line of layout?.lines ?? []) {
    if (line.gaps.length === 0) continue;
    const gaps = new Set(line.gaps);
    line.chars.forEach((c, k) => {
      const left = line.chars[k - 1];
      if (left !== undefined && gaps.has(c)) breaks.add(`${Math.min(left, c)},${Math.max(left, c)}`);
    });
  }
  // 続く2字の組と、その TJ の数（語の間・位置の決め直しは除く）
  const pairs: { readonly font: PdfFont; readonly run: TextRun; readonly key: string; readonly value: number }[] = [];
  for (let i = 1; i < chars.length; i++) {
    const a = chars[i - 1]!;
    const b = chars[i]!;
    const run = a.run;
    if (b.run !== run || a.font !== b.font || a.font.vertical || WHITESPACE.test(a.text) || WHITESPACE.test(b.text)) continue;
    if (breaks.has(`${i - 1},${i}`)) continue;
    const scale = run.fontSize * run.hScale;
    if (!(Math.abs(scale) > 0)) continue;
    // 字の送り（字間を含む。語間は空白の字にだけ付くので、ここでは足さない）
    const expected = ((a.glyph.width / 1000) * run.fontSize + run.charSpacing) * run.hScale;
    const value = Math.round((((expected - (b.pen[0] - a.pen[0])) / scale) * 1000) * 10) / 10;
    if (!Number.isFinite(value) || Math.abs(value) > MAX_KERN) continue;
    pairs.push({ font: a.font, run, key: `${a.glyph.code},${b.glyph.code}`, value });
  }
  // 字詰めは、ふつうの字間（字ごとの間を TJ の数で空けた行では、その空け方）からのずれ：命令の中の組が多ければ命令の、
  // 少なければ書体の、TJ の数の中央値からの差。行の全体を同じだけ空けた行は、字詰めではない
  const byRun = new Map<TextRun, number[]>();
  const byFont = new Map<PdfFont, number[]>();
  for (const p of pairs) {
    (byRun.get(p.run) ?? byRun.set(p.run, []).get(p.run)!).push(p.value);
    (byFont.get(p.font) ?? byFont.set(p.font, []).get(p.font)!).push(p.value);
  }
  const median = (v: number[]) => [...v].sort((x, y) => x - y)[v.length >> 1]!;
  const runBase = new Map([...byRun].map(([r, v]) => [r, v.length >= RUN_PAIRS ? median(v) : null] as const));
  const fontBase = new Map([...byFont].map(([f, v]) => [f, median(v)] as const));
  const seen = new Map<PdfFont, Map<string, number[]>>();
  for (const p of pairs) {
    const kern = Math.round((p.value - (runBase.get(p.run) ?? fontBase.get(p.font)!)) * 10) / 10;
    const byKey = seen.get(p.font) ?? seen.set(p.font, new Map()).get(p.font)!;
    (byKey.get(p.key) ?? byKey.set(p.key, []).get(p.key)!).push(kern);
  }
  const table = new Map<PdfFont, Map<string, number>>();
  for (const [font, groups] of seen) {
    const out = new Map<string, number>();
    for (const [key, values] of groups) {
      const lo = Math.min(...values);
      const hi = Math.max(...values);
      if (hi - lo > SPREAD) continue;
      const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
      if (Math.abs(mean) >= MIN_KERN) out.set(key, Math.round(mean * 10) / 10);
    }
    if (out.size > 0) table.set(font, out);
  }
  cache.set(layout ?? null, table);
  return table;
}

/** 書体 font で、コード a のすぐ後に b を描くときの字詰め（TJ の数。正なら詰める）。なければ 0 */
export type Kern = (font: PdfFont, a: number, b: number) => number;

/** 表 table を引く Kern */
export const kernFrom =
  (table: KerningTable): Kern =>
  (font, a, b) =>
    kernOf(table, font, a, b);

/** 書体 font で、コード a のすぐ後に b を描くときの字詰め（TJ の数。正なら詰める）。表になければ 0 */
export function kernOf(table: KerningTable, font: PdfFont, a: number, b: number): number {
  return table.get(font)?.get(`${a},${b}`) ?? 0;
}
