// pdf.js（独立した実装）で、各ページの文字を取り出す。コーパスの文字の抽出と突き合わせるため。
// 標準入力：1行に "パス\tパスワード"。標準出力：1行に1ファイルの JSON
//   {"file", "pages": [{"items": [[str, a, b, c, d, e, f, width, hasEOL, dir], ...]}]} または {"file", "error"}。
// transform（a〜f）は pdf.js の getTextContent のもの（文字の大きさを含む行列、ページの座標）。
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const require = createRequire(import.meta.url);
const root = dirname(require.resolve("pdfjs-dist/package.json"));
const { getDocument, VerbosityLevel } = await import(join(root, "legacy/build/pdf.mjs"));

const PAGE_TIMEOUT = 20_000;

async function extract(path, password) {
  const task = getDocument({
    data: new Uint8Array(readFileSync(path)),
    password,
    cMapUrl: join(root, "cmaps") + "/",
    cMapPacked: true,
    standardFontDataUrl: join(root, "standard_fonts") + "/",
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  const doc = await task.promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      try {
        const page = await doc.getPage(i);
        let timer;
        const content = await Promise.race([
          page.getTextContent({ disableNormalization: true }),
          new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("timeout")), PAGE_TIMEOUT))),
        ]).finally(() => clearTimeout(timer));
        pages.push({
          items: content.items
            .filter((it) => "str" in it)
            .map((it) => [it.str, ...it.transform.map((x) => Math.round(x * 1000) / 1000), Math.round(it.width * 1000) / 1000, it.hasEOL, it.dir]),
        });
      } catch (e) {
        pages.push({ error: String(e?.message ?? e) });
      }
    }
    return { pages };
  } finally {
    await task.destroy();
  }
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line) continue;
  const [path, password = ""] = line.split("\t");
  let out;
  try {
    out = { file: path, ...(await extract(path, password)) };
  } catch (e) {
    out = { file: path, error: String(e?.message ?? e) };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
