import { describe, expect, it } from "vitest";
import { axisSegments, roundedAxisIntersection, sameRoundedAxisValues } from "../src/font/axis-interval";

describe("a variable-font axis with rounded observations", () => {
  it("keeps multiple possible coordinates and only writes an identical rounded result", () => {
    const s = axisSegments([-1, 0, 1], (z) => [100 + z * 10, 140 - z * 24], 2)!;
    const feasible = s.flatMap((g) => roundedAxisIntersection(g, [102, 136]) ?? []);
    expect(Math.min(...feasible)).toBeCloseTo(.15);
    expect(Math.max(...feasible)).toBeCloseTo(.1875);
    expect(sameRoundedAxisValues(feasible.map((z) => [301 + z]))).toEqual([301]);
    expect(sameRoundedAxisValues(feasible.map((z) => [301 + 9 * z]))).toBeNull();
  });

  it("keeps disjoint feasible regions and refuses conflicting unseen glyphs", () => {
    const s = axisSegments([-1, 0, 1], (z) => [Math.abs(z) * 100], 1)!;
    const feasible = s.flatMap((g) => roundedAxisIntersection(g, [60]) ?? []);
    expect(feasible.some((x) => x < -.59)).toBe(true);
    expect(feasible.some((x) => x > .59)).toBe(true);
    expect(sameRoundedAxisValues(feasible.map((x) => [100 * x]))).toBeNull();
  });

  it("keeps an isolated exact knot without interpolating a jump into its neighbours", () => {
    const g = axisSegments([-1, 0, 1], (z) => [z === 0 ? 10 : z < 0 ? 2 : 4], 1)!;
    expect(g.flatMap((s) => roundedAxisIntersection(s, [10]) ?? [])).toEqual([0, 0]);
    expect(g.flatMap((s) => roundedAxisIntersection(s, [7]) ?? [])).toEqual([]);
  });

  it("declines nonlinear values under an incorrect set of boundaries and half-integers", () => {
    expect(axisSegments([-1, 1], (z) => [z * z], 1)).toBeNull();
    expect(sameRoundedAxisValues([[2.5], [2.5]])).toBeNull();
  });
});
