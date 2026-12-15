// PDF.js の起動は、ファイルの選択・読み取りと並行にできる。
// 空の読取器を一度しか渡さない。文書も資格情報もここには渡さない。
import type { Reader } from "./pdfjs";

export class FirstReader {
  private reader?: Reader;
  private retry?: () => void;
  private finished = false;

  constructor() {
    void import("./pdfjs").then(({ Reader }) => {
      if (this.finished) return;
      this.reader = new Reader(() => {
        // 引き取る前の故障なら捨てるだけ。引き取った後は通常の再試行。
        this.reader = undefined;
        this.retry?.();
      });
      this.reader.prepare(1);
    }).catch(() => this.close());
  }

  get isPrepared() { return this.reader?.isPrepared === true; }

  take(retry: () => void): Reader | undefined {
    const reader = this.reader;
    this.finished = true;
    this.reader = undefined;
    if (reader) this.retry = retry;
    return reader;
  }

  close() {
    this.finished = true;
    this.retry = undefined;
    this.reader?.close();
    this.reader = undefined;
  }
}
