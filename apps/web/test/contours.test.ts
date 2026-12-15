import { expect, test } from "vitest";
import { appendContours, sameContours } from "../src/edit/contours";

test("preserves all starts, ends and control points through skew, flip and translation", () => {
  const out: number[][] = [[100, 200]];
  appendContours(out, [
    { op: "move", x: 1, y: 2 },
    { op: "line", x: -2, y: -1 },
    { op: "curve", x1: 3, y1: 2, x2: 4, y2: 3, x: 5, y: 4 },
    { op: "move", x: 0, y: 0 },
  ], [2, 3, 4, -5, 6, 7]);
  expect(out).toEqual([[100, 200], [16, 0, 1, -2, 6, 2, 20, 6, 26, 4, 32, 2], [6, 7]]);
  expect(sameContours(out, structuredClone(out))).toBe(true);
  for (const [i, row] of out.entries()) for (const j of row.keys()) {
    const other = structuredClone(out);
    other[i]![j] = row[j]! + 1e-10;
    expect(sameContours(out, other)).toBe(false);
  }
  expect(sameContours(out, [...out, []])).toBe(false);
  expect(sameContours(out, [[100, 200, 1], ...out.slice(1)])).toBe(false);
});
