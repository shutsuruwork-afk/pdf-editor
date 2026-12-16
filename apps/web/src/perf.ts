// 快適さの計測の印（User Timing の measure）。画面の検査（test/comfort.gate.test.ts）が読み、時間の予算と比べる。
// 名前：edit（core で1回の編集）・echo（即時の映しの用意と描画）・rewrite（描くバイト列への書き直し）・pdfjs-open（pdf.js で開く）・
// page-render（1ページを描く）・file-read（開いたファイルを読む）・doc-load（worker で文書を読み込む）・resources（字を
// 読むための表を探す）・edit-start（その表を読み込み、編集を始められるまで）

// 文書を持つ流れ（edit/worker.ts）の印は、画面の流れにも写す（検査は画面の流れの記録を読む）：worker が onMeasure を差し替える

/** 印を残す（worker では、画面の流れにも送る） */
export let onMeasure = (name: string, start: number, end: number): void => {
  performance.measure(name, { start, end });
};

export function setOnMeasure(record: (name: string, start: number, end: number) => void): void {
  onMeasure = record;
}

/** fn にかかった時間を name として記録する */
export function timed<T>(name: string, fn: () => T): T {
  const start = performance.now();
  try {
    return fn();
  } finally {
    onMeasure(name, start, performance.now());
  }
}

/** 非同期の fn にかかった時間を name として記録する */
export async function timedAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    onMeasure(name, start, performance.now());
  }
}
