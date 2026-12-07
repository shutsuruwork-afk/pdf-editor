// ページの見え方の写し（PageView）：ページの字・行・段落の、ただのデータ（構造化複製で別の流れへ送れる）。
// 文書を持つ流れ（画面の Web Worker）が PageEditor から作って送り、画面の流れは、それで描き、点から行を探し、
// キャレットを動かす。問い合わせ（locateLine・nearestStop・neighbourLine・paragraphIndex）は、PageEditor も同じ関数を使う
// （写しで答えが変わらない）。
import { textSpacePath } from "../font/draw";
import type { PathSegment } from "../font/type2";
import type { Color } from "../text/color";
import type { Matrix } from "../text/extract";
import type { Vector } from "../text/layout";
import type { EditableLine } from "./line";

/** 写しの字：描くのに要るものだけ */
export interface ViewChar {
  readonly text: string;
  readonly matrix: Matrix;
  readonly renderMode: number;
  readonly fill: Color;
  readonly fillAlpha: number;
  readonly hidden: boolean;
  /** 字形の輪郭の番号（OutlineTable の通し番号：同じ書体の同じ字形は、どの写しでも同じ番号）。-1 は字形が分からない */
  readonly outline: number;
}

export interface PageViewData {
  readonly index: number;
  readonly bounds: readonly [number, number, number, number];
  /**
   * 行。字の番号（line.chars・line.gaps・要素の chars）は空：ページの字の番号は、前の字を書き換えると後ろの字が
   * みなずれるので、写しには持たない（変わらない行は、編集の前後で同じ写しになり、送り直さずに済む）
   */
  readonly lines: readonly EditableLine[];
  readonly paragraphs: readonly (readonly number[])[];
  /**
   * 字を入れた行（pageView の only。なければすべての行）の、要素ごとの字（要素の chars の順。隙間は空）：
   * [行の番号, 要素ごとの字]
   */
  readonly cells: readonly (readonly [number, readonly (readonly ViewChar[])[]])[];
  /**
   * 字形の輪郭（番号と、文字空間の輪郭：textSpacePath(font, glyph, "glyf")。画面のページの画を描く pdf.js と同じ置き方）。
   * 輪郭は数の並びに詰める：0 x y は move、1 x y は line、2 x1 y1 x2 y2 x y は curve。同じ表から作った前の写しで
   * 送った番号は、入れない（受け取る側が覚えておく）
   */
  readonly outlines: readonly (readonly [number, Float64Array])[];
}

type ViewFont = Parameters<typeof textSpacePath>[0];
type ViewGlyph = Parameters<typeof textSpacePath>[1];

/** 写しを作るのに要る、PageEditor の部分 */
export interface ViewSource {
  readonly index: number;
  readonly bounds: readonly [number, number, number, number];
  readonly lines: readonly EditableLine[];
  readonly paragraphs: readonly (readonly number[])[];
  readonly text: { readonly chars: readonly { readonly text: string; readonly matrix: Matrix; readonly renderMode: number; readonly fill: Color; readonly fillAlpha: number; readonly hidden: boolean; readonly font: ViewFont; readonly glyph: ViewGlyph }[] };
}

/**
 * 字形の輪郭の表：書体と字形ごとに通し番号を付け、詰めた輪郭を覚える。写しに入れた番号も覚え、同じ輪郭を2度送らない
 * （写しを作る流れに1つ。受け取る側は、番号で覚えておく）
 */
export class OutlineTable {
  private readonly ids = new WeakMap<object, Map<number, number>>();
  private readonly packed: (Float64Array | null)[] = [];
  private readonly given = new Set<number>();

  /** 書体 font の字形 glyph の番号。輪郭がなければ -1 */
  id(font: ViewFont, glyph: ViewGlyph): number {
    let byGlyph = this.ids.get(font);
    if (!byGlyph) this.ids.set(font, (byGlyph = new Map()));
    const key = glyph.code * 8 + glyph.length;
    let id = byGlyph.get(key);
    if (id === undefined) {
      const path = textSpacePath(font, glyph, "glyf");
      id = path ? this.packed.push(pack(path)) - 1 : -1;
      byGlyph.set(key, id);
    }
    return id;
  }

  /** 番号 id の輪郭。もう写しに入れた番号なら null */
  take(id: number): Float64Array | null {
    if (id < 0 || this.given.has(id)) return null;
    this.given.add(id);
    return this.packed[id] ?? null;
  }
}

/**
 * ページの写しを作る。only があれば、その行（lines の番号）の字だけを入れる。table（同じ流れで続けて作る写しで共有
 * する）がなければ、この写しだけの表を使う
 */
export function pageView(page: ViewSource, only?: Iterable<number>, table = new OutlineTable()): PageViewData {
  const outlines: [number, Float64Array][] = [];
  const charOf = (i: number): ViewChar => {
    const c = page.text.chars[i]!;
    const outline = table.id(c.font, c.glyph);
    const packed = table.take(outline);
    if (packed) outlines.push([outline, packed]);
    return { text: c.text, matrix: c.matrix, renderMode: c.renderMode, fill: c.fill, fillAlpha: c.fillAlpha, hidden: c.hidden, outline };
  };
  const cells: [number, ViewChar[][]][] = [];
  for (const l of only ?? page.lines.keys()) {
    const line = page.lines[l];
    if (line) cells.push([l, line.elements.map((e) => (e.kind === "cell" ? e.chars.map(charOf) : []))]);
  }
  return { index: page.index, bounds: page.bounds, lines: page.lines.map(withoutChars), paragraphs: page.paragraphs, cells, outlines };
}

const NONE: readonly number[] = [];

/** 行から、ページの字の番号を外したもの（PageViewData.lines） */
export function withoutChars(line: EditableLine): EditableLine {
  return {
    ...line,
    line: { ...line.line, chars: NONE, gaps: NONE },
    elements: line.elements.map((e) => (e.kind === "cell" ? { ...e, chars: NONE } : e)),
  };
}

/** 字の番号を外した行どうしが、同じか（写しを送り直すかを決める） */
export function sameViewLine(a: EditableLine, b: EditableLine): boolean {
  if (
    a.baseline !== b.baseline ||
    a.ascent !== b.ascent ||
    a.descent !== b.descent ||
    a.locked !== b.locked ||
    a.elements.length !== b.elements.length ||
    a.stops.length !== b.stops.length ||
    a.direction[0] !== b.direction[0] ||
    a.direction[1] !== b.direction[1] ||
    a.normal[0] !== b.normal[0] ||
    a.normal[1] !== b.normal[1]
  )
    return false;
  const [p, q] = [a.line, b.line];
  if (p.text !== q.text || p.rtl !== q.rtl || p.size !== q.size || p.start !== q.start || p.end !== q.end || p.position !== q.position || p.direction[0] !== q.direction[0] || p.direction[1] !== q.direction[1]) return false;
  for (let i = 0; i < a.stops.length; i++) if (a.stops[i] !== b.stops[i]) return false;
  for (let i = 0; i < a.elements.length; i++) {
    const [e, f] = [a.elements[i]!, b.elements[i]!];
    if (e.kind !== f.kind || e.start !== f.start) return false;
    if (e.kind === "gap" && f.kind === "gap" && e.width !== f.width) return false;
    if (e.kind === "cell" && f.kind === "cell" && (e.text !== f.text || e.advance !== f.advance || e.lead !== f.lead || e.blank !== f.blank)) return false;
  }
  return true;
}

/** sameViewLine が比べる項目（項目を足したら、比べ方も足す。test/view.test.ts が確かめる） */
export const VIEW_LINE_KEYS = {
  line: ["line", "elements", "locked", "direction", "normal", "baseline", "ascent", "descent", "stops"],
  textLine: ["chars", "text", "rtl", "direction", "size", "start", "end", "position", "gaps"],
  cell: ["kind", "chars", "text", "start", "advance", "lead", "blank"],
  gap: ["kind", "start", "width"],
} as const;

function pack(path: readonly PathSegment[]): Float64Array {
  const out: number[] = [];
  for (const s of path) {
    if (s.op === "move") out.push(0, s.x, s.y);
    else if (s.op === "line") out.push(1, s.x, s.y);
    else out.push(2, s.x1, s.y1, s.x2, s.y2, s.x, s.y);
  }
  return Float64Array.from(out);
}

/** 詰めた輪郭を、輪郭の区切りの並びに戻す */
export function unpackOutline(packed: Float64Array): PathSegment[] {
  const out: PathSegment[] = [];
  for (let i = 0; i < packed.length; ) {
    const op = packed[i]!;
    if (op === 2) {
      out.push({ op: "curve", x1: packed[i + 1]!, y1: packed[i + 2]!, x2: packed[i + 3]!, y2: packed[i + 4]!, x: packed[i + 5]!, y: packed[i + 6]! });
      i += 7;
    } else {
      out.push(op === 0 ? { op: "move", x: packed[i + 1]!, y: packed[i + 2]! } : { op: "line", x: packed[i + 1]!, y: packed[i + 2]! });
      i += 3;
    }
  }
  return out;
}

/**
 * 点（ユーザー空間）に最も近い行と、その行でいちばん近い境目。行の枠（字の上端から下端、行の始まりから終わり）
 * から reach より離れた行は選ばない。
 */
export function locateLine(lines: readonly EditableLine[], point: Vector, reach = 0): { line: number; index: number } | null {
  let best: { line: number; distance: number; size: number } | null = null;
  lines.forEach((l, i) => {
    const s = point[0] * l.direction[0] + point[1] * l.direction[1];
    const t = point[0] * l.normal[0] + point[1] * l.normal[1];
    const first = l.stops[0]!;
    const last = l.stops[l.stops.length - 1]!;
    const ds = Math.max(0, Math.min(first, last) - s, s - Math.max(first, last));
    const dt = Math.max(0, l.baseline - l.ascent - t, t - (l.baseline + l.descent));
    const distance = Math.hypot(ds, dt);
    if (distance > reach) return;
    // 同じ近さなら、小さい字の行（大きい字の枠の中に入った添え字など）
    if (!best || distance < best.distance || (distance === best.distance && l.line.size < best.size)) best = { line: i, distance, size: l.line.size };
  });
  if (!best) return null;
  const found = best as { line: number };
  return { line: found.line, index: nearestStop(lines[found.line]!, point) };
}

/** 行の中で、点にいちばん近い境目 */
export function nearestStop(l: EditableLine, point: Vector): number {
  const s = point[0] * l.direction[0] + point[1] * l.direction[1];
  let index = 0;
  l.stops.forEach((stop, i) => {
    if (Math.abs(stop - s) < Math.abs(l.stops[index]! - s)) index = i;
  });
  return index;
}

/**
 * 行送りの向きに隣の行（step が 1 なら次、-1 なら前）と、その行で座標 s（行の向き）にいちばん近い境目。
 * 同じ向きの行のうち、s の真上・真下にあるものを優先して、いちばん近いもの。なければ null。
 */
export function neighbourLine(lines: readonly EditableLine[], line: number, step: 1 | -1, s: number): { line: number; index: number } | null {
  const from = lines[line];
  if (!from) return null;
  let best: { line: number; score: number } | null = null;
  lines.forEach((l, i) => {
    if (i === line || l.direction[0] * from.direction[0] + l.direction[1] * from.direction[1] < 0.99) return;
    const away = (l.baseline - from.baseline) * step;
    if (away < 0.25 * Math.min(l.line.size, from.line.size)) return;
    const first = Math.min(l.stops[0]!, l.stops[l.stops.length - 1]!);
    const last = Math.max(l.stops[0]!, l.stops[l.stops.length - 1]!);
    const aside = Math.max(0, first - s, s - last);
    const score = away + 3 * aside;
    if (!best || score < best.score) best = { line: i, score };
  });
  if (!best) return null;
  const found = (best as { line: number }).line;
  const target = lines[found]!;
  let index = 0;
  target.stops.forEach((stop, i) => {
    if (Math.abs(stop - s) < Math.abs(target.stops[index]! - s)) index = i;
  });
  return { line: found, index };
}

/** 行（lines の番号）のある段落（paragraphs の番号）。なければ -1 */
export function paragraphIndex(paragraphs: readonly (readonly number[])[], line: number): number {
  return paragraphs.findIndex((p) => line >= p[0]! && line <= p[p.length - 1]!);
}

/** 行の向きの座標 s・行送りの向きの座標 t の点（ユーザー空間） */
export function linePoint(line: EditableLine, s: number, t: number): Vector {
  return [s * line.direction[0] + t * line.normal[0], s * line.direction[1] + t * line.normal[1]];
}
