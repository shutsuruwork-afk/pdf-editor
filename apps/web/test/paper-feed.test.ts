import { expect, test, vi } from "vitest";
import type { Snapshot } from "../src/edit/session";
import { PaperFeed } from "../src/view/paper-feed";

const bytes = (revision: number) => ({ revision, data: Uint8Array.of(revision) });
const saved = (revision: number): Snapshot => ({
  revision, selection: null, ghost: null, notice: null, canUndo: true, canRedo: false, dirty: true,
  echo: { page: 0, since: 0, covers: [], fresh: new Map(), marks: [], moves: [] },
});

function source() {
  let state = saved(0), ask: (() => void) | undefined;
  let display: ReturnType<typeof bytes> | undefined;
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { ask = listener; return () => { ask = undefined; }; },
    displayFor: (r: number) => display?.revision === r ? display : undefined,
    notify(snapshot: Snapshot, ready = false) {
      state = snapshot;
      display = ready ? bytes(snapshot.revision) : undefined;
      ask?.();
    },
  };
}

test("opening/retrying consumes only the newest full edition, retiring each read once", () => {
  const report = vi.fn(), feed = new PaperFeed(report);
  const log: number[] = [];
  const observe = () => feed.watch(({ data }) => {
    log.push(data[0]!);
    return () => log.push(-data[0]!);
  });
  feed.accept(bytes(2), 1);
  const close = observe();
  feed.accept(bytes(1), 1);
  feed.accept(bytes(2), 2);
  feed.accept({ error: "late" }, 1);
  feed.accept(bytes(3), 3);
  close();
  feed.accept({ error: "no PDF" }, 5);
  feed.accept(bytes(4), 4);
  expect(report.mock.calls.flat()).toEqual([null, null, "no PDF"]);
  feed.accept(bytes(5), 5);
  observe()();
  expect(log).toEqual([2, -2, 3, -3, 5, -5]);
});

test("a preview is never a source; duplicate notifications do not postpone a burst; history bypasses it", async () => {
  vi.useFakeTimers();
  try {
    const feed = new PaperFeed(() => {}), session = source(), reads: number[] = [];
    const render = vi.fn(async () => bytes(session.getSnapshot().revision));
    const close = feed.watch(({ revision }) => { reads.push(revision); return () => {}; });
    const stop = feed.follow(session, render);
    session.notify({ ...saved(1), predicted: 1 }, true);
    expect(reads).toEqual([]);
    session.notify(saved(1), true);
    expect(reads).toEqual([1]);
    session.notify(saved(2));
    await vi.advanceTimersByTimeAsync(95);
    session.notify(saved(2));
    await vi.advanceTimersByTimeAsync(30);
    expect(reads).toEqual([1, 2]);
    session.notify(saved(3));
    await Promise.resolve();
    expect(reads).toEqual([1, 2, 3]); // new isolated edit, 125 ms after the previous one
    session.notify(saved(4));
    session.notify({ ...saved(5), echo: { ...saved(5).echo!, history: true } }, true);
    expect(reads).toEqual([1, 2, 3, 5]);
    session.notify(saved(6));
    stop();
    await vi.runAllTimersAsync();
    expect(render).toHaveBeenCalledTimes(2);
    expect(reads).toEqual([1, 2, 3, 5]);
    close();
  } finally { vi.useRealTimers(); }
});

test("a superseding response or closed session cannot be overtaken by an earlier write", async () => {
  const feed = new PaperFeed(() => {}), session = source(), reads: number[] = [];
  const pending: ((value: ReturnType<typeof bytes>) => void)[] = [];
  const close = feed.watch(({ revision }) => { reads.push(revision); return () => {}; });
  const stop = feed.follow(session, () => new Promise(resolve => { pending.push(resolve); }));
  session.notify({ ...saved(1), echo: null });
  session.notify({ ...saved(2), echo: null });
  pending[1]!(bytes(2));
  await Promise.resolve();
  pending[0]!(bytes(1));
  await Promise.resolve();
  session.notify({ ...saved(3), echo: null });
  stop();
  pending[2]!(bytes(3));
  await Promise.resolve();
  close();
  expect(reads).toEqual([2]);
});
