import { readFileSync, readdirSync, statSync } from "node:fs";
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

// GitHub Pages では /pdf-editor/ 配下に置かれるため、配信先のパスを外から渡す。
export default defineConfig({ base: process.env.BASE_PATH ?? "/", plugins: [react(), pdfjsAssets()] });
