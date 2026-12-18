// 開いたまま画面の画素比が変わったら（窓を別の画面へ動かす・ブラウザの拡大）、紙をその画素比で描き直す。文書は読み直さない。
// 本番と同じビルドを本物のブラウザで動かす。gate だけで走る。Chromium（Playwright）が必要。
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

/** ページ n の画（canvas）の画素の幅と、枠の CSS の幅 */
const sizes = (page: Page, n: number) => page.evaluate((n) => {
  const c = document.querySelector<HTMLCanvasElement>(`[data-page="${n}"] canvas`)!;
  return { pixels: c.width, css: c.getBoundingClientRect().width, ratio: window.devicePixelRatio };
}, n);

it("draws the open paper again at the new device pixel ratio without reading the document again", async () => {
  const pdf = makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 24 Tf 20 100 Td (Sharp) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
  const s = await openApp(app, { width: 900, height: 700 });
  const { page, context } = s;
  await upload(page, "density.pdf", pdf);
  await waitRendered(page, 1);
  const before = await sizes(page, 1);
  expect(before.ratio).toBe(1);
  expect(before.pixels).toBeCloseTo(before.css, -1);
  const opens = await page.evaluate(() => performance.getEntriesByName("pdfjs-open").length);

  const cdp = await context.newCDPSession(page);
  for (const ratio of [2, 1.25]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 900, height: 700, deviceScaleFactor: ratio, mobile: false });
    // 頭のない Chromium の差し替えは、本物の画面の移動と違って知らせ（matchMedia の change・resize）を出さない。
    // ブラウザが出す知らせの一つ（resize）を代わりに出す
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await expect.poll(async () => {
      const now = await sizes(page, 1);
      return now.ratio === ratio && Math.abs(now.pixels - now.css * ratio) <= 2;
    }, { timeout: 10_000 }).toBe(true);
  }
  expect(await slot(page, 1).getAttribute("data-state")).toBe("rendered");
  // 文書は読み直していない（同じ版のまま、紙だけ描き直す）
  expect(await page.evaluate(() => performance.getEntriesByName("pdfjs-open").length)).toBe(opens);
  expect(s.problems).toEqual([]);
  await context.close();
}, 60_000);
