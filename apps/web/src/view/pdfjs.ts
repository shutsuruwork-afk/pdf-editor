// 描画は当面 pdf.js に任せる（自前の描画は Phase 1 以降。docs/decisions.md を参照）。
// このモジュールは最初の描画のときに読み込む（pdf.js は大きいので、起動を重くしない）。
import { OPS, type PDFPageProxy, type PageViewport, GlobalWorkerOptions, RenderingCancelledException, PDFWorker, getDocument, type PDFDocumentProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import rendererUrl from "pdfjs-dist/build/pdf.renderer.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;
// ページの描画も別の流れ（pdf.js の描画用のワーカー。OffscreenCanvas）で行う：描き直しのあいだ、画面の流れを止めない
GlobalWorkerOptions.rendererSrc = rendererUrl;

/** pdf.js が読む補助データの置き場（vite.config.ts が配信する）。ワーカーから読むので絶対 URL にする。 */
const asset = (dir: string) => new URL(`${import.meta.env.BASE_URL}pdfjs/${dir}/`, location.href).href;

export type { PDFDocumentProxy };

export interface Opened {
  promise: Promise<PDFDocumentProxy>;
  destroy: () => Promise<void>;
}

/** 保存したバイト列を pdf.js で開く。パスワードは文書を開けたときのもの。 */
export function open(data: Uint8Array, password: string, worker?: PDFWorker): Opened {
  const task = getDocument({
    worker,
    data: data.slice(), // pdf.js は渡したバッファをワーカーへ移して使えなくするので、写しを渡す
    password,
    cMapUrl: asset("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: asset("standard_fonts"),
    wasmUrl: asset("wasm"),
    iccUrl: asset("iccs"),
    enableXfa: false,
    // 字は書体の輪郭をそのまま塗る（ブラウザの字の描画に任せない）。打った字の即時の映し（edit/echo.ts）も輪郭を
    // 塗るので、描き直しが届いたときに字の縁の見え方が変わらない（ブラウザの字の描画は字形を画素に合わせる）。
    // ブラウザごとの字の描画の違いにも左右されない
    disableFontFace: true,
  });
  let done: Promise<void> | undefined;
  return { promise: task.promise, destroy: () => done ??= task.destroy() };
}

/** 描画用の流れを自分で起こせるか（OffscreenCanvas がないブラウザでは pdf.js に任せる） */
const canDraw = () => typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && !!document.fonts;

/** 描画用の流れを1つ起こす（起こせなければ null） */
function drawer(): Worker | null {
  try {
    return new Worker(rendererUrl, { type: "module" });
  } catch {
    return null;
  }
}

/** 先に起こしておいた、まだ文書を持たない解析用・描画用のワーカー（warm） */
let spare: { worker: PDFWorker; drawers: Worker[] } | null = null;

/**
 * 次に開く文書のためのワーカーを先に起こしておく（解析用1つと描画用1つ）。ワーカーの起動とスクリプトの読み込みを、
 * ファイルを選んでいるあいだに済ませる。まだ文書を持たないので、次に作る Reader が引き取る（1つだけ）
 */
export function warm(): void {
  if (spare || typeof Worker === "undefined") return;
  const d = canDraw() ? drawer() : null;
  spare = { worker: new PDFWorker(), drawers: d ? [d] : [] };
}

// pdf.js は文書を開くたびに、解析用と描画用のワーカーを起動する。どちらの起動も、同じ文書の
// 次の版では繰り返さない。版ごとに新しい読み込み（別の文書番号・ページ・描画の接続）を使う。
// ワーカーを外から渡すと、読み込みを破棄してもワーカーは止まらないので、最後にこちらで止める。
export class Reader {
  private readonly worker: PDFWorker;
  // 画面に残っている版と、次に見せる版。それぞれに描画の流れが一つずつ必要。
  private readonly drawers: Worker[] = [];
  private readonly active = new Set<Opened>();
  private readonly retiring = new Set<Promise<void>>();
  private closed = false;

  constructor(private readonly retry: () => void) {
    // 先に起こしたワーカーがあれば引き取る（壊れていれば使わない）
    const taken = spare && !spare.worker.destroyed ? spare : null;
    spare = null;
    this.worker = taken?.worker ?? new PDFWorker();
    for (const d of taken?.drawers ?? []) {
      d.addEventListener("error", this.failed);
      d.addEventListener("messageerror", this.failed);
      this.drawers.push(d);
    }
    void this.worker.promise.then(() => {
      // ワーカーを起こせず同じ流れで読む pdf.js の代替用ポートは、イベントの種類を区別しない。
      if (this.closed || !(this.worker.port instanceof EventTarget)) return;
      this.worker.port.addEventListener("error", this.failed);
      this.worker.port.addEventListener("messageerror", this.failed);
    }, this.failed);
  }

  /** 書き換え始めるときに、表示中の版を待たずに描けるようにもう一つ用意する。 */
  prepare(count = 2) {
    if (this.closed || !canDraw()) return;
    while (this.drawers.length < count) {
      const d = drawer();
      // ワーカーを自分で用意できなければ従来通り pdf.js に任せる。
      if (!d) return;
      d.addEventListener("error", this.failed);
      d.addEventListener("messageerror", this.failed);
      this.drawers.push(d);
    }
  }

  // 解析か描画の流れが壊れたときだけ、最新の版を、ワーカーを使い回さず読み直す。
  private readonly failed = () => {
    if (!this.closed) {
      this.close();
      this.retry();
    }
  };

  private stop() {
    if (!this.worker.destroyed) {
      if (this.worker.port instanceof EventTarget) {
        this.worker.port.removeEventListener("error", this.failed);
        this.worker.port.removeEventListener("messageerror", this.failed);
      }
      this.worker.destroy();
      for (const drawer of this.drawers) {
        drawer.removeEventListener("error", this.failed);
        drawer.removeEventListener("messageerror", this.failed);
        drawer.terminate();
      }
      this.drawers.length = 0;
    }
  }

  open(data: Uint8Array, password: string): Opened {
    if (this.closed) return open(data, password);
    let task: Opened | undefined;
    let done: Promise<void> | undefined;
    let cancelWait: (() => void) | undefined;
    const start = async () => {
      // 連打で中止した版の処理を積み上げない。待つあいだに次の版が来たら、写しすら作らない。
      if (this.retiring.size) {
        const cancelled = new Promise<void>((resolve) => { cancelWait = resolve; });
        await Promise.race([Promise.all(this.retiring), cancelled]);
      }
      if (done || this.closed) throw new Error("読み込みを中止しました");
      this.prepare(this.active.size ? 2 : 1);
      // rendererPorts を読むのは getDocument の呼び出し時。別の文書に貸さないよう、非同期の処理に入る前に戻す。
      const previous = GlobalWorkerOptions.rendererPorts;
      try {
        GlobalWorkerOptions.rendererPorts = this.drawers;
        task = open(data, password, this.worker);
      } finally {
        GlobalWorkerOptions.rendererPorts = previous;
      }
      return task.promise;
    };
    const release = () => {
      this.active.delete(handle);
      cancelWait?.();
      if (!task) return Promise.resolve();
      // 壊れた相手から片づけ完了の返事が来ないとき、次の版まで待たせ続けない。
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(reject, 5000); });
      const wait = Promise.race([task.destroy(), timeout]).catch(this.failed).finally(() => {
        clearTimeout(timer);
        this.retiring.delete(wait);
      });
      this.retiring.add(wait);
      return wait;
    };
    const handle = { promise: start(), destroy: () => done ??= release() };
    this.active.add(handle);
    return handle;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const handle of this.active) void handle.destroy();
    void Promise.all(this.retiring).then(() => this.stop());
  }
}

export const isCancelled = (err: unknown) => err instanceof RenderingCancelledException;

/** ページの初めの字の命令だけを省く。読み方・命令の境目が違って同じ行を指せないときは使わない。 */
export function withoutFirstLine(page: PDFPageProxy, viewport: PageViewport, text: string) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  let count = 0, failed = false;
  const task = page.render({
    canvas, viewport,
    operationsFilter: (i, { fnArray, argsArray }) => {
      if (failed || count === text.length) return true;
      const op = fnArray[i]!;
      if (op !== OPS.showText) {
        if (op === OPS.showSpacedText || op === OPS.nextLineShowText || op === OPS.nextLineSetSpacingShowText) failed = true;
        return true;
      }
      const glyphs: unknown = argsArray[i]?.[0];
      if (!Array.isArray(glyphs)) {
        failed = true;
        return true;
      }
      for (const glyph of glyphs) {
        if (typeof glyph === "number") continue;
        if (typeof glyph?.unicode !== "string" || !glyph.unicode || !text.startsWith(glyph.unicode, count)) {
          failed = true;
          return true;
        }
        count += glyph.unicode.length;
      }
      return false;
    },
  });
  const promise = task.promise.then(() => !failed && count === text.length ? canvas : null);
  return { promise, cancel: () => task.cancel() };
}
