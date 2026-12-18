// 紙面の記入欄（src/edit/FormFields.tsx）：人が欄を押して打つ・チェックを押すと、EditSession.fill（AI の記入と同じ入口）
// で入り、1回が1つの取り消しの単位。打っているあいだは文書を変えない（離れた・Enter で入れる）。欄の書体で書けない字は
// 断って、上の帯に理由。欄は名前で読める（読み上げ・ブラウザを操作する AI）。gate だけで走る
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => {
  app = await startApp();
}, 120_000);
afterAll(async () => {
  await app?.close();
});

it("fills a text field and a checkbox on the page, one undo step each", async () => {
  const s = await openApp(app, { width: 900, height: 700 });
  const { page } = s;
  await upload(page, "form.pdf", makePdf([
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R 7 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R 7 0 R] >>",
    { dict: "", stream: "BT /F1 10 Tf 20 150 Td (Name) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /TU (Your name) /Rect [60 146 200 162] /P 3 0 R >>",
    "<< /Type /Annot /Subtype /Widget /FT /Btn /T (agree) /V /Off /AS /Off /Rect [60 120 72 132] /P 3 0 R /AP << /N << /Yes 8 0 R /Off 9 0 R >> >> >>",
    { dict: "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", stream: "0 0 12 12 re f" },
    { dict: "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", stream: "" },
  ]));
  await waitRendered(page, 1);
  const revision = () => page.locator("main").getAttribute("data-revision");
  const name = page.getByRole("textbox", { name: "Your name" });
  const agree = page.getByRole("checkbox", { name: "agree" });

  await name.click();
  await page.keyboard.type("Hanako");
  expect(await revision()).toBe("0");
  await page.keyboard.press("Enter");
  await expect.poll(revision).toBe("1");
  await expect.poll(() => name.inputValue()).toBe("Hanako");
  // 入れた値は、ページの画（欄の外観）が描く：ページの字の層にも出る
  await expect.poll(() => page.locator('[data-text-layer="1"]').innerText(), { timeout: 10_000 }).toContain("Hanako");

  // チェックの印はページの画が描く：入力の状態は、文書の値（worker の答え）に従う
  await agree.click({ force: true });
  await expect.poll(revision).toBe("2");
  await expect.poll(() => agree.isChecked()).toBe(true);
  await page.getByRole("button", { name: "元に戻す" }).click();
  await expect.poll(() => agree.isChecked()).toBe(false);
  await expect.poll(() => name.inputValue()).toBe("Hanako");

  // 欄の書体（Helvetica）にない字は、同梱のゴシック体で書き、初めてのときだけ小さく知らせる。ページの字にも出る
  await name.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("山田 Hanako");
  await page.keyboard.press("Enter");
  await page.getByText("「山」「田」は、欄の書体に字形がないため、BIZ UDGothicで書きました。").waitFor();
  await expect.poll(() => name.inputValue()).toBe("山田 Hanako");
  await expect.poll(() => page.locator('[data-text-layer="1"]').innerText(), { timeout: 10_000 }).toContain("山田 Hanako");

  // どの書体にもない字は入れず、理由を出す。欄は文書の値に戻る
  await name.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("\u{1F600}");
  await page.keyboard.press("Enter");
  await page.getByText("欄の書体で書けない字があります：「\u{1F600}」").waitFor();
  await expect.poll(() => name.inputValue()).toBe("山田 Hanako");

  // Escape は打った字を捨てる
  await name.click();
  await page.keyboard.type("XYZ");
  await page.keyboard.press("Escape");
  await expect.poll(() => name.inputValue()).toBe("山田 Hanako");
  expect(s.problems).toEqual([]);
  await s.context.close();
});
