// 本番と同じビルドを配信してから、node apps/web/test/open-with-unsaved.browser.mts URL。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright";
// @ts-expect-error Node resolves this TypeScript helper directly in the standalone probe.
import { makePdf, slot, upload } from "./helpers/app.ts";

const url = process.argv[2] ?? "http://localhost:5173/";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const tmp = mkdtempSync(join(tmpdir(), "open-with-unsaved-"));
const code = "test-open-with-unsaved";
const log: { dialogs: string[]; errors: string[]; external: string[] } = { dialogs: [], errors: [], external: [] };
let discard = true;
const action = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const paint = (page: Page, n: number) => page.locator(`main[data-revision="${n}"] [data-page="1"][data-rendered-revision="${n}"]`).waitFor();
const pixels = (page: Page) => slot(page, 1).locator("canvas").first().evaluate(c => (c as HTMLCanvasElement).toDataURL());
const ordinary = (text: string) => makePdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Contents 5 0 R /Resources << /Font << /F 4 0 R >> >> >>",
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  { dict: "", stream: `BT /F 21 Tf 30 520 Td (${text}) Tj 0 -52 Td (Second untouched line.) Tj ET` },
]);

try {
  const raw = join(tmp, "next.pdf"), secured = join(tmp, "next-locked.pdf");
  writeFileSync(raw, ordinary("Second file."));
  execFileSync("qpdf", ["--encrypt", code, "test-owner", "256", "--", raw, secured]);
  const encrypted = readFileSync(secured);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  page.on("dialog", async d => {
    log.dialogs.push(d.type());
    if (d.type() === "confirm" && !discard) await d.dismiss();
    else await d.accept();
  });
  page.on("pageerror", e => log.errors.push(e.message));
  page.on("request", req => {
    if (req.url().startsWith("http") && new URL(req.url()).origin !== new URL(url).origin) log.external.push(req.url());
  });
  await page.addInitScript(() => Object.defineProperty(window, "showSaveFilePicker", { value: undefined }));
  await page.goto(url);

  await upload(page, "working.pdf", ordinary("Original PDF."));
  await paint(page, 0);
  const original = await pixels(page);
  const box = (await slot(page, 1).boundingBox())!;
  await page.mouse.click(box.x + box.width * 45 / 420, box.y + box.height * 78 / 595);
  await page.locator(".edit-input").waitFor();
  await page.keyboard.insertText("Q");
  await paint(page, 1);
  const edited = await pixels(page);
  assert.notEqual(edited, original);

  const error = page.waitForEvent("dialog", { predicate: d => d.type() === "alert" });
  await upload(page, "unreadable.pdf", Buffer.from("This is not a PDF."));
  await error;
  await paint(page, 1);
  assert.equal(await pixels(page), edited);
  assert.deepEqual(log.dialogs, ["alert"]);
  await action(page, "元に戻す").click(); await paint(page, 2);
  assert.equal(await pixels(page), original);
  await action(page, "やり直す").click(); await paint(page, 3);
  assert.equal(await pixels(page), edited);

  const pass = page.getByRole("dialog").getByLabel("パスワード", { exact: true });
  await upload(page, "locked.pdf", encrypted);
  await pass.fill("wrong");
  await action(page, "開く").click();
  await page.getByText("パスワードが違います", { exact: true }).waitFor();
  assert.equal(await pixels(page), edited);
  await page.keyboard.press("Escape");
  await pass.waitFor({ state: "hidden" });
  await paint(page, 3);
  assert.deepEqual(log.dialogs, ["alert"]);

  discard = false;
  await upload(page, "locked.pdf", encrypted);
  await pass.fill(code);
  await action(page, "開く").click();
  await pass.waitFor({ state: "hidden" });
  await paint(page, 3);
  assert.equal(await pixels(page), edited);
  assert.deepEqual(log.dialogs, ["alert", "confirm"]);

  discard = true;
  await upload(page, "locked.pdf", encrypted);
  await pass.fill(code);
  await action(page, "開く").click();
  await paint(page, 0);
  assert.notEqual(await pixels(page), edited);
  const saved = page.waitForEvent("download");
  await action(page, "保存").click();
  const output = await (await saved).path();
  execFileSync("qpdf", ["--password=" + code, "--check", output]);
  assert.match(execFileSync("pdftotext", ["-upw", code, output, "-"], { encoding: "utf8" }), /Second file/);
  assert.throws(() => execFileSync("pdftotext", [output, "-"], { stdio: "ignore" }));
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.external, []);
  console.log("Unreadable and canceled encrypted replacements preserved old edits; approved encrypted replacement stayed encrypted.");
} finally {
  await browser.close();
  rmSync(tmp, { recursive: true, force: true });
}
