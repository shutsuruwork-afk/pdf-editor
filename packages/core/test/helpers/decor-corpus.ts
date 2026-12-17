// 字に付いた飾り（下線・地の色・リンク・蛍光ペン）を、実在のPDFで確かめる道具（reflow-corpus の決まり 11）。
// 書き戻しの帳簿（src/edit/decor.ts が何を作り直したか）は使わない：編集の前と後のページを読んで、図形・注釈が
// どの字を覆っているかを、ここで数え直す。
import type { EditableLine, PageEditor, PageShape } from "../../src";

/** 覆われた字（空白でないもの）：突き合わせる鍵（書体と字のコード）と、文字列 */
export interface Ink {
  readonly key: string;
  readonly text: string;
}

type Element = EditableLine["elements"][number];
const blank = (e: Element) => e.kind === "gap" || e.blank || e.text.trim() === "";
/** 行の切れ目で現れたり消えたりする字（ハイフン） */
const HYPHEN = /^[­‐‑-]+$/u;

/** 図形の、つながった直線の辺ごとの頂点（x y の並び）。曲線があれば null */
export function barsOfShape(x: PageShape): number[][] | null {
  // 辺の多い図形（絵）は、飾りではない
  if (x.curves > 0 || x.lines.length === 0 || x.lines.length % 4 !== 0 || x.lines.length > 4 * 256) return null;
  const edges = x.lines.length / 4;
  const scale = Math.max(1, ...x.lines.map(Math.abs));
  const same = (i: number, j: number) => Math.abs(x.lines[i]! - x.lines[j]!) <= 1e-6 * scale && Math.abs(x.lines[i + 1]! - x.lines[j + 1]!) <= 1e-6 * scale;
  // 端を共有する辺を、1つにまとめる
  const group = Array.from({ length: edges }, (_, i) => i);
  const find = (i: number): number => (group[i] === i ? i : (group[i] = find(group[i]!)));
  for (let a = 0; a < edges; a++) {
    for (let b = a + 1; b < edges; b++) {
      if (same(4 * a, 4 * b) || same(4 * a, 4 * b + 2) || same(4 * a + 2, 4 * b) || same(4 * a + 2, 4 * b + 2)) group[find(a)] = find(b);
    }
  }
  const bars = new Map<number, number[]>();
  for (let a = 0; a < edges; a++) {
    const root = find(a);
    const list = bars.get(root) ?? bars.set(root, []).get(root)!;
    list.push(...x.lines.slice(4 * a, 4 * a + 4));
  }
  return [...bars.values()];
}

/** 矩形 [x0, y0, x1, y1] の四隅 */
export const cornersOf = (box: readonly number[]): number[] => [box[0]!, box[1]!, box[2]!, box[1]!, box[2]!, box[3]!, box[0]!, box[3]!];

/**
 * 部分 bars（どれも、頂点の並び）が、行 lines（page.lines の番号）の字に付いているなら、覆っている字（読む順）。
 * どれかが付いていなければ null。付いている：頂点が、行の向きにそろった矩形（か線分）を作り、行の高さの中にあって、
 * 両端が、要素（字・空白）の境目にそろう（図形は字の大きさの 0.05 倍、注釈は 0.25 倍の内。作り直した数の最後の桁の
 * 分だけ、緩く見る。隣の要素と重なる所では、重なりのどこでも境目）。half は、線の太さの半分。first は、編集の前の読み取り（付いているかを、初めて決める）：ほかの行の
 * 字の中ほどまで覆うもの（2行を囲む枠）は、付いていない。編集の後は、足した行が隣の行に重なっていてもよい
 */
export function coveredInk(page: PageEditor, lines: Iterable<number>, bars: readonly (readonly number[])[], half: number, kind: "shape" | "annotation", first: boolean): Ink[] | null {
  const order = new Map<number, number>();
  page.paragraphs.flat().forEach((li, k) => order.set(li, k));
  const found: { rank: number; from: number; ink: Ink[] }[] = [];
  const candidates = [...lines];
  for (const points of bars) {
    let best: { rank: number; from: number; ink: Ink[] } | null = null;
    let nearest = Infinity;
    for (const li of candidates) {
      const l = page.lines[li]!;
      // 行の終わりの隙間（字のない空白）は、文書にない（編集器が覚えているだけ）
      let count = l.elements.length;
      while (count > 0 && l.elements[count - 1]!.kind === "gap") count--;
      const elements = l.elements.slice(0, count);
      if (elements.length === 0) continue;
      const s: number[] = [];
      const t: number[] = [];
      for (let i = 0; i + 1 < points.length; i += 2) {
        s.push(points[i]! * l.direction[0] + points[i + 1]! * l.direction[1]);
        t.push(points[i]! * l.normal[0] + points[i + 1]! * l.normal[1]);
      }
      const [s0, s1, t0, t1] = [Math.min(...s), Math.max(...s), Math.min(...t), Math.max(...t)];
      const eps = 1e-6 * Math.max(1, s1 - s0, t1 - t0);
      // 行の向きにそろった矩形（線分は、高さがない）：どの頂点も、隅にある
      if (!(s1 - s0 > eps) || !s.every((v, i) => (Math.abs(v - s0) <= eps || Math.abs(v - s1) <= eps) && (Math.abs(t[i]! - t0) <= eps || Math.abs(t[i]! - t1) <= eps))) continue;
      const size = l.line.size;
      const [top, bottom] = [l.baseline - l.ascent, l.baseline + l.descent];
      const [v0, v1] = [t0 - half, t1 + half];
      const mid = (v0 + v1) / 2;
      if (kind === "shape") {
        if (mid < top - 0.1 * size || mid > bottom + 0.3 * size || v1 - v0 > bottom - top + 0.7 * size) continue;
      } else {
        const centre = l.baseline - 0.3 * size;
        if (!(centre > v0 && centre < v1) || v1 - v0 > bottom - top + size) continue;
      }
      // 要素の範囲：空白は、次の要素の始まりまで
      const end = (k: number) => (blank(elements[k]!) && elements[k + 1] ? elements[k + 1]!.start : elements[k]!.start + (elements[k]!.kind === "gap" ? (elements[k] as { width: number }).width : (elements[k] as { advance: number }).advance));
      const inside = elements.map((e, k) => {
        const centre = (e.start + end(k)) / 2;
        return centre > s0 && centre < s1;
      });
      const from = inside.indexOf(true);
      const to = inside.lastIndexOf(true) + 1;
      if (from < 0 || inside.slice(from, to).includes(false)) continue;
      const tolerance = (kind === "shape" ? 0.05 : 0.25) * size + 1e-6 * Math.max(1, size);
      // 隣の要素と重なる所（約物を詰めた行：「。」の送りの途中から、次の空白が始まる）では、重なりのどこでも境目
      const near = (v: number, lo: number, hi: number) => v >= lo - tolerance && v <= hi + tolerance;
      const [start, last] = [elements[from]!.start, end(to - 1)];
      const [before, next] = [from > 0 ? end(from - 1) : start, elements[to]?.start ?? last];
      if (!near(s0, start, Math.max(start, Math.min(before, end(from)))) || !near(s1, Math.min(last, Math.max(next, elements[to - 1]!.start)), last)) continue;
      // ほかの行の字の中ほどまで覆う
      const beside = first && page.lines.some((o, oi) => {
        if (oi === li || o.elements.length === 0 || o.direction[0] * l.direction[0] + o.direction[1] * l.direction[1] < 0.9999) return false;
        const centre = o.baseline - 0.3 * o.line.size;
        if (!(centre > v0 && centre < v1)) return false;
        const far = (k: number) => (blank(o.elements[k]!) && o.elements[k + 1] ? o.elements[k + 1]!.start : o.elements[k]!.start + (o.elements[k]!.kind === "gap" ? (o.elements[k] as { width: number }).width : (o.elements[k] as { advance: number }).advance));
        return o.elements.some((e, k) => !blank(e) && (e.start + far(k)) / 2 > s0 && (e.start + far(k)) / 2 < s1);
      });
      if (beside) continue;
      const ink: Ink[] = [];
      for (let k = from; k < to; k++) {
        const e = elements[k]!;
        if (e.kind !== "cell" || blank(e)) continue;
        ink.push({ key: e.chars.map((ci) => `${page.text.chars[ci]!.font.name}:${page.text.chars[ci]!.glyph.code}`).join("+") || e.text, text: e.text });
      }
      if (ink.length === 0) continue;
      const distance = Math.abs(mid - l.baseline);
      if (distance >= nearest) continue;
      nearest = distance;
      best = { rank: order.get(li) ?? li, from, ink };
    }
    if (!best) return null;
    found.push(best);
  }
  return found.sort((a, b) => a.rank - b.rank || a.from - b.from).flatMap((x) => x.ink);
}

/**
 * 飾りの覆う字が、編集の前（before）と後（after）で、編集のとおりか：同じ字の列か、打った字（typed）の続きが1か所に
 * 入ったものか、消した字（removed 個まで）の続きが1か所から抜けたもの（打って消した所は、同じ1か所）。行の切れ目の
 * ハイフンは数えない。partly なら、後は、その一部（続いた字）でよい（四角が1つの注釈が、2行に分かれた字の一方だけを
 * 覆う）。合わなければ、説明を返す
 */
export function coverDiffers(before: readonly Ink[], after: readonly Ink[], typed: string, removed: number, partly = false): string | null {
  const [a, b] = [before.filter((x) => !HYPHEN.test(x.text)), after.filter((x) => !HYPHEN.test(x.text))];
  const plain = typed.replace(/[\s\u00ad\u2010\u2011-]/gu, "");
  const show = (list: readonly Ink[]) => JSON.stringify(list.map((x) => x.text).join(""));
  /** a の i 〜 j − 1 が、b に、編集のとおりに変わったか。違えば、説明 */
  const differs = (i: number, j: number): string | null => {
    const from = a.slice(i, j);
    let [p, q] = [0, 0];
    while (p < from.length && p < b.length && from[p]!.key === b[p]!.key) p++;
    while (q < from.length && q < b.length && from[from.length - 1 - q]!.key === b[b.length - 1 - q]!.key) q++;
    // 変わった所は、同じ字が並ぶと、いくつかの切り方がある（"ab" に "ab" を入れた "abab"）：前から合う長さを変えて、
    // どれかが、編集のとおりならよい
    let first: string | null = null;
    for (let head = Math.min(p, from.length, b.length); head >= 0; head--) {
      const rear = Math.min(q, from.length - head, b.length - head);
      const [gone, came] = [from.slice(head, from.length - rear), b.slice(head, b.length - rear)];
      const text = came.map((x) => x.text).join("").replace(/[\s\u00ad\u2010\u2011-]/gu, "");
      const problem = came.length > 0 && !plain.includes(text) ? `covers ${show(came)} more, which was not typed` : gone.length > removed ? `no longer covers ${show(gone)}, which was not erased` : null;
      if (!problem) return null;
      first ??= gone.length > 0 && came.length > 0 ? `covered ${show(from)}, and covers ${show(b)}` : problem;
    }
    return first;
  };
  const whole = differs(0, a.length);
  if (!whole || !partly) return whole;
  // 一部：前の字の、どこかの続きから
  if (b.length === 0) return whole;
  for (let i = 0; i <= a.length; i++) {
    if (i < a.length && a[i]!.key !== b[0]!.key && !plain.includes(b[0]!.text)) continue;
    for (let j = a.length; j >= i; j--) {
      if (j > i && a[j - 1]!.key !== b[b.length - 1]!.key && !plain.includes(b[b.length - 1]!.text)) continue;
      if (!differs(i, j)) return null;
    }
  }
  return whole;
}

/** ページの図形と注釈の場所（数の並び） */
export function decorState(page: PageEditor): number[][] {
  return [...page.text.shapes.map((x) => [...x.box, ...x.lines]), ...page.annotations().map((a) => [...a.box, ...(a.quads ?? []).flat()])];
}

/** 2つの場所の並びが同じか（数は、100 万分の 1 まで） */
export function decorSame(a: readonly (readonly number[])[], b: readonly (readonly number[])[]): boolean {
  return a.length === b.length && a.every((x, i) => x.length === b[i]!.length && x.every((v, k) => Math.abs(v - b[i]![k]!) <= 1e-6 * Math.max(1, Math.abs(v))));
}
