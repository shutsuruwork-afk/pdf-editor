import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Opening } from "../src/opening";
import { FirstReader } from "../src/view/first-reader";

const readers = vi.hoisted(() => [] as {
  fail: () => void; prepare: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>;
}[]);
vi.mock("../src/view/pdfjs", () => ({
  Reader: class {
    prepare = vi.fn();
    close = vi.fn();
    constructor(readonly fail: () => void) { readers.push(this); }
  },
}));
class Port extends EventTarget {
  readonly terminate = vi.fn();
  readonly postMessage = vi.fn();
  constructor() { super(); ports.push(this); }
}
const ports: Port[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", Port);
  readers.length = ports.length = 0;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("only prepares empty workers, once per choice; an old cancellation cannot close the new pair", async () => {
  const opening = new Opening();
  const cancel = opening.prepare();
  expect(ports[0]!.postMessage).not.toHaveBeenCalled();
  await vi.dynamicImportSettled();
  expect(readers[0]!.prepare).toHaveBeenCalledExactlyOnceWith(1);
  opening.prepare();
  await vi.dynamicImportSettled();
  cancel();
  expect(ports[0]!.terminate).toHaveBeenCalledOnce();
  expect(readers[0]!.close).toHaveBeenCalledOnce();
  const doc = opening.take()!;
  opening.cancel();
  vi.runAllTimers();
  expect(ports).toHaveLength(2);
  expect(ports[1]!.terminate).not.toHaveBeenCalled();
  expect(ports[1]!.postMessage).not.toHaveBeenCalled();
  expect(readers[1]!.close).not.toHaveBeenCalled();
  const retry = vi.fn();
  expect(doc.firstReader!.take(retry)).toBe(readers[1]);
  expect(doc.firstReader!.take(vi.fn())).toBeUndefined();
  readers[1]!.fail();
  expect(retry).toHaveBeenCalledOnce();
  doc.terminate();
  expect(ports[1]!.terminate).toHaveBeenCalledOnce();
  // The display now owns the reader and releases it on unmount.
  expect(readers[1]!.close).not.toHaveBeenCalled();
});

it("stops an unused pair on cancel, expiry, failure, or leaving the picker", async () => {
  for (const cause of ["cancel", "expired", "failed", "closed"]) {
    const opening = new Opening();
    const input = new EventTarget();
    opening.prepare(input as HTMLInputElement);
    await vi.dynamicImportSettled();
    const port = ports.at(-1)!;
    if (cause === "cancel") input.dispatchEvent(new Event("cancel"));
    if (cause === "expired") vi.runAllTimers();
    if (cause === "failed") port.dispatchEvent(new Event("error"));
    if (cause === "closed") opening.cancel();
    expect(port.terminate).toHaveBeenCalledOnce();
    expect(readers.at(-1)!.close).toHaveBeenCalledOnce();
    expect(opening.take()).toBeUndefined();
    expect(ports.at(-1)).toBe(port);
    await vi.dynamicImportSettled();
  }
});

it("never keeps a late or failed reader", async () => {
  const late = new FirstReader();
  late.close();
  await vi.dynamicImportSettled();
  expect(readers).toHaveLength(0);
  const failed = new FirstReader();
  await vi.dynamicImportSettled();
  readers[0]!.fail();
  expect(failed.take(vi.fn())).toBeUndefined();
});

it("does not start workers for a cold upload or an expired choice", async () => {
  const opening = new Opening();
  expect(opening.take()).toBeUndefined();
  await vi.dynamicImportSettled();
  expect(ports).toHaveLength(0);
  expect(readers).toHaveLength(0);
});
