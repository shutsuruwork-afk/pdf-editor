import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Opening } from "../src/opening";

const readers = vi.hoisted(() => [] as {
  isPrepared: boolean; close: ReturnType<typeof vi.fn>;
}[]);
vi.mock("../src/view/pdfjs", () => ({
  Reader: class {
    isPrepared = false;
    prepare = vi.fn();
    close = vi.fn();
    constructor() { readers.push(this); }
  },
}));
class Port extends EventTarget {
  readonly terminate = vi.fn();
  readonly postMessage = vi.fn();
  constructor() { super(); ports.push(this); }
  ready() { this.dispatchEvent(new MessageEvent("message", { data: { type: "emptyReady" } })); }
}
const ports: Port[] = [];
let page: EventTarget;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", Port);
  page = new EventTarget();
  vi.stubGlobal("window", page);
  readers.length = ports.length = 0;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("takes a single pair only after both empty workers are prepared, without sending a file", async () => {
  const opening = new Opening();
  const cancel = opening.prepare(null, true);
  expect(ports[0]!.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "prepareEmpty" });
  await vi.dynamicImportSettled();
  ports[0]!.ready();
  readers[0]!.isPrepared = true;
  const document = opening.take();
  expect(document).toBeDefined();
  expect(opening.take()).toBeUndefined();
  cancel();
  page.dispatchEvent(new Event("pagehide"));
  vi.runAllTimers();
  expect(ports[0]!.terminate).not.toHaveBeenCalled();
  expect(readers[0]!.close).not.toHaveBeenCalled();
  document!.terminate();
  expect(ports[0]!.terminate).toHaveBeenCalledOnce();
  expect(readers[0]!.close).toHaveBeenCalledOnce();
});

it.each(["edit-only", "reader-only"])("does not wait for an incomplete preparation (%s)", async (ready) => {
  const opening = new Opening();
  opening.prepare(null, true);
  await vi.dynamicImportSettled();
  if (ready === "edit-only") ports[0]!.ready();
  else readers[0]!.isPrepared = true;
  expect(opening.take()).toBeUndefined();
  expect(ports[0]!.terminate).toHaveBeenCalledOnce();
  expect(readers[0]!.close).toHaveBeenCalledOnce();
});

it("releases a drag pair on loss of the page or bounded expiry", async () => {
  const opening = new Opening();
  opening.prepare(null, true);
  await vi.dynamicImportSettled();
  page.dispatchEvent(new Event("pagehide"));
  expect(ports[0]!.terminate).toHaveBeenCalledOnce();
  expect(readers[0]!.close).toHaveBeenCalledOnce();
  opening.prepare(null, true);
  await vi.dynamicImportSettled();
  vi.advanceTimersByTime(2499);
  expect(ports[1]!.terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(ports[1]!.terminate).toHaveBeenCalledOnce();
  expect(readers[1]!.close).toHaveBeenCalledOnce();
});
