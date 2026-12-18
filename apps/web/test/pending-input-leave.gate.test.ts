// 答えを待つ入力（書体にない字の字形を取り寄せている間）も、閉じる・別の PDF を開くときに守る。読めない PDF を選んでも、
// 今の文書と打った字はそのまま。本番と同じビルドを本物のブラウザで動かす。gate だけで走る。Chromium（Playwright）が必要。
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
/** 閉じようとしたら確かめるか（beforeunload を止めるか） */
const guarded = (page: Page) => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

it("keeps typed text whose glyph is still being fetched when leaving, and keeps the document when another PDF cannot be read", async () => {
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
  const other = makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 24 Tf 20 100 Td (OTHER) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]);
  const init = `
    delete window.showOpenFilePicker;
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
  const dialogs: { type: string; message: string }[] = [];
  /** 次の確かめ（confirm）に「はい」と答えるか */
  let discard = false;
  page.on("dialog", async (d) => {
    dialogs.push({ type: d.type(), message: d.message() });
    if (d.type() === "confirm" && discard) await d.accept();
    else await d.dismiss();
  });
  const choose = async (name: string, buffer: Buffer) => {
    const picking = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "別の PDF", exact: true }).click();
    await (await picking).setFiles({ name, mimeType: "application/pdf", buffer });
  };

  await upload(page, "working.pdf", pdf);
  await waitRendered(page, 1);
  // 何も変えていなければ、閉じるときに確かめない
  expect(await guarded(page)).toBe(false);
  await slot(page, 1).scrollIntoViewIfNeeded();
  const box = (await slot(page, 1).boundingBox())!;
  await page.mouse.click(box.x + 30 * PX, box.y + (200 - 108) * PX);
  await page.keyboard.press("End");
  await page.keyboard.type("Ç");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __asked: unknown[] }).__asked)).toEqual([["Test"]]);
  expect(await revision(page)).toBe(0);
  // 文書はまだ変わっていないが、打った字を待っている：閉じるときに確かめる
  expect(await guarded(page)).toBe(true);

  // 別の PDF を開く前に、捨ててよいかを確かめる。断れば今の文書のまま
  await choose("other.pdf", other);
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toMatchObject({ type: "confirm" });
  // 捨ててよいと答えても、選んだ PDF が読めなければ、今の文書と打った字はそのまま。理由を知らせる
  discard = true;
  await choose("broken.pdf", Buffer.from("not a pdf at all"));
  await expect.poll(() => dialogs.length).toBe(3);
  expect(dialogs[1]).toMatchObject({ type: "confirm" });
  expect(dialogs[2]).toMatchObject({ type: "alert" });
  expect(dialogs[2]!.message).toContain("開いている PDF はそのままです");
  discard = false;
  expect(await page.getByText("working.pdf", { exact: true }).count()).toBe(1);
  expect(await page.getByText("other.pdf", { exact: true }).count()).toBe(0);

  // 字形が届けば、打った字ごと保存できる
  await page.evaluate(() => (window as unknown as { __releaseFont: () => void }).__releaseFont());
  await page.waitForSelector('main[data-revision="2"]', { timeout: 20_000 });
  await page.waitForSelector('[data-page="1"][data-rendered-revision="2"]', { timeout: 20_000 });
  expect(await guarded(page)).toBe(true);
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "保存", exact: true }).click()]);
  const doc = new DocumentEditor(PdfDocument.load(new Uint8Array(readFileSync(await d.path()))));
  expect(doc.page(0).lines.map(lineText)).toEqual(["ABÇ"]);
  expect(s.problems).toEqual([]);
  await s.context.close();
}, 120_000);
