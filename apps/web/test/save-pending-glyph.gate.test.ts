// 先に打った字の字形をパソコンから取り寄せている間に保存しても、その字のない古い版を書き出さない。
// 保存を見送ったことはその場で知らせ（字形を待たない）、字形が届いたら打った字ごと保存できる。
// 本番と同じビルドを本物のブラウザで動かす。gate だけで走る。Chromium（Playwright）が必要。
import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText } from "@pdf-editor/core";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";
import { empty, font as trueTypeFont, simple, square } from "../../../packages/core/test/helpers/truetype";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

const PX = 96 / 72;
const revision = (page: Page) => page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
const notice = (page: Page) => page.getByRole("status");

it("does not save the version before a glyph being fetched for typed text, and says so at once", async () => {
  // 文書の書体は部分集合（A・B）。パソコンには同じ版の全体（A・B・Ç）がある。取り寄せは、試験が放すまで終わらない
  const A = simple([square(10, 0, 600, 700)]);
  const B = simple([square(20, 0, 560, 700)]);
  const C = simple([square(40, -200, 560, 720)]);
  const subset = trueTypeFont({ revision: 0x00050000, glyphs: [empty, A, B], advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
  const full = trueTypeFont({ revision: 0x00050000, glyphs: [empty, A, B, C], advances: [500, 667, 667, 611], cmap: [[3, 1, { 65: 1, 66: 2, 0xc7: 3 }]] });
  const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
  const pdf = makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 24 Tf 20 100 Td (AB) Tj ET" },
    "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>",
    "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
    { dict: "", stream: latin1(subset) },
  ]);
  const init = `
    delete window.showSaveFilePicker;
    window.__asked = [];
    let release;
    const hold = new Promise(r => { release = r; });
    window.__releaseFont = release;
    window.queryLocalFonts = async (options) => {
      window.__asked.push(options?.postscriptNames ?? null);
      await hold;
      const bytes = Uint8Array.from(atob(${JSON.stringify(Buffer.from(full).toString("base64"))}), (c) => c.charCodeAt(0));
      const all = [{ postscriptName: "Test", fullName: "Test", family: "Test", blob: async () => new Blob([bytes]) }];
      return options?.postscriptNames ? all.filter((f) => options.postscriptNames.includes(f.postscriptName)) : all;
    };`;
  const s = await openApp(app, { width: 900, height: 1000, init });
  const { page } = s;
  await upload(page, "fonts.pdf", pdf);
  await waitRendered(page, 1);
  await slot(page, 1).scrollIntoViewIfNeeded();
  const box = (await slot(page, 1).boundingBox())!;
  await page.mouse.click(box.x + 30 * PX, box.y + (200 - 108) * PX);
  await page.keyboard.press("End");

  let downloads = 0;
  page.on("download", () => downloads++);
  await page.keyboard.type("Ç");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __asked: unknown[] }).__asked)).toEqual([["Test"]]);
  await page.keyboard.press("Control+s");
  await notice(page).filter({ hasText: "入力の処理が終わってから、もう一度保存してください" }).waitFor();
  expect(downloads).toBe(0);
  expect(await revision(page)).toBe(0);

  // 字形が届けば、字形を足すことと書き換えで版は2つ進み、打った字ごと保存できる
  await page.evaluate(() => (window as unknown as { __releaseFont: () => void }).__releaseFont());
  await page.waitForSelector('main[data-revision="2"]', { timeout: 20_000 });
  await page.waitForSelector('[data-page="1"][data-rendered-revision="2"]', { timeout: 20_000 });
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "保存", exact: true }).click()]);
  const doc = new DocumentEditor(PdfDocument.load(new Uint8Array(readFileSync(await d.path()))));
  expect(doc.page(0).lines.map(lineText)).toEqual(["ABÇ"]);
  expect(s.problems).toEqual([]);
  await s.context.close();
}, 120_000);
