import { expect, test } from "vitest";
import { RecentPapers } from "../src/view/recent-papers";

test("only a detached same-scale bitmap can return, and only once", () => {
  const m = new RecentPapers();
  const a = { width: 810, height: 1056 };
  m.put(7, a, 1, 1);
  expect(m.take(7, 1.01, 1)).toBeUndefined();
  expect(m.take(7, 1, 1)).toBeUndefined();
  m.put(7, a, 1, 1);
  expect(m.take(7, 1, 2)).toBeUndefined();
  m.put(7, a, 1, 2);
  expect(m.take(6, 1, 2)).toBeUndefined();
  expect(m.take(7, 1, 2)).toBe(a);
  expect(m.take(7, 1, 2)).toBeUndefined();
});

test("bound retained pixels and count independently; replacing the same page doesn't double charge", () => {
  const m = new RecentPapers(20);
  const a = { width: 1, height: 5 }, b = { width: 3, height: 5 };
  m.put(1, a, 1, 1);
  m.put(2, a, 1, 1);
  m.put(2, b, 1, 1);
  m.put(9, { width: 42, height: 1 }, 1, 1);
  expect(m.take(9, 1, 1)).toBeUndefined();
  expect(m.take(1, 1, 1)).toBe(a);
  m.put(3, b, 1, 1);
  expect(m.take(2, 1, 1)).toBeUndefined();
  expect(m.take(3, 1, 1)).toBe(b);
  for (let i = 1; i <= 5; i++) m.put(i, {width:1, height:1}, 1, 1);
  expect(m.take(1, 1, 1)).toBeUndefined();
  expect(m.take(2, 1, 1)).toBeDefined();
});
