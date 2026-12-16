// キャレットと選択の動かし方（押す・なぞる・矢印・行の端・段落を選ぶ）。ページの行だけで決まる計算なので、編集の状態を
// 持つ worker（EditSession）と、画面の流れ（client.ts：worker の答えを待たずに、すぐ見せる）の両方が、この同じ関数で
// 決める（答えが食い違わない）。
import type { EditableLine, LineLock, Position, Vector } from "@pdf-editor/core";
import { ordered, samePosition } from "./lines";

/** 選択（session.ts の Selection と同じ形） */
export interface NavSelection {
  readonly page: number;
  readonly anchor: Position;
  readonly focus: Position;
}

/** 動かすのに要る、ページの行（PageEditor・ページの写しの PageView のどちらでも） */
export interface NavPage {
  readonly lines: readonly EditableLine[];
  readonly paragraphs: readonly (readonly number[])[];
  paragraphOf(line: number): number;
  locate(point: Vector, reach: number): { line: number; index: number } | null;
  neighbour(line: number, step: 1 | -1, s: number): { line: number; index: number } | null;
}

/**
 * 動かした結果。show：キャレット・選択を置き直す（字のない所のキャレットはやめる。locked なら、その行は編集できない
 * ことを知らせる）。set：選択だけを変える（なぞっているとき）。null：変わらない
 */
export type Nav = { readonly kind: "show"; readonly selection: NavSelection | null; readonly locked?: LineLock } | { readonly kind: "set"; readonly selection: NavSelection } | null;

const isSpace = (line: EditableLine, i: number) => {
  const e = line.elements[i];
  return !e || e.kind === "gap" || /^\s+$/u.test(e.text);
};

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
let japanese: Intl.Segmenter | undefined;
const MAX_WORD_TEXT = 4096;

function spaceSpan(line: EditableLine, i: number): { from: number; to: number } {
  const space = isSpace(line, i);
  let from = i;
  let to = i + 1;
  while (from > 0 && isSpace(line, from - 1) === space) from--;
  while (to < line.elements.length && isSpace(line, to) === space) to++;
  return { from, to };
}

/**
 * 空白で区切れない日本語などを、辞書の語の境目で分ける。字を選べるのは PDF の要素の境目だけ：
 * 辞書の境目が一つの字形の中にある・分け方が分からないときは、その字形一つに限る。
 */
function japaneseSpan(line: EditableLine, i: number): { from: number; to: number } | undefined {
  const cell = line.elements[i];
  if (cell?.kind !== "cell" || isSpace(line, i) || (!CJK.test(line.line.text) && !CJK.test(cell.text))) return;
  const { from, to } = spaceSpan(line, i);
  const one = { from: i, to: i + 1 };
  const offsets = [0];
  let text = "", hasJapanese = false, unsafe = false;
  for (let j = from; j < to; j++) {
    const e = line.elements[j]!;
    if (e.kind !== "cell") return;
    hasJapanese ||= CJK.test(e.text);
    if (e.blank || !e.text || text.length + e.text.length > MAX_WORD_TEXT) unsafe = true;
    if (unsafe) {
      if (hasJapanese) return one;
    } else {
      text += e.text;
      offsets.push(text.length);
    }
  }
  // 混じっている英数字だけの一続きの文字列は、前と同じように扱う。
  if (!hasJapanese) return;
  if (typeof Intl.Segmenter !== "function") return one;
  japanese ??= new Intl.Segmenter("ja", { granularity: "word" });
  const word = japanese.segment(text).containing(offsets[i - from]!);
  if (!word) return one;
  const low = offsets.indexOf(word.index), high = offsets.indexOf(word.index + word.segment.length);
  return low < 0 || high <= low ? one : { from: from + low, to: from + high };
}

/** 近いキャレットの境目が同じでも、境目の前後で押した字は異なる。 */
function pointedElement(line: EditableLine, at: number, point: Vector): number {
  const n = line.elements.length;
  if (at <= 0 || at >= n) return Math.max(0, Math.min(n - 1, at));
  const here = line.stops[at]!, previous = line.stops[at - 1]!;
  const along = point[0] * line.direction[0] + point[1] * line.direction[1];
  return (previous <= along && along < here) || (here < along && along <= previous) ? at - 1 : at;
}

const caretAt = (page: number, at: Position): NavSelection => ({ page, anchor: at, focus: at });

/** 押した：キャレットを置く（extend は選択を伸ばす、word は語、paragraph は段落を選ぶ） */
export function navPress(p: NavPage | null, page: number, point: Vector, reach: number, mode: "caret" | "extend" | "word" | "paragraph", current: NavSelection | null): Nav {
  const at = p?.locate(point, reach);
  if (!p || !at) return { kind: "show", selection: null };
  const line = p.lines[at.line]!;
  if (line.locked) return { kind: "show", selection: null, locked: line.locked };
  const here: Position = { line: at.line, index: at.index };
  let selection = caretAt(page, here);
  if (mode === "extend" && current && current.page === page) selection = { ...current, focus: here };
  else if (mode === "paragraph") selection = paragraphSelection(p, page, at.line);
  else if (mode === "word") {
    // 押した位置の語（空白でない字の続き）。空白の上なら、その空白の続き
    const n = line.elements.length;
    const i = Math.min(n - 1, Math.max(0, at.index - (at.index === n || (at.index > 0 && isSpace(line, at.index) && !isSpace(line, at.index - 1)) ? 1 : 0)));
    const { from, to } = japaneseSpan(line, pointedElement(line, at.index, point)) ?? spaceSpan(line, i);
    selection = { page, anchor: { line: at.line, index: from }, focus: { line: at.line, index: to } };
  }
  return { kind: "show", selection };
}

/** 押したまま動かした：選択を、ポインターにいちばん近い行の、いちばん近い境目まで伸ばす */
export function navDrag(p: NavPage | null, page: number, point: Vector, current: NavSelection | null): Nav {
  if (!current || current.page !== page || !p) return null;
  const focus = p.locate(point, Infinity);
  if (!focus || p.lines[focus.line]!.locked || samePosition(focus, current.focus)) return null;
  return { kind: "set", selection: { ...current, focus } };
}

/**
 * キャレットを、文の中で1つ（unit が word なら語の境目まで）動かす。行の端からは、読む順で隣の行の端へ
 * （行の切れ目も、境目の1つ）
 */
export function navMove(p: NavPage | null, sel: NavSelection | null, step: 1 | -1, extend: boolean, unit: "element" | "word"): Nav {
  const line = sel && p?.lines[sel.focus.line];
  if (!sel || !p || !line) return null;
  const n = line.elements.length;
  let focus = sel.focus;
  if (!extend && !samePosition(sel.anchor, sel.focus)) focus = ordered(sel)[step < 0 ? 0 : 1];
  else if (step < 0 ? focus.index <= 0 : focus.index >= n) {
    const next = p.lines[focus.line + step];
    if (next && !next.locked) focus = { line: focus.line + step, index: step < 0 ? next.elements.length : 0 };
  } else focus = { line: focus.line, index: unit === "word" ? wordEdge(line, focus.index, step) : focus.index + step };
  return { kind: "show", selection: { page: sel.page, focus, anchor: extend ? sel.anchor : focus } };
}

/** 行の中で、from から step の向きに、次の語の境目 */
export function wordEdge(line: EditableLine, from: number, step: 1 | -1): number {
  const n = line.elements.length;
  let i = from;
  if (step > 0) {
    while (i < n && isSpace(line, i)) i++;
    const span = japaneseSpan(line, i);
    if (span) return span.to;
    while (i < n && !isSpace(line, i)) i++;
  } else {
    while (i > 0 && isSpace(line, i - 1)) i--;
    const span = japaneseSpan(line, i - 1);
    if (span) return span.from;
    while (i > 0 && !isSpace(line, i - 1)) i--;
  }
  return i;
}

/** キャレットを、行の始まり・終わりへ */
export function navToEdge(p: NavPage | null, sel: NavSelection | null, edge: "start" | "end", extend: boolean): Nav {
  const line = sel && p?.lines[sel.focus.line];
  if (!sel || !line) return null;
  const focus = { line: sel.focus.line, index: edge === "start" ? 0 : line.elements.length };
  return { kind: "show", selection: { page: sel.page, focus, anchor: extend ? sel.anchor : focus } };
}

/** キャレットを、隣の行（step が 1 なら次、-1 なら前）へ。選択を伸ばしていて隣の行がなければ、行の端へ */
export function navLine(p: NavPage | null, sel: NavSelection | null, step: 1 | -1, extend: boolean): Nav {
  const line = sel && p?.lines[sel.focus.line];
  if (!sel || !p || !line) return null;
  const to = p.neighbour(sel.focus.line, step, line.stops[sel.focus.index]!);
  if (!to || p.lines[to.line]!.locked) return extend ? navToEdge(p, sel, step < 0 ? "start" : "end", true) : null;
  return { kind: "show", selection: { page: sel.page, focus: to, anchor: extend ? sel.anchor : to } };
}

/** キャレットのある段落の全体を選ぶ */
export function navParagraph(p: NavPage | null, sel: NavSelection | null): Nav {
  if (!sel || !p?.lines[sel.focus.line]) return null;
  return { kind: "show", selection: paragraphSelection(p, sel.page, sel.focus.line) };
}

/** 行 line のある段落の全体の選択 */
export function paragraphSelection(p: NavPage, page: number, line: number): NavSelection {
  const lines = p.paragraphs[p.paragraphOf(line)] ?? [line];
  const last = lines[lines.length - 1]!;
  return { page, anchor: { line: lines[0]!, index: 0 }, focus: { line: last, index: p.lines[last]!.elements.length } };
}
