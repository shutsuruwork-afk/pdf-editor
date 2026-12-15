import { expect, test } from "vitest";
import { RedrawPace } from "../src/view/redraw-pace";

test("only a real series of edits coalesces, never the first isolated edit", () => {
  const p = new RedrawPace();
  expect(p.delay(1, 100, true, 2)).toBe(0);
  expect(p.delay(1, 106, true, 2)).toBe(0);
  expect(p.delay(2, 140, true, 2)).toBeGreaterThan(0);
  expect(p.delay(2, 141, false, 2)).toBe(0);
  expect(p.delay(3, 190, false, 2)).toBe(0);
  expect(p.delay(4, 500, true, 2)).toBe(0);
});

test("one edit in a medium document does not inherit an idle wait from a slow round trip", () => {
  const p = new RedrawPace();
  expect(p.delay(1, 150, true, 24)).toBe(0);
  expect(p.delay(2, 184, true, 24)).toBeGreaterThan(0);
});

test("a slow rewrite does not starve typing; failure to draw is never debounced", () => {
  const p = new RedrawPace();
  expect(p.delay(1, 100, true, 430)).toBeGreaterThanOrEqual(430);
  expect(p.delay(1, 105, false, 430)).toBe(0);
  expect(p.delay(2, 110, false, 430)).toBe(0);
});
