// IME で確定した語（1つの文字列で届く）も、1字ずつの打鍵と同じに、worker の答えを待たずに映すこと（edit/client.ts の
// insert・edit/predict.ts）。和文の入力は、語を変換して確定するのがふつうで、1字ずつの予測だけでは、確定した語は答えが
// 届くまで（書体にない漢字なら 1 秒近く）紙面に出なかった。
// 対象の文書（厚労省の書類、部分だけ埋め込んだ明朝）の、段落の終わりの短い行の中ほどに、確定した語を入れる：
//   1. 行にある字だけの語：見本の字形で映る（data-predicted）
//   2. 書体にない漢字を含む語：その字は仮の字（data-stand-in）で映る
// どちらも、入れてから映るまでが打鍵の予算の内で、描き直しの後に映し・仮の字は残らない。gate だけで走る（コーパスが要る）。
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, loadPredefined } from "@pdf-editor/core";
import { documentsDir } from "../../../packages/core/test/helpers/corpus";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

/** 打ってから映るまでの予算（ms。ページの中で測る：混んだ計算機でも 100 まで。外から測る comfort.gate.test.ts の keyToScreen より狭い） */
const KEY_TO_SCREEN = 200;
const FILE = "mhlw-5fa64dc4dd5e.pdf";
const MISSING = "桜";

let app: App;
beforeAll(async () => {
  app = await startApp();
}, 180_000);
afterAll(async () => {
  await app?.close();
});

/** 1ページ目の、2行以上の段落の終わりの行で、段落のいちばん長い行の 6 割より短く、和文の字が 4 字以上あるもの */
async function target(data: Uint8Array) {
  await loadPredefined("all");
  const editor = new DocumentEditor(PdfDocument.load(data));
  const page = editor.page(0);
  const cjk = /\p{Script=Han}|\p{Script=Hiragana}/u;
  const width = (i: number) => page.lines[i]!.line.end - page.lines[i]!.line.start;
  const li =
    page.paragraphs
      .filter((para) => para.length >= 2)
      .map((para) => {
        const last = para[para.length - 1]!;
        const l = page.lines[last]!;
        return !l.locked && width(last) <= 0.6 * Math.max(...para.map(width)) && l.elements.filter((e) => e.kind === "cell" && cjk.test(e.text)).length >= 4 ? last : -1;
      })
      .find((i) => i >= 0) ?? -1;
  expect(li).toBeGreaterThanOrEqual(0);
  const line = page.lines[li]!;
  const mid = line.elements[Math.floor(line.elements.length / 2)]!;
  expect(mid.kind).toBe("cell");
  const c = page.text.chars[mid.kind === "cell" ? mid.chars[0]! : -1]!;
  const encoder = editor.encoders.of(c.font);
  // 行にある、その書体で書ける和文の字を2つ（語の材料）
  const present = [...new Set(line.elements.flatMap((e) => (e.kind === "cell" && cjk.test(e.text) && encoder.encode(e.text) ? [e.text] : [])))].slice(0, 2);
  expect(present.length).toBe(2);
  expect(encoder.encode(MISSING)).toBeNull();
  return { c, bounds: page.bounds, present: present.join("") };
}

describe("words committed by the input method", () => {
  it("shows a committed word at once, as it ends up, with stand-ins for characters the font lacks", async () => {
    const data = readFileSync(join(documentsDir, FILE));
    const t = await target(new Uint8Array(data));
    const rows: string[] = [];
    for (const [word, mark] of [
      [t.present, "[data-predicted]"],
      [`${t.present}${MISSING}`, "[data-stand-in]"],
    ] as const) {
      const s = await openApp(app, { width: 1100, height: 900 });
      const page = s.page;
      await upload(page, FILE, data);
      await waitRendered(page, 1);
      await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
      const [x0, , x1, y1] = t.bounds;
      const size = Math.hypot(t.c.matrix[0], t.c.matrix[1]);
      const point = async () => {
        const box = (await slot(page, 1).boundingBox())!;
        const scale = box.width / (x1! - x0!);
        return [box.x + (t.c.matrix[4] - x0! + size * 0.2) * scale, box.y + (y1! - t.c.matrix[5] - size * 0.3) * scale] as const;
      };
      // 入れる所が画面の下にあれば、画面の中ほどまで送る
      const [, y] = await point();
      if (y > 450) {
        await page.mouse.move(550, 450);
        await page.mouse.wheel(0, y - 450);
        await page.waitForTimeout(300);
      }
      await page.mouse.click(...(await point()));
      await page.waitForSelector("[data-caret]", { state: "attached", timeout: 10_000 });
      // 見本（キャレットの書体の字と、折り返さない幅）が届くのを待つ
      await page.waitForTimeout(500);
      const before = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
      // 映しが初めて出た時刻は、ページの中で覚える：予測の映しは数十 ms で本物の映しに替わり、外から待つと、計算機が
      // 混んでいるときに見逃す
      await page.evaluate((selector) => {
        const w = window as unknown as { __started: number; __shown?: number };
        w.__started = performance.now();
        new MutationObserver(() => {
          if (document.querySelector(selector)) w.__shown ??= performance.now();
        }).observe(document, { subtree: true, childList: true, attributes: true });
      }, `[data-overlay="1"] ${mark}`);
      // 確定した語は、入力欄に1つの文字列で入る（IME の確定と同じ道：PageOverlay の commit）
      await page.keyboard.insertText(word);
      const shown = await (
        await page.waitForFunction(() => {
          const w = window as unknown as { __started: number; __shown?: number };
          return w.__shown === undefined ? null : { ms: Math.round(w.__shown - w.__started) };
        }, undefined, { timeout: 10_000 })
      ).evaluate((x) => x!.ms);
      await page.waitForFunction(
        (b) => {
          const r = Number(document.querySelector("main")!.getAttribute("data-revision"));
          return r > b && Number(document.querySelector('[data-page="1"]')!.getAttribute("data-rendered-revision")) >= r;
        },
        before,
        { timeout: 60_000 },
      );
      await page.waitForSelector('[data-overlay="1"] [data-echo]', { state: "detached", timeout: 10_000 });
      const left = await page.locator("[data-stand-in]").count();
      rows.push(`- 「${word}」：入れてから映るまで ${shown} ms`);
      expect(s.problems).toEqual([]);
      await s.context.close();
      expect(shown, `「${word}」は ${shown} ms で映った`).toBeLessThanOrEqual(KEY_TO_SCREEN);
      expect(left).toBe(0);
    }
    const report = `### IME で確定した語の映し（${FILE}）\n\n${rows.join("\n")}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    else process.stderr.write(report);
  }, 600_000);
});
