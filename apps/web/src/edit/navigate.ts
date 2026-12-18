// キャレットと選択の動かし方（押す・なぞる・矢印・行の端・段落を選ぶ）。ページの行だけで決まる計算なので、編集の状態を
// 持つ worker（EditSession）と、画面の流れ（client.ts：worker の答えを待たずに、すぐ見せる）の両方が、この同じ関数で
// 決める（答えが食い違わない）。
import { neighbourLine, type EditableLine, type LineLock, type Position, type Vector } from "@pdf-editor/core";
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
  /** sheet があれば、そのページ（元のページの何枚目か）に載る行だけから */
  locate(point: Vector, reach: number, sheet?: number): { line: number; index: number } | null;
  neighbour(line: number, step: 1 | -1, s: number): { line: number; index: number } | null;
}

/**
 * 動かした結果。show：キャレット・選択を置き直す（字のない所のキャレットはやめる。locked なら、その行は編集できない
 * ことを知らせる）。set：選択だけを変える（なぞっているとき）。null：変わらない
 */
export type Nav = { readonly kind: "show"; readonly selection: NavSelection | null; readonly locked?: LineLock } | { readonly kind: "set"; readonly selection: NavSelection } | null;

const isSpace = (line: EditableLine, i: number) => {
  const e = line.elements[i];
  return !e || e.kind === "gap" || e.blank || /^\s+$/u.test(e.text);
};

/**
 * 行の要素を、語のまとまりに分ける：空白の続き（space）・語（word）・記号の続き（mark）。語の境目は Intl.Segmenter
 * （ブラウザが文の語を選ぶのと同じ決まり：UAX #29 と、語の間に空白のない和文などの辞書）で決めるので、語の後ろの
 * カンマ・句点は語に入らず、和文も語ごとに分かれる。ダブルクリックで選ぶ語と、語ごとの移動・削除が、これ1つを使う。
 * 境目が1つの要素（合字など）の中に落ちたら、その要素は前のまとまりに入れる。
 */
type Unit = { readonly from: number; readonly to: number; readonly kind: "space" | "word" | "mark" };
let segmenter: Intl.Segmenter | null | undefined;
function segments(text: string): { index: number; word: boolean }[] {
  if (segmenter === undefined) segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("ja", { granularity: "word" }) : null;
  if (segmenter) return Array.from(segmenter.segment(text), (x) => ({ index: x.index, word: x.isWordLike === true }));
  // Intl.Segmenter のないブラウザ：字・数字の続きを語にする（和文は、記号までが1つの語になる）
  return Array.from(text.matchAll(/\s+|[\p{L}\p{N}\p{M}_]+|[^\s\p{L}\p{N}\p{M}_]+/gu), (m) => ({ index: m.index, word: /^[\p{L}\p{N}\p{M}_]/u.test(m[0]) }));
}
export function wordUnits(line: EditableLine): Unit[] {
  const n = line.elements.length;
  // 要素ごとの文字列の始まり（空白の要素は空白1つ、文字列のない字は記号として数える）
  const starts: number[] = [];
  let text = "";
  for (let i = 0; i < n; i++) {
    const e = line.elements[i]!;
    starts.push(text.length);
    text += isSpace(line, i) ? " " : (e.kind === "cell" && e.text) || "\ufffd";
  }
  const out: Unit[] = [];
  const segs = segments(text);
  let from = 0;
  segs.forEach((seg, k) => {
    const end = segs[k + 1]?.index ?? text.length;
    let to = from;
    while (to < n && starts[to]! < end) to++;
    if (to === from) return;
    const kind = isSpace(line, from) ? "space" : seg.word ? "word" : "mark";
    const last = out[out.length - 1];
    // 空白・記号は、続きを1つにまとめる（語は、隣り合っても別）
    if (last && last.kind === kind && kind !== "word") out[out.length - 1] = { ...last, to };
    else out.push({ from, to, kind });
    from = to;
  });
  return out;
}

const caretAt = (page: number, at: Position): NavSelection => ({ page, anchor: at, focus: at });

/**
 * 押した：キャレットを置く（extend は選択を伸ばす、word は語、paragraph は段落を選ぶ）。sheet は、押したページ
 * （元のページの何枚目か）：そのページに載る行だけに置く
 */
export function navPress(p: NavPage | null, page: number, point: Vector, reach: number, mode: "caret" | "extend" | "word" | "paragraph", current: NavSelection | null, sheet?: number): Nav {
  const at = p?.locate(point, reach, sheet);
  if (!p || !at) return { kind: "show", selection: null };
  const line = p.lines[at.line]!;
  if (line.locked) return { kind: "show", selection: null, locked: line.locked };
  const here: Position = { line: at.line, index: at.index };
  let selection = caretAt(page, here);
  if (mode === "extend" && current && current.page === page) selection = { ...current, focus: here };
  else if (mode === "paragraph") selection = paragraphSelection(p, page, at.line);
  else if (mode === "word") {
    // 押した所の要素（ポインターの下の字。いちばん近い境目の、ポインターの側）を含む語。記号・空白の上なら、その続き
    const s = point[0] * line.direction[0] + point[1] * line.direction[1];
    const i = Math.min(line.elements.length - 1, Math.max(0, s < line.stops[at.index]! ? at.index - 1 : at.index));
    const unit = wordUnits(line).find((u) => i < u.to);
    if (unit) selection = { page, anchor: { line: at.line, index: unit.from }, focus: { line: at.line, index: unit.to } };
  }
  return { kind: "show", selection };
}

/**
 * 押したまま動かした：選択を、ポインターにいちばん近い行の、いちばん近い境目まで伸ばす。sheet は、ポインターのある
 * ページ（元のページの何枚目か）：そのページに載る行から選ぶ
 */
export function navDrag(p: NavPage | null, page: number, point: Vector, current: NavSelection | null, sheet?: number): Nav {
  if (!current || current.page !== page || !p) return null;
  const focus = p.locate(point, Infinity, sheet);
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

/** 行の中で、from から step の向きに、次の語の境目（空白を飛ばし、その先の語か記号の続きの端まで） */
export function wordEdge(line: EditableLine, from: number, step: 1 | -1): number {
  const units = wordUnits(line).filter((u) => u.kind !== "space");
  if (step > 0) return units.find((u) => u.to > from)?.to ?? line.elements.length;
  return units.reduce((edge, u) => (u.from < from ? u.from : edge), 0);
}

/** キャレットを、行の始まり・終わりへ */
export function navToEdge(p: NavPage | null, sel: NavSelection | null, edge: "start" | "end", extend: boolean): Nav {
  const line = sel && p?.lines[sel.focus.line];
  if (!sel || !line) return null;
  const focus = { line: sel.focus.line, index: edge === "start" ? 0 : line.elements.length };
  return { kind: "show", selection: { page: sel.page, focus, anchor: extend ? sel.anchor : focus } };
}

/**
 * 段落中を上下にたどるときは、短い行を飛ばさず、その段落の隣の行へ。横に離れた別の段や、字の上下の枠が
 * 大きく重なる添え字は、同じ段落にまとめられていても隣の行と断定せず、元の位置の判定に任せる。
 */
function paragraphNeighbour(p: NavPage, from: Position, line: EditableLine, step: 1 | -1, s: number): Position | null {
  const paragraph = p.paragraphs[p.paragraphOf(from.line)];
  const at = paragraph?.indexOf(from.line) ?? -1;
  const row = at < 0 ? undefined : paragraph?.[at + step];
  if (row === undefined) return null;
  const next = p.lines[row];
  if (!next) return null;
  const span = (l: EditableLine) => {
    const first = l.stops[0]!, last = l.stops[l.stops.length - 1]!;
    return [Math.min(first, last), Math.max(first, last)] as const;
  };
  const a = span(line), b = span(next);
  if (!(Math.min(a[1], b[1]) > Math.max(a[0], b[0]))) return null;
  const top = Math.max(line.baseline - line.ascent, next.baseline - next.ascent);
  const bottom = Math.min(line.baseline + line.descent, next.baseline + next.descent);
  const smaller = Math.min(line.ascent + line.descent, next.ascent + next.descent);
  if (!(smaller > 0) || bottom - top >= smaller / 2) return null;
  // 向き・距離の許し方と、字の境目を取る規則は、位置で隣を探すときと同じ。
  const to = neighbourLine([line, next], 0, step, s);
  return to ? { line: row, index: to.index } : null;
}

/** キャレットを、隣の行（step が 1 なら次、-1 なら前）へ。選択を伸ばしていて隣の行がなければ、行の端へ */
export function navLine(p: NavPage | null, sel: NavSelection | null, step: 1 | -1, extend: boolean): Nav {
  const line = sel && p?.lines[sel.focus.line];
  if (!sel || !p || !line) return null;
  const s = line.stops[sel.focus.index]!;
  const to = paragraphNeighbour(p, sel.focus, line, step, s) ?? p.neighbour(sel.focus.line, step, s);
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
