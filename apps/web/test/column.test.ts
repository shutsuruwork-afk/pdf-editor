import { expect, test } from "vitest";
import { visibleRange } from "../src/view/column";

test("actual positions with gaps, mixed sizes, exact edges, and a jump", () => {
  const rows = [{ top: 5, bottom: 55 }, { top: 70, bottom: 100 }, { top: 120, bottom: 240 }];
  for (let top = -25; top <= 270; top += 5) {
    for (const height of [1, 15, 29, 76, 240]) {
      const { first, end } = visibleRange(rows.length, i => rows[i]!, top, top + height);
      expect(rows.slice(first, end)).toEqual(rows.filter(r => r.bottom > top && r.top < top + height));
    }
  }
  expect(visibleRange(0, () => { throw Error("empty"); }, 0, 500)).toEqual({ first: 0, end: 0 });
});

test("jumping to the last page does not measure every page", () => {
  let reads = 0;
  const range = visibleRange(10000, i => {
    reads++;
    return { top: i * 100, bottom: i * 100 + 90 };
  }, 999880, 1001000);
  expect(range).toEqual({ first: 9998, end: 10000 });
  expect(reads).toBeLessThan(20);
});
