// 画面の検査の共通部品：本番と同じ形（GitHub Pages と同じ /pdf-editor/ 配下）にビルドして配り、Chromium で開く。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { build, preview, type InlineConfig, type PreviewServer } from "vite";

const root = fileURLToPath(new URL("../..", import.meta.url));
const BASE = "/pdf-editor/";

export interface App {
  /** 作業用のフォルダ（close で消す） */
  tmp: string;
  url: string;
  browser: Browser;
  close: () => Promise<void>;
}

/**
 * 本番と同じビルド。vitest は NODE_ENV を "test" にする。vite.config.ts は組み立てのあいだ NODE_ENV を "production" に
 * する（でないと React と JSX を開発用の形で組む）ので、組み終えたら、このテストの流れの値に戻す
 */
export async function buildProduction(config: InlineConfig): Promise<void> {
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await build({ ...config, mode: "production" });
  } finally {
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
}

/** アプリをビルドして配り、ブラウザを起こす */
export async function startApp(): Promise<App> {
  const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-web-"));
  const outDir = join(tmp, "dist");
  await buildProduction({ root, base: BASE, logLevel: "silent", build: { outDir, emptyOutDir: true } });
  const server: PreviewServer = await preview({ root, base: BASE, logLevel: "silent", build: { outDir }, preview: { host: "127.0.0.1", port: 0 } });
  const browser = await chromium.launch();
  return {
    tmp,
    url: server.resolvedUrls!.local[0]!,
    browser,
    close: async () => {
      await browser.close();
      await server.close();
      rmSync(tmp, { recursive: true, force: true });
    },
  };
}

export type Obj = string | { dict: string; stream: string };

/** オブジェクト 1, 2, … を並べ、xref 表をつけたPDF。1 はカタログ。 */
export function makePdf(objects: Obj[]): Buffer {
  let out = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    const body = typeof o === "string" ? o : `<< ${o.dict} /Length ${o.stream.length} >>\nstream\n${o.stream}\nendstream`;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f\r\n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n\r\n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

export interface Session {
  context: BrowserContext;
  page: Page;
  /** 配信元以外への通信・GET 以外の通信・失敗した読み込み・エラーの記録（空であるべき） */
  problems: string[];
  /** 読み込んだ URL（配信元からの相対） */
  fetched: string[];
}

export interface OpenOptions {
  width?: number;
  height?: number;
  scale?: number;
  /** ページのスクリプトより先に走らせるもの */
  init?: string;
  permissions?: string[];
}

/** アプリを開く。通信とエラーを記録する */
export async function openApp(app: App, options: OpenOptions = {}): Promise<Session> {
  const context = await app.browser.newContext({
    viewport: { width: options.width ?? 800, height: options.height ?? 600 },
    deviceScaleFactor: options.scale ?? 1,
    acceptDownloads: true,
  });
  if (options.permissions) await context.grantPermissions(options.permissions, { origin: new URL(app.url).origin });
  const page = await context.newPage();
  if (options.init) await page.addInitScript(options.init);
  const problems: string[] = [];
  const fetched: string[] = [];
  const origin = new URL(app.url).origin;
  page.on("request", (r) => {
    if (r.url().startsWith("data:") || r.url().startsWith("blob:")) return;
    if (new URL(r.url()).origin !== origin) problems.push(`request to another origin: ${r.url()}`);
    else if (r.method() !== "GET") problems.push(`${r.method()} ${r.url()}`);
    else fetched.push(r.url().slice(app.url.length));
  });
  page.on("response", (r) => {
    if (r.status() >= 400) problems.push(`${r.status()} ${r.url()}`);
  });
  page.on("requestfailed", (r) => problems.push(`failed: ${r.url()} ${r.failure()?.errorText}`));
  page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console error: ${m.text()}`);
  });
  await page.goto(app.url);
  return { context, page, problems, fetched };
}

export async function upload(page: Page, name: string, data: Buffer) {
  await page.setInputFiles('input[type="file"]', { name, mimeType: "application/pdf", buffer: data });
}

export const slot = (page: Page, n: number) => page.locator(`[data-page="${n}"]`);

export async function waitRendered(page: Page, n: number) {
  await page.waitForSelector(`[data-page="${n}"][data-state="rendered"]`, { timeout: 20_000 });
}
