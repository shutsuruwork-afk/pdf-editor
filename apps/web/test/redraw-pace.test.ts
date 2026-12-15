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

test("dropping an echo in flight neither reopens that edition nor blocks a newer one", async () => {
  const p = new RedrawPace();
  const writes: number[] = [];
  let first!: () => void, second!: () => void;
  const started = p.writeOnce(1, () => new Promise<void>(r => { first = r; writes.push(1); }));
  await p.writeOnce(1, async () => { writes.push(-1); });
  const next = p.writeOnce(2, () => new Promise<void>(r => { second = r; writes.push(2); }));
  first();
  await started;
  await p.writeOnce(2, async () => { writes.push(-2); });
  expect(writes).toEqual([1, 2]);
  second();
  await next;
  await expect(p.writeOnce(3, async () => { throw Error("failed"); })).rejects.toThrow("failed");
  await p.writeOnce(3, async () => { writes.push(3); });
  expect(writes).toEqual([1, 2, 3]);
});
