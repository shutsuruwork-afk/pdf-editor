// 200ページの本で、段落の頭を押してから打ち始めるまでの、画面の主スレッドのいちばん長い仕事（監査 #53 と同じ手順）。
//   BOOK_MEASURE=1 npx vitest run test/book.measure.test.ts
// BOOK_ROUNDS（回数）・BOOK_PAUSE（開いてから押すまでの ms）
import { afterAll, beforeAll, describe, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { preview } from "vite";
import { buildProduction, makePdf, openApp, startApp, upload, waitRendered, type App } from "./helpers/app";

/** BOOK_PROFILE のときは、読める名前のまま組む（縮めない） */
async function startPlain(): Promise<App> {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-web-"));
  const outDir = join(tmp, "dist");
  await buildProduction({ root, base: "/pdf-editor/", logLevel: "silent", build: { outDir, emptyOutDir: true, minify: false } });
  const server = await preview({ root, base: "/pdf-editor/", logLevel: "silent", build: { outDir }, preview: { host: "127.0.0.1", port: 0 } });
  const browser = await chromium.launch();
  return { tmp, url: server.resolvedUrls!.local[0]!, browser, close: async () => { await browser.close(); await server.close(); } };
}

let app: App;
beforeAll(async () => {
  if (!process.env.BOOK_MEASURE) return;
  app = process.env.BOOK_PROFILE ? await startPlain() : await startApp();
}, 180_000);
afterAll(async () => {
  await app?.close();
});

const WORDS = "the quick brown fox jumps over a lazy dog while seven bold wizards quietly judge every mixed vow of king and queen".split(" ");
function book(pages = 200): Buffer {
  const objs: (string | { dict: string; stream: string })[] = [];
  const kids: string[] = [];
  objs.push("<< /Type /Catalog /Pages 2 0 R >>", "PLACE", "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>");
  let w = 0;
  for (let p = 0; p < pages; p++) {
    let s = "BT /F1 10 Tf 12 TL 50 540 Td\n";
    for (let l = 0; l < 30; l++) {
      let line = "";
      while (line.length < 62) line += WORDS[w++ % WORDS.length] + " ";
      s += `(${line.trim()}) Tj T*\n`;
    }
    s += `ET BT /F1 9 Tf 205 30 Td (${p + 1}) Tj ET`;
    const content = objs.length + 1;
    objs.push({ dict: "", stream: s });
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`);
    kids.push(`${objs.length} 0 R`);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>`;
  return makePdf(objs);
}

describe.runIf(!!process.env.BOOK_MEASURE)("book", () => {
  it("longest main-thread task from pressing a line to typing", async () => {
    const rounds = Number(process.env.BOOK_ROUNDS ?? 5);
    const data = book();
    const out: string[] = [];
    for (let r = 0; r < rounds; r++) {
      const s = await openApp(app, { width: 1280, height: 900 });
      const { page } = s; page.on("console", (m) => { if (m.text().startsWith("COLORS")) process.stderr.write(m.text() + "\n"); });
      await upload(page, "book.pdf", data);
      await waitRendered(page, 1);
      await page.waitForTimeout(Number(process.env.BOOK_PAUSE ?? 1500));
      const box = (await page.locator('[data-page="1"] canvas').first().boundingBox())!;
      // 1行目の頭：x=50, 基線 540（上から 55pt）。ページの幅 420pt
      const k = box.width / 420;
      const x = box.x + 51 * k, y = box.y + (595 - 543) * k;
      await page.mouse.move(x, y);
      await page.waitForTimeout(300);
      await app.browser.startTracing(page, { categories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] });
      const t0 = await page.evaluate(() => performance.timeOrigin + performance.now());
      const cdp = process.env.BOOK_PROFILE ? await page.context().newCDPSession(page) : null;
      if (cdp) { await cdp.send("Profiler.enable"); await cdp.send("Profiler.setSamplingInterval", { interval: 50 }); await cdp.send("Profiler.start"); }
      await page.mouse.click(x, y);
      if (cdp) {
        await page.waitForTimeout(40);
        const { profile } = await cdp.send("Profiler.stop") as { profile: { nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; children?: number[] }[]; samples: number[]; timeDeltas: number[] } };
        const self = new Map<number, number>();
        profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
        const parent = new Map<number, number>();
        for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
        const byId = new Map(profile.nodes.map((n) => [n.id, n]));
        const total = new Map<string, number>();
        const selfBy = new Map<string, number>();
        const name = (n: { callFrame: { functionName: string; url: string; lineNumber: number } }) => `${n.callFrame.functionName || "(anon)"} ${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber + 1}`;
        for (const [id, t] of self) {
          const n = byId.get(id)!;
          selfBy.set(name(n), (selfBy.get(name(n)) ?? 0) + t);
          const seen = new Set<string>();
          for (let cur: number | undefined = id; cur !== undefined; cur = parent.get(cur)) { const k = name(byId.get(cur)!); if (!seen.has(k)) { seen.add(k); total.set(k, (total.get(k) ?? 0) + t); } }
        }
        const fmt = (m: Map<string, number>) => [...m].filter(([k]) => !/^\((idle|program|root)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, t]) => `  ${(t / 1000).toFixed(1)} ${k}`).join("\n");
        process.stderr.write(`TOTAL\n${fmt(total)}\nSELF\n${fmt(selfBy)}\n`);
      }
      await page.waitForTimeout(150);
      await page.keyboard.insertText("word");
      const t1 = await page.evaluate(() => performance.timeOrigin + performance.now());
      await page.waitForTimeout(600);
      const json = JSON.parse((await app.browser.stopTracing()).toString()) as { traceEvents: { name: string; ph: string; ts: number; dur?: number; tid: number; pid: number; args?: { name?: string } }[] };
      const ev = json.traceEvents;
      const main = ev.find((e) => e.name === "thread_name" && e.args?.name === "CrRendererMain" && ev.some((x) => x.pid === e.pid && x.name === "FireIdleCallback" || x.pid === e.pid && x.name === "EventDispatch"));
      const tasks = ev.filter((e) => e.pid === main!.pid && e.tid === main!.tid && e.name === "RunTask" && e.ph === "X");
      // トレースの時計（µs）と画面の時計：クリックの EventDispatch から合わせる
      const click = ev.find((e) => e.pid === main!.pid && e.name === "EventDispatch" && (e.args as { data?: { type?: string } })?.data?.type === "mousedown");
      const from = click ? click.ts : tasks[0]!.ts;
      const to = from + (t1 - t0) * 1000;
      const inside = tasks.filter((t) => t.ts + (t.dur ?? 0) >= from && t.ts <= to).sort((a, b) => (b.dur ?? 0) - (a.dur ?? 0));
      const top = inside.slice(0, 3).map((t) => {
        const kids = ev.filter((e) => e.pid === t.pid && e.tid === t.tid && e.ph === "X" && e.ts >= t.ts && e.ts + (e.dur ?? 0) <= t.ts + (t.dur ?? 0) && e !== t && (e.dur ?? 0) > 2000).map((e) => `${e.name}${(e.args as { data?: { type?: string; functionName?: string } })?.data?.type ? ":" + (e.args as { data: { type: string } }).data.type : ""}${(e.args as { data?: { functionName?: string } })?.data?.functionName ? ":" + (e.args as { data: { functionName: string } }).data.functionName : ""}=${Math.round((e.dur ?? 0) / 1000)}`);
        return `${Math.round((t.dur ?? 0) / 100) / 10}ms@${Math.round((t.ts - from) / 1000)} [${kids.join(" ")}]`;
      });
      out.push(`round ${r + 1}: ${top.join(" | ")}`);
      process.stderr.write(out[out.length - 1] + "\n");
      await s.context.close();
    }
    process.stderr.write(out.join("\n") + "\n");
  }, 900_000);
});
