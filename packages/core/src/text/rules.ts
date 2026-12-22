// 罫線：ページに描いた図形（PageShape）のうち、見ている人に線や面の境目として見える、まっすぐな辺。
// 行・段落の推定（layout.ts）が、欄・マスの境目と、行の幅の限りに使う。
//
// 見えるものだけを返す（白い紙に白い塗り・同じ色で隣り合うマスの間・後から塗りつぶされた線は、描かれていても
// 見えない。字の形で切り抜いて描いた図形は、字の色であって線ではない）。求め方：
// 1. 図形を、軸に沿った矩形の「面」に直す。塗りは経路の中（縦横の辺だけの経路は矩形に分ける。枠を二重の矩形で
//    塗ったものは4本の帯になる。角を丸めた矩形は、囲む矩形）。線は、辺ごとに太さの分の矩形。
//    斜めの辺・曲線だけの図形（絵）は、面にしない。
// 2. 細い面（THIN まで）は線：後から面に塗りつぶされておらず、どちらかの脇と色が違う所が見える。
// 3. 太い面の辺は、内と外で最終的な色（後から塗ったものが上）が違う所が境目。
// 4. 同じ直線の上で重なる・わずかに離れた線（点線・マスごとに引いた線）をつなぐ。
//
// 軸は使う側が決める（行の向き）。斜めの行の表も、行の向きを軸にすれば同じに読める。

import { sameColor, type Color } from "./color";
import type { Box, PageShape } from "./extract";

export interface Rule {
  /** 軸（axis を横とする座標）に対して、横の罫線か縦の罫線か */
  readonly horizontal: boolean;
  /** 中心線の位置（横の罫線は縦の座標、縦の罫線は横の座標） */
  readonly at: number;
  /** 沿う向きの範囲（from < to） */
  readonly from: number;
  readonly to: number;
  /** 太さ。面の境目は 0 */
  readonly width: number;
  /** 線（引いた線・細い塗り）か、面（塗り）の境目か */
  readonly kind: "line" | "edge";
}

export interface RuleOptions {
  /** 横の軸（ユーザー空間の単位ベクトル。既定は [1, 0]）。縦の軸は、これを反時計回りに 90° */
  readonly axis?: readonly [number, number];
  /** ページの範囲（ユーザー空間）。外の罫線と、ページの端に重なる面の境目は返さない */
  readonly bounds?: Box;
}

/** これより細い面は線（ユーザー空間の単位。1/72 インチ） */
export const THIN = 3;
/** 太さ 0 の線（装置の最も細い線）の、ここでの太さ */
const HAIR = 0.1;
/** 色を比べる点を、辺からどれだけ離すか */
const ASIDE = 0.25;
/** これより短い罫線は返さない（点・小さな印） */
const SHORT = 4;
/** 縦横の辺だけの経路を、まとめて矩形に分ける辺の数の上限（超えたら、閉じた部分ごとに分ける） */
const MAX_TOGETHER = 400;

type Tone = readonly [number, number, number];
const WHITE: Tone = [1, 1, 1];

/**
 * 色のおおよその明るさ（RGB、0〜1）。色空間を正確には解かない：隣と違って見えるかが分かればよい。
 * 分からない色（パターン・索引の色）は中間の灰色。
 */
export function toneOf(c: Color): Tone {
  const v = (i: number) => Math.min(1, Math.max(0, c.values[i] ?? 0));
  const gray = (g: number): Tone => [g, g, g];
  const cmyk = (): Tone => [(1 - v(0)) * (1 - v(3)), (1 - v(1)) * (1 - v(3)), (1 - v(2)) * (1 - v(3))];
  switch (c.space) {
    case "DeviceGray":
    case "CalGray":
      return gray(v(0));
    case "DeviceRGB":
    case "CalRGB":
      return [v(0), v(1), v(2)];
    case "DeviceCMYK":
      return cmyk();
    case "ICCBased":
      return c.values.length === 1 ? gray(v(0)) : c.values.length === 4 ? cmyk() : [v(0), v(1), v(2)];
    case "Lab":
      return gray(Math.min(1, Math.max(0, (c.values[0] ?? 0) / 100)));
    case "Separation":
    case "DeviceN":
      // 色の濃さ（1 が最も濃い）
      return gray(1 - Math.max(0, ...c.values.map((x) => Math.min(1, Math.max(0, x)))));
    default:
      return gray(0.5);
  }
}

const differ = (a: Tone, b: Tone) => Math.abs(a[0] - b[0]) > 0.02 || Math.abs(a[1] - b[1]) > 0.02 || Math.abs(a[2] - b[2]) > 0.02;

/** 面：軸に沿った矩形に、1つの色を塗ったもの。order は描いた順 */
interface Patch {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly tone: Tone;
  readonly order: number;
}

/**
 * 縦横の辺だけの経路（x0, y0, x1, y1 の並び）が塗る範囲を、重ならない矩形に分ける（§8.5.3.3：巻き数が 0 でない所、
 * 偶奇の規則では奇数回またぐ所）。
 */
function rectilinear(segs: readonly number[], evenOdd: boolean): Box[] {
  const vertical: { x: number; lo: number; hi: number; up: number }[] = [];
  const ys = new Set<number>();
  for (let k = 0; k < segs.length; k += 4) {
    const [x0, y0, x1, y1] = [segs[k]!, segs[k + 1]!, segs[k + 2]!, segs[k + 3]!];
    ys.add(y0);
    ys.add(y1);
    if (x0 === x1 && y0 !== y1) vertical.push({ x: x0, lo: Math.min(y0, y1), hi: Math.max(y0, y1), up: y1 > y0 ? 1 : -1 });
  }
  vertical.sort((a, b) => a.x - b.x);
  const rows = [...ys].sort((a, b) => a - b);
  const out: Box[] = [];
  /** 前の段から続いている矩形（"x0,x1" → out の添字） */
  let open = new Map<string, number>();
  for (let j = 0; j + 1 < rows.length; j++) {
    const [ya, yb] = [rows[j]!, rows[j + 1]!];
    const ym = (ya + yb) / 2;
    const spans: [number, number][] = [];
    let winding = 0;
    let from = 0;
    for (const e of vertical) {
      if (!(e.lo < ym && ym < e.hi)) continue;
      const inside = evenOdd ? winding % 2 !== 0 : winding !== 0;
      if (inside && e.x > from) {
        const last = spans[spans.length - 1];
        if (last && last[1] === from) last[1] = e.x;
        else spans.push([from, e.x]);
      }
      winding += evenOdd ? 1 : e.up;
      from = e.x;
    }
    const next = new Map<string, number>();
    for (const [x0, x1] of spans) {
      const key = `${x0},${x1}`;
      const k = open.get(key);
      if (k !== undefined) {
        out[k] = [x0, out[k]![1], x1, yb];
        next.set(key, k);
      } else {
        next.set(key, out.length);
        out.push([x0, ya, x1, yb]);
      }
    }
    open = next;
  }
  return out;
}

/** 図形の塗りを、矩形に直す（軸の座標での辺 segs から）。矩形に直せない図形（絵）は空 */
function fillBoxes(segs: readonly number[], curves: number, evenOdd: boolean): Box[] {
  let straight = curves === 0;
  for (let k = 0; k < segs.length && straight; k += 4) if (segs[k] !== segs[k + 2] && segs[k + 1] !== segs[k + 3]) straight = false;
  if (straight) {
    if (segs.length <= 4 * MAX_TOGETHER) return rectilinear(segs, evenOdd);
    // 辺の多い経路（たくさんの矩形を1つの経路で塗ったもの）：閉じた部分ごとに
    const out: Box[] = [];
    for (let k = 0; k < segs.length; ) {
      let end = k + 4;
      while (end < segs.length && segs[end] === segs[end - 2] && segs[end + 1] === segs[end - 1]) end += 4;
      if (end - k <= 4 * MAX_TOGETHER && segs[k] === segs[end - 2] && segs[k + 1] === segs[end - 1]) out.push(...rectilinear(segs.slice(k, end), evenOdd));
      k = end;
    }
    return out;
  }
  // 角を丸めた・落とした矩形：囲む矩形の4つの辺のどれにも、半分以上の長さで縦横の辺が重なる
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let k = 0; k < segs.length; k += 2) {
    x0 = Math.min(x0, segs[k]!);
    x1 = Math.max(x1, segs[k]!);
    y0 = Math.min(y0, segs[k + 1]!);
    y1 = Math.max(y1, segs[k + 1]!);
  }
  if (!(x1 > x0 && y1 > y0)) return [];
  const on = [0, 0, 0, 0];
  const near = (a: number, b: number) => Math.abs(a - b) < 0.05;
  for (let k = 0; k < segs.length; k += 4) {
    const [ax, ay, bx, by] = [segs[k]!, segs[k + 1]!, segs[k + 2]!, segs[k + 3]!];
    if (ay === by && near(ay, y0)) on[0]! += Math.abs(bx - ax);
    if (ay === by && near(ay, y1)) on[1]! += Math.abs(bx - ax);
    if (ax === bx && near(ax, x0)) on[2]! += Math.abs(by - ay);
    if (ax === bx && near(ax, x1)) on[3]! += Math.abs(by - ay);
  }
  return on[0]! >= 0.5 * (x1 - x0) && on[1]! >= 0.5 * (x1 - x0) && on[2]! >= 0.5 * (y1 - y0) && on[3]! >= 0.5 * (y1 - y0) ? [[x0, y0, x1, y1]] : [];
}

/** 太い面を、点と帯から引く索引（升目に分けて持つ。升目の多くにまたがる面は別に持つ） */
class Areas {
  private readonly cells = new Map<number, Patch[]>();
  private readonly large: Patch[] = [];
  private readonly x0: number;
  private readonly y0: number;
  private readonly sx: number;
  private readonly sy: number;
  private static readonly N = 48;

  constructor(patches: readonly Patch[]) {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const p of patches) {
      x0 = Math.min(x0, p.x0);
      y0 = Math.min(y0, p.y0);
      x1 = Math.max(x1, p.x1);
      y1 = Math.max(y1, p.y1);
    }
    this.x0 = x0;
    this.y0 = y0;
    this.sx = x1 > x0 ? Areas.N / (x1 - x0) : 1;
    this.sy = y1 > y0 ? Areas.N / (y1 - y0) : 1;
    for (const p of patches) {
      const [i0, i1, j0, j1] = [this.col(p.x0), this.col(p.x1), this.row(p.y0), this.row(p.y1)];
      if ((i1 - i0 + 1) * (j1 - j0 + 1) > 64) this.large.push(p);
      else
        for (let i = i0; i <= i1; i++)
          for (let j = j0; j <= j1; j++) {
            const list = this.cells.get(i * Areas.N + j);
            if (list) list.push(p);
            else this.cells.set(i * Areas.N + j, [p]);
          }
    }
  }

  private col(x: number): number {
    return Math.min(Areas.N - 1, Math.max(0, Math.floor((x - this.x0) * this.sx)));
  }
  private row(y: number): number {
    return Math.min(Areas.N - 1, Math.max(0, Math.floor((y - this.y0) * this.sy)));
  }

  /** 点を塗っている、最も上の面 */
  top(x: number, y: number): Patch | null {
    let best: Patch | null = null;
    const look = (p: Patch) => {
      if (p.x0 < x && x < p.x1 && p.y0 < y && y < p.y1 && (!best || p.order > best.order)) best = p;
    };
    for (const p of this.large) look(p);
    for (const p of this.cells.get(this.col(x) * Areas.N + this.row(y)) ?? []) look(p);
    return best;
  }

  tone(x: number, y: number): Tone {
    return this.top(x, y)?.tone ?? WHITE;
  }

  /** 帯 [x0, x1] × [y0, y1] に掛かる面 */
  touching(x0: number, y0: number, x1: number, y1: number, visit: (p: Patch) => void): void {
    const seen = new Set<Patch>();
    const look = (p: Patch) => {
      if (p.x0 < x1 && p.x1 > x0 && p.y0 < y1 && p.y1 > y0 && !seen.has(p)) {
        seen.add(p);
        visit(p);
      }
    };
    for (const p of this.large) look(p);
    for (let i = this.col(x0); i <= this.col(x1); i++) for (let j = this.row(y0); j <= this.row(y1); j++) for (const p of this.cells.get(i * Areas.N + j) ?? []) look(p);
  }
}

interface Found {
  readonly at: number;
  from: number;
  to: number;
  width: number;
  readonly kind: "line" | "edge";
}

/**
 * ページの罫線。shapes は TextExtractor の PageText.shapes。返す座標は、axis を横、その反時計回り 90° を縦とする
 * 座標（axis が [1, 0] なら、ユーザー空間そのもの）。
 */
export function pageRules(shapes: readonly PageShape[], options: RuleOptions = {}): Rule[] {
  // 前に同じ図形・同じ向き・同じ範囲で求めていれば、それを使う：編集のたびにページを読み直すと、変わるのは字だけで
  // 図形は同じ（図形の多いページで、罫線を求め直すのは重い。線分1万で、1回 50ms ほど）
  const [axis, bounds] = [options.axis ?? null, options.bounds ?? null];
  const known = rememberedRules.find((m) => sameVector(m.axis, axis) && sameBox(m.bounds, bounds) && sameRuleShapes(m.shapes, shapes));
  if (known) return [...known.rules];
  const rules = findRules(shapes, options);
  rememberedRules.unshift({ shapes, axis, bounds, rules });
  if (rememberedRules.length > 4) rememberedRules.pop();
  return [...rules];
}

const rememberedRules: { shapes: readonly PageShape[]; axis: readonly [number, number] | null; bounds: Box | null; rules: Rule[] }[] = [];

function sameVector(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return false;
  return true;
}
const sameBox = sameVector;

/** 罫線を求めるのに使う図形の項目（pageRules が読むもの）が、すべて同じか */
function sameRuleShapes(a: readonly PageShape[], b: readonly PageShape[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const [p, q] = [a[i]!, b[i]!];
    if (p === q) continue;
    if (p.hidden !== q.hidden || p.throughText !== q.throughText || p.curves !== q.curves || !sameVector(p.lines, q.lines) || !sameVector(p.clip, q.clip)) return false;
    const [f, g] = [p.fill, q.fill];
    if (f !== g && (!f || !g || f.alpha !== g.alpha || f.evenOdd !== g.evenOdd || !sameColor(f.color, g.color))) return false;
    const [s, t] = [p.stroke, q.stroke];
    if (s !== t && (!s || !t || s.alpha !== t.alpha || s.width !== t.width || !sameColor(s.color, t.color))) return false;
  }
  return true;
}

function findRules(shapes: readonly PageShape[], options: RuleOptions): Rule[] {
  const [ax, ay] = options.axis ?? [1, 0];
  const turned = ax !== 1 || ay !== 0;
  // 軸の座標へ。縦横の辺は、座標がちょうど等しくなるように丸める（回した後の誤差で、縦横でなくなるのを防ぐ）
  const snap = (v: number) => Math.round(v * 1024) / 1024;
  const to = (x: number, y: number): [number, number] => (turned ? [snap(x * ax + y * ay), snap(-x * ay + y * ax)] : [x, y]);
  const boxTo = (b: Box): Box => {
    if (!turned) return b;
    const c = [to(b[0], b[1]), to(b[2], b[1]), to(b[0], b[3]), to(b[2], b[3])];
    return [Math.min(...c.map((p) => p[0])), Math.min(...c.map((p) => p[1])), Math.max(...c.map((p) => p[0])), Math.max(...c.map((p) => p[1]))];
  };
  const bounds = options.bounds ? boxTo(options.bounds) : null;

  // 1. 面
  const thin: Patch[] = [];
  const thick: Patch[] = [];
  let order = 0;
  const add = (b: Box, clip: Box | null, tone: Tone) => {
    let [x0, y0, x1, y1] = b;
    for (const c of [clip, bounds])
      if (c) {
        x0 = Math.max(x0, c[0]);
        y0 = Math.max(y0, c[1]);
        x1 = Math.min(x1, c[2]);
        y1 = Math.min(y1, c[3]);
      }
    if (!(x1 > x0 && y1 > y0)) return;
    (Math.min(x1 - x0, y1 - y0) <= THIN ? thin : thick).push({ x0, y0, x1, y1, tone, order: order++ });
  };
  /** 不透明度を掛けた色（下は白とみなす） */
  const faded = (c: Color, alpha: number): Tone => {
    const t = toneOf(c);
    return alpha >= 1 ? t : [1 - alpha * (1 - t[0]), 1 - alpha * (1 - t[1]), 1 - alpha * (1 - t[2])];
  };
  for (const shape of shapes) {
    if (shape.hidden || shape.throughText || shape.lines.length === 0) continue;
    const fill = shape.fill && shape.fill.alpha > 0.05 ? shape.fill : null;
    const stroke = shape.stroke && shape.stroke.alpha > 0.05 ? shape.stroke : null;
    if (!fill && !stroke) continue;
    const clip = shape.clip ? boxTo(shape.clip) : null;
    let segs = shape.lines;
    if (turned) {
      const turnedSegs = new Array<number>(segs.length);
      for (let k = 0; k < segs.length; k += 2) [turnedSegs[k], turnedSegs[k + 1]] = to(segs[k]!, segs[k + 1]!);
      segs = turnedSegs;
    }
    if (fill) for (const b of fillBoxes(segs, shape.curves, fill.evenOdd)) add(b, clip, faded(fill.color, fill.alpha));
    if (stroke) {
      const tone = faded(stroke.color, stroke.alpha);
      const half = Math.max(stroke.width, HAIR) / 2;
      // 塗りのために足した閉じる辺（終わりにある）には、線を引かない。その数は分からないので、辺が重なる分は
      // 後でつながるだけ：ここでは、塗りと線の両方がある図形の辺もすべて線とする（閉じる辺に線が見えることになるのは、
      // 開いた経路を B で描いたときだけ）
      for (let k = 0; k < segs.length; k += 4) {
        const [x0, y0, x1, y1] = [segs[k]!, segs[k + 1]!, segs[k + 2]!, segs[k + 3]!];
        if (y0 === y1 && x0 !== x1) add([Math.min(x0, x1), y0 - half, Math.max(x0, x1), y0 + half], clip, tone);
        else if (x0 === x1 && y0 !== y1) add([x0 - half, Math.min(y0, y1), x0 + half, Math.max(y0, y1)], clip, tone);
      }
    }
  }
  const areas = new Areas(thick);

  /**
   * 横（flip なら縦）の帯 [from, to] の、見える範囲。visible は、沿う向きの位置 m で見えるか。帯に掛かる面の端で
   * 区切り、区切りごとに中ほどで確かめる。
   */
  const spans = (from: number, to: number, lo: number, hi: number, flip: boolean, visible: (m: number) => boolean): [number, number][] => {
    const cuts = [from, to];
    if (flip) areas.touching(lo, from, hi, to, (p) => cuts.push(p.y0, p.y1));
    else areas.touching(from, lo, to, hi, (p) => cuts.push(p.x0, p.x1));
    const sorted = cuts.filter((c) => c >= from && c <= to).sort((a, b) => a - b);
    const out: [number, number][] = [];
    for (let i = 0; i + 1 < sorted.length; i++) {
      const [a, b] = [sorted[i]!, sorted[i + 1]!];
      if (!(b - a > 1e-6) || !visible((a + b) / 2)) continue;
      const last = out[out.length - 1];
      if (last && last[1] === a) last[1] = b;
      else out.push([a, b]);
    }
    return out;
  };

  const found: { horizontal: Found[]; vertical: Found[] } = { horizontal: [], vertical: [] };

  // 2. 線：細い面の、見える範囲。小さな点（縦も横も細い）は、点線のどちらの向きにもなりうる
  for (const p of thin) {
    const [w, h] = [p.x1 - p.x0, p.y1 - p.y0];
    const dot = w <= THIN && h <= THIN;
    if (w >= h || dot) {
      const y = (p.y0 + p.y1) / 2;
      const seen = (m: number) => {
        const over = areas.top(m, y);
        if (over && over.order > p.order) return false;
        return differ(p.tone, areas.tone(m, p.y1 + ASIDE)) || differ(p.tone, areas.tone(m, p.y0 - ASIDE));
      };
      for (const [a, b] of spans(p.x0, p.x1, p.y0 - ASIDE, p.y1 + ASIDE, false, seen)) found.horizontal.push({ at: y, from: a, to: b, width: h, kind: "line" });
    }
    if (h > w || dot) {
      const x = (p.x0 + p.x1) / 2;
      const seen = (m: number) => {
        const over = areas.top(x, m);
        if (over && over.order > p.order) return false;
        return differ(p.tone, areas.tone(p.x1 + ASIDE, m)) || differ(p.tone, areas.tone(p.x0 - ASIDE, m));
      };
      for (const [a, b] of spans(p.y0, p.y1, p.x0 - ASIDE, p.x1 + ASIDE, true, seen)) found.vertical.push({ at: x, from: a, to: b, width: w, kind: "line" });
    }
  }

  // 3. 面の境目：太い面の辺の、内と外で最終的な色が違う範囲
  for (const p of thick) {
    for (const y of [p.y0, p.y1]) {
      const seen = (m: number) => differ(areas.tone(m, y - ASIDE), areas.tone(m, y + ASIDE));
      for (const [a, b] of spans(p.x0, p.x1, y - ASIDE, y + ASIDE, false, seen)) found.horizontal.push({ at: y, from: a, to: b, width: 0, kind: "edge" });
    }
    for (const x of [p.x0, p.x1]) {
      const seen = (m: number) => differ(areas.tone(x - ASIDE, m), areas.tone(x + ASIDE, m));
      for (const [a, b] of spans(p.y0, p.y1, x - ASIDE, x + ASIDE, true, seen)) found.vertical.push({ at: x, from: a, to: b, width: 0, kind: "edge" });
    }
  }

  // 4. 同じ直線の上のものをつなぐ。面の境目のうち、線が重なっている所は、線に任せる
  const out: Rule[] = [];
  for (const horizontal of [true, false]) {
    const all = horizontal ? found.horizontal : found.vertical;
    const lines = joined(all.filter((f) => f.kind === "line"), (a, b) => Math.max(0.5, (a.width + b.width) / 2), (a) => Math.max(3, 4 * a.width));
    const edges = joined(all.filter((f) => f.kind === "edge"), () => 0.5, () => 0.5);
    lines.sort((a, b) => a.at - b.at);
    const widest = lines.reduce((m, l) => Math.max(m, l.width), 0);
    for (const e of edges) {
      let parts: [number, number][] = [[e.from, e.to]];
      for (let k = lowerBound(lines, e.at - widest / 2 - 0.5); k < lines.length && lines[k]!.at <= e.at + widest / 2 + 0.5; k++) {
        const l = lines[k]!;
        if (Math.abs(l.at - e.at) > l.width / 2 + 0.5) continue;
        parts = parts.flatMap(([a, b]): [number, number][] => (l.to <= a || l.from >= b ? [[a, b]] : [[a, Math.min(b, l.from)], [Math.max(a, l.to), b]]));
      }
      for (const [a, b] of parts) if (b - a >= SHORT) out.push({ horizontal, at: e.at, from: a, to: b, width: 0, kind: "edge" });
    }
    for (const l of lines) if (l.to - l.from >= SHORT) out.push({ horizontal, at: l.at, from: l.from, to: l.to, width: l.width, kind: "line" });
  }
  // ページの端に重なる面の境目（ページ全体の地の色の端）は、罫線ではない
  return bounds ? out.filter((r) => r.kind !== "edge" || (r.at > bounds[r.horizontal ? 1 : 0] + 1 && r.at < bounds[r.horizontal ? 3 : 2] - 1)) : out;
}

/** at の昇順に並んだ列で、at が lo 以上の最初の位置 */
function lowerBound(xs: readonly Found[], lo: number): number {
  let a = 0;
  let b = xs.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (xs[m]!.at < lo) a = m + 1;
    else b = m;
  }
  return a;
}

/**
 * 同じ直線の上（位置の差が near まで）で、重なるか、隙間が gap までのものをつなぐ。つないだものの位置は
 * 長さで重みを付けた平均、太さは最も太いもの。
 */
function joined(items: Found[], near: (a: Found, b: Found) => number, gap: (a: Found) => number): Found[] {
  const sorted = [...items].sort((a, b) => a.at - b.at || a.from - b.from);
  const out: Found[] = [];
  for (let i = 0; i < sorted.length; ) {
    // 位置の近いものの組（隣どうしが near まで）
    let j = i + 1;
    while (j < sorted.length && sorted[j]!.at - sorted[j - 1]!.at <= near(sorted[j - 1]!, sorted[j]!)) j++;
    const group = sorted.slice(i, j).sort((a, b) => a.from - b.from);
    let cur: { from: number; to: number; width: number; weight: number; sum: number } | null = null;
    const flush = () => {
      if (cur) out.push({ at: cur.sum / cur.weight, from: cur.from, to: cur.to, width: cur.width, kind: items[0]!.kind });
    };
    for (const f of group) {
      const length = Math.max(f.to - f.from, 1e-6);
      if (cur && f.from - cur.to <= gap(f)) {
        cur.to = Math.max(cur.to, f.to);
        cur.width = Math.max(cur.width, f.width);
        cur.weight += length;
        cur.sum += f.at * length;
      } else {
        flush();
        cur = { from: f.from, to: f.to, width: f.width, weight: length, sum: f.at * length };
      }
    }
    flush();
    i = j;
  }
  return out;
}
