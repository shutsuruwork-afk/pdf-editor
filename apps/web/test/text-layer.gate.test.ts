// ページの字の層（src/edit/TextLayer.tsx）：AI のブラウザ操作・読み上げ・ページ内検索が、紙面の字を読み、語を探して
// 押せること。gate だけで走る。Chromium（Playwright）が必要。
// - 見えているページの行が、段落ごとに DOM とアクセシビリティの木に入る（合字は開いた字で）。
// - 語の要素の枠は、画の字の枠（行の要素の境目）と同じ所にある：getByText で探した語をダブルクリックすると、その語が
//   選ばれ、打てば置き換わり、層の字も新しい字になる。
// - 層は見えない（ページの画は、層があっても同じ画素）。
// - 合字は、層でも写した文字列でも開いた字（ﬁ → fi）。
// - 選んだ語を打ち替えたら、1回の取り消しで元の語に戻る（AI が打って戻しても、半端な字が残らない）。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makePdf, openApp, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;

beforeAll(async () => {
  app = await startApp();
}, 120_000);

afterAll(async () => {
  await app?.close();
});

/** CSS px / pt（実寸で表示される幅の窓で開く） */
const PX = 96 / 72;

/**
 * 1ページ（300×200pt）。Helvetica 14pt：段落 "Hello World"（20, 150）、少し離して2行の段落
 * "Quick brown fox"（20, 100）・"jumps over"（20, 84）。Times の合字 ﬁ（U+FB01 を ToUnicode で）は "of ﬁve"（20, 40）
 */
function sample(): Buffer {
  const cmap = [
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /Adobe-Identity-UCS def /CMapType 2 def",
    "1 begincodespacerange <00> <FF> endcodespacerange",
    "1 beginbfchar <AE> <FB01> endbfchar",
    "endcmap CMapName currentdict /CMap defineresource pop end end",
  ].join("\n");
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >>",
    {
      dict: "",
      stream:
        "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 100 Td (Quick brown fox) Tj ET BT /F1 14 Tf 20 84 Td (jumps over) Tj ET " +
        "BT /F2 14 Tf 20 40 Td (of \\256ve) Tj ET",
    },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /StandardEncoding /ToUnicode 7 0 R >>",
    { dict: "", stream: cmap },
  ]);
}

async function open(width = 300 * PX + 200) {
  const s = await openApp(app, { width, height: 600, permissions: ["clipboard-read", "clipboard-write"] });
  await upload(s.page, "words.pdf", sample());
  await waitRendered(s.page, 1);
  await s.page.locator('[data-text-layer="1"][data-complete]').waitFor({ state: "attached" });
  return s;
}

describe("text layer", () => {
  it("lets a script read the page as paragraphs, find a word where it is drawn, and replace it", async () => {
    const s = await open();
    const { page } = s;
    const layer = page.locator('[data-text-layer="1"]');
    const paragraphs = await layer.locator('[role="paragraph"]').evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.replace(/\s+/g, " ").trim()));
    expect(paragraphs).toEqual(["Hello World", "Quick brown fox jumps over", "of five"]);
    // アクセシビリティの木にも入る
    expect(await page.locator("main").ariaSnapshot()).toContain("Quick brown fox");

    // 語の枠は、画の字の枠：Helvetica 14pt の "World" は x = 20 + "Hello " の幅（Helvetica の字幅で 37.36pt）から
    const canvas = (await page.locator('[data-page="1"] canvas').boundingBox())!;
    const world = (await layer.getByText("World", { exact: true }).boundingBox())!;
    const k = canvas.width / 300;
    expect(world.x - canvas.x).toBeCloseTo((20 + 14 * (0.722 + 0.556 + 0.222 + 0.222 + 0.556 + 0.278)) * k, 0);
    expect(world.width).toBeCloseTo(14 * (0.944 + 0.556 + 0.333 + 0.222 + 0.556) * k, 0);
    // 行の高さの中に、基線（上から 50pt）が入る
    expect(world.y).toBeLessThan(canvas.y + 50 * k);
    expect(world.y + world.height).toBeGreaterThan(canvas.y + 50 * k);

    // 層は見えない：ページの画の上に何も足さない
    const before = await page.locator('[data-page="1"]').screenshot();
    await layer.evaluate((el) => ((el as HTMLElement).style.display = "none"));
    const hidden = await page.locator('[data-page="1"]').screenshot();
    await layer.evaluate((el) => ((el as HTMLElement).style.display = ""));
    expect(before.equals(hidden)).toBe(true);

    // 探した語をダブルクリックして打つと、その語が置き換わる
    await layer.getByText("brown", { exact: true }).dblclick();
    await page.keyboard.type("red");
    await layer.getByText("red", { exact: true }).waitFor({ timeout: 10_000 });
    expect((await layer.locator('[role="paragraph"]').nth(1).innerText()).replace(/\s+/g, " ").trim()).toBe("Quick red fox jumps over");
    // 選んで打ち替えた語は、1回の取り消しで元の語に戻る
    await page.keyboard.press("Control+z");
    await layer.getByText("brown", { exact: true }).waitFor({ timeout: 10_000 });
    expect((await layer.locator('[role="paragraph"]').nth(1).innerText()).replace(/\s+/g, " ").trim()).toBe("Quick brown fox jumps over");
    expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);

    // 合字の語を選んで写すと、開いた字で写る（貼った先で「five」で探せる）
    await layer.getByText("five", { exact: true }).dblclick();
    await page.keyboard.press("Control+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("five");
    expect(s.problems).toEqual([]);
    await s.context.close();
  }, 60_000);
});
