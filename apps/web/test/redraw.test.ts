import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Redraw, type Paper } from "../src/view/redraw";

const paper = (revision: number) => ({ revision, data: Uint8Array.of(revision) });

function setup() {
  const show = vi.fn();
  const send: { resolve: (paper: Paper) => void; reject: (err: Error) => void }[] = [];
  const write = vi.fn(() => new Promise<Paper>((resolve, reject) => send.push({ resolve, reject })));
  return { queue: new Redraw(write, show), send, write, show };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("presents an already written revision immediately and only once, with no extra write", () => {
  const { queue, write, show } = setup();
  const ready = paper(1);
  queue.request({ revision: 1, ready });
  expect(show).toHaveBeenCalledExactlyOnceWith(ready);
  queue.request({ revision: 1 });
  queue.request({ revision: 0 });
  expect(write).not.toHaveBeenCalled();
  expect(show).toHaveBeenCalledTimes(1);
});

it("does not trust a bundled paper for a different revision", async () => {
  const { queue, send, show } = setup();
  queue.request({ revision: 3, ready: paper(2) });
  expect(show).not.toHaveBeenCalled();
  send[0]!.resolve(paper(3));
  await vi.runAllTimersAsync();
  expect(show).toHaveBeenCalledExactlyOnceWith(paper(3));
});

it("coalesces requests arriving during a slow write, rejecting the superseded answer", async () => {
  const { queue, send, show, write } = setup();
  queue.request({ revision: 1 });
  expect(write).toHaveBeenCalledTimes(1);
  for (let revision = 2; revision <= 50; revision++) queue.request({ revision });
  await vi.advanceTimersByTimeAsync(500);
  expect(write).toHaveBeenCalledTimes(1);
  send[0]!.resolve(paper(28));
  await vi.runAllTimersAsync();
  expect(show).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledTimes(2);
  send[1]!.resolve(paper(50));
  await vi.runAllTimersAsync();
  expect(show).toHaveBeenCalledExactlyOnceWith(paper(50));
});

it("does not roll back an already delivered newer paper on late failure", async () => {
  const { queue, send, show, write } = setup();
  queue.request({ revision: 1 });
  queue.request({ revision: 2, ready: paper(2) });
  send[0]!.reject(new Error("old document"));
  await vi.runAllTimersAsync();
  expect(show).toHaveBeenCalledExactlyOnceWith(paper(2));
  expect(write).toHaveBeenCalledTimes(1);
});

it("does not schedule the same revision twice when an echo is withdrawn", async () => {
  const { queue, send, show, write } = setup();
  queue.request({ revision: 3, pending: true });
  expect(write).not.toHaveBeenCalled();
  queue.request({ revision: 3, pending: false });
  expect(write).toHaveBeenCalledTimes(1);
  queue.request({ revision: 3 });
  send[0]!.resolve(paper(3));
  await vi.runAllTimersAsync();
  expect(show).toHaveBeenCalledExactlyOnceWith(paper(3));
  expect(write).toHaveBeenCalledTimes(1);
});

it("settles a pending redraw, but never shows a scheduled or late result after close", async () => {
  const { queue, send, show } = setup();
  queue.request({ revision: 2, ready: paper(2), pending: true });
  expect(show).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(show).toHaveBeenCalledExactlyOnceWith(paper(2));
  queue.request({ revision: 3 });
  queue.request({ revision: 4, ready: paper(4), pending: true });
  queue.close();
  queue.request({ revision: 5, ready: paper(5) });
  send[0]!.resolve(paper(3));
  await vi.runAllTimersAsync();
  expect(show).toHaveBeenCalledTimes(1);
});
