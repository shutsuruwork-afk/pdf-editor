// 行と選択の、小さな関数（画面の流れと、文書を持つ流れの両方で使う。core の重い部分を引き込まない）
import { linePoint, type EditableLine, type Position, type Vector } from "@pdf-editor/core";

/** 行の文字列（隙間は空白1つ） */
export const lineString = (line: EditableLine) => line.elements.map((e) => (e.kind === "cell" ? e.text : " ")).join("");

/**
 * 読む・写すための字：合字（ﬁ・ﬂ など。U+FB00〜FB06）を、読む人・探す人の打つ字に開く（「difﬁcult」を「difficult」で
 * 見つけられる・貼った先で探せる）。字の層（TextLayer）と、コピーの文字列に使う。文書の字は変えない
 */
export function plainText(text: string): string {
  return text.replace(LIGATURE, (c) => c.normalize("NFKC"));
}
const LIGATURE = /[\uFB00-\uFB06]/gu;

/**
 * plainText で開いた文字列と、その各位置（と終わり）の元の文字列での位置。開いた合字の2字目からは -1（そこで切れない）。
 * 開いた文字列で探した所を、文書の字の位置に戻すのに使う
 */
export function plainMap(text: string): { text: string; at: number[] } {
  let out = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const code = c.charCodeAt(0);
    const p = code >= 0xfb00 && code <= 0xfb06 ? c.normalize("NFKC") : c;
    for (let j = 0; j < p.length; j++) at.push(j === 0 ? i : -1);
    out += p;
  }
  at.push(text.length);
  return { text: out, at };
}

/** 行の形（基準線・両端・文字列）。同じ版の同じ行は、同じ形 */
export function lineKey(line: EditableLine): string {
  return `${line.baseline}|${line.stops[0]!}|${line.stops[line.stops.length - 1]!}|${lineString(line)}`;
}

/**
 * 画面の流れの、ページの写しの行の lineKey（写しの行は、届いた後に変えない：オブジェクトごとに覚える）。映しは、打つ
 * たびにページのすべての行の形を見る：字の多いページで、打つたびに作り直さない
 */
const viewKeys = new WeakMap<EditableLine, string>();
export function viewLineKey(line: EditableLine): string {
  let key = viewKeys.get(line);
  if (key === undefined) viewKeys.set(line, (key = lineKey(line)));
  return key;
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
