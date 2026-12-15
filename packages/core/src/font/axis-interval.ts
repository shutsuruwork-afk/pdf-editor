// 1 軸の可変書体を静的な TrueType の丸め済み座標と突き合わせる。
// 区間の全域で同じ結果になる点だけを使う。平均の近さから同一性を推定する道具ではない。

export type AxisValues = (at: number) => readonly number[];
export type AxisSegment = readonly [number, number, AxisValues];

const EPS = 1e-7;

/** 両端で跳ぶ領域もありうるので、開区間のアフィン形は内側から求めて端へ延ばす。 */
export function axisSegments(stops: readonly number[], at: AxisValues, width: number): AxisSegment[] | null {
  if (width < 1 || width > 8192 || stops.length < 2 || stops.length > 256) return null;
  if (stops.some((p, i) => !Number.isFinite(p) || (i > 0 && p <= stops[i - 1]!))) return null;
  const checked = (p: number): readonly number[] | null => {
    const v = at(p);
    return v.length === width && !v.some((x) => !Number.isFinite(x) || Math.abs(x) > 131072) ? v : null;
  };
  const out: AxisSegment[] = [];
  for (const p of stops) {
    const exact = checked(p);
    if (!exact) return null;
    out.push([p, p, () => exact]);
  }
  for (let i = 1; i < stops.length; i++) {
    const l = stops[i - 1]!, r = stops[i]!, d = r - l;
    const a = checked(l + d / 4), b = checked(l + d * 3 / 4), mid = checked((l + r) / 2);
    if (!a || !b || !mid || a.some((v, k) => Math.abs((v + b[k]!) / 2 - mid[k]!) > EPS)) return null;
    out.push([l, r, (p) => {
      const t = (p - l) * 2 / d - .5;
      return a.map((v, k) => v + (b[k]! - v) * t);
    }]);
  }
  return out;
}

/** 保存された整数が丸めの幅に入る座標だけを残す。端は広めに残し、不確かなら採用しない。 */
export function roundedAxisIntersection(segment: AxisSegment, observed: readonly number[]): readonly [number, number] | null {
  const [l, r, values] = segment;
  const a = values(l), b = values(r);
  if (a.length !== observed.length || b.length !== observed.length || observed.some((x) => !Number.isInteger(x))) return null;
  let bottom = 0, top = 1;
  for (let i = 0; i < observed.length; i++) {
    const d = b[i]! - a[i]!, center = observed[i]! - a[i]!;
    const min = center - .5 - EPS, max = center + .5 + EPS;
    if (Math.abs(d) <= EPS) {
      if (Math.min(0, d) > max || Math.max(0, d) < min) return null;
    } else if (d > 0) {
      bottom = Math.max(bottom, min / d);
      top = Math.min(top, max / d);
    } else {
      bottom = Math.max(bottom, max / d);
      top = Math.min(top, min / d);
    }
    if (bottom > top) return null;
  }
  return [l + (r - l) * bottom, l + (r - l) * top];
}

/** 丸め済みの字形が一つに定まるか。根拠の薄い半整数の近くは受け入れない。 */
export function sameRoundedAxisValues(sets: readonly (readonly number[])[]): readonly number[] | null {
  const first = sets[0];
  if (!first?.length) return null;
  const expected = first.map((x) => Math.round(x));
  return sets.every((set) => set.length === expected.length && set.every((x, i) =>
    Number.isFinite(x) && Math.round(x - EPS) === expected[i] && Math.round(x + EPS) === expected[i]))
    ? expected
    : null;
}
