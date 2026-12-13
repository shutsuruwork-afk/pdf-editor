// 実際の配信物で、同じ文書の次の版と、同じ名前の別の文書を区別する。非同期の片づけも調べる。
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

function sample(label: string) {
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    { dict: "", stream: `BT /F 14 Tf 20 150 Td (${label}) Tj ET` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
}

it("draws fresh bytes on each edit, releases all workers on a same-name switch and recovers from a failed reader", async () => {
  const { page, context, problems } = await openApp(app, {
    init: `
      delete window.showSaveFilePicker;
      window.Worker = new Proxy(Worker, {
        construct(Target, args) {
          const worker = Reflect.construct(Target, args);
          if (String(args[0]).includes("pdf.worker")) window.reader = worker;
          return worker;
        }
      });
    `,
  });
  try {
    const opened = async (bytes: Buffer) => {
      const previous = page.workers();
      await upload(page, "same.pdf", bytes);
      await expect.poll(() => previous.every((w) => !page.workers().includes(w)), { timeout: 20_000 }).toBe(true);
      await waitRendered(page, 1);
      await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor();
    };
    const activate = async () => {
      const box = (await slot(page, 1).boundingBox())!;
      await page.mouse.click(box.x + 80, box.y + 60);
      await page.keyboard.press("End");
    };
    const picture = () => page.locator('[data-page="1"] [role="img"] canvas').evaluate((c) => (c as HTMLCanvasElement).toDataURL());
    const settled = (revision: number) => page.waitForSelector(`main[data-revision="${revision}"] [data-page="1"][data-rendered-revision="${revision}"]`);
    const readers = () => page.workers().filter((w) => w.url().includes("pdf.worker"));
    await opened(sample("Hello World"));
    const original = await picture();
    const [reader] = readers();
    expect(reader).toBeDefined();
    await activate();
    await page.keyboard.type("abc");
    await settled(3);
    const edited = await picture();
    expect(edited).not.toBe(original);
    await page.keyboard.press("Control+z");
    await settled(4);
    expect(await picture()).toBe(original);
    await page.keyboard.press("Control+y");
    await settled(5);
    expect(await picture()).toBe(edited);
    expect(readers()).toHaveLength(1);
    expect(readers()[0]).toBe(reader);
    expect(page.workers().filter((w) => w.url().includes("pdf.renderer")).length).toBeLessThanOrEqual(2);

    const [saved] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Control+s")]);
    const data = readFileSync(await saved.path());
    // 次の描画を待ち切らずに、名前もページ番号も同じ別のファイルに替える。
    await page.keyboard.type("d");
    await page.waitForSelector('main[data-revision="6"]');
    page.once("dialog", (d) => void d.accept());
    await opened(sample("different"));
    expect(await picture()).not.toBe(edited);
    await opened(data);
    expect(await picture()).toBe(edited);

    const active = readers()[0]!;
    const before = await page.locator('[data-page="1"] canvas').first().elementHandle();
    await page.evaluate(() => {
      (window as unknown as { reader: Worker }).reader.dispatchEvent(new Event("messageerror"));
    });
    await expect.poll(() => !page.workers().includes(active), { timeout: 20_000 }).toBe(true);
    await page.waitForFunction((canvas) => !canvas!.isConnected, before);
    expect(await picture()).toBe(edited);
    await activate();
    await page.keyboard.press("x");
    await settled(1);
    expect(await picture()).not.toBe(edited);
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);
