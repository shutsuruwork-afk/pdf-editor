// 左のページ一覧（src/shell/PageRail.tsx）：前の版の縮小図を、今の版の画のように見せない（B22）。
// - 開いて描いた縮小図は、今の版（data-thumb-state="current"）。
// - 直すと、描き直すまで前の版（"stale"）と記し、手が止まってから描き直して今の版に戻す。
// - 打っているあいだに一覧が明滅しない：描き直しが遅れたときだけ薄くする（打ってすぐは薄くならない）。
// gate だけで走る
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => {
  app = await startApp();
}, 120_000);
afterAll(async () => {
  await app?.close();
});

it("marks thumbnails of an older version until they are drawn again, without dimming them while typing", async () => {
  const s = await openApp(app, { width: 1100, height: 700 });
  const { page } = s;
  const pageObj = (contents: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${contents} 0 R /Resources << /Font << /F1 6 0 R >> >> >>`;
  await upload(page, "two.pdf", makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    pageObj(5),
    pageObj(7),
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Second page) Tj ET" },
  ]));
  await waitRendered(page, 1);
  await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor();
  const state = (n: number) => page.locator(`[data-thumb="${n}"]`).getAttribute("data-thumb-state");
  const opacity = (n: number) => page.locator(`[data-thumb="${n}"] canvas`).first().evaluate((c) => Number(getComputedStyle(c).opacity));
  await expect.poll(() => state(1), { timeout: 10_000 }).toBe("current");

  await page.locator('[data-text-layer="1"][data-complete]').getByText("World", { exact: true }).dblclick();
  await page.keyboard.type("Earth");
  await expect.poll(() => state(1), { timeout: 5_000 }).toBe("stale");
  // 打ってすぐ（手が止まって描き直すより前）は、薄くしない
  await page.waitForTimeout(800);
  expect(await opacity(1)).toBe(1);
  // 手が止まると描き直し、今の版に戻る
  await expect.poll(() => state(1), { timeout: 10_000 }).toBe("current");
  expect(await opacity(1)).toBe(1);
  expect(s.problems).toEqual([]);
  await s.context.close();
});
