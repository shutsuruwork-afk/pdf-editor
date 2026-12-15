// 名前がない Type 3（issue5039）は、PC 内のフォントを探す候補にはならない。
// 字形を手本に同梱の書体を探す経路は独立。画面で打って、保存されたファイルを poppler でも読む。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { DocumentEditor, PdfDocument } from "@pdf-editor/core";
import { pdfDir } from "../../../packages/core/test/helpers/corpus";
import { openApp, slot, startApp, upload, waitRendered } from "./helpers/app";

const text = (input: Buffer) => execFileSync("pdftotext", ["-raw", "-", "-"], { input, encoding: "utf8" }).replace(/\s/gu, "");

async function saved(page: Page) {
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "保存", exact: true }).click()]);
  return readFileSync(await d.path());
}

it("types a missing letter in a nameless Type 3 font only when similar glyphs are allowed", async () => {
  const app = await startApp();
  try {
    const input = readFileSync(join(pdfDir, "issue5039.pdf"));
    expect(text(input)).toBe("Issue5039");
    for (const allow of [true, false]) {
      const init = "delete window.showSaveFilePicker;" + (allow ? "" : 'localStorage.setItem("pdf-editor.similar", "off");');
      const s = await openApp(app, { width: 1200, height: 850, init });
      const { page } = s;
      try {
        await upload(page, "issue5039.pdf", input);
        await waitRendered(page, 1);
        await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor();
        // 200 × 50 pt のページの、左端から 23 pt・上から 22 pt（Issue の中）。
        const box = (await slot(page, 1).boundingBox())!;
        await page.mouse.click(box.x + 23 * box.width / 200, box.y + 22 * box.width / 200);
        await page.waitForSelector('[data-overlay="1"] [data-caret]', { state: "attached" });
        await page.keyboard.press("End");
        await page.keyboard.type("Q");
        if (allow) {
          await page.locator(".notice.info").filter({ hasText: "「Q」は、この書体に字形がないため、似た書体" }).waitFor();
          await page.waitForSelector('[data-page="1"][data-rendered-revision="2"]');
          const output = await saved(page);
          expect(text(output)).toBe("Issue5039Q");
          const last = new DocumentEditor(PdfDocument.load(new Uint8Array(output))).page(0).text.chars.at(-1)!;
          expect([last.text, last.font.kind, last.font.name]).toEqual(["Q", "Type3", ""]);
          await page.getByRole("button", { name: "元に戻す", exact: true }).click();
          await page.waitForSelector('main[data-revision="3"]');
          expect(text(await saved(page))).toBe(text(input));
        } else {
          await page.getByRole("status").filter({ hasText: "「Q」の字形がないため、入力できません" }).waitFor();
          expect(await page.locator("main").getAttribute("data-revision")).toBe("0");
        }
        expect(s.problems).toEqual([]);
      } finally {
        await s.context.close();
      }
    }
  } finally {
    await app.close();
  }
}, 180_000);
