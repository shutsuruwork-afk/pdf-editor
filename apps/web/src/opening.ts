// 選択中に起動するのは空のワーカーだけ。ファイルは選択後、変更を捨ててよいかと
// 保存先を確認した後に、従来どおり App で開く。文書を替えて使い回すことはしない。
import { DocWorker, editWorker } from "./edit/client";
import { FirstReader } from "./view/first-reader";

export class Opening {
  private pending?: { take(): DocWorker; cancel(): void };

  prepare(input?: HTMLInputElement | null): () => void {
    this.cancel();
    let worker: Worker;
    try { worker = editWorker(); }
    catch { return () => {}; } // 先に用意できなければ通常の手順。
    const reader = new FirstReader();
    const release = () => {
      if (this.pending !== pending) return false;
      this.pending = undefined;
      clearTimeout(timer);
      input?.removeEventListener("cancel", cancel);
      worker.removeEventListener("error", failed);
      return true;
    };
    const cancel = () => {
      if (!release()) return;
      worker.terminate();
      reader.close();
    };
    const failed = (event: Event) => {
      event.preventDefault();
      cancel();
    };
    const pending = this.pending = {
      cancel,
      take: () => {
        release();
        return new DocWorker(worker, reader);
      },
    };
    input?.addEventListener("cancel", cancel);
    worker.addEventListener("error", failed);
    // 選択をやめても cancel が来ないブラウザーを含め、待機の寿命を限る。
    const timer = setTimeout(cancel, 45_000);
    return cancel;
  }

  get release() { return this.pending?.cancel; }

  cancel() { this.pending?.cancel(); }

  take() { return this.pending?.take() ?? new DocWorker(); }
}
