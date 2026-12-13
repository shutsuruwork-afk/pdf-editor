// 版の処理の順序を自分で決めて、遅れて終わる中止・ワーカーの障害の際の所有関係を確かめる。
// 本物の pdf.js と画素・ワーカーの寿命は reader.gate で見る。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Reader } from "../src/view/pdfjs";

const { readers, loads } = vi.hoisted(() => ({
  readers: [] as { port: EventTarget; destroy: ReturnType<typeof vi.fn> }[],
  loads: [] as { data: Uint8Array; password: string; worker: unknown; destroy: ReturnType<typeof vi.fn> }[],
}));

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  RenderingCancelledException: Error,
  PDFWorker: class {
    readonly promise = Promise.resolve();
    readonly port = new EventTarget();
    readonly destroy = vi.fn();
    constructor() { readers.push(this); }
  },
  getDocument(input: { data: Uint8Array; password: string; worker: unknown }) {
    const destroy = vi.fn(async () => {});
    loads.push({ ...input, destroy });
    return { promise: Promise.resolve({}), destroy };
  },
}));

beforeEach(() => {
  vi.stubGlobal("location", { href: "https://example.invalid/pdf-editor/" });
  readers.length = loads.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads each version from a fresh copy; keeps the reader until the last cleanup finishes", async () => {
  const retry = vi.fn();
  const r = new Reader(retry);
  const bytes = new Uint8Array([1, 2]);
  const first = r.open(bytes, "p");
  const next = r.open(bytes, "p");
  await Promise.all([first.promise, next.promise]);
  expect(loads.map((l) => l.worker)).toEqual([readers[0], readers[0]]);
  expect(loads.map((l) => l.password)).toEqual(["p", "p"]);
  expect(loads[0]!.data).toEqual(bytes);
  expect(loads[0]!.data.buffer).not.toBe(bytes.buffer);
  expect(loads[0]!.data.buffer).not.toBe(loads[1]!.data.buffer);
  await first.destroy();
  let finish!: () => void;
  loads[1]!.destroy.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  r.close();
  r.close();
  expect(readers[0]!.destroy).not.toHaveBeenCalled();
  finish();
  await next.destroy();
  await Promise.resolve();
  expect(readers[0]!.destroy).toHaveBeenCalledTimes(1);
  for (const l of loads) expect(l.destroy).toHaveBeenCalledTimes(1);
  expect(retry).not.toHaveBeenCalled();
});

it("skips superseded versions while a cancelled load is still releasing its resources", async () => {
  const r = new Reader(vi.fn());
  const show = (i: number) => r.open(new Uint8Array([i]), "");
  const first = show(1);
  await first.promise;
  let finish!: () => void;
  loads[0]!.destroy.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
  void first.destroy();
  for (let i = 2; i < 20; i++) {
    const skipped = show(i);
    void skipped.destroy();
    await expect(skipped.promise).rejects.toThrow("中止");
  }
  const last = show(20);
  expect(loads).toHaveLength(1);
  finish();
  await last.promise;
  expect(loads.map((l) => l.data[0])).toEqual([1, 20]);
  r.close();
});

it("recovers once from a broken port, never retries a different document", async () => {
  const retry = vi.fn();
  const r = new Reader(retry);
  const doc = r.open(new Uint8Array([1]), "");
  await doc.promise;
  const port = readers[0]!.port;
  port.dispatchEvent(new Event("messageerror"));
  port.dispatchEvent(new Event("error"));
  expect(retry).toHaveBeenCalledTimes(1);
  const dedicated = r.open(new Uint8Array([2]), "");
  await dedicated.promise;
  expect(loads[1]!.worker).toBeUndefined();
  await dedicated.destroy();
  const other = new Reader(retry);
  await other.open(new Uint8Array([3]), "q").promise;
  expect(loads[2]!.worker).toBe(readers[1]);
  other.close();
  readers[1]!.port.dispatchEvent(new Event("error"));
  expect(retry).toHaveBeenCalledTimes(1);
});

it("does not leave the next version hanging when teardown never answers", async () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const r = new Reader(retry);
  const doc = r.open(new Uint8Array([1]), "");
  await doc.promise;
  loads[0]!.destroy.mockReturnValue(new Promise(() => {}));
  void doc.destroy();
  const pending = r.open(new Uint8Array([2]), "");
  const aborted = expect(pending.promise).rejects.toThrow("中止");
  await vi.runAllTimersAsync();
  await aborted;
  expect(retry).toHaveBeenCalledTimes(1);
  expect(readers[0]!.destroy).toHaveBeenCalledTimes(1);
});
