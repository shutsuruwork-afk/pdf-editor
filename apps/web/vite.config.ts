import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { studioFonts } from "./src/studio/fonts";
import { similarPart, SIMILAR_BASE } from "../../packages/core/src/font/similar";
import { parseSfnt } from "../../packages/core/src/font/sfnt";
import { OUTLINE_TABLES, subsetTrueType } from "../../packages/core/src/font/truetype-subset";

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
// 書体は丸ごとは配らず、土台（手本の英字・数字）と、ほかの字の 128 字ごとの部分に分けて、配信先の
// fonts/<書体の置き場>/base.ttf・<部分の番号>.ttf に置く（core の subsetTrueType。輪郭と送り幅は元のまま）。どの書体に
// どの部分があるかは fonts/parts.json。画面は、候補の書体の土台で形を合わせ、選んだ書体の、要る字の部分だけを読む
// （1回の補完で読む量を、書体の丸ごと 2.5〜6 MB から数百 KB に：docs/decisions.md 2026-12-07）。
const repo = join(dirname(new URL(import.meta.url).pathname), "..", "..");
const fontsDir = join(process.env.PDF_CORPUS_DIR ?? join(repo, ".corpus"), "fonts");

/** 分けた書体：配信先のパス（fonts/ から）→ 中身。parts.json も含む */
function splitFonts(): Map<string, Uint8Array> {
  if (!existsSync(fontsDir)) execFileSync(process.execPath, [join(repo, "scripts", "fonts.mts"), "fetch"], { stdio: "inherit" });
  const out = new Map<string, Uint8Array>();
  const manifest: Record<string, { dir: string; parts: number[] }> = {};
  const base = new Set(SIMILAR_BASE.map((c) => c.codePointAt(0)!));
  for (const d of readdirSync(fontsDir).sort()) {
    for (const f of readdirSync(join(fontsDir, d)).sort()) {
      if (f === "OFL.txt") out.set(`${d}/${f}`, readFileSync(join(fontsDir, d, f)));
      if (!f.endsWith(".ttf")) continue;
      const id = `${d}/${f}`;
      const dir = id.replace(/\.ttf$/, "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/-+$/, "");
      if (Object.values(manifest).some((m) => m.dir === dir)) throw new Error(`fonts: two typefaces in ${dir}`);
      const data = new Uint8Array(readFileSync(join(fontsDir, d, f)));
      // 既存PDFの補完はこれまでどおり。白紙からの組版だけが3書体の全体を読む。
      if (studioFonts.some(([, path]) => path === id)) out.set("studio/" + id, data);
      const sfnt = parseSfnt(data);
      const cmap = sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 10) ?? sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 1) ?? sfnt.cmaps.find((c) => c.platform === 0);
      if (!cmap) continue;
      const parts = new Map<number, number[]>();
      for (let cp = 0; cp < 0x30000; cp++) {
        if (base.has(cp) || cmap.glyph(cp) <= 0) continue;
        const part = similarPart(cp);
        const list = parts.get(part);
        if (list) list.push(cp);
        else parts.set(part, [cp]);
      }
      out.set(`${dir}/base.ttf`, subsetTrueType(data, base, { keep: OUTLINE_TABLES, sfnt }).data);
      for (const [part, cps] of parts) out.set(`${dir}/${part}.ttf`, subsetTrueType(data, cps, { keep: OUTLINE_TABLES, sfnt }).data);
      manifest[id] = { dir, parts: [...parts.keys()].sort((a, b) => a - b) };
    }
  }
  out.set("parts.json", new TextEncoder().encode(JSON.stringify({ fonts: manifest })));
  return out;
}

function bundledFonts(): Plugin {
  let split: Map<string, Uint8Array> | null = null;
  const files = () => (split ??= splitFonts());
  return {
    name: "bundled-fonts",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const prefix = `${server.config.base}fonts/`;
        const path = decodeURIComponent((req.url ?? "").split("?")[0]!);
        const rel = path.startsWith(prefix) ? path.slice(prefix.length) : null;
        const data = rel === null ? undefined : files().get(rel);
        if (!data) return next();
        res.setHeader("Content-Type", rel!.endsWith(".ttf") ? "font/ttf" : rel!.endsWith(".json") ? "application/json" : "text/plain; charset=utf-8");
        res.end(data);
      });
    },
    generateBundle() {
      for (const [rel, source] of files()) this.emitFile({ type: "asset", fileName: `fonts/${rel}`, source });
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
