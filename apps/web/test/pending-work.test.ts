// 開いている文書ごとに、紙へ届く前のユーザーの操作を守る。
import { afterEach, expect, test, vi } from "vitest";
import { DocWorker } from "../src/edit/client";
import type { FromWorker } from "../src/edit/protocol";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const bus = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as ((e: MessageEvent<FromWorker>) => void) | null };
  vi.stubGlobal("Worker", class { constructor() { return bus; } });
  const worker = new DocWorker();
  const warning: boolean[] = [];
  worker.watchUnsaved(() => warning.push(worker.unsaved));
  const send = (m: FromWorker) => bus.onmessage!({ data: m } as MessageEvent<FromWorker>);
  const snapshot = (seq: number, dirty: boolean, signature?: { locked: boolean; asking: boolean; accepted: boolean }) =>
    send({ type: "snapshot", seq, views: [], stale: [], snapshot: {
      revision: dirty ? seq : 0, dirty, selection: null, ghost: null, notice: null, canUndo: dirty, canRedo: false, echo: null,
      ...(signature && { signature }),
    } });
  const ack = (seq: number) => send({ type: "ack", seq });
  return { worker, bus, warning, snapshot, ack };
}

test("入力の送信から保存を確かめるまで、古い返事や途中の状態では警告を消さない", () => {
  const { worker, warning, snapshot, ack } = fixture();
  worker.send({ type: "call", method: "insert", seq: 1, args: ["第一"] });
  worker.send({ type: "call", method: "insert", seq: 2, args: ["第二"] });
  expect(warning).toEqual([true]);
  ack(1);
  snapshot(2, false);
  expect(worker.unsaved).toBe(true);
  snapshot(2, true);
  ack(2);
  expect(warning).toEqual([true]);
  worker.send({ type: "call", method: "saved", seq: 3, args: [2] });
  expect(worker.unsaved).toBe(true);
  snapshot(3, false);
  expect(warning).toEqual([true, false]);
});

test("署名を変える承認は、字を書いていない途中の状態が届いてもまだ準備中", () => {
  const { worker, warning, snapshot, ack } = fixture();
  worker.send({ type: "call", method: "acceptSignature", seq: 1, args: [] });
  snapshot(1, false, { locked: false, asking: false, accepted: true });
  expect(worker.unsaved).toBe(true);
  ack(1); // 字形がなかったなどで、結局書けなかった
  expect(warning).toEqual([true, false]);
});

test("読むだけの操作には警告を付けない。編集が断られたら解除する", () => {
  const { worker, warning, snapshot, ack } = fixture();
  worker.send({ type: "call", method: "clear", seq: 1, args: [] });
  worker.send({ type: "call", method: "move", seq: 2, args: [1, false, "element"] });
  snapshot(2, false);
  expect(warning).toEqual([]);
  worker.send({ type: "call", method: "remove", seq: 3, args: [1, "element"] });
  snapshot(3, false);
  ack(3);
  expect(warning).toEqual([true, false]);
});

test("許可して閉じた文書の遅い返事は次の文書の警告にしない", () => {
  const { worker, bus, warning, snapshot, ack } = fixture();
  worker.send({ type: "call", method: "redo", seq: 1, args: [] });
  worker.terminate();
  snapshot(1, true);
  ack(1);
  expect(bus.terminate).toHaveBeenCalledOnce();
  expect(warning).toEqual([true, false]);
  expect(worker.unsaved).toBe(false);
});

test("送信に失敗して worker が受け取っていない編集は警告に数えない", () => {
  const { worker, bus, warning } = fixture();
  bus.postMessage.mockImplementationOnce(() => { throw new Error("cannot send"); });
  expect(() => worker.send({ type: "call", method: "insert", seq: 1, args: ["a"] })).toThrow("cannot send");
  expect(warning).toEqual([]);
});
