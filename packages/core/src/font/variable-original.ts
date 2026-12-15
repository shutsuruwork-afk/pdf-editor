// 許可された原本（同一書体と呼び出し側が確認したもの）からだけ、静的な TrueType に字を足すための厳密な字形。
// この計算は原本の身元を推定しない。名前が似る書体をこの道へ渡してはならない。
import { axisSegments, roundedAxisIntersection, sameRoundedAxisValues, type AxisValues } from "./axis-interval";
import { Bytes } from "./binary";
import { leftSideBearing } from "./outline";
import type { Sfnt } from "./sfnt";
import { glyphData, trueTypeOutline, type Outline, type Point, type FixedTrueTypeGlyph } from "./truetype-write";
import { advanceDelta, advanceVariationStops, glyphDeltas, glyphVariationStops, normalizeLocation, variationAxes } from "./variation";

type Simple = Extract<Outline, { kind: "simple" }>;

interface RawGlyph {
  readonly outline: Simple;
  readonly points: readonly (readonly [number, number])[];
  readonly last: readonly number[];
  readonly left: number;
  readonly advance: number;
}

const int16 = (x: number) => Number.isInteger(x) && x >= -32768 && x <= 32767;

function rawGlyph(sfnt: Sfnt, gid: number): RawGlyph | null {
  const outline = trueTypeOutline(sfnt, gid);
  if (outline.kind !== "simple" || outline.contours.length > 256) return null;
  const points = outline.contours.flatMap((c) => c.map((p) => [p.x, p.y] as const));
  if (!points.length || points.length > 1024) return null;
  let cursor = -1;
  const last = outline.contours.map((c) => (cursor += c.length));
  const advance = sfnt.advance(gid), lsb = leftSideBearing(sfnt, gid);
  return advance === null || lsb === null ? null : { outline, points, last, left: outline.bbox[0]! - lsb, advance };
}

/** 見えている字の格納点。同じ原本なら輪郭の始点・点の種類が同じ。順を勝手に合わせ替えない。 */
function structure(a: RawGlyph, b: RawGlyph): boolean {
  const [as, bs] = [a.outline.contours, b.outline.contours];
  return as.length === bs.length && as.every((c, i) => c.length === bs[i]!.length && c.every((p, j) => p.on === bs[i]![j]!.on));
}

function valuesFor(source: Sfnt, gid: number, glyph: RawGlyph): AxisValues {
  return (coord) => {
    if (coord === 0) return [...glyph.points.flat(), glyph.left, glyph.advance];
    const c = [coord];
    const n = glyph.points.length;
    const shift = glyphDeltas(source, gid, c, n, glyph.last, glyph.points);
    const [dl, dr] = [shift?.[n]?.[0] ?? 0, shift?.[n + 1]?.[0] ?? 0];
    const xy = glyph.points.flatMap(([x, y], i) => [x + (shift?.[i]?.[0] ?? 0), y + (shift?.[i]?.[1] ?? 0)]);
    return [...xy, glyph.left + dl, glyph.advance + (advanceDelta(source, gid, c) ?? dr - dl)];
  };
}

export interface OriginalVariableFit {
  readonly limits: readonly (readonly [number, number])[];
  glyph(gid: number): FixedTrueTypeGlyph | null;
}

/** 既知の字の格納点・左余白の基準点・送り幅を全て説明する軸の範囲。1軸の横書き静的TrueTypeに限定。 */
export function fitOriginalVariable(
  source: Sfnt, target: Sfnt, pairs: readonly (readonly [number, number])[], trustedWeight?: number,
): OriginalVariableFit | null {
  const axes = variationAxes(source);
  const a = axes[0];
  if (!a || axes.length !== 1 || a.tag !== "wght" || a.min > a.default || a.default > a.max || a.min >= a.max ||
      source.unitsPerEm !== target.unitsPerEm || target.table("fvar") || target.table("gvar") ||
      !source.table("gvar") || source.table("CFF ") || source.table("CFF2") ||
      source.table("VVAR") || pairs.length < 8 || pairs.length > 64) return null;
  const ctrl = source.table("avar");
  if (ctrl && (ctrl.length < 8 || new Bytes(ctrl, "avar").u16(0) !== 1)) return null;
  // 権威ある元の指定が別にあるときも、観測との整合が必須。実装間で F2Dot14 の丸めが
  // 軸の写像の前か後に入る違いを含め、同じ字になる側に狭めない。
  let known: readonly [number, number] | null = null;
  if (trustedWeight !== undefined) {
    if (!Number.isFinite(trustedWeight) || trustedWeight < a.min || trustedWeight > a.max) return null;
    const side = trustedWeight < a.default ? a.default - a.min : a.max - a.default;
    const normalized = side === 0 ? 0 : (trustedWeight - a.default) / side;
    const mapped = normalizeLocation(source, { wght: trustedWeight })[0]!;
    const roundedInput = a.default + side * Math.round(normalized * 16384) / 16384;
    const mappedRounded = normalizeLocation(source, { wght: roundedInput })[0]!;
    const bounds = [mapped, mappedRounded, Math.round(mapped * 16384) / 16384, Math.round(mappedRounded * 16384) / 16384];
    if (bounds.some((x) => !Number.isFinite(x) || Math.abs(x) > 1)) return null;
    known = [Math.min(...bounds), Math.max(...bounds)];
  }
  const metricsStops = advanceVariationStops(source);
  if (!metricsStops) return null;
  // avar を含め、到達できる正規化軸を過少に取らない。達しない値が残れば採用条件を厳しくするだけ。
  const min = -1, max = 1;
  const within = (x: number) => Number.isFinite(x) && x >= min && x <= max;
  const ordered = (stops: readonly number[]) => [...new Set(stops.filter(within))].sort((l, r) => l - r);

  const stops = [min, max, 0, ...metricsStops];
  const reads: AxisValues[] = [];
  const seen: number[] = [];
  const recorded = new Set<number>();
  // 静的化する道具には、元の印を残すものと OVERLAP_SIMPLE を全輪郭に立てるものがある。
  // Poppler では、輪郭が同じでもこの印でラスタライズが変わる。どちらかを当てにしない。
  let preserveOverlap = true, enableOverlap = true, maybeCleared = true;
  for (const [sourceGid, targetGid] of pairs) {
    if (sourceGid === 0 || targetGid === 0 || recorded.has(targetGid)) return null;
    recorded.add(targetGid);
    const from = rawGlyph(source, sourceGid), observed = rawGlyph(target, targetGid);
    if (!from || !observed || !structure(from, observed)) return null;
    preserveOverlap &&= from.outline.overlap === observed.outline.overlap;
    enableOverlap &&= observed.outline.overlap;
    maybeCleared &&= !observed.outline.overlap;
    if (!preserveOverlap && !enableOverlap) return null;
    seen.push(...observed.points.flat(), observed.left, observed.advance);
    if (seen.length > 8192) return null;
    stops.push(...glyphVariationStops(source, sourceGid, from.last, from.points));
    if (stops.some(x => !Number.isFinite(x) || x < -1 || x > 1)) return null;
    reads.push(valuesFor(source, sourceGid, from));
  }
  const model = axisSegments(ordered(stops), (w) => reads.flatMap(read => read(w)), seen.length);
  if (!model) return null;
  const limits = model.flatMap((s) => {
    const p = roundedAxisIntersection(s, seen);
    if (!p) return [];
    if (!known) return [p];
    const l = Math.max(known[0], p[0]), r = Math.min(known[1], p[1]);
    return l <= r ? [[l, r] as const] : [];
  });
  if (!limits.length) return null;

  return {
    limits,
    glyph: (gid) => {
      if (gid <= 0) return null;
      const raw = rawGlyph(source, gid);
      if (!raw || (preserveOverlap && enableOverlap && !raw.outline.overlap) || (maybeCleared && raw.outline.overlap)) return null;
      const overlap = enableOverlap || raw.outline.overlap;
      // 書き足しの経路は命令を持ち込まない。命令が必要な字は厳密な道に入れない。
      const g = new Bytes(glyphData(source, gid), "original TrueType glyph");
      if (g.u16(10 + raw.outline.contours.length * 2) !== 0) return null;
      const t = glyphVariationStops(source, gid, raw.last, raw.points);
      if (t.some(x => !Number.isFinite(x) || x < -1 || x > 1)) return null;
      const points = [min, max, 0, ...t, ...metricsStops];
      const footprint = axisSegments(ordered(points), valuesFor(source, gid, raw), raw.points.length * 2 + 2);
      if (!footprint) return null;
      const samples = footprint.flatMap(([l, r, q]) => limits.flatMap(([a, b]) => {
        const first = Math.max(l, a), last = Math.min(r, b);
        return first <= last ? [q(first), q(last)] : [];
      }));
      const fixed = sameRoundedAxisValues(samples);
      if (!fixed) return null;
      let i = 0;
      const contours = raw.outline.contours.map(c => c.map((p): Point => ({ x: fixed[i++]!, y: fixed[i++]!, on: p.on })));
      const [left, advance] = [fixed[i++]!, fixed[i]!];
      const all = contours.flat();
      if (!all.every((p, j) => int16(p.x) && int16(p.y) && int16(p.x - (all[j - 1]?.x ?? 0)) && int16(p.y - (all[j - 1]?.y ?? 0)))) return null;
      const xs = all.map(p => p.x), ys = all.map(p => p.y);
      const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const lsb = bbox[0]! - left;
      if (!int16(lsb) || advance < 0 || advance > 65535) return null;
      return { outline: { ...raw.outline, contours, bbox, overlap }, advance, lsb, unitsPerEm: source.unitsPerEm };
    },
  };
}
