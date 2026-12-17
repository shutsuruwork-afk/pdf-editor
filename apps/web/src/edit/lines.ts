// 行と選択の、小さな関数（画面の流れと、文書を持つ流れの両方で使う。core の重い部分を引き込まない）
import { linePoint, type EditableLine, type Position, type Vector } from "@pdf-editor/core";

/** 行の文字列（隙間は空白1つ） */
export const lineString = (line: EditableLine) => line.elements.map((e) => (e.kind === "cell" ? e.text : " ")).join("");

/**
 * 読む・写すための字：合字（ﬁ・ﬂ など。U+FB00〜FB06）を、読む人・探す人の打つ字に開く（「difﬁcult」を「difficult」で
 * 見つけられる・貼った先で探せる）。字の層（TextLayer）と、コピーの文字列に使う。文書の字は変えない
 */
export function plainText(text: string): string {
  return text.replace(/[\uFB00-\uFB06]/gu, (c) => c.normalize("NFKC"));
}

/** 行の形（基準線・両端・文字列）。同じ版の同じ行は、同じ形 */
export function lineKey(line: EditableLine): string {
  return `${line.baseline}|${line.stops[0]!}|${line.stops[line.stops.length - 1]!}|${lineString(line)}`;
}

/** 行の枠（ユーザー空間の4点）。字のはみ出し（アクセント・斜体）のぶん、字の大きさの 0.2 倍だけ広げる */
export function lineQuad(line: EditableLine): Vector[] {
  const margin = 0.2 * line.line.size;
  const [from, to] = [line.stops[0]! - margin, line.stops[line.stops.length - 1]! + margin];
  const [top, bottom] = [line.baseline - line.ascent - margin, line.baseline + line.descent + margin];
  return [linePoint(line, from, top), linePoint(line, to, top), linePoint(line, to, bottom), linePoint(line, from, bottom)];
}

export const samePosition = (a: Position, b: Position) => a.line === b.line && a.index === b.index;
const precedes = (a: Position, b: Position) => a.line < b.line || (a.line === b.line && a.index < b.index);
/** 選択の、読む順で前の端と後ろの端 */
export const ordered = (sel: { readonly anchor: Position; readonly focus: Position }): [Position, Position] => (precedes(sel.focus, sel.anchor) ? [sel.focus, sel.anchor] : [sel.anchor, sel.focus]);
