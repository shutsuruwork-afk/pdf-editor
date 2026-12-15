// A proved containing half-plane, not a replacement for the clipping path.
export type ClipPlane = readonly [nx: number, ny: number, upper: number];
type Point = readonly [number, number];
const turn = (a: Point, b: Point, c: Point) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

/**
 * A fill made of straight segments is contained in the convex hull of all
 * segment endpoints, irrespective of winding, gaps, and subpaths. Retain an
 * outer bound only. A point within it is not proved to survive the clip.
 */
export function clipEnvelope(edges: readonly number[]): readonly ClipPlane[] {
  if (edges.length < 8 || edges.length > 128 || edges.length % 4 ||
      edges.some(x => !Number.isFinite(x) || Math.abs(x) > 1e8)) return [];
  const points: Point[] = [];
  for (let i = 0; i < edges.length; i += 2) points.push([edges[i]!, edges[i + 1]!]);
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const unique = points.filter((p, i) => i === 0 || p[0] !== points[i - 1]![0] || p[1] !== points[i - 1]![1]);
  if (unique.length < 3) return [];
  const side = (from: number, to: number, step: number) => {
    const hull: Point[] = [];
    for (let i = from; i !== to; i += step) {
      const p = unique[i]!;
      while (hull.length >= 2 && turn(hull[hull.length - 2]!, hull[hull.length - 1]!, p) <= 0) hull.pop();
      hull.push(p);
    }
    hull.pop();
    return hull;
  };
  const outer = [...side(0, unique.length, 1), ...side(unique.length - 1, -1, -1)];
  if (outer.length < 3 || outer.length > 16) return [];
  const out: ClipPlane[] = [];
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i]!, b = outer[(i + 1) % outer.length]!;
    const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
    if (!(length > 1e-9)) continue;
    const nx = dy / length, ny = -dx / length;
    let upper = -Infinity;
    // Compute support over *all* vertices. Even a nearly degenerate hull
    // approximation cannot give us a plane that cuts off an input segment.
    for (const [x, y] of unique) upper = Math.max(upper, nx * x + ny * y);
    out.push([nx, ny, upper + 1e-5]);
  }
  return out;
}

/** Keeping a bounded subset of known outer bounds can miss a refusal, never create one. */
export function withClipEnvelope(previous: readonly ClipPlane[] | undefined, extra: readonly ClipPlane[]): readonly ClipPlane[] | undefined {
  if (extra.length === 0) return previous;
  return previous?.length ? [...previous, ...extra].slice(-32) : extra;
}
