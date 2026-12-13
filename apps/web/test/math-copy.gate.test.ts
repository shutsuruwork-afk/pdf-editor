// 通常の選択と矩形指定の双方から、本物のクリップボード・保存物・表示の不変を確かめる。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App, type Session } from "./helpers/app";

let app: App;
let context: Session | undefined;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });
afterEach(async () => {
  if (!context) return;
  const { problems } = context;
  await context.context.close();
  context = undefined;
  expect(problems).toEqual([]);
});

const draw = (s: string, x: number, y: number, size = 14) => "BT /F1 " + size + " Tf " + x + " " + y + " Td (" + s + ") Tj ET";
function sample(rotate = 0): Buffer {
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Rotate " + rotate + " /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: [draw("x", 104, 129), draw("2", 111, 134, 10), draw("2", 106, 110),
      "103 125 15 0.5 re f", draw("x+1", 60, 60), draw("Outside", 121, 130), draw("Notes", 20, 180)].join("\n") },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ]);
}

async function open(bytes = sample(), width = 1060, init = "delete window.showSaveFilePicker;") {
  context = await openApp(app, { width, height: 820, init, permissions: ["clipboard-read", "clipboard-write"] });
  const page = context.page;
  page.setDefaultTimeout(7000);
  await upload(page, "formula.pdf", bytes);
  await waitRendered(page, 1);
  await page.waitForSelector(".formula-toggle:enabled");
  await page.evaluate(() => navigator.clipboard.writeText("BEFORE"));
  return page;
}
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());
const read = (page: Page) => page.getByLabel("LaTeX の候補", { exact: true }).inputValue();
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function drag(page: Page, a: [number, number], b: [number, number], rotated = false) {
  const el = slot(page, 1).locator("[data-formula-area]");
  await el.waitFor();
  const rect = (await el.boundingBox())!;
  const move = (x: number, y: number) => page.mouse.move(
    rect.x + rect.width * (rotated ? y / 200 : x / 300),
    rect.y + rect.height * (rotated ? x / 300 : 1 - y / 200)
  );
  await move(...a);
  await page.mouse.down();
  await move(...b);
  await page.mouse.up();
}

async function saved(page: Page) {
  const pending = page.waitForEvent("download");
  await button(page, "保存").click();
  // 自作の見本には ID がない。保存のたび同じ16バイトの乱数が ID に二つ加わる（§14.4）。
  const bytes = readFileSync((await (await pending).path())!).toString("latin1");
  const id = /\/ID\s*\[\s*<([0-9a-f]{32})>\s*<\1>\s*\]/i;
  expect(bytes).toMatch(id);
  return bytes.replace(id, "/ID [<random><random>]");
}

it("矩形の外は含めない。候補で止まり、明示操作で初めてコピー。保存と画素は不変", async () => {
  const page = await open();
  const image = () => slot(page, 1).locator("canvas").first().evaluate((c: HTMLCanvasElement) => c.toDataURL());
  const before = await image();
  const box = await slot(page, 1).boundingBox();
  const bytes = await saved(page);
  await button(page, "数式を選択").click();
  expect(await slot(page, 1).boundingBox()).toEqual(box);
  await drag(page, [119, 105], [100, 148]);
  expect(await read(page)).toBe("\\frac{x^2}{2}");
  expect(await clipboard(page)).toBe("BEFORE");
  await button(page, "LaTeX としてコピー").click();
  await page.getByText("LaTeX をコピーしました。").waitFor();
  expect(await clipboard(page)).toBe("\\frac{x^2}{2}");
  await page.keyboard.press("Escape");
  expect(await page.locator(".formula-panel").count()).toBe(0);
  expect(await image()).toBe(before);
  expect(await saved(page)).toEqual(bytes);
  expect(await page.locator("main").getAttribute("data-revision")).toBe("0");
  expect(await button(page, "元に戻す").isDisabled()).toBe(true);
}, 25_000);

it("通常選択・キーコピーを残す。候補の後も、入力と取り消しが通常どおり働く", async () => {
  const page = await open();
  const rect = (await slot(page, 1).locator("[data-overlay]").boundingBox())!;
  await page.mouse.click(rect.x + 62 / 300 * rect.width, rect.y + 138 / 200 * rect.height);
  await page.locator(".edit-input").waitFor();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.locator("[data-selection]").first().waitFor();
  await page.keyboard.press("Control+c");
  expect(await clipboard(page)).toBe("x+1");
  await button(page, "選択範囲を LaTeX としてコピー").click();
  expect(await read(page)).toBe("x+1");
  await page.evaluate(() => navigator.clipboard.writeText("RESET"));
  await page.keyboard.press("Control+c");
  expect(await clipboard(page)).toBe("x+1");
  await page.keyboard.press("Escape");
  await page.locator(".formula-panel").waitFor({ state: "hidden" });
  await page.locator("[data-selection]").first().waitFor();
  await button(page, "選択範囲を LaTeX としてコピー").click();
  expect(await read(page)).toBe("x+1");
  await page.keyboard.press("ArrowRight");
  await page.locator(".formula-panel").waitFor({ state: "hidden" });
  await page.keyboard.type("1");
  await page.waitForSelector('main[data-revision="1"]');
  await page.keyboard.press("Control+z");
  await page.waitForSelector('main[data-revision="2"]');
}, 25_000);

it("回転したページを狭い画面で囲む。書き込み拒否を成功にしない", async () => {
  const page = await open(sample(90), 375);
  await button(page, "数式を選択").click();
  await drag(page, [100, 148], [119, 105], true);
  expect(await read(page)).toBe("\\frac{x^2}{2}");
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, "writeText", { value: async () => { throw new DOMException("denied"); } }));
  await button(page, "LaTeX としてコピー").click();
  await page.getByText(/クリップボードに書き込めません/).waitFor();
  expect(await clipboard(page)).toBe("BEFORE");
  const panel = (await page.locator(".formula-panel").boundingBox())!;
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x + panel.width).toBeLessThanOrEqual(375);
  expect(await page.locator("textarea.formula-code").evaluate((e: HTMLTextAreaElement) =>
    e.selectionStart === 0 && e.selectionEnd === e.value.length)).toBe(true);
}, 25_000);

it("本文と空白には書かず、選択をやめて元の操作へ戻れる", async () => {
  const page = await open();
  await button(page, "数式を選択").click();
  await drag(page, [10, 195], [80, 174]);
  await page.locator(".formula-warning").waitFor();
  expect(await page.locator(".formula-copy").count()).toBe(0);
  await button(page, "囲み直す").click();
  await drag(page, [220, 170], [285, 80]);
  await page.getByText(/読める文字がありません/).waitFor();
  expect(await clipboard(page)).toBe("BEFORE");
  await button(page, "囲み直す").click();
  await page.keyboard.press("Escape");
  await page.locator("[data-formula-area]").waitFor({ state: "hidden" });
}, 25_000);

it("文書を開き直した後に前の候補を使わない", async () => {
  const page = await open();
  await button(page, "数式を選択").click();
  await drag(page, [100, 148], [119, 105]);
  expect(await read(page)).toBe("\\frac{x^2}{2}");
  await upload(page, "next.pdf", sample(90));
  await page.getByText(/next.pdf/).waitFor();
  await waitRendered(page, 1);
  expect(await page.locator(".formula-panel").count()).toBe(0);
  expect(await clipboard(page)).toBe("BEFORE");
}, 25_000);

it("変更を許されていてもコピーを許されていなければ読まない", async () => {
  const input = join(app.tmp, "before.pdf");
  const target = join(app.tmp, "limited.pdf");
  writeFileSync(input, sample());
  execFileSync("qpdf", ["--encrypt", "", "fixture-owner", "256", "--extract=n", "--", input, target]);
  const page = await open(readFileSync(target));
  await button(page, "数式を選択").click();
  await drag(page, [100, 148], [119, 105]);
  await page.getByText(/コピーが制限/).waitFor();
  expect(await page.locator(".formula-code, .formula-copy").count()).toBe(0);
  expect(await clipboard(page)).toBe("BEFORE");
}, 25_000);

it("論文の2ページ目で根号と分数を囲む。スクロール後も、隣の句点を含めず、原本は変えない", async () => {
  const corpus = process.env.PDF_CORPUS_DIR ?? fileURLToPath(new URL("../../../.corpus", import.meta.url));
  const file = readFileSync(join(corpus, "documents", "arxiv-d868fde8c36f.pdf"));
  const page = await open(file);
  const target = slot(page, 2);
  await target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    window.scrollBy(0, r.top + r.height * 0.66 - 345);
  });
  await waitRendered(page, 2);
  const image = () => target.locator("canvas").first().evaluate((c: HTMLCanvasElement) => c.toDataURL());
  const before = await image();
  await button(page, "数式を選択").click();
  const el = target.locator("[data-formula-area]");
  const r = (await el.boundingBox())!;
  // 84 dpi の画を見て決めた矩形。PageGeometry の逆算ではなく、他の描画系と照らし合わせる。
  const m = r.width / (595.276 * 7 / 6);
  await page.mouse.move(r.x + 269 * m, r.y + 622 * m);
  await page.mouse.down();
  await page.mouse.move(r.x + 417 * m, r.y + 661 * m);
  await page.mouse.up();
  // 実文書の本文でなく、紙面から書き起こした式の指紋で比べる。
  const expected = "5015348852047fd30063c2e2d1fbffaa52a3a9f733db192c7cfa510c025aae3e";
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  expect(digest(await read(page))).toBe(expected);
  await button(page, "LaTeX としてコピー").click();
  await page.getByText("LaTeX をコピーしました。").waitFor();
  expect(digest(await clipboard(page))).toBe(expected);
  expect(await image()).toBe(before);
  expect(await page.locator("main").getAttribute("data-revision")).toBe("0");
}, 35_000);

it("途中で切った字の警告と候補を一緒に見せる。閉じてもクリップボードは変わらない", async () => {
  const page = await open();
  await button(page, "数式を選択").click();
  await drag(page, [59, 55], [79, 77]);
  await page.getByText(/枠の端/).waitFor();
  await slot(page, 1).locator(".formula-spot").first().waitFor();
  expect(await read(page)).toBe("x+");
  await button(page, "閉じる").click();
  expect(await clipboard(page)).toBe("BEFORE");
}, 20_000);

it("書き換えを禁じていても、コピーを許された文書なら数式を読める", async () => {
  const input = join(app.tmp, "public.pdf");
  const target = join(app.tmp, "locked.pdf");
  writeFileSync(input, sample());
  execFileSync("qpdf", ["--encrypt", "", "other-owner", "256", "--modify=none", "--extract=y", "--", input, target]);
  const page = await open(readFileSync(target));
  await button(page, "数式を選択").click();
  await drag(page, [100, 148], [119, 105]);
  expect(await read(page)).toBe("\\frac{x^2}{2}");
  expect(await clipboard(page)).toBe("BEFORE");
}, 25_000);

it("編集した版から選んでいるとき、取り消したらその候補を失効させる", async () => {
  const page = await open();
  const rect = (await slot(page, 1).locator("[data-overlay]").boundingBox())!;
  await page.mouse.click(rect.x + 62 / 300 * rect.width, rect.y + 138 / 200 * rect.height);
  await page.locator(".edit-input").waitFor();
  await page.keyboard.press("End");
  await page.keyboard.type("7");
  await page.waitForSelector('[data-page="1"][data-rendered-revision="1"]');
  await button(page, "数式を選択").click();
  await drag(page, [53, 55], [98, 75]);
  expect(await read(page)).toBe("x+17");
  await button(page, "元に戻す").click();
  await page.waitForSelector('[data-page="1"][data-rendered-revision="2"]');
  expect(await page.locator(".formula-panel").count()).toBe(0);
  await button(page, "数式を選択").click();
  await drag(page, [53, 55], [98, 75]);
  expect(await read(page)).toBe("x+1");
  expect(await button(page, "やり直す").isEnabled()).toBe(true);
  expect(await clipboard(page)).toBe("BEFORE");
}, 25_000);
