// 快適さを測る：本番と同じビルドを Chromium で開き、実在のPDFで、開くまで・1字打ってから画面に出るまでの時間と、
// 画面が固まった時間（50 ms を越える長いタスク）を測る。gate だけで走る。コーパス（scripts/corpus.sh）が要る。
// 結果は表にして、CI では作業の要約（GITHUB_STEP_SUMMARY）に、手元では標準エラーに出す。時間は機械で変わるので、
// 予算（BUDGET）は今の作りの悪化を止める緩いもの。目標（打った字は 0.1 秒以内に見え、画面は 0.05 秒以上固まらない。
// docs/plan.md）に近づいたら締める。
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, loadPredefined } from "@pdf-editor/core";
import { pdfDir } from "../../../packages/core/test/helpers/corpus";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;

beforeAll(async () => {
  app = await startApp();
}, 180_000);

afterAll(async () => {
  await app?.close();
});

/** 長いタスク（50 ms を越えて画面の流れを止めたもの）を記録する */
const LONG_TASKS = `
  window.__long = [];
  new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__long.push([e.startTime, e.duration]); })
    .observe({ type: "longtask", buffered: true });
`;

/** 1ページ目の、編集できる行の終わりの字の原点（PDF の座標）・字の大きさ・字 */
async function target(data: Uint8Array): Promise<{ x: number; y: number; size: number; bounds: readonly number[]; ch: string } | null> {
  await loadPredefined("all");
  const editor = new DocumentEditor(PdfDocument.load(data));
  const page = editor.page(0);
  for (const line of page.lines) {
    if (line.locked || line.direction[0] !== 1 || line.direction[1] !== 0) continue;
    const cells = line.elements.filter((e) => e.kind === "cell");
    const last = cells[cells.length - 1];
    if (!last || last.kind !== "cell" || cells.length < 4) continue;
    const c = page.text.chars[last.chars[0]!]!;
    // 打つ字：行の最後の字と同じ字（書体にある字。書体にない字を補う時間は別に測る）
    if ([...c.text].length !== 1 || c.text.trim() === "") continue;
    return { x: c.matrix[4], y: c.matrix[5], size: Math.hypot(c.matrix[2], c.matrix[3]), bounds: page.bounds, ch: c.text };
  }
  return null;
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;

/**
 * 予算（ms）。CI の機械はこの作業環境より遅いことがあるので、測った値の 2〜3 倍ほど。打った字が見えるまでは、即時の
 * 映しで 0.03〜0.1 秒（目標 0.1 秒）。画面が固まる時間は、まだ目標（0.05 秒）から遠い：打つ手が止まったあとの
 * pdf.js の描き直しと、core の編集が画面の流れで動くため（docs/plan.md の次にやること 2）
 */
const BUDGET = { open: 4500, keyToScreen: 300, longTaskWhileTyping: 1000 };

describe("comfort", () => {
  it("measures opening and typing on real documents", async () => {
    const files = ["tracemonkey.pdf", "issue9262_reduced.pdf", "issue12120_reduced.pdf", "TAMReview.pdf"];
    const breakdown: string[] = [];
    const over: string[] = [];
    const rows: string[] = ["file\tMB\tpages\topen ms\tready ms\tkey→revision ms\tkey→visible ms\techoed\techo differs\tlong tasks while open (max/total ms)\tlong tasks while typing (max/total ms)"];
    for (const file of files) {
      const data = readFileSync(join(pdfDir, file));
      const t = await target(new Uint8Array(data));
      const s = await openApp(app, { width: 1100, height: 900, init: LONG_TASKS });
      const page = s.page;
      const start = Date.now();
      await upload(page, file, data);
      await waitRendered(page, 1);
      const open = Date.now() - start;
      await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
      const ready = Date.now() - start;
      const longOpen: number[] = await page.evaluate(() => (window as unknown as { __long: [number, number][] }).__long.map((e) => e[1]));
      await page.evaluate(() => ((window as unknown as { __long: unknown[] }).__long = []));
      const pages = await page.locator("[data-page]").count();
      let echoed = 0;
      let keyRev: number[] = [];
      let keyScreen: number[] = [];
      if (t) {
        const box = (await slot(page, 1).boundingBox())!;
        const [x0, , x1, y1] = t.bounds;
        const scale = box.width / (x1! - x0!);
        await page.mouse.click(box.x + (t.x - x0! + t.size * 0.2) * scale, box.y + (y1! - t.y - t.size * 0.3) * scale);
        await page.waitForSelector("[data-caret]", { state: "attached", timeout: 10_000 });
        await page.keyboard.press("End");
        await page.evaluate(() => performance.clearMeasures());
        for (let k = 0; k < 6; k++) {
          const before = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
          const t0 = Date.now();
          await page.keyboard.type(t.ch);
          await page.waitForSelector(`main[data-revision="${before + 1}"]`, { timeout: 30_000 });
          const t1 = Date.now();
          // 見えるまで：即時の映しか、描き直し
          await page.waitForSelector(`[data-overlay="1"] [data-echo="${before + 1}"], [data-page="1"][data-rendered-revision="${before + 1}"]`, { state: "attached", timeout: 60_000 });
          const t2 = Date.now();
          echoed += (await page.locator(`[data-overlay="1"] [data-echo="${before + 1}"]`).count()) > 0 ? 1 : 0;
          if (k > 0) {
            keyRev.push(t1 - t0);
            keyScreen.push(t2 - t0);
          }
        }
      }
      // 映しは、描き直しが届いたあとの画と同じに見える（ぼかして比べ、目に見えて違う画素が 2% 未満）
      let differs = -1;
      if (t && echoed > 0) {
        const last = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
        const g = page.locator(`[data-overlay="1"] [data-echo="${last}"]`);
        const clip = (await g.count()) > 0 ? await g.boundingBox() : null;
        if (clip) {
          // 点滅するキャレットは比べない
          await page.addStyleTag({ content: "[data-caret] { visibility: hidden !important; }" });
          const shot = async () => (await page.screenshot({ clip })).toString("base64");
          const echoShot = await shot();
          await page.waitForSelector(`[data-page="1"][data-rendered-revision="${last}"]`, { timeout: 60_000 });
          await page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
          differs = await page.evaluate(async ([a, b]) => {
            const pixels = async (src: string) => {
              const img = new Image();
              img.src = `data:image/png;base64,${src}`;
              await img.decode();
              const c = document.createElement("canvas");
              [c.width, c.height] = [img.width, img.height];
              const ctx = c.getContext("2d")!;
              ctx.drawImage(img, 0, 0);
              return ctx.getImageData(0, 0, c.width, c.height).data;
            };
            const [p, q] = [await pixels(a!), await pixels(b!)];
            // 字の縁のぼかし方の小さな違いは数えない：5×5 でぼかしてから比べる（実在の4文書で 1.6% まで。色違いの字・
            // ずれた行は 3% を越える）
            const img = new Image();
            img.src = `data:image/png;base64,${a!}`;
            await img.decode();
            const [w, h] = [img.width, img.height];
            const blur = (d: Uint8ClampedArray, x: number, y: number, k: number) => {
              let [sum, n] = [0, 0];
              for (let dy = -2; dy <= 2; dy++)
                for (let dx = -2; dx <= 2; dx++) {
                  const [xx, yy] = [x + dx, y + dy];
                  if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
                  sum += d[(yy * w + xx) * 4 + k]!;
                  n++;
                }
              return sum / n;
            };
            let n = 0;
            for (let y = 0; y < h; y++)
              for (let x = 0; x < w; x++) {
                let diff = 0;
                for (let k = 0; k < 3; k++) diff += Math.abs(blur(p, x, y, k) - blur(q, x, y, k));
                if (diff > 64) n++;
              }
            return n / (w * h);
          }, [echoShot, await shot()]);
        }
      }
      const longType: number[] = await page.evaluate(() => (window as unknown as { __long: [number, number][] }).__long.map((e) => e[1]));
      // 打つたびの内訳（印の中央値）
      const parts: Record<string, number[]> = await page.evaluate(() => {
        const out: Record<string, number[]> = {};
        for (const m of performance.getEntriesByType("measure")) (out[m.name] ??= []).push(m.duration);
        return out;
      });
      breakdown.push(`${file}\t${["edit", "rewrite", "pdfjs-open", "page-render"].map((n) => `${n} ${parts[n]?.length ? Math.round(median(parts[n])) : "-"}`).join("\t")}`);
      const sum = (v: number[]) => Math.round(v.reduce((a, b) => a + b, 0));
      rows.push([file, (data.length / 1048576).toFixed(1), pages, open, ready, keyRev.length ? median(keyRev) : "-", keyScreen.length ? median(keyScreen) : "-", `${echoed}/6`, differs < 0 ? "-" : `${(differs * 100).toFixed(1)}%`, `${Math.round(Math.max(0, ...longOpen))}/${sum(longOpen)}`, `${Math.round(Math.max(0, ...longType))}/${sum(longType)}`].join("\t"));
      expect(s.problems).toEqual([]);
      over.push(...[
        open > BUDGET.open ? `${file}: opening took ${open} ms` : "",
        keyScreen.length && median(keyScreen) > BUDGET.keyToScreen ? `${file}: a key took ${median(keyScreen)} ms to show` : "",
        t && echoed < 6 ? `${file}: only ${echoed} of 6 keys were shown before the page was drawn again` : "",
        differs > 0.02 ? `${file}: the instant echo differs from the page drawn again in ${(differs * 100).toFixed(1)}% of its pixels` : "",
        Math.max(0, ...longType) > BUDGET.longTaskWhileTyping ? `${file}: the screen froze for ${Math.round(Math.max(...longType))} ms while typing` : "",
      ].filter(Boolean));
      await s.context.close();
      keyRev = [];
      keyScreen = [];
    }
    const report = `### 快適さ（ms）\n\n${rows.map((r) => `| ${r.split("\t").join(" | ")} |`).join("\n").replace("\n", `\n|${" --- |".repeat(rows[0]!.split("\t").length)}\n`)}\n\n1字ごとの内訳（中央値）\n\n${breakdown.map((b) => `- ${b.replace(/\t/g, " · ")}`).join("\n")}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    else process.stderr.write(report);
    expect(over).toEqual([]);
  }, 1_800_000);
});
