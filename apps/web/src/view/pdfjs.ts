// 描画は当面 pdf.js に任せる（自前の描画は Phase 1 以降。docs/plan.md の決定の記録を参照）。
// このモジュールは最初の描画のときに読み込む（pdf.js は大きいので、起動を重くしない）。
import { GlobalWorkerOptions, RenderingCancelledException, getDocument, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

/** pdf.js が読む補助データの置き場（vite.config.ts が配信する）。ワーカーから読むので絶対 URL にする。 */
const asset = (dir: string) => new URL(`${import.meta.env.BASE_URL}pdfjs/${dir}/`, location.href).href;

export type { PDFDocumentProxy };

export interface Opened {
  promise: Promise<PDFDocumentProxy>;
  destroy: () => Promise<void>;
}

/** 保存したバイト列を pdf.js で開く。パスワードは文書を開けたときのもの。 */
export function open(data: Uint8Array, password: string): Opened {
  const task = getDocument({
    data: data.slice(), // pdf.js は渡したバッファをワーカーへ移して使えなくするので、写しを渡す
    password,
    cMapUrl: asset("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: asset("standard_fonts"),
    wasmUrl: asset("wasm"),
    iccUrl: asset("iccs"),
    enableXfa: false,
  });
  return { promise: task.promise, destroy: () => task.destroy() };
}

export const isCancelled = (err: unknown) => err instanceof RenderingCancelledException;
