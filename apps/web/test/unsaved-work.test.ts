import { expect, test, vi } from "vitest";
import { DocWorker } from "../src/edit/client";
import type { FromWorker } from "../src/edit/protocol";
import type { FirstReader } from "../src/view/first-reader";

function fixture() {
  const bus = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as ((e: MessageEvent<FromWorker>) => void) | null };
  const first = { close: vi.fn() };
  const worker = new DocWorker(bus as unknown as Worker, first as unknown as FirstReader);
  const actual: boolean[] = [];
  const stop = worker.watchUnsaved(() => actual.push(worker.unsaved));
  const push = (m: FromWorker) => bus.onmessage!({ data: m } as MessageEvent<FromWorker>);
  const revision = (seq: number, dirty: boolean) =>
    push({ type: "snapshot", seq, views: [], stale: [], snapshot: {
      revision: seq, dirty, selection: null, ghost: null, notice: null, canUndo: dirty, canRedo: false, echo: null,
    } });
  return { bus, worker, actual, stop, push, revision };
}

test("入力を送ったときから、最後の入力が確定して保存されるまで作業を守る", () => {
  const { worker, actual, push, revision } = fixture();
  expect(worker.unsaved).toBe(false);
  worker.send({ type: "call", seq: 1, method: "insert", args: ["長い貼り付け"] });
  expect(actual).toEqual([true]);
  worker.send({ type: "call", seq: 2, method: "undo", args: [] });
  push({ type: "ack", seq: 1 });
  expect(actual).toEqual([true]); // 古い返事で、後ろの入力を忘れない
  revision(2, true);
  expect(actual).toEqual([true]); // 入力待ちから確定済みに変わっても警告は途切れない
  worker.send({ type: "call", seq: 3, method: "saved", args: [2, false] });
  expect(actual).toEqual([true]);
  revision(3, false);
  expect(actual).toEqual([true, false]);
});

test("変更されなかった入力・取り消した文書が他の文書の警告を残さない", () => {
  const { worker, actual, push, revision } = fixture();
  worker.send({ type: "call", seq: 1, method: "clear", args: [] });
  expect(actual).toEqual([]);
  worker.send({ type: "call", seq: 2, method: "remove", args: [-1, "element"] });
  push({ type: "ack", seq: 2 });
  expect(actual).toEqual([true, false]);
  revision(3, true);
  worker.terminate();
  expect(actual).toEqual([true, false, true, false]);
});

test("まとめた編集の失敗通知で、もう一つの反映待ちは消さない", async () => {
  const { worker, actual, push, revision } = fixture();
  const first = worker.ask(id => ({ type: "pageMarks", id, command: { action: "accept", request: "marks", target: "paper" } }));
  const check = expect(first).rejects.toThrow("invalid");
  const second = worker.ask(id => ({ type: "paperTransfer", id, command: { action: "accept", request: "change", target: "paper", manual: true } }));
  expect(actual).toEqual([true]);
  push({ type: "reply", id: 1, value: null, error: "invalid" });
  expect(actual).toEqual([true]);
  revision(3, true);
  push({ type: "reply", id: 2, value: "accepted" });
  expect(actual).toEqual([true]);
  revision(4, false);
  expect(actual).toEqual([true, false]);
  await check;
  await expect(second).resolves.toBe("accepted");
});

test("送信できなかった入力は、画面が待つ変更に数えない", () => {
  const { worker, actual, bus } = fixture();
  bus.postMessage.mockImplementationOnce(() => { throw new Error("cannot send"); });
  expect(() => worker.send({ type: "call", method: "insert", seq: 1, args: ["x"] })).toThrow("cannot send");
  expect(actual).toEqual([]);
  expect(worker.unsaved).toBe(false);
});
