import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// pdf.js が描画中に読むデータ（CJK の CMap・標準14書体・画像の復号器・色の変換表）と、その使用許諾。
// 配信先の pdfjs/ 以下に置く（開発中は node_modules から直接返す）。
const pdfjsRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const PDFJS_FILES = ["cmaps", "standard_fonts", "wasm", "iccs", "LICENSE"];

/** 文書の中のスクリプトを動かすための部品は使わないので置かない */
const UNUSED = /quickjs/i;

function list(path: string, rel: string): string[] {
  if (!statSync(path).isDirectory()) return UNUSED.test(rel) ? [] : [rel];
  return readdirSync(path).flatMap((f) => list(join(path, f), `${rel}/${f}`));
}

function pdfjsAssets(): Plugin {
  const files = new Set(PDFJS_FILES.flatMap((f) => list(join(pdfjsRoot, f), f)));
  return {
    name: "pdfjs-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const prefix = `${server.config.base}pdfjs/`;
        const path = decodeURIComponent((req.url ?? "").split("?")[0]!);
        const rel = path.startsWith(prefix) ? path.slice(prefix.length) : null;
        if (rel === null || !files.has(rel)) return next();
        res.setHeader("Content-Type", rel.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
        res.end(readFileSync(join(pdfjsRoot, rel)));
      });
    },
    generateBundle() {
      for (const rel of files) {
        this.emitFile({ type: "asset", fileName: `pdfjs/${rel}`, source: readFileSync(join(pdfjsRoot, rel)) });
      }
    },
  };
}

// 似た書体で字を補うための同梱の書体（scripts/fonts.mts が固定した版から取る）と、そのライセンス（OFL.txt）。
// 配信先の fonts/<書体>/ 以下に置く。画面は、要る書体だけをあとから読む（src/edit/similar.ts）。
const repo = join(dirname(new URL(import.meta.url).pathname), "..", "..");
const fontsDir = join(process.env.PDF_CORPUS_DIR ?? join(repo, ".corpus"), "fonts");

function bundledFonts(): Plugin {
  const files = () => {
    if (!existsSync(fontsDir)) execFileSync(process.execPath, [join(repo, "scripts", "fonts.mts"), "fetch"], { stdio: "inherit" });
    return readdirSync(fontsDir).flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf") || f === "OFL.txt").map((f) => `${d}/${f}`));
  };
  return {
    name: "bundled-fonts",
    configureServer(server) {
      const known = new Set(files());
      server.middlewares.use((req, res, next) => {
        const prefix = `${server.config.base}fonts/`;
        const path = decodeURIComponent((req.url ?? "").split("?")[0]!);
        const rel = path.startsWith(prefix) ? path.slice(prefix.length) : null;
        if (rel === null || !known.has(rel)) return next();
        res.setHeader("Content-Type", rel.endsWith(".ttf") ? "font/ttf" : "text/plain; charset=utf-8");
        res.end(readFileSync(join(fontsDir, rel)));
      });
    },
    generateBundle() {
      for (const rel of files()) this.emitFile({ type: "asset", fileName: `fonts/${rel}`, source: readFileSync(join(fontsDir, rel)) });
    },
  };
}

// GitHub Pages では /pdf-editor/ 配下に置かれるため、配信先のパスを外から渡す。
export default defineConfig(({ command, mode }) => {
  // 組み立て（vite build）は、いつも利用者に届くのと同じ本番の形にする。外から NODE_ENV が入ると（テストの中から
  // 組むと "test"）、vite はそれを引き継いで React と JSX を開発用の形で組む（遅く・大きい）。そうして組んだ画面を
  // 測ると、利用者の使う画面と違う速さを測ることになる
  if (command === "build" && mode === "production") process.env.NODE_ENV = "production";
  // 文書を持つ worker（src/edit/worker.ts）は ES モジュールで組む（字を読む表を、要るときに読み込む：動的 import）
  return { base: process.env.BASE_PATH ?? "/", plugins: [react(), pdfjsAssets(), bundledFonts()], worker: { format: "es" as const } };
});
