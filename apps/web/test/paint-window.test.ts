import { expect, test, vi } from "vitest";
import { PaintWindow } from "../src/view/paint-window";

function fixture() {
  const window = new PaintWindow(), order: number[] = [];
  const done = new Map<number, () => void>();
  const add = (page: number, active = false) => window.draw(page, active, () => {
    order.push(page);
    return new Promise<void>(resolve => { done.set(page, resolve); });
  });
  return { window, order, add, done };
}

test("a distant jump starts the visible pages and the mounted input ahead of both neighbours", async () => {
  const { window, order, add, done } = fixture();
  for (let p = 995; p < 1000; p++) add(p, p === 999);
  window.show(996, 998); // after the layout, independent of submit order
  await Promise.resolve();
  expect(order).toEqual([996, 997, 999]);
  done.get(997)!();
  done.get(996)!();
  await Promise.resolve();
  await Promise.resolve();
  expect(order).toEqual([996, 997, 999]);
  done.get(999)!();
  await Promise.resolve();
  await Promise.resolve();
  expect(order).toEqual([996, 997, 999, 995, 998]);
});

test("scrolling into the same reserve or withdrawing a request requires no timer", async () => {
  const { window, order, add } = fixture();
  window.show(4, 5);
  const cancel = add(3);
  add(4);
  add(5);
  await Promise.resolve();
  expect(order).toEqual([4]);
  cancel();
  window.show(5, 6);
  await Promise.resolve();
  expect(order).toEqual([4, 5]);
  add(6);
  add(7)();
  window.show(8, 9);
  await Promise.resolve();
  expect(order).toEqual([4, 5, 6]);
});

test("a hung front page cannot starve a reserve; cancellation releases a successor once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { window, order, add, done } = fixture();
    window.show(10, 11);
    const cancel = add(10);
    add(11);
    await Promise.resolve();
    expect(order).toEqual([10]);
    await vi.advanceTimersByTimeAsync(120);
    expect(order).toEqual([10, 11]);
    add(12);
    await Promise.resolve();
    expect(order).toEqual([10, 11]);
    cancel();
    await Promise.resolve();
    expect(order).toEqual([10, 11, 12]);
    done.get(10)!();
    await vi.runAllTimersAsync();
    expect(order).toEqual([10, 11, 12]);
  } finally { vi.useRealTimers(); }
});
