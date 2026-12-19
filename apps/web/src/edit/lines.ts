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

/** 小さい出来事の表（元の字から長さの変わった所、消したハイフン）の、位置 at 以下の件数。 */
function through<T>(items: readonly T[], position: (item: T) => number, at: number): number {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (position(items[mid]!) <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 探すために合字を開く。位置を戻すために覚えるのは、文字数の変わった合字の所だけ。
 * 2字目から先では切れない（fromPlain は -1）。行末のハイフンは、その位置も読んだ字の数へ移す。
 */
export function preparePageSearch(raw: string, starts: readonly number[]): {
  text: string; fromPlain: (offset: number) => number; soft: number[];
} {
  const expanded: { raw: number; at: number; width: number; extra: number }[] = [];
  let extra = 0;
  const text = raw.replace(LIGATURE, (c, offset: number) => {
    const open = c.normalize("NFKC");
    const at = offset + extra;
    extra += open.length - 1;
    expanded.push({ raw: offset, at, width: open.length, extra });
    return open;
  });
  const fromPlain = (offset: number): number => {
    const near = expanded[through(expanded, (x) => x.at, offset) - 1];
    if (!near) return offset;
    if (offset === near.at) return near.raw;
    return offset < near.at + near.width ? -1 : offset - near.extra;
  };
  // 次の行のすぐ手前に残った、両側が字のハイフンだけ。行の中のハイフンはそのまま探す。
  const soft = new Set<number>();
  for (const start of starts) {
    const at = start - 1;
    if (at > 0 && HYPHEN.test(raw[at]!) && LETTER.test(raw[at - 1]!) && LETTER.test(raw[at + 1] ?? "")) {
      const before = expanded[through(expanded, (x) => x.raw, at) - 1];
      soft.add(at + (before?.extra ?? 0));
    }
  }
  return { text, fromPlain, soft: [...soft].sort((a, b) => a - b) };
}
const HYPHEN = /^[-\u2010]$/u;
const LETTER = /^\p{L}$/u;

/**
 * text の find の occurrence 番目（1 から。なければ、ちょうど1つのとき）の範囲。soft（行の終わりのハイフンの位置）は、
 * あってもなくても当たる：「fundamental」は「funda-mental」にも当たる（範囲はハイフンを含む）
 */
export function findIn(text: string, find: string, occurrence?: number, soft: readonly number[] = []): { from: number; to: number } | { status: "missing" } | { status: "ambiguous"; count: number } {
  if (find === "") return { status: "missing" };
  const found = new Map<number, number>();
  for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + 1)) found.set(at, at + find.length);
  if (soft.length > 0) {
    // ハイフンを抜いた文で探し、元の文の範囲に戻す（ハイフンをまたぐものだけ：またがないものは上で見つけた）
    const drops = [...new Set(soft)].filter((i) => Number.isInteger(i) && i >= 0 && i < text.length).sort((a, b) => a - b);
    const pieces: string[] = [], seams: number[] = [];
    let begin = 0;
    for (const at of drops) {
      pieces.push(text.slice(begin, at));
      seams.push(at - seams.length);
      begin = at + 1;
    }
    pieces.push(text.slice(begin));
    const bare = pieces.join("");
    const back = (offset: number) => offset + through(seams, (x) => x, offset);
    for (let at = bare.indexOf(find); at >= 0; at = bare.indexOf(find, at + 1)) {
      const from = back(at), to = back(at + find.length - 1) + 1;
      if (to - from > find.length && !found.has(from)) found.set(from, to);
    }
  }
  const all = [...found].sort((a, b) => a[0] - b[0]);
  if (occurrence === undefined && all.length > 1) return { status: "ambiguous", count: all.length };
  const hit = all[(occurrence ?? 1) - 1];
  return hit ? { from: hit[0], to: hit[1] } : { status: "missing" };
}

/**
 * 直しの、変わる所：find と replace の頭と終わりの、同じ字の数（重ならない。サロゲートの組は割らない）。AI は前後の字を
 * 添えて指すので（「主な評価軸（案）」→「主な評価軸（最終案）」）、人に見せる・印を付けるのは変わる所（「案」→「最終案」）
 */
export function changedPart(find: string, replace: string): { head: number; tail: number } {
  const max = Math.min(find.length, replace.length);
  let head = 0;
  while (head < max && find[head] === replace[head]) head++;
  if (head > 0 && /[\uD800-\uDBFF]/.test(find[head - 1]!)) head--;
  let tail = 0;
  while (tail < max - head && find[find.length - 1 - tail] === replace[replace.length - 1 - tail]) tail++;
  if (tail > 0 && /[\uDC00-\uDFFF]/.test(find[find.length - tail]!)) tail--;
  return { head, tail };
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
