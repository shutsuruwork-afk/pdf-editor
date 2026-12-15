// Run against pnpm dev: node test/open-picker.browser.mts http://localhost:5173/
import assert from "node:assert/strict";
import { chromium } from "playwright";
// @ts-expect-error Node resolves this TypeScript helper directly in the standalone probe.
import { makePdf } from "./helpers/app.ts";

const url = process.argv[2] ?? "http://localhost:5173/";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const pdf = makePdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  { dict: "", stream: "BT /F1 18 Tf 72 700 Td (Quarterly report) Tj ET" },
]);

try {
  for (const reason of ["SecurityError", "NotAllowedError", "AbortError", "unavailable"]) {
    const page = await browser.newPage();
    try {
      const errors: string[] = [];
      const externalRequests: string[] = [];
      page.on("request", request => {
        if (request.url().startsWith("http") && new URL(request.url()).origin !== new URL(url).origin) {
          externalRequests.push(request.url());
        }
      });
      page.on("pageerror", error => errors.push(error.message));
      page.on("dialog", dialog => void dialog.accept());
      const choosers: string[] = [];
      page.on("filechooser", () => choosers.push("opened"));
      let pickerFinished = false;
      await page.exposeFunction("pickerFinished", () => { pickerFinished = true; });
      await page.addInitScript(name => {
        Object.defineProperty(window, "showSaveFilePicker", { value: undefined });
        Object.defineProperty(window, "showOpenFilePicker", {
          value: name === "unavailable" ? undefined : async () => {
            await (window as unknown as { pickerFinished(): Promise<void> }).pickerFinished();
            throw new DOMException("Test file picker rejection", name);
          },
        });
      }, reason);
      await page.goto(url);
      const open = page.getByText("PDF を開く", { exact: true });
      if (reason === "AbortError") {
        await open.click();
        assert.ok(pickerFinished);
        await open.waitFor({ state: "visible" });
        assert.equal(choosers.length, 0);
      } else {
        const chooser = page.waitForEvent("filechooser", { timeout: 5000 });
        await open.click();
        await (await chooser).setFiles({ name: "quarterly.pdf", mimeType: "application/pdf", buffer: pdf });
        await page.locator("[data-rendered-revision]").first().waitFor({ timeout: 15000 });
      }
      if (reason === "SecurityError") {
        const search = page.getByRole("button", { name: "検索", exact: true });
        const query = page.getByRole("searchbox", { name: "文書を検索" });
        await search.click();
        await query.fill("Quarterly");
        const match = page.locator(".desk-result").filter({ hasText: "Quarterly report" });
        await match.click();
        await page.getByRole("button", { name: "紙面で選択" }).click();
        await page.locator(".edit-input").pressSequentially("Annual");
        const undo = page.getByRole("button", { name: "元に戻す" });
        await undo.click();
        const redo = page.getByRole("button", { name: "やり直す" });
        await redo.click();
        const downloaded = page.waitForEvent("download", { timeout: 10000 });
        await page.getByRole("button", { name: "保存", exact: true }).click();
        const output = await downloaded;
        const outPath = await output.path();
        await page.locator('input[type="file"]').first().setInputFiles(outPath);
        await page.locator("[data-rendered-revision]").first().waitFor({ timeout: 15000 });
        if (!await query.isVisible()) await search.click();
        await query.fill("Annual report");
        await page.locator(".desk-result").filter({ hasText: "Annual report" }).waitFor({ timeout: 10000 });
      }
      assert.deepEqual(externalRequests, [], reason);
      assert.deepEqual(errors, [], reason);
      console.log(reason + " passed");
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
