// 字に付いた飾り：段落の行の、字の並びに端のそろった図形（下線・取り消し線・地の色・囲み）と、注釈の範囲（リンク・
// 蛍光ペン）。字と一緒に動く：段落を組み直した後、飾りの字のある行ごとに、その字の範囲へ作り直す
// （設計と実測は docs/decisions.md の「飾りは字に付く」）。
//
// 見分け方（組む前の配置から読む。作り直した飾りは、字の境目にそろっているので、次の編集でも同じ字に付いていると読める）：
//   - 図形：経路の部分（m・re ごと）が、どれも、行の向きにそろった矩形か、行の向きの線分。行の高さの中にあり、両端が、
//     行の要素（字・空白）の境目に、字の大きさの 0.05 倍の内でそろう。隣の要素と重なる所（約物を詰めた行）では、
//     重なりのどこでも境目。
//   - 注釈：範囲（/QuadPoints の四角。なければ /Rect）が、行の字の中ほどを覆い、両端が、字の大きさの 0.25 倍の内で、
//     要素の境目にそろう（リンクの範囲は、字の周りに余白を取ってある）。
//   - ほかの行の字の中ほどまで覆うもの（2行を囲む枠・地の色）は、その行の飾りではない。
//   そろわないもの（書式の罫線・表の罫線・行の端から端までを覆う目次のリンク）は、字に付いていない：動かさない。
//   迷ったら付けない（付けなければ、今までどおり、その場に残る）。
//   付いているかどうかは、段落を初めて直すときに決めて、覚える（Composed.decor）：その後は、覚えた飾りだけが付く。
//   字が動いた後の配置から決め直さない（付いていなかった範囲が、伸びた字の端にそろって、付いたことになる：打って
//   消しても、戻らない）。覚えた飾りは、境目のぎりぎりでも付く（作り直した数の、最後の桁の違いで外さない）。
// 飾りの字：
//   - 読んだときに覆っていた要素（中ほどが、範囲の中にある）。覚えた「覆っていない字」（下）も。
//   - 打った字は、打った所の飾りを受け継ぐ（書体・色と同じ）：消した最初の字の飾り。消さずに入れたなら、すぐ前の
//     要素（字か、飾りの掛かった空白）の飾り。段落の始まりでは、すぐ後ろの字の飾り。行の切れ目の所（行の終わりの
//     空白の後ろ・行の始まり）では、切れ目をまたいで続く飾り（前の字と後ろの字を、同じ飾りか、同じ見た目の飾りが
//     覆う）だけ：行の端の空白に、飾りが掛かっていたかは、分からない。
//     段落の終わり（最後の字の後ろの、行の端の空白の後ろ）では、段落の始まりから続く飾り（最後の字と、段落の最初の
//     字を、同じ飾りか、同じ見た目の飾りが覆う）だけ。間の空白は、元は飾りがなくても、後ろに飾りの字が続くあいだ
//     だけ、その飾りに入れる（覚える：打った字を消せば、元の飾りに戻る）。段落の終わりに空白を置いて書き出す作り方
//     では、段落じゅうの下線が、最後の字で止まり、空白には掛からない（#54）。
//   - 行の切れ目をまたいで続いていた飾り（前の行の最後の字と、次の行の最初の字が、同じ飾りか、同じ見た目の飾りの字）
//     の、切れ目の空白：前の飾りのもの（行の端の空白には、掛けていないのが普通。同じ行に並べば、間が空く）。
// 作り直し：行ごとに、飾りの字の続きを、1つの部分にする（端の余白と、ベースラインからの高さは、元のまま）。
// 行の端の空白には掛けない（元から掛けてあった飾りは、掛ける）。ただし、飾りの終わりの空白（最後の字より後ろ。打った
// 空白か、元から掛けてあった空白）には、行の端でも掛ける：続けて打つ字が、飾りを受け継ぐ（1字ずつ打っても、まとめて
// 入れても、同じになる）。元の行のまま・同じ字を覆う部分は、数を変えない。
// 部分のすべては書けない飾り（外観を持つ注釈は、四角1つ）は、いちばん長い部分へ動かし、覆えなかった字を覚える
// （Composed.decor の beyond）：飾りの字は、覆っている字と、覚えた字。字が1つの行に戻れば、また、すべてを覆う。

import type { EditableLine, LineElement } from "./line";
import type { Vector } from "../text/layout";

/** 行の向き（s）と行送りの向き（t）での矩形 */
export interface DecorRect {
  readonly s0: number;
  readonly s1: number;
  readonly t0: number;
  readonly t1: number;
}

/** 飾りかもしれないもの */
export interface DecorCandidate {
  readonly kind: "shape" | "annotation";
  /** 図形（PageText の shapes の番号）か、注釈（annotations() の番号） */
  readonly index: number;
  /** 部分ごとの頂点（ユーザー空間。x y の並び）：図形は経路の部分、注釈は範囲の四角 */
  readonly parts: readonly (readonly number[])[];
  /** 線の太さの半分：見える範囲は、経路より、これだけ外まで */
  readonly half: number;
  /** 見た目（色・太さ・リンクの行き先…）：同じ見た目で、行をまたいで続く飾りは、1つの飾りの続き */
  readonly style: string;
  /** 前の編集で、字に付いていた（覚えた飾り）：境目のぎりぎりでも付く */
  readonly known?: boolean;
}

/** 飾りの部分：1つの行の、続いた要素（from 〜 to − 1）を覆う */
export interface DecorPiece {
  /** 行（渡した lines の添字） */
  readonly line: number;
  readonly from: number;
  readonly to: number;
  /** 経路・範囲の矩形（線の太さを含まない） */
  readonly rect: DecorRect;
  /** 端の余白：矩形の始まり − 最初の要素の始まり、矩形の終わり − 最後の要素の終わり */
  readonly padStart: number;
  readonly padEnd: number;
  /** ベースラインからの高さ（行送りの向き。下が正） */
  readonly rise0: number;
  readonly rise1: number;
}

/** 字に付いた飾り */
export interface Decoration extends DecorCandidate {
  /** 部分（parts と同じ順） */
  readonly pieces: readonly DecorPiece[];
  /** 行の端の空白にも掛けてある（行の始まりの空白か、最後でない部分の、行の終わりの空白） */
  readonly hang: boolean;
}

const blank = (e: LineElement): boolean => e.kind === "gap" || e.blank || /^\s*$/u.test(e.text);
const startOf = (e: LineElement): number => e.start;
/** 要素の終わり：空白は、次の要素の始まりまで（語の間を広げた行では、空白も広がっている） */
const endOf = (elements: readonly LineElement[], k: number): number => {
  const e = elements[k]!;
  const next = elements[k + 1];
  return blank(e) && next ? next.start : e.start + (e.kind === "gap" ? e.width : e.advance);
};

/**
 * 字（か空白）の終わりの境目：送りの終わり end。次の要素が、送りの途中から始まる（約物を詰めた行）なら、次の要素の
 * 始まり（字の原点より前へは戻らない）
 */
const endAt = (e: { readonly start: number }, end: number, next: number | undefined): number => (next !== undefined && next < end ? Math.max(e.start, next) : end);

/** 行の要素の、中ほどの位置と、字（空白でないもの）の数（行ごとに、1回だけ作る：字ごとにリンクのある文書でも、遅くしない） */
interface Marks {
  readonly centres: readonly number[];
  /** 要素 k より前の、字の数（長さは、要素の数 + 1） */
  readonly inks: readonly number[];
  /** 最初と最後の字（要素の番号。なければ -1） */
  readonly first: number;
  readonly last: number;
  /** 中ほどの位置が、要素の順に増える（左から右の行）：範囲の中の要素を、二分して探せる */
  readonly sorted: boolean;
}
const marks = new WeakMap<EditableLine, Marks>();
function marksOf(l: EditableLine): Marks {
  let m = marks.get(l);
  if (!m) {
    // 行の終わりの隙間（字のない空白）は、文書にない（編集器が覚えているだけ：line.ts の withHeld）：飾りは掛からない
    let count = l.elements.length;
    while (count > 0 && l.elements[count - 1]!.kind === "gap") count--;
    const elements = l.elements.slice(0, count);
    const centres = elements.map((e, k) => (startOf(e) + endOf(elements, k)) / 2);
    const inks = [0];
    let [first, last] = [-1, -1];
    elements.forEach((e, k) => {
      const ink = !blank(e);
      inks.push(inks[k]! + (ink ? 1 : 0));
      if (ink) [first, last] = [first < 0 ? k : first, k];
    });
    m = { centres, inks, first, last, sorted: centres.every((c, k) => k === 0 || c > centres[k - 1]!) };
    marks.set(l, m);
  }
  return m;
}
/** 中ほどが s0 と s1 の間（端は含まない）にある要素の範囲 [from, to)。続いていなければ null */
function within(m: Marks, s0: number, s1: number): readonly [number, number] | null {
  const c = m.centres;
  if (m.sorted) {
    // 最初の、c > s0 の要素と、最初の、c >= s1 の要素
    const bound = (limit: number, over: (v: number) => boolean) => {
      let [lo, hi] = [0, c.length];
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (over(c[mid]!)) hi = mid;
        else lo = mid + 1;
      }
      return lo;
    };
    const [from, to] = [bound(s0, (v) => v > s0), bound(s1, (v) => v >= s1)];
    return from < to ? [from, to] : null;
  }
  let [from, to] = [-1, -1];
  c.forEach((v, k) => {
    if (!(v > s0 && v < s1)) return;
    if (from < 0) from = k;
    to = k + 1;
  });
  if (from < 0) return null;
  for (let k = from; k < to; k++) if (!(c[k]! > s0 && c[k]! < s1)) return null;
  return [from, to];
}

/**
 * 候補のうち、行 lines（同じ向き direction・normal の行）の字に付いているもの。部分が1つでも付かなければ、
 * 付いていない。around は、ページの行（lines も含む）：ほかの行の字まで覆う部分は、付かない
 */
export function findDecorations(lines: readonly EditableLine[], direction: Vector, normal: Vector, candidates: readonly DecorCandidate[], around: readonly EditableLine[] = lines): Decoration[] {
  // ほかの行の、字の中ほどの高さ（同じ向きの行だけ）
  const others = around.flatMap((l) => {
    const parallel = l.direction[0] * direction[0] + l.direction[1] * direction[1] > 0 && Math.abs(l.direction[0] * direction[1] - l.direction[1] * direction[0]) <= 1e-3;
    return parallel && l.elements.length > 0 ? [{ line: l, centre: l.baseline - 0.3 * l.line.size }] : [];
  });
  const out: Decoration[] = [];
  for (const candidate of candidates) {
    const pieces: DecorPiece[] = [];
    for (const points of candidate.parts) {
      const rect = rectOf(points, direction, normal, candidate.kind === "shape");
      const piece = rect && attach(lines, rect, candidate, others);
      if (!piece) break;
      pieces.push(piece);
    }
    if (pieces.length === 0 || pieces.length !== candidate.parts.length) continue;
    // 同じ行に、2つの部分が重なって付くことはない
    if (pieces.some((p, i) => pieces.some((q, j) => j < i && q.line === p.line && q.from < p.to && p.from < q.to))) continue;
    // 最後の部分（読む順）の、行の終わりの空白は、飾りの終わりの空白：行の端に掛ける飾り、とは読まない
    const last = pieces.reduce((a, b) => (b.line > a.line || (b.line === a.line && b.from > a.from) ? b : a));
    const hang = pieces.some((p) => {
      const m = marksOf(lines[p.line]!);
      return m.first >= 0 && (p.from < m.first || (p !== last && p.to - 1 > m.last));
    });
    out.push({ ...candidate, pieces, hang });
  }
  return out;
}

/** 頂点が、行の向きにそろった矩形（か、行の向きの線分）を作るなら、その矩形 */
function rectOf(points: readonly number[], d: Vector, n: Vector, path: boolean): DecorRect | null {
  const count = points.length / 2;
  if (count < 2 || !Number.isInteger(count)) return null;
  const s: number[] = [];
  const t: number[] = [];
  for (let i = 0; i < count; i++) {
    s.push(points[2 * i]! * d[0] + points[2 * i + 1]! * d[1]);
    t.push(points[2 * i]! * n[0] + points[2 * i + 1]! * n[1]);
  }
  if (![...s, ...t].every(Number.isFinite)) return null;
  const rect = { s0: Math.min(...s), s1: Math.max(...s), t0: Math.min(...t), t1: Math.max(...t) };
  const eps = 1e-6 * Math.max(1, rect.s1 - rect.s0, rect.t1 - rect.t0);
  if (!(rect.s1 - rect.s0 > eps)) return null;
  if (count === 2) return rect.t1 - rect.t0 <= eps ? rect : null;
  // 四隅を、1つずつ通る（経路は、辺に沿って回る。5つ目は、始まりに戻る点）
  if (count > 5 || count < 4 || !(rect.t1 - rect.t0 > eps)) return null;
  const corner = (i: number) => {
    const u = Math.abs(s[i]! - rect.s0) <= eps ? 0 : Math.abs(s[i]! - rect.s1) <= eps ? 1 : -1;
    const v = Math.abs(t[i]! - rect.t0) <= eps ? 0 : Math.abs(t[i]! - rect.t1) <= eps ? 1 : -1;
    return u < 0 || v < 0 ? -1 : 2 * v + u;
  };
  const corners = Array.from({ length: count }, (_, i) => corner(i));
  if (corners.some((c) => c < 0) || new Set(corners.slice(0, 4)).size !== 4 || (count === 5 && corners[4] !== corners[0])) return null;
  // 経路は、隣の隅へ進む（対角へ進むのは、矩形でない）。注釈の四角は、隅の順が決まっていない
  if (path) for (let i = 1; i < count; i++) if ((corners[i]! ^ corners[i - 1]!) === 3) return null;
  return rect;
}

/** 矩形を、行に付ける：行の高さの中にあり、両端が、要素の境目にそろう。付かなければ null */
function attach(lines: readonly EditableLine[], rect: DecorRect, candidate: DecorCandidate, others: readonly { readonly line: EditableLine; readonly centre: number }[]): DecorPiece | null {
  let best: DecorPiece | null = null;
  let nearest = Infinity;
  const [v0, v1] = [rect.t0 - candidate.half, rect.t1 + candidate.half];
  const mid = (v0 + v1) / 2;
  lines.forEach((l, line) => {
    const size = l.line.size;
    // 覚えた飾りは、境目のぎりぎりでも付く
    const slack = candidate.known ? 1e-6 * Math.max(1, size) : 0;
    const [top, bottom] = [l.baseline - l.ascent, l.baseline + l.descent];
    if (candidate.kind === "shape") {
      // 行の高さの中（下線は、下の端より少し下まで）。行の高さより、ずっと高いものは、行の飾りではない
      if (!(mid >= top - 0.1 * size - slack && mid <= bottom + 0.3 * size + slack) || v1 - v0 > bottom - top + 0.7 * size + slack) return;
    } else {
      // 範囲が、字の中ほどを覆う。2行より高い範囲は、行の飾りではない
      const centre = l.baseline - 0.3 * size;
      if (!(centre > v0 && centre < v1) || v1 - v0 > bottom - top + size + slack) return;
    }
    const tol = (candidate.kind === "shape" ? 0.05 : 0.25) * size + slack;
    const elements = l.elements;
    // 覆う要素（中ほどが、範囲の中にある）は続いている（字は、行の向きに並ぶ）。字（空白でないもの）が1つはある
    const m = marksOf(l);
    const range = within(m, rect.s0, rect.s1);
    if (!range) return;
    const [from, to] = range;
    if (m.inks[to]! === m.inks[from]!) return;
    // 隣の要素と重なる所（和文の約物を詰めた行：「。」の送りの途中から、次の空白が始まる）では、重なりのどこでも境目。
    // 端の余白は、始まりは最初の要素の始まりから、終わりは次の要素の始まりから測る（作り直すときと同じ：endAt）
    const [a, last] = [startOf(elements[from]!), endOf(elements, to - 1)];
    const before = from > 0 ? endOf(elements, from - 1) : a;
    const b = endAt(elements[to - 1]!, last, to < elements.length ? startOf(elements[to]!) : undefined);
    const near = (v: number, lo: number, hi: number) => v >= lo - tol && v <= hi + tol;
    if (!near(rect.s0, a, Math.max(a, Math.min(before, endOf(elements, from)))) || !near(rect.s1, b, last)) return;
    const distance = Math.abs(mid - l.baseline);
    if (distance >= nearest) return;
    nearest = distance;
    best = { line, from, to, rect, padStart: rect.s0 - a, padEnd: rect.s1 - b, rise0: rect.t0 - l.baseline, rise1: rect.t1 - l.baseline };
  });
  if (!best) return null;
  // ほかの行の字の中ほどまで覆う（2行を囲む枠・地の色）なら、この行の飾りではない。覚えた飾りは、字に付いている
  // と分かっている（足した行が、隣の行に重なっていても）
  if (candidate.known) return best;
  const home = lines[(best as DecorPiece).line]!;
  for (const o of others) {
    if (o.line === home || !(o.centre > v0 && o.centre < v1)) continue;
    const m = marksOf(o.line);
    if (m.sorted) {
      const range = within(m, rect.s0, rect.s1);
      if (range && m.inks[range[1]]! > m.inks[range[0]]!) return null;
    } else if (m.centres.some((c, k) => c > rect.s0 && c < rect.s1 && m.inks[k + 1]! > m.inks[k]!)) return null;
  }
  return best;
}

/** 組んだ後の行 */
export interface DecorRow<T> {
  readonly baseline: number;
  /** 置いた場所が、元の行の場所なら、その行（lines の添字） */
  readonly home: number | null;
  /** 元の行のまま（同じ場所に、同じ要素が、同じ位置で並ぶ） */
  readonly kept: boolean;
  readonly items: readonly T[];
  /** 項目の始まり（行の向きの位置） */
  readonly at: (item: T) => number;
}

export interface DecorItems<T> {
  /** 元の行の要素（lines の添字・要素の番号）の項目 */
  readonly old: (line: number, k: number) => T;
  /** 字（空白でない） */
  readonly ink: (item: T) => boolean;
  readonly advance: (item: T) => number;
  /** 打った字・空白 */
  readonly typed: (item: T) => boolean;
  /**
   * 打った字が受け継ぐ飾り：どれかの from（元の行の要素）を覆う飾り。also があれば、also も、その飾りか、同じ見た目の
   * 飾りが覆うときだけ（行の切れ目をまたいで続く飾り）
   */
  readonly inherit: readonly { readonly from: T; readonly also: T | null }[];
  /** 元の行の要素 a・b の間が、行の切れ目だった（a は行の最後の字、b は次の行の最初の字） */
  readonly breaks: (a: T, b: T) => boolean;
  /** 飾り（decorations と同じ順）ごとの、覆っていないが飾りの字であるもの（覚えた字）。なければ、ない */
  readonly beyond?: readonly (readonly T[])[];
  /**
   * 段落の終わりの空白のうち、元は、どの飾りも掛かっていなかったもの（覚えた空白を含む）：飾りの字ではない。後ろに
   * 飾りの字が続くときだけ、その飾りが掛かる（間を空けない）
   */
  readonly bare?: readonly T[];
}

/** 作り直す飾り */
export interface DecorChange<T = unknown> {
  readonly decoration: Decoration;
  /** 作り直した後の部分（読む順）。字が残らなければ空：飾りごと消す */
  readonly rects: readonly DecorRect[];
  /** 部分ごとの、手本（decoration.parts の番号）と、頂点（ユーザー空間。手本の頂点と同じ順） */
  readonly parts: readonly { readonly like: number; readonly points: readonly number[] }[];
  /** 部分ごとの、覆う項目（rects と同じ順） */
  readonly covers: readonly (readonly T[])[];
  /** 飾りの字（組んだ後の行にあるもの。字と、飾りの掛かる空白） */
  readonly owned: readonly T[];
}

/**
 * 組んだ後の行 rows（読む順）に合わせて、飾りを作り直す。変わらない飾り（どの部分も、元と同じ所）は返さない。
 * 飾りの数が多くても（字ごとにリンクのある文書）、項目の数と、飾りの字の数に比例する手間で済ませる
 */
export function redecorate<T>(decorations: readonly Decoration[], direction: Vector, normal: Vector, rows: readonly DecorRow<T>[], items: DecorItems<T>): DecorChange<T>[] {
  if (decorations.length === 0) return [];
  const order = rows.flatMap((r) => r.items);
  /** 項目の、読む順の番号・行・行の中の番号 */
  const index = new Map<T, number>();
  const rowOf = new Map<T, number>();
  const posOf = new Map<T, number>();
  order.forEach((x, k) => index.set(x, k));
  rows.forEach((row, r) => row.items.forEach((x, k) => (rowOf.set(x, r), posOf.set(x, k))));
  // 飾りごとの字：読んだときに覆っていた要素と、覚えた字と、その飾りを受け継いで打った字
  const owned = decorations.map((dec, i) => {
    const set = new Set<T>();
    for (const p of dec.pieces) for (let k = p.from; k < p.to; k++) set.add(items.old(p.line, k));
    for (const x of items.beyond?.[i] ?? []) set.add(x);
    for (const x of items.bare ?? []) set.delete(x);
    return set;
  });
  /** 項目を覆う飾り */
  const owners = new Map<T, number[]>();
  const own = (i: number, x: T) => {
    if (owned[i]!.has(x) && owners.get(x)?.includes(i)) return;
    owned[i]!.add(x);
    const list = owners.get(x);
    if (list) list.push(i);
    else owners.set(x, [i]);
  };
  owned.forEach((set, i) => {
    for (const x of set) {
      const list = owners.get(x);
      if (list) list.push(i);
      else owners.set(x, [i]);
    }
  });
  const look = decorations.map((dec) => `${dec.kind}\n${dec.style}`);
  /** 飾り i か、同じ見た目の飾りが、x を覆う */
  const akin = (i: number, x: T) => owners.get(x)?.some((j) => j === i || look[j] === look[i]) ?? false;
  const heirs = new Set<number>();
  for (const h of items.inherit) for (const i of owners.get(h.from) ?? []) if (h.also === null || akin(i, h.also)) heirs.add(i);
  if (heirs.size > 0) {
    for (const x of order) {
      if (!items.typed(x)) continue;
      for (const i of heirs) own(i, x);
    }
  }
  // 行の切れ目をまたいで続いていた飾りの、切れ目の空白：前の飾りのもの。切れ目は、元の字で見る（間に打った字は、
  // 飛ばす）
  const original = (x: T) => items.ink(x) && !items.typed(x);
  const before: (T | null)[] = [];
  const after: (T | null)[] = [];
  order.forEach((x, k) => (before[k] = original(x) ? x : (before[k - 1] ?? null)));
  for (let k = order.length - 1; k >= 0; k--) after[k] = original(order[k]!) ? order[k]! : (after[k + 1] ?? null);
  let last = -1;
  for (let k = 0; k < order.length; k++) {
    const x = order[k]!;
    if (!items.ink(x)) continue;
    const [a, b] = [last < 0 ? null : before[last]!, after[k]!];
    if (last >= 0 && k - last > 1 && a !== null && b !== null && items.breaks(a, b)) {
      const end = order[last]!;
      const ahead = owners.get(x) ?? [];
      for (const i of [...(owners.get(end) ?? [])]) {
        // 次の字も、この飾りか、同じ見た目の（前の字は覆わない）飾りのもの
        if (owned[i]!.has(x) || ahead.some((j) => j !== i && look[j] === look[i] && !owned[j]!.has(end))) for (let q = last + 1; q < k; q++) own(i, order[q]!);
      }
    }
    last = k;
  }
  // 段落の終わりの、元は飾りのなかった空白：後ろに、飾りの字が続くなら、その飾りのもの
  if (items.bare && items.bare.length > 0) {
    const lastInk = owned.map((set) => {
      let m = -1;
      for (const x of set) if (items.ink(x)) m = Math.max(m, index.get(x) ?? -1);
      return m;
    });
    for (const x of items.bare) {
      const k = index.get(x);
      if (k !== undefined) lastInk.forEach((m, i) => {
        if (k < m) own(i, x);
      });
    }
  }
  /** 読む順で、後ろにある最初の字（なければ -1） */
  const nextInk: number[] = [];
  for (let k = order.length - 1, next = -1; k >= 0; k--) {
    nextInk[k] = next;
    if (items.ink(order[k]!)) next = k;
  }
  /** 行ごとの、最初と最後の字（行の中の番号。字がなければ -1） */
  const edges = rows.map((row) => {
    let [first, final] = [-1, -1];
    row.items.forEach((x, k) => {
      if (!items.ink(x)) return;
      if (first < 0) first = k;
      final = k;
    });
    return [first, final] as const;
  });

  const out: DecorChange<T>[] = [];
  const near = (u: number, v: number) => Math.abs(u - v) <= 1e-9 * Math.max(1, Math.abs(u), Math.abs(v));
  decorations.forEach((dec, i) => {
    const set = owned[i]!;
    // 飾りの字のうち、組んだ後の行にあるもの（読む順）
    const here = [...set].filter((x) => index.has(x)).sort((x, y) => index.get(x)! - index.get(y)!);
    // 飾りの終わりの空白：最後の字より後ろ
    let end = -1;
    for (const x of here) if (items.ink(x)) end = index.get(x)!;
    // （次の字を、同じ見た目の飾りが覆うなら、飾りは続いている：終わりではない）
    const following = end < 0 ? order.findIndex((x) => items.ink(x)) : nextInk[end]!;
    const tail = new Set(following >= 0 && akin(i, order[following]!) ? [] : here.filter((x) => index.get(x)! > end));
    const covered = dec.pieces.map((p) => new Set(Array.from({ length: p.to - p.from }, (_, k) => items.old(p.line, p.from + k))));
    const made: { rect: DecorRect; like: number; items: readonly T[] }[] = [];
    /** 行 row の、項目 from 〜 to − 1 を覆う部分 */
    const close = (row: DecorRow<T>, from: number, to: number) => {
      const list = row.items.slice(from, to);
      if (!list.some((x) => items.ink(x))) return;
      const [first, final] = [list[0]!, list[list.length - 1]!];
      const at = row.home === null ? -1 : dec.pieces.findIndex((p, k) => p.line === row.home && list.some((x) => covered[k]!.has(x)));
      const piece = at < 0 ? null : dec.pieces[at]!;
      // 元の行のまま・同じ字を覆う：数を変えない
      if (piece && row.kept && first === items.old(piece.line, piece.from) && final === items.old(piece.line, piece.to - 1)) {
        made.push({ rect: piece.rect, like: at, items: list });
        return;
      }
      const next = row.items[to];
      const a = row.at(first);
      const b = !items.ink(final) && next !== undefined ? row.at(next) : endAt({ start: row.at(final) }, row.at(final) + items.advance(final), next === undefined ? undefined : row.at(next));
      const like = piece ? at : Math.min(made.length, dec.pieces.length - 1);
      const model = piece ?? dec.pieces[0]!;
      const rect = { s0: a + (piece ?? dec.pieces[0]!).padStart, s1: b + (piece ?? dec.pieces[dec.pieces.length - 1]!).padEnd, t0: row.baseline + model.rise0, t1: row.baseline + model.rise1 };
      if (rect.s1 > rect.s0) made.push({ rect, like, items: list });
    };
    // 行ごとに、飾りの字の続きを、1つの部分に。行の端の空白には掛けない（元から掛けてあった飾りと、飾りの終わりの
    // 空白は、掛ける）
    let [r, from, prev] = [-1, -1, -1];
    for (const x of here) {
      const [row, k] = [rowOf.get(x)!, posOf.get(x)!];
      const [first, final] = edges[row]!;
      const on = first >= 0 && (dec.hang || items.ink(x) || (k > first && k < final) || tail.has(x));
      if (from >= 0 && (row !== r || k !== prev + 1 || !on)) {
        close(rows[r]!, from, prev + 1);
        from = -1;
      }
      if (!on) continue;
      if (from < 0) [r, from] = [row, k];
      prev = k;
    }
    if (from >= 0) close(rows[r]!, from, prev + 1);
    // 変わらない（どの部分も、元の部分のどれかと同じ所）
    const rest = dec.pieces.map((p) => p.rect);
    const same = made.length === rest.length && made.every((m) => {
      const k = rest.findIndex((q) => near(m.rect.s0, q.s0) && near(m.rect.s1, q.s1) && near(m.rect.t0, q.t0) && near(m.rect.t1, q.t1));
      if (k >= 0) rest.splice(k, 1);
      return k >= 0;
    });
    if (same) return;
    out.push({
      decoration: dec,
      rects: made.map((m) => m.rect),
      parts: made.map((m) => ({ like: m.like, points: placed(dec.parts[m.like]!, dec.pieces[m.like]!.rect, m.rect, direction, normal) })),
      covers: made.map((m) => m.items),
      owned: here,
    });
  });
  return out;
}

/** 手本の頂点（矩形 from の隅にある）を、矩形 to の同じ隅へ移したもの（ユーザー空間） */
function placed(points: readonly number[], from: DecorRect, to: DecorRect, d: Vector, n: Vector): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    const s = points[i]! * d[0] + points[i + 1]! * d[1];
    const t = points[i]! * n[0] + points[i + 1]! * n[1];
    const u = Math.abs(s - from.s0) <= Math.abs(s - from.s1) ? to.s0 : to.s1;
    const v = Math.abs(t - from.t0) <= Math.abs(t - from.t1) ? to.t0 : to.t1;
    out.push(u * d[0] + v * n[0], u * d[1] + v * n[1]);
  }
  return out;
}
