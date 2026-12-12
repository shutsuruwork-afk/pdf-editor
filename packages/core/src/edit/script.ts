// 打つ字の書体の選び方（Phase 3）：和文の字と欧文の字で、書体を分ける。
//
// Word などは、段落の字を、和文の字（漢字・かな・全角の記号）は和文の書体（MS 明朝など）、欧文の字（英字・数字・
// 半角の記号・空白）は欧文の書体（Century など）で書く。書き出した PDF では、和文の行の終わりの空白が欧文の書体の
// 字になり、行の終わりに打った漢字が、その欧文の書体で書けずに断られていた（対象の文書で、Word の和文の文書の
// 行の 13〜98%：docs/decisions.md 2026-12-12）。
// 打つ字の書き方（和文か欧文か）が、手本の字（消す最初の字・入れる位置の前の字）と違うときは、同じ段落の、同じ大きさ・
// 色・描き方の字のうち、書き方の同じ字のいちばん近いものを手本にする。書き方が同じときは、手本のまま（書けなければ、
// その書体に字形を足す：明朝の字を、近くのゴシックの書体で書いたりしない）。

import type { TextChar } from "../text/extract";

export type Script = "cjk" | "other";

/** 和文の字：漢字・かな・CJK の記号と句読点・全角の形・CJK の互換文字など。ほかは欧文（空白も） */
const CJK = /[ᄀ-ᇿ⺀-⿟⿰-〿぀-ㇿ㈀-鿿ꥠ-꥿가-퟿豈-﫿︰-﹏＀-￯\u{20000}-\u{3134f}]/u;

/** 字（1字）の書き方 */
export const scriptOf = (ch: string): Script => (CJK.test(ch) ? "cjk" : "other");

/** 2つの字が、同じ大きさ・色・描き方で描かれているか（手本を取り替えても、字の見た目の決まりが変わらない） */
export function sameStyle(a: TextChar, b: TextChar): boolean {
  const size = (c: TextChar) => (c.font.vertical ? Math.hypot(c.matrix[2], c.matrix[3]) : Math.hypot(c.matrix[0], c.matrix[1]));
  const [sa, sb] = [size(a), size(b)];
  if (!(Math.abs(sa - sb) <= 0.02 * Math.max(sa, sb))) return false;
  return (
    a.font.vertical === b.font.vertical &&
    a.renderMode === b.renderMode &&
    a.fillAlpha === b.fillAlpha &&
    a.strokeAlpha === b.strokeAlpha &&
    a.hidden === b.hidden &&
    JSON.stringify(a.fill) === JSON.stringify(b.fill) &&
    JSON.stringify(a.stroke) === JSON.stringify(b.stroke)
  );
}

/**
 * 打つ字 ch の手本を選ぶ。model は既定の手本（消す最初の字・入れる位置の前の字）、candidates は、同じ段落の、
 * 近い順の字（model を除く）。text は字の文字列、style は描いた字、writes はその手本で ch を書けるか。
 * 返すのは、書くのに使う手本（書けるもの）と、書けないときに字形を足す手本
 */
export function chooseModel<T>(
  ch: string,
  model: T,
  candidates: readonly T[],
  at: { readonly text: (m: T) => string; readonly style: (m: T) => TextChar; readonly writes: (m: T) => boolean; readonly blank: (m: T) => boolean },
): { readonly write: T | null; readonly supply: T } {
  const script = scriptOf(ch);
  const own = at.text(model);
  // 手本の字の書き方が同じ（空白の字は欧文として数える）：手本のまま
  if (own === "" || scriptOf([...own][0]!) === script) return { write: at.writes(model) ? model : null, supply: model };
  const style = at.style(model);
  const like = candidates.filter((m) => !at.blank(m) && at.text(m) !== "" && scriptOf([...at.text(m)][0]!) === script && sameStyle(at.style(m), style));
  const writer = like.find((m) => at.writes(m));
  if (writer) return { write: writer, supply: writer };
  if (at.writes(model)) return { write: model, supply: model };
  return { write: null, supply: like[0] ?? model };
}
