// Node から pdf.js で、保存するバイト列そのものを開く（ブラウザもサーバーも要らない）。
// 開き方（補助データの場所・システムの書体を使わない・式を評価しない・誤りで止める）を一か所にまとめる。
// 画面（apps/web/src/view/pdfjs.ts）とは別。検証用の道具（test/tools/pdfjs_*.mjs）は gate の管理下なので触らない。
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

/** pdf.js の読み込みと、そのときの描画命令の番号表（OPS）。読み終えたら task.destroy() する。 */
export async function openPdf(bytes) {
  const { getDocument, VerbosityLevel, OPS } = await import(pathToFileURL(join(root, "legacy/build/pdf.mjs")).href);
  const task = getDocument({
    data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS,
    cMapUrl: join(root, "cmaps") + "/", cMapPacked: true,
    standardFontDataUrl: join(root, "standard_fonts") + "/", wasmUrl: join(root, "wasm") + "/",
    useSystemFonts: false, isEvalSupported: false, stopAtErrors: true,
  });
  return { task, OPS };
}
