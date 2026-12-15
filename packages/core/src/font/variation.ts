// 可変フォント（OpenType 1.9 の fvar・avar・gvar）：軸の位置での TrueType の字形の点のずれ。
// 似た書体で字を補うとき（Phase 3）、元の書体の太さ・幅に合う位置の字形を取る（Acrobat が置き換えに多重マスターの書体を
// 使うのと同じ考え）。
//
// - 軸の位置は、ユーザーの値（wght 700 など）を正規化（既定 0、最小 -1、最大 1）し、avar の区分線形の写像を通す。
// - 字形の点（単純グリフは輪郭の点、合成グリフは部品のずれ）と、その後ろの4つの位相点（原点・送り幅・上・下）ごとに、
//   gvar のそれぞれの組（領域とずれ）の重み（軸ごとの、領域の中での位置の積）を掛けたずれを足す。
// - 組が一部の点にしかずれを持たないとき、単純グリフの輪郭のほかの点は、輪郭の中で前後のずれを持つ点から補う（IUP）。
//   位相点と合成グリフの部品は補わない（ずれは 0）。

import { Bytes, FontFormatError } from "./binary";
import type { Sfnt } from "./sfnt";

export interface VariationAxis {
  readonly tag: string;
  readonly min: number;
  readonly default: number;
  readonly max: number;
}

/** 可変フォントの軸（fvar）。可変でなければ空 */
export function variationAxes(sfnt: Sfnt): VariationAxis[] {
  const fvar = sfnt.table("fvar");
  if (!fvar || fvar.length < 16) return [];
  const b = new Bytes(fvar, "fvar");
  const at = b.u16(4);
  const count = b.u16(8);
  const size = b.u16(10);
  const fixed = (o: number) => (b.u32(o) | 0) / 65536;
  return Array.from({ length: count }, (_, i) => {
    const o = at + i * size;
    return { tag: b.tag(o), min: fixed(o + 4), default: fixed(o + 8), max: fixed(o + 12) };
  });
}

/** 軸の位置（ユーザーの値。書かない軸は既定）を、正規化した座標（-1〜1、avar を通したもの）に */
export function normalizeLocation(sfnt: Sfnt, location: Readonly<Record<string, number>>): number[] {
  const axes = variationAxes(sfnt);
  const coords = axes.map((a) => {
    const v = Math.min(a.max, Math.max(a.min, location[a.tag] ?? a.default));
    if (v < a.default) return a.default === a.min ? 0 : (v - a.default) / (a.default - a.min);
    if (v > a.default) return a.max === a.default ? 0 : (v - a.default) / (a.max - a.default);
    return 0;
  });
  const avar = sfnt.table("avar");
  if (!avar || avar.length < 8) return coords;
  const b = new Bytes(avar, "avar");
  if (b.u16(6) !== axes.length) return coords;
  let at = 8;
  return coords.map((v) => {
    const n = b.u16(at);
    const maps = Array.from({ length: n }, (_, k) => [f2dot14(b.i16(at + 2 + k * 4)), f2dot14(b.i16(at + 4 + k * 4))] as const);
    at += 2 + n * 4;
    if (maps.length < 2) return v;
    for (let k = 1; k < maps.length; k++) {
      const [x0, y0] = maps[k - 1]!;
      const [x1, y1] = maps[k]!;
      if (v <= x1) return x1 === x0 ? y1 : y0 + ((v - x0) * (y1 - y0)) / (x1 - x0);
    }
    return maps[maps.length - 1]![1];
  });
}

const f2dot14 = (v: number) => v / 16384;

/** 字形の、gvar の組ひとつ：領域と、すべての点（位相点を含む）のずれ（補ったあと。x, y の順に並べる） */
interface GlyphTuple {
  readonly peak: readonly number[];
  readonly start: readonly number[] | null;
  readonly end: readonly number[] | null;
  readonly deltas: Float64Array;
}

const tupleCache = new WeakMap<Sfnt, Map<number, GlyphTuple[] | null>>();

/**
 * 字形 gid の点のずれ（正規化した座標 coords で）。points は字形の点の数（単純グリフは輪郭の点、合成グリフは部品の数）、
 * contours は単純グリフの輪郭ごとの最後の点の番号（IUP に使う。合成グリフは null）、original は単純グリフの点の座標
 * （IUP に使う）。返すのは points + 4 個（位相点）の [dx, dy]。ずれがなければ null。
 * 字形ごとの組（領域とずれ）は一度だけ読んで覚える：位置を変えて何度も引く（似た書体の太さ・幅を合わせる）ため
 */
export function glyphDeltas(
  sfnt: Sfnt,
  gid: number,
  coords: readonly number[],
  points: number,
  contours: readonly number[] | null,
  original: readonly (readonly [number, number])[] | null,
): [number, number][] | null {
  if (coords.every((c) => c === 0)) return null;
  const tuples = cachedGlyphTuples(sfnt, gid, coords.length, points, contours, original);
  if (!tuples) return null;
  const total = points + 4;
  const sum = new Float64Array(total * 2);
  for (const t of tuples) {
    const scalar = tupleScalar(coords, t.peak, t.start, t.end);
    if (scalar === 0) continue;
    for (let i = 0; i < sum.length; i++) sum[i]! += t.deltas[i]! * scalar;
  }
  return Array.from({ length: total }, (_, i) => [sum[i * 2]!, sum[i * 2 + 1]!]);
}

function cachedGlyphTuples(
  sfnt: Sfnt, gid: number, axes: number, points: number,
  contours: readonly number[] | null, original: readonly (readonly [number, number])[] | null,
): GlyphTuple[] | null {
  let byGlyph = tupleCache.get(sfnt);
  if (!byGlyph) tupleCache.set(sfnt, (byGlyph = new Map()));
  let tuples = byGlyph.get(gid);
  if (tuples === undefined) {
    tuples = glyphTuples(sfnt, gid, axes, points, contours, original);
    byGlyph.set(gid, tuples);
  }
  return tuples;
}

/** 1 軸の格納点のずれの折れ目。gvar を読む本体と同じ地域・IUP を使う。 */
export function glyphVariationStops(
  sfnt: Sfnt, gid: number, contours: readonly number[], original: readonly (readonly [number, number])[],
): number[] {
  return (cachedGlyphTuples(sfnt, gid, 1, original.length, contours, original) ?? [])
    .flatMap(t => [t.peak[0]!, t.start?.[0] ?? 0, t.end?.[0] ?? 0]);
}

/** 字形 gid の gvar の組をすべて読む（ずれを持たない点は IUP で補う）。gvar がない・字形にずれがなければ null */
function glyphTuples(
  sfnt: Sfnt,
  gid: number,
  axisCount: number,
  points: number,
  contours: readonly number[] | null,
  original: readonly (readonly [number, number])[] | null,
): GlyphTuple[] | null {
  const gvar = sfnt.table("gvar");
  if (!gvar) return null;
  const b = new Bytes(gvar, "gvar");
  if (b.u16(4) !== axisCount) throw new FontFormatError("gvar: the axes do not match fvar");
  const sharedCount = b.u16(6);
  const sharedAt = b.u32(8);
  const glyphCount = b.u16(12);
  const long = (b.u16(14) & 1) !== 0;
  const arrayAt = b.u32(16);
  if (gid >= glyphCount) return null;
  const offset = (i: number) => (long ? b.u32(20 + i * 4) : b.u16(20 + i * 2) * 2);
  const from = arrayAt + offset(gid);
  const to = arrayAt + offset(gid + 1);
  if (to <= from) return null;
  const total = points + 4;
  const tupleCount = b.u16(from) & 0x0fff;
  const sharedPoints = (b.u16(from) & 0x8000) !== 0;
  let data = from + b.u16(from + 2);
  let header = from + 4;
  let shared: number[] | null = null;
  if (sharedPoints) [shared, data] = readPoints(b, data);
  const out: GlyphTuple[] = [];
  for (let t = 0; t < tupleCount; t++) {
    const size = b.u16(header);
    const index = b.u16(header + 2);
    header += 4;
    let peak: number[];
    if (index & 0x8000) {
      peak = Array.from({ length: axisCount }, (_, i) => f2dot14(b.i16(header + i * 2)));
      header += axisCount * 2;
    } else {
      const k = index & 0x0fff;
      if (k >= sharedCount) throw new FontFormatError("gvar: no such shared tuple");
      peak = Array.from({ length: axisCount }, (_, i) => f2dot14(b.i16(sharedAt + (k * axisCount + i) * 2)));
    }
    let start: number[] | null = null;
    let end: number[] | null = null;
    if (index & 0x4000) {
      start = Array.from({ length: axisCount }, (_, i) => f2dot14(b.i16(header + i * 2)));
      end = Array.from({ length: axisCount }, (_, i) => f2dot14(b.i16(header + (axisCount + i) * 2)));
      header += axisCount * 4;
    }
    let at = data;
    let set: number[] | null = shared;
    if (index & 0x2000) [set, at] = readPoints(b, at);
    const list = set ?? Array.from({ length: total }, (_, i) => i);
    const [dx, afterX] = readDeltas(b, at, list.length);
    const [dy] = readDeltas(b, afterX, list.length);
    const tuple: ([number, number] | null)[] = Array.from({ length: total }, () => null);
    list.forEach((p, i) => {
      if (p < total) tuple[p] = [dx[i]!, dy[i]!];
    });
    if (set && contours && original) interpolate(tuple, contours, original);
    const deltas = new Float64Array(total * 2);
    tuple.forEach((d, i) => {
      if (!d) return;
      deltas[i * 2] = d[0];
      deltas[i * 2 + 1] = d[1];
    });
    out.push({ peak, start, end, deltas });
    data += size;
  }
  return out;
}

/** 組の重み（OpenType：軸ごとの、領域の中での位置の積） */
export function tupleScalar(coords: readonly number[], peak: readonly number[], start: readonly number[] | null, end: readonly number[] | null): number {
  let scalar = 1;
  for (let i = 0; i < coords.length; i++) {
    const p = peak[i]!;
    if (p === 0) continue;
    // 領域：中間の領域がなければ 0 から頂点まで。壊れた領域（頂点が外・0 をまたぐ）の軸は見ない（fontTools・FreeType と同じ）
    const s = start && end ? start[i]! : Math.min(0, p);
    const e = start && end ? end[i]! : Math.max(0, p);
    if (s > p || p > e || (s < 0 && e > 0)) continue;
    const v = coords[i]!;
    if (v === p) continue;
    if (v <= s || v >= e) return 0;
    scalar *= v < p ? (v - s) / (p - s) : (e - v) / (e - p);
  }
  return scalar;
}

/** 詰めた点の番号（数と、続く差の並び）。0 個は「すべての点」（null） */
function readPoints(b: Bytes, at: number): [number[] | null, number] {
  let count = b.u8(at++);
  if (count === 0) return [null, at];
  if (count & 0x80) count = ((count & 0x7f) << 8) | b.u8(at++);
  const out: number[] = [];
  let last = 0;
  while (out.length < count) {
    const control = b.u8(at++);
    const n = (control & 0x7f) + 1;
    for (let i = 0; i < n && out.length < count; i++) {
      const v = control & 0x80 ? b.u16(at) : b.u8(at);
      at += control & 0x80 ? 2 : 1;
      last += v;
      out.push(last);
    }
  }
  return [out, at];
}

/** 詰めたずれ（0 の並び・1 バイト・2 バイト・4 バイト） */
function readDeltas(b: Bytes, at: number, count: number): [number[], number] {
  const out: number[] = [];
  while (out.length < count) {
    const control = b.u8(at++);
    const n = (control & 0x3f) + 1;
    const kind = control & 0xc0;
    for (let i = 0; i < n && out.length < count; i++) {
      if (kind === 0x80) out.push(0);
      else if (kind === 0x40) {
        out.push(b.i16(at));
        at += 2;
      } else if (kind === 0xc0) {
        out.push(b.u32(at) | 0);
        at += 4;
      } else {
        const v = b.u8(at++);
        out.push(v > 127 ? v - 256 : v);
      }
    }
  }
  return [out, at];
}

/** ずれを持たない輪郭の点を、輪郭の中で前後のずれを持つ点から補う（IUP。x と y で別に） */
function interpolate(tuple: ([number, number] | null)[], contours: readonly number[], original: readonly (readonly [number, number])[]): void {
  let first = 0;
  for (const last of contours) {
    const touched: number[] = [];
    for (let i = first; i <= last; i++) if (tuple[i]) touched.push(i);
    if (touched.length > 0 && touched.length <= last - first) {
      if (touched.length === 1) {
        const d = tuple[touched[0]!]!;
        for (let i = first; i <= last; i++) if (!tuple[i]) tuple[i] = [d[0], d[1]];
      } else {
        const filled: [number, number][] = [];
        for (let i = first; i <= last; i++) {
          if (tuple[i]) continue;
          // 前と後のずれを持つ点（輪郭を回って）
          let prev = i;
          do prev = prev === first ? last : prev - 1;
          while (!tuple[prev]);
          let next = i;
          do next = next === last ? first : next + 1;
          while (!tuple[next]);
          const d: [number, number] = [0, 0];
          for (const axis of [0, 1] as const) {
            const [c1, c2] = [original[prev]![axis], original[next]![axis]];
            const [d1, d2] = [tuple[prev]![axis], tuple[next]![axis]];
            const c = original[i]![axis];
            if (c1 === c2) d[axis] = d1 === d2 ? d1 : 0;
            else {
              const [lo, hi, dlo, dhi] = c1 < c2 ? [c1, c2, d1, d2] : [c2, c1, d2, d1];
              d[axis] = c <= lo ? dlo : c >= hi ? dhi : dlo + ((c - lo) * (dhi - dlo)) / (hi - lo);
            }
          }
          filled[i - first] = d;
        }
        filled.forEach((d, k) => {
          if (d) tuple[first + k] = d;
        });
      }
    }
    first = last + 1;
  }
}

/**
 * 送り幅のずれ（HVAR。あれば、こちらを使う：OpenType・FreeType と同じ）。HVAR がなければ null（位相点のずれを使う）。
 * 値は丸めない（書くときに丸める）
 */
export function advanceDelta(sfnt: Sfnt, gid: number, coords: readonly number[]): number | null {
  const hvar = sfnt.table("HVAR");
  if (!hvar || hvar.length < 20) return null;
  const b = new Bytes(hvar, "HVAR");
  const storeAt = b.u32(4);
  const mapAt = b.u32(8);
  let outer = 0;
  let inner = gid;
  if (mapAt !== 0) [outer, inner] = deltaSetIndex(b, mapAt, gid);
  return itemDelta(b, storeAt, outer, inner, coords);
}

/**
 * 1 軸の HVAR の折れ目。選んだグリフが使わない地域も含める（余分な折れ目は結論を変えない）。
 * 左の余白を別の表で決める書体は、この道では証明しない。
 */
export function advanceVariationStops(sfnt: Sfnt): number[] | null {
  const hvar = sfnt.table("HVAR");
  if (!hvar) return [];
  const b = new Bytes(hvar, "HVAR");
  if (b.u16(0) !== 1 || b.u16(2) !== 0 || b.u32(12) !== 0 || b.u32(16) !== 0) return null;
  const store = b.u32(4);
  if (!store || b.u16(store) !== 1) return null;
  const regions = store + b.u32(store + 2);
  if (b.u16(regions) !== 1) return null;
  const n = b.u16(regions + 2);
  if (n > 256) return null;
  return Array.from({ length: n * 3 }, (_, i) => f2dot14(b.i16(regions + 4 + i * 2)));
}

/** DeltaSetIndexMap：字形の番号 → [outer, inner] */
function deltaSetIndex(b: Bytes, at: number, gid: number): [number, number] {
  const format = b.u8(at);
  const entryFormat = b.u8(at + 1);
  const count = format === 0 ? b.u16(at + 2) : b.u32(at + 2);
  const data = at + (format === 0 ? 4 : 6);
  const size = ((entryFormat & 0x30) >> 4) + 1;
  const innerBits = (entryFormat & 0x0f) + 1;
  if (count === 0) return [0, gid];
  const k = Math.min(gid, count - 1);
  let entry = 0;
  for (let i = 0; i < size; i++) entry = entry * 256 + b.u8(data + k * size + i);
  return [Math.floor(entry / 2 ** innerBits), entry % 2 ** innerBits];
}

/** ItemVariationStore の1つの項目のずれ（領域ごとの重みを掛けた和） */
function itemDelta(b: Bytes, store: number, outer: number, inner: number, coords: readonly number[]): number {
  const regionsAt = store + b.u32(store + 2);
  const dataCount = b.u16(store + 6);
  if (outer >= dataCount) return 0;
  const data = store + b.u32(store + 8 + outer * 4);
  const itemCount = b.u16(data);
  const wordField = b.u16(data + 2);
  const longWords = (wordField & 0x8000) !== 0;
  const wordCount = wordField & 0x7fff;
  const regionCount = b.u16(data + 4);
  if (inner >= itemCount) return 0;
  const regionIndexes = Array.from({ length: regionCount }, (_, i) => b.u16(data + 6 + i * 2));
  const [big, small] = longWords ? [4, 2] : [2, 1];
  const rowSize = wordCount * big + (regionCount - wordCount) * small;
  let at = data + 6 + regionCount * 2 + inner * rowSize;
  const axisCount = b.u16(regionsAt);
  let sum = 0;
  for (let r = 0; r < regionCount; r++) {
    const size = r < wordCount ? big : small;
    const delta = size === 4 ? b.u32(at) | 0 : size === 2 ? b.i16(at) : ((v) => (v > 127 ? v - 256 : v))(b.u8(at));
    at += size;
    if (delta === 0) continue;
    const region = regionsAt + 4 + regionIndexes[r]! * axisCount * 6;
    const start = Array.from({ length: axisCount }, (_, i) => f2dot14(b.i16(region + i * 6)));
    const peak = Array.from({ length: axisCount }, (_, i) => f2dot14(b.i16(region + i * 6 + 2)));
    const end = Array.from({ length: axisCount }, (_, i) => f2dot14(b.i16(region + i * 6 + 4)));
    sum += delta * tupleScalar(coords, peak, start, end);
  }
  return sum;
}
