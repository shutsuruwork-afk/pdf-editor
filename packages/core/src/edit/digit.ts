import type { LineCell } from "./line";

/**
 * 同じ手本の数字 1 桁を同じ送りで直すとき、字の場所も区切り方も変わらない。
 * 元の行の字間・丸め・折り返しを引き継ぐ。同じ幅でも字の組で詰める欧文などには使わない。
 */
export function sameDigitPlace(old: LineCell, next: Pick<LineCell, "text" | "advance" | "blank">): boolean {
  if (old.chars.length !== 1 || old.blank || next.blank || !(old.advance > 0) || !Number.isFinite(old.advance) || old.advance !== next.advance) return false;
  return (/^[0-9]$/.test(old.text) && /^[0-9]$/.test(next.text)) || (/^[０-９]$/.test(old.text) && /^[０-９]$/.test(next.text));
}
