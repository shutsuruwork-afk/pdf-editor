// 入力欄の説明（src/edit/PageOverlay.tsx の where）：入力欄は打った字を受けるだけで空なので、読み上げとブラウザを操作する
// AI が、今どこにキャレットがあるか・何を選んでいるかを、入力欄の説明（aria-describedby）で読めること。ブラウザの
// アクセシビリティの木（Chrome の CDP）に、入力欄の説明として出ることまで確かめる。gate だけで走る
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => {
  app = await startApp();
}, 120_000);
afterAll(async () => {
  await app?.close();
});

it("tells where the caret is and what is selected, as the description of the input", async () => {
  const s = await openApp(app, { width: 900, height: 700 });
  const { page } = s;
  await upload(page, "letter.pdf", makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 100 Td (Quick brown fox) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]));
  await waitRendered(page, 1);
  await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor();
  const words = page.locator('[data-text-layer="1"][data-complete]');
  const description = async () => {
    const cdp = await page.context().newCDPSession(page);
    const { nodes } = await cdp.send("Accessibility.getFullAXTree");
    await cdp.detach();
    const box = nodes.find((n) => n.role?.value === "textbox" && n.name?.value === "選んだ段落の文字を編集");
    return box?.description?.value ?? null;
  };

  await words.getByText("brown", { exact: true }).dblclick();
  await expect.poll(description).toBe("1ページ、選んだ字：「brown」");
  await page.keyboard.press("ArrowRight");
  await expect.poll(description).toBe("1ページ、キャレット：「Quick brown｜ fox」");
  await page.keyboard.type("ie");
  await expect.poll(description).toBe("1ページ、キャレット：「Quick brownie｜ fox」");
  expect(s.problems).toEqual([]);
  await s.context.close();
});
