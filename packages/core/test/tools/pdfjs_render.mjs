// pdf.js（独立した実装）で、ページを画像に描く（Node の中で。描画は @napi-rs/canvas）。表示するソフトの規則の写し
// （src/font/viewers.ts）を、pdf.js の実際の描画と突き合わせるため。
// 標準入力：1行に "PDF のパス\tページ（0 から）\t倍率（1 = 72 dpi）\t書き出す P6 の画像のパス"。
// 標準出力：1行に1つの JSON {"file", "ok": true} または {"file", "error"}。画は白の上に重ねた RGB。
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("pdfjs-dist/package.json"));
const { getDocument, VerbosityLevel } = await import(join(root, "legacy/build/pdf.mjs"));

async function render(path, pageIndex, scale, out) {
  const task = getDocument({
    data: new Uint8Array(readFileSync(path)),
    cMapUrl: join(root, "cmaps") + "/",
    cMapPacked: true,
    standardFontDataUrl: join(root, "standard_fonts") + "/",
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  const doc = await task.promise;
  try {
    const page = await doc.getPage(pageIndex + 1);
    const viewport = page.getViewport({ scale });
    const [w, h] = [Math.ceil(viewport.width), Math.ceil(viewport.height)];
    const { canvas, context } = doc.canvasFactory.create(w, h);
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, w, h);
    await page.render({ canvas, canvasContext: context, viewport }).promise;
    const rgba = context.getImageData(0, 0, w, h).data;
    const header = Buffer.from(`P6\n${w} ${h}\n255\n`, "latin1");
    const rgb = Buffer.alloc(w * h * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      const a = rgba[i + 3] / 255;
      for (let k = 0; k < 3; k++) rgb[j + k] = Math.round(rgba[i + k] * a + 255 * (1 - a));
    }
    writeFileSync(out, Buffer.concat([header, rgb]));
  } finally {
    await task.destroy();
  }
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line) continue;
  const [path, page, scale, out] = line.split("\t");
  let result;
  try {
    await render(path, Number(page), Number(scale), out);
    result = { file: path, ok: true };
  } catch (e) {
    result = { file: path, error: String(e?.message ?? e).slice(0, 300) };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
