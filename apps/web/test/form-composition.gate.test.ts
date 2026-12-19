// PDFの記入欄に渡る変換キーは、外観の書き出し・取り消し履歴をまだ作らない。
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });
const fixture = (multiline: boolean) => makePdf([
  "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /DA (/Helv 10 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> >> >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << >> /Annots [6 0 R] >>",
  { dict: "", stream: "" },
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  `<< /Type /Annot /Subtype /Widget /FT /Tx /Ff ${multiline ? 4096 : 0} /T (name) /Rect [24 64 270 160] /P 3 0 R >>`,
]);
it.each([false, true])("does not submit or discard an IME draft (multiline %s)", async (multi) => {
  const { page, context, problems } = await openApp(app);
  try {
    await upload(page, "form.pdf", fixture(multi));
    await waitRendered(page, 1);
    const field = page.locator('[data-field="name"]');
    const revision = () => page.locator("main").getAttribute("data-revision");
    const focused = () => field.evaluate(el => el === document.activeElement);
    const ime = await context.newCDPSession(page);
    const key = async (key: "Enter" | "Escape", code: number, ctrl = false) => {
      const info = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: ctrl ? 2 : 0 };
      await ime.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...info });
      await ime.send("Input.dispatchKeyEvent", { type: "keyUp", ...info });
    };
    await field.click();
    await page.keyboard.type("A");
    await ime.send("Input.imeSetComposition", { text: "と", selectionStart: 1, selectionEnd: 1 });
    await key("Escape", 27);
    expect(await focused()).toBe(true);
    await ime.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    expect(await field.inputValue()).toBe("A");
    await ime.send("Input.imeSetComposition", { text: "とうきょう", selectionStart: 5, selectionEnd: 5 });
    await key("Enter", 13, multi);
    expect(await focused()).toBe(true);
    await ime.send("Input.insertText", { text: "東京" });
    // 変換の端で isComposing が false でも ProcessKey (229) だけは残ることがある。
    await key("Enter", 229, multi);
    expect(await focused()).toBe(true);
    expect(await revision()).toBe("0");
    await page.keyboard.type("B");
    await page.keyboard.press(multi ? "Control+Enter" : "Enter");
    await expect.poll(revision).toBe("1");
    await expect.poll(() => field.inputValue()).toBe("A東京B");
    await page.getByRole("button", { name: "元に戻す" }).click();
    await expect.poll(() => field.inputValue()).toBe("");
    await page.getByRole("button", { name: "やり直す" }).click();
    await expect.poll(() => field.inputValue()).toBe("A東京B");
    // 実際の取消は今までどおり：確定済みの文書値へ戻し、追加の履歴を作らない。
    await field.click();
    await page.keyboard.type("C");
    await page.keyboard.press("Escape");
    expect(await field.inputValue()).toBe("A東京B");
    expect(await revision()).toBe("3");
    expect(problems).toEqual([]);
  } finally { await context.close(); }
}, 40_000);
