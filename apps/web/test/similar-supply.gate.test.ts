// 書体にない字を似た書体で補う1回の、読み込みと計算の予算：本番と同じビルドを Chromium で開き、実在のPDFで、書体に
// ない字を1字打って、補った字形の版が紙面に描かれるまでの時間と、そのあいだに読んだ同梱の書体（fonts/ の土台と部分）の
// 大きさを測る。和文（漢字：和文の似た書体の土台と、その字の部分）と欧文（アクセントのない字：欧文の似た書体）。
// gate だけで走る。コーパス（scripts/corpus.sh）が要る。結果は表にして、CI では作業の要約に、手元では標準エラーに出す。
// 時間は機械で変わるので、予算（BUDGET）は今の作りの悪化を止める緩いもの（docs/plan.md の「予算を足す」）
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, loadPredefined } from "@pdf-editor/core";
import { documentsDir, pdfDir } from "../../../packages/core/test/helpers/corpus";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;

beforeAll(async () => {
  app = await startApp();
}, 180_000);

afterAll(async () => {
  await app?.close();
});

/**
 * 予算：打ってから補った字の版が描かれるまで（ms）と、読んだ同梱の書体の大きさ（KB）。今の作り（2026-12-15、手元）は、
 * 和文 1.3 秒・295 KB（候補の土台 5 と、字の部分 1）、欧文 1.1 秒・177 KB（候補の土台 8 と、アクセントの部分 1）。
 * 時間は機械で変わるので緩く、大きさは機械で変わらないので、今の 2 倍ほど
 */
const BUDGET = { ms: 5000, kb: 600 };

/**
 * 1ページ目の、2行以上の段落の終わりの行で、段落のいちばん長い行の 6 割より短く、字が 4 字以上あり、字 ch を書体に
 * 持たないもの。打つ所は行の中ほどの字（行が埋まった段落では、足すと行が増えてページに収まらず、断られる編集もある）
 */
async function target(data: Uint8Array, ch: string, want: RegExp): Promise<{ x: number; y: number; size: number; bounds: readonly number[] } | null> {
  await loadPredefined("all");
  const editor = new DocumentEditor(PdfDocument.load(data));
  const page = editor.page(0);
  const width = (i: number) => page.lines[i]!.line.end - page.lines[i]!.line.start;
  for (const para of page.paragraphs) {
    if (para.length < 2) continue;
    const last = para[para.length - 1]!;
    const line = page.lines[last]!;
    if (line.locked || line.direction[0] !== 1 || width(last) > 0.6 * Math.max(...para.map(width))) continue;
    const cells = line.elements.filter((e) => e.kind === "cell" && want.test(e.text));
    if (cells.length < 4) continue;
    const mid = line.elements[Math.floor(line.elements.length / 2)]!;
    if (mid.kind !== "cell") continue;
    const c = page.text.chars[mid.chars[0]!]!;
    if (editor.encoders.of(c.font).encode(ch) !== null) continue;
    // 打てる（似た書体で補える）ことを、別の編集器で確かめる
    const tried = new DocumentEditor(PdfDocument.load(data));
    const at = { line: last, index: Math.floor(line.elements.length / 2) };
    const r = tried.page(0).edit(at, at, ch);
    if (r.changed || !r.rejected?.includes(ch)) continue;
    return { x: c.matrix[4], y: c.matrix[5], size: Math.hypot(c.matrix[0], c.matrix[1]), bounds: page.bounds };
  }
  return null;
}

describe("supplying a character the typeface lacks from a similar bundled typeface", () => {
  it("reads and fits the similar typeface within the budget", async () => {
    const cases = [
      { label: "和文（漢字）", file: join(documentsDir, "mhlw-5fa64dc4dd5e.pdf"), ch: "桜", want: /\p{Script=Han}|\p{Script=Hiragana}/u },
      { label: "欧文", file: join(pdfDir, "tracemonkey.pdf"), ch: "Ž", want: /^[A-Za-z]$/ },
    ];
    const rows = ["| 文書 | 字 | 打ってから描かれるまで ms | 読んだ書体 KB | 書体のファイル |", "|---|---|--:|--:|--:|"];
    const over: string[] = [];
    for (const c of cases) {
      const data = readFileSync(c.file);
      const t = await target(new Uint8Array(data), c.ch, c.want);
      expect(t, `${c.file}: no line to type ${c.ch} on`).not.toBeNull();
      const s = await openApp(app, { width: 1100, height: 900 });
      const page = s.page;
      const fonts = new Map<string, number>();
      page.on("response", async (r) => {
        const path = new URL(r.url()).pathname;
        if (!path.includes("/fonts/") || !path.endsWith(".ttf")) return;
        fonts.set(path, (await r.body()).length);
      });
      await upload(page, c.file.split("/").pop()!, data);
      await waitRendered(page, 1);
      await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
      const [x0, , x1, y1] = t!.bounds;
      const point = async () => {
        const box = (await slot(page, 1).boundingBox())!;
        const scale = box.width / (x1! - x0!);
        return [box.x + (t!.x - x0! + t!.size * 0.2) * scale, box.y + (y1! - t!.y - t!.size * 0.3) * scale] as const;
      };
      // 打つ所が画面の下にあれば、画面の中ほどまで送る
      const [, y] = await point();
      if (y > 450) {
        await page.mouse.move(550, 450);
        await page.mouse.wheel(0, y - 450);
        await page.waitForTimeout(300);
      }
      const [px, py] = await point();
      await page.mouse.click(px, py);
      await page.waitForSelector("[data-caret]", { state: "attached", timeout: 10_000 });
      await page.waitForLoadState("networkidle");
      // 打つ前に読んだ書体（あれば）は、数えない
      const before = new Map(fonts);
      const revision = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
      const started = Date.now();
      await page.keyboard.insertText(c.ch);
      await page
        .waitForFunction(
          (b) => {
            const r = Number(document.querySelector("main")!.getAttribute("data-revision"));
            return r > b && Number(document.querySelector('[data-page="1"]')!.getAttribute("data-rendered-revision")) >= r;
          },
          revision,
          { timeout: 60_000 },
        )
        .catch(async (e: Error) => {
          const notices = await page.locator(".notice").allInnerTexts();
          throw new Error(`${c.label}: the typed character was not added (${notices.join(" / ")}; ${s.problems.join(" / ")}; fonts ${[...fonts.keys()].join(" ")}): ${e.message}`);
        });
      const ms = Date.now() - started;
      // 版が進んだ（字が入った）。書体にない字なので、似た書体を読んで補った（知らせの出し方は、ここでは見ない）
      const read = [...fonts].filter(([path]) => !before.has(path));
      expect(read.length, `${c.label}: no similar typeface was read`).toBeGreaterThan(0);
      const kb = Math.round(read.reduce((sum, [, n]) => sum + n, 0) / 1024);
      rows.push(`| ${c.label} | ${c.ch} | ${ms} | ${kb} | ${read.length} |`);
      expect(s.problems).toEqual([]);
      await s.context.close();
      if (ms > BUDGET.ms) over.push(`${c.label}: ${ms} ms > ${BUDGET.ms} ms`);
      if (kb > BUDGET.kb) over.push(`${c.label}: ${kb} KB > ${BUDGET.kb} KB`);
    }
    const report = `### 似た書体で1字補う（読み込みと計算）\n\n${rows.join("\n")}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    else process.stderr.write(report);
    expect(over).toEqual([]);
  }, 600_000);
});
