// 快適さの計測の印（User Timing の measure）。画面の検査（test/comfort.gate.test.ts）が読み、時間の予算と比べる。
// 名前：edit（core で1回の編集）・echo（即時の映しの用意と描画）・rewrite（描くバイト列への書き直し）・pdfjs-open（pdf.js で開く）・
// page-render（1ページを描く）

/** fn にかかった時間を name として記録する */
export function timed<T>(name: string, fn: () => T): T {
  const start = performance.now();
  try {
    return fn();
  } finally {
    performance.measure(name, { start, end: performance.now() });
  }
}

/** 非同期の fn にかかった時間を name として記録する */
export async function timedAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await fn();
  } finally {
    performance.measure(name, { start, end: performance.now() });
  }
}
