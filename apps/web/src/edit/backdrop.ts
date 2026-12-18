// 行の字を除いたページのバイト列を、手伝いの worker（backdrop-worker.ts）に頼む（画面の流れの側の窓口）。
// worker は初めて頼むときに起こす（手の空いたときにだけ頼む）。答えを待つあいだに取り下げたもの（cancel）は、答えを捨てる。
import type { EditableLine } from "@pdf-editor/core";
import type { BackdropAnswer, BackdropRequest } from "./backdrop-worker";
import { lineQuad } from "./lines";

/** 写して渡すバイト列の上限：写すのは画面の流れ（大きな文書を写すと、手の空いたときでも次の打鍵を待たせうる） */
const MAX_BYTES = 8 * 1024 * 1024;

let helper: { worker: Worker; next: number; waiting: Map<number, (bytes: Uint8Array | null) => void> } | null = null;

function helperOf(): NonNullable<typeof helper> | null {
  if (helper) return helper;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./backdrop-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
  const h = (helper = { worker, next: 0, waiting: new Map<number, (bytes: Uint8Array | null) => void>() });
  worker.onmessage = (e: MessageEvent<BackdropAnswer>) => {
    h.waiting.get(e.data.id)?.(e.data.bytes);
    h.waiting.delete(e.data.id);
  };
  worker.onerror = worker.onmessageerror = () => {
    for (const done of h.waiting.values()) done(null);
    h.waiting.clear();
    worker.terminate();
    if (helper === h) helper = null;
  };
  return h;
}

/** data（見えている画を描いたバイト列）から、ページ page の行 line の字を除いたバイト列を作る。作れなければ null */
export function withoutLine(data: Uint8Array, page: number, line: EditableLine): { readonly promise: Promise<Uint8Array | null>; readonly cancel: () => void } {
  const h = data.byteLength <= MAX_BYTES ? helperOf() : null;
  if (!h) return { promise: Promise.resolve(null), cancel: () => {} };
  const id = h.next++;
  const promise = new Promise<Uint8Array | null>((resolve) => h.waiting.set(id, resolve));
  const copy = data.slice();
  h.worker.postMessage({ id, data: copy, page, quad: lineQuad(line), elements: line.elements.length } satisfies BackdropRequest, [copy.buffer]);
  return {
    promise,
    cancel: () => {
      h.waiting.get(id)?.(null);
      h.waiting.delete(id);
    },
  };
}
