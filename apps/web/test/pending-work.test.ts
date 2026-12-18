// 開いている文書ごとに、worker が行い終える前のユーザーの入力も「保存していない作業」として守る（DocWorker.unsaved）。
import { afterEach, expect, test, vi } from "vitest";
import { DocWorker } from "../src/edit/client";
import type { FromWorker } from "../src/edit/protocol";
import type { Snapshot } from "../src/edit/session";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const bus = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as ((e: MessageEvent<FromWorker>) => void) | null };
  vi.stubGlobal("Worker", class { constructor() { return bus; } });
  const worker = new DocWorker();
  const warning: boolean[] = [];
  worker.watchUnsaved(() => warning.push(worker.unsaved));
  const send = (m: FromWorker) => bus.onmessage!({ data: m } as MessageEvent<FromWorker>);
  const snapshot = (seq: number, dirty: boolean) => send({ type: "snapshot", seq, views: [], stale: [], snapshot: {
    revision: dirty ? seq : 0, content: 0, undoContent: null, redoContent: null, dirty, selection: null, ghost: null, notice: null,
    canUndo: dirty, canRedo: false, echo: null,
  } as Snapshot });
  const settled = (seq: number) => send({ type: "settled", seq });
  return { worker, bus, warning, snapshot, settled };
}

test("入力を送ってから、worker が行い終えて保存するまで、途中の状態や古い答えでは警告を消さない", () => {
  const { worker, warning, snapshot, settled } = fixture();
  worker.send({ type: "call", method: "insert", seq: 1, args: ["第一"] });
  worker.send({ type: "call", method: "insert", seq: 2, args: ["第二"] });
  expect(warning).toEqual([true]);
  // 字形を取り寄せている間の映しの状態（まだ文書は変わっていない）
  snapshot(2, false);
  settled(1);
  expect(worker.unsaved).toBe(true);
  snapshot(2, true);
  settled(2);
  expect(warning).toEqual([true]);
  worker.send({ type: "call", method: "saved", seq: 3, args: [2] });
  expect(worker.unsaved).toBe(true);
  snapshot(3, false);
  expect(warning).toEqual([true, false]);
});

test("読むだけの操作には警告を付けない。断られた編集は、行い終えたら解除する", () => {
  const { worker, warning, snapshot, settled } = fixture();
  worker.send({ type: "call", method: "clear", seq: 1, args: [] });
  worker.send({ type: "call", method: "move", seq: 2, args: [1, false, "element"] });
  snapshot(2, false);
  expect(warning).toEqual([]);
  worker.send({ type: "call", method: "remove", seq: 3, args: [1, "element"] });
  snapshot(3, false);
  expect(worker.unsaved).toBe(true);
  settled(3);
  expect(warning).toEqual([true, false]);
});

test("閉じた文書の遅い答えは、警告にしない", () => {
  const { worker, bus, warning, snapshot, settled } = fixture();
  worker.send({ type: "call", method: "redo", seq: 1, args: [] });
  worker.terminate();
  snapshot(1, true);
  settled(1);
  expect(bus.terminate).toHaveBeenCalledOnce();
  expect(warning).toEqual([true, false]);
  expect(worker.unsaved).toBe(false);
});

test("worker に渡せなかった編集は数えない", () => {
  const { worker, bus, warning } = fixture();
  bus.postMessage.mockImplementationOnce(() => { throw new Error("cannot send"); });
  expect(() => worker.send({ type: "call", method: "insert", seq: 1, args: ["a"] })).toThrow("cannot send");
  expect(warning).toEqual([]);
});
