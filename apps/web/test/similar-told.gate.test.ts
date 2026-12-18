// 似た書体で補ったことの知らせは、使い始めの1回だけ（ユーザーの判断、pdf-editor#45。docs/decisions.md 2026-12-18）：
// 本番と同じビルドを Chromium で開き、書体にない字を打って知らせが出ることと、同じブラウザで別の文書（開き直した
// 画面）に打ったときは、補っても知らせないことを確かめる。まっさらなブラウザ（別の context）では、また出る
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";
import { empty, font as trueTypeFont, simple, square } from "../../../packages/core/test/helpers/truetype";

let app: App;

beforeAll(async () => {
  app = await startApp();
}, 180_000);

afterAll(async () => {
  await app?.close();
});

const PX = 96 / 72;

/** 1ページ（300×200pt）：埋め込みの TrueType の部分集合（A〜H）18pt の "ABCDEFGH"（20, 100）。Z はない */
function letters(): Buffer {
  const shapes: Record<string, [number, number][]> = { A: [[600, 700]], B: [[450, 700]], C: [[500, 520]], D: [[300, 700], [520, 400]], E: [[560, 300]], F: [[200, 720]], G: [[480, 600], [380, 200]], H: [[620, 690]] };
  const chars = Object.keys(shapes);
  const subset = trueTypeFont({
    glyphs: [empty, ...chars.map((ch) => simple(shapes[ch]!.map(([w, h], i) => square(10, i * 20, w, h))))],
    advances: [500, ...chars.map((ch) => shapes[ch]![0]![0] + 60)],
    cmap: [[3, 1, Object.fromEntries(chars.map((ch, i) => [ch.charCodeAt(0), i + 1]))]],
  });
  const latin1 = (b: Uint8Array) => String.fromCharCode(...b);
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 18 Tf 20 100 Td (ABCDEFGH) Tj ET" },
    `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 72 /Widths [${chars.map((ch) => shapes[ch]![0]![0] + 60).join(" ")}] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>`,
    "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
    { dict: "", stream: latin1(subset) },
  ]);
}

/** 文書を開き、行の終わりに Z を打って、補った字が描かれるまで待つ。そのあいだに出た知らせの文面を返す */
const seenBy = new WeakMap<Page, string[]>();
async function typeZ(page: Page): Promise<string[]> {
  // 出た知らせを覚える関数は、ページに1度だけ渡す（開き直しても残る）
  if (!seenBy.has(page)) {
    const list: string[] = [];
    seenBy.set(page, list);
    await page.exposeFunction("__notice", (text: string) => list.push(text));
  }
  const seen = seenBy.get(page)!;
  seen.length = 0;
  await upload(page, "similar.pdf", letters());
  await waitRendered(page, 1);
  const box = (await slot(page, 1).boundingBox())!;
  await page.mouse.click(box.x + 30 * PX, box.y + (200 - 106) * PX);
  await page.waitForSelector('[data-overlay="1"] [data-caret]', { state: "attached" });
  await page.keyboard.press("End");
  // 知らせは 8 秒で消えるので、出たものをその場で覚える
  await page.evaluate(() => {
    new MutationObserver(() => {
      for (const n of document.querySelectorAll('[role="status"]')) (window as unknown as { __notice: (t: string) => void }).__notice(n.textContent ?? "");
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await page.keyboard.insertText("Z");
  await page.waitForSelector('main[data-revision="2"]', { timeout: 20_000 });
  await page.waitForSelector('[data-page="1"][data-rendered-revision="2"]', { timeout: 20_000 });
  // 知らせは版と同じ答えで届く：描き終えた後に少し待って、遅れて出るものも拾う
  await page.waitForTimeout(300);
  return [...new Set(seen)];
}

describe("telling that a similar typeface supplied a character", () => {
  it("says so the first time in this browser only, not again in another document", async () => {
    const s = await openApp(app, { width: 900, height: 1000, init: "delete window.showSaveFilePicker;" });
    const first = await typeZ(s.page);
    expect(first.some((t) => t.includes("「Z」は、この書体に字形がないため、似た書体") && t.includes("下の「書体にない字を似た書体で補う」で切り替えられます。"))).toBe(true);
    // 同じブラウザで開き直して、別の文書として開く：補うが、知らせない
    await s.page.reload();
    const again = await typeZ(s.page);
    expect(again.filter((t) => t.includes("似た書体"))).toEqual([]);
    expect(s.problems).toEqual([]);
    await s.context.close();
    // まっさらなブラウザでは、また1回
    const fresh = await openApp(app, { width: 900, height: 1000, init: "delete window.showSaveFilePicker;" });
    expect((await typeZ(fresh.page)).some((t) => t.includes("「Z」は、この書体に字形がないため、似た書体"))).toBe(true);
    await fresh.context.close();
  }, 180_000);
});
