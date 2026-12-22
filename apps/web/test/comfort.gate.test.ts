// 快適さを測る：本番と同じビルドを Chromium で開き、実在のPDFで、開くまで・1字打ってから画面に出るまでの時間と、
// 画面が固まった時間（50 ms を越える長いタスク）を測る。行を足して後ろを送る編集（改行）も、同じに測る。
// gate だけで走る。コーパス（scripts/corpus.sh）が要る。
// 結果は表にして、CI では作業の要約（GITHUB_STEP_SUMMARY）に、手元では標準エラーに出す。時間は機械で変わるので、
// 予算（BUDGET）は今の作りの悪化を止める緩いもの。目標（打った字は 0.1 秒以内に見え、画面は 0.05 秒以上固まらない。
// docs/plan.md）に近づいたら締める。
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, loadPredefined } from "@pdf-editor/core";
import { documentsDir, pdfDir } from "../../../packages/core/test/helpers/corpus";
import type { Page } from "playwright";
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

/**
 * ページの中で、最初のキーと、版 revision の映し・描き直しが初めて出た時刻を覚える（window.__shown）。外から待つと、
 * 計算機が混んでいるときに気づくのが数百 ms 遅れ、映しが描き直しに替わった後で「映しが出なかった」と数えてしまう
 */
const watchShown = (page: Page, revision: number) =>
  page.evaluate(
    ([r, echo]) => {
      const shown: { key?: number; echo?: number; page?: number } = ((window as unknown as { __shown: object }).__shown = {});
      addEventListener("keydown", () => (shown.key ??= performance.now()), { capture: true, once: true });
      new MutationObserver(() => {
        if (document.querySelector(echo)) shown.echo ??= performance.now();
        if (document.querySelector(`[data-page="1"][data-rendered-revision="${r}"]`)) shown.page ??= performance.now();
      }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-echo", "data-rendered-revision"] });
    },
    [revision, echoOf(revision)] as const,
  );
const readShown = (page: Page) => page.evaluate(() => (window as unknown as { __shown: { key: number; echo?: number; page?: number } }).__shown);

/**
 * 1ページ目の、編集できる行の終わりの字の原点（PDF の座標）・字の大きさ・字。その行の where（終わり・頭）に、その字を
 * count 字打つ。clear は、打つ前に、打つ所の字を消して空ける数：そのまま打つと断られる行（行が増え、足す行が
 * 収まらない：小さなページの1行など。docs/decisions.md の「収まらない編集は断る」）では count、そうでなければ 0。
 * 消してから打てば断られないことも、ここで確かめる（どちらでも打てない行は、選ばない）
 */
async function target(data: Uint8Array, where: "end" | "start", count: number): Promise<{ x: number; y: number; size: number; bounds: readonly number[]; ch: string; clear: number } | null> {
  await loadPredefined("all");
  const editor = new DocumentEditor(PdfDocument.load(data));
  const page = editor.page(0);
  for (const [li, line] of page.lines.entries()) {
    if (line.locked || line.direction[0] !== 1 || line.direction[1] !== 0) continue;
    const cells = line.elements.filter((e) => e.kind === "cell");
    const last = cells[cells.length - 1];
    if (!last || last.kind !== "cell" || cells.length < 4) continue;
    const c = page.text.chars[last.chars[0]!]!;
    // 打つ字：行の最後の字と同じ字（書体にある字。書体にない字を補う時間は別に測る）
    if ([...c.text].length !== 1 || c.text.trim() === "") continue;
    /** clear 字を消してから count 字を打って、どれも断られないか（別の編集器で試す） */
    const typable = (clear: number): boolean => {
      const tried = new DocumentEditor(PdfDocument.load(data));
      let at = { line: li, index: where === "end" ? line.elements.length : 0 };
      for (let k = 0; k < clear + count; k++) {
        const r = k < clear ? tried.page(0).erase(at, where === "end" ? -1 : 1) : tried.page(0).edit(at, at, c.text);
        if (!r.changed || !r.position) return false;
        at = r.position;
      }
      return true;
    };
    const clear = typable(0) ? 0 : count;
    if (clear > 0 && !typable(clear)) continue;
    return { x: c.matrix[4], y: c.matrix[5], size: Math.hypot(c.matrix[2], c.matrix[3]), bounds: page.bounds, ch: c.text, clear };
  }
  return null;
}

/**
 * 打つ前に空ける：キャレットの所の字を n 字、消す（key は Backspace か Delete）。消した版の画が届き、映しが外れる
 * まで待つ（測る打鍵に、消した分の描き直しを混ぜない）
 */
async function makeRoom(page: Page, key: "Backspace" | "Delete", n: number): Promise<void> {
  if (n === 0) return;
  let revision = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
  for (let k = 0; k < n; k++) {
    await page.keyboard.press(key);
    await page.waitForSelector(`main[data-revision="${++revision}"]`, { timeout: 30_000 });
  }
  await page.waitForSelector(`[data-page="1"][data-rendered-revision="${revision}"]`, { timeout: 60_000 });
  await page.waitForSelector(ANY_ECHO, { state: "detached", timeout: 10_000 });
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;

/**
 * 1ページ目の、即時の映し：元のページの枠（data-overlay="1"）のものと、編集で足された続きのページの枠（"1.1"…）の
 * もの（字だけの続きのページは、描き直しが届くまで、行の字形から描く：これも、その版の映し）
 */
const echoOf = (revision: number | string) => `[data-overlay="1"] [data-echo="${revision}"], [data-overlay^="1."] [data-echo="${revision}"]`;
const ANY_ECHO = `[data-overlay="1"] [data-echo], [data-overlay^="1."] [data-echo]`;
const PREDICTED = `[data-overlay="1"] [data-predicted], [data-overlay^="1."] [data-predicted]`;
/** 版 revision の映し（どの枠のものも）を囲む矩形。続きのページを、行の字形から描いている枠は、枠の全体 */
async function echoClip(page: Page, revision: number): Promise<{ x: number; y: number; width: number; height: number } | null> {
  const boxes = await page.locator(echoOf(revision)).evaluateAll((list) =>
    list.map((g) => {
      const r = (g.hasAttribute("data-live") ? g.closest("[data-overlay]")! : g).getBoundingClientRect();
      return [r.left + window.scrollX, r.top + window.scrollY, r.right + window.scrollX, r.bottom + window.scrollY];
    }),
  );
  const seen = boxes.filter((b) => b[2]! > b[0]! && b[3]! > b[1]!);
  if (seen.length === 0) return null;
  const [x0, y0, x1, y1] = [Math.min(...seen.map((b) => b[0]!)), Math.min(...seen.map((b) => b[1]!)), Math.max(...seen.map((b) => b[2]!)), Math.max(...seen.map((b) => b[3]!))];
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * 1ページ目で、行の途中で改行すると後ろの行が送られる段落：その2行目の中ほどの字の原点（PDF の座標）・字の大きさと、
 * 送られる行の数。なければ null
 */
async function flowing(data: Uint8Array): Promise<{ x: number; y: number; size: number; bounds: readonly number[]; moved: number; ch: string } | null> {
  await loadPredefined("all");
  const editor = new DocumentEditor(PdfDocument.load(data));
  const count = editor.page(0).paragraphs.length;
  for (let p = 0, tried = 0; p < count && tried < 12; p++) {
    const page = editor.page(0);
    const at = page.paragraphs[p]?.[1];
    const line = at === undefined ? undefined : page.lines[at];
    if (at === undefined || !line || line.locked || line.direction[0] !== 1 || line.direction[1] !== 0) continue;
    const cells = line.elements.flatMap((e, i) => (e.kind === "cell" ? [{ chars: e.chars, index: i }] : []));
    if (cells.length < 8) continue;
    const mid = cells[Math.floor(cells.length / 2)]!;
    const c = page.text.chars[mid.chars[0]!]!;
    // 続けて打つ字：改行した所の字と同じ字（書体にある字）
    if ([...c.text].length !== 1 || c.text.trim() === "") continue;
    const baselines = page.lines.map((l) => l.baseline);
    tried++;
    let moved = 0;
    try {
      const r = page.edit({ line: at, index: mid.index }, { line: at, index: mid.index }, "\n");
      // 送られた行：行の数は1つ増え、後ろの行は、同じ順のまま基準線が変わる
      const after = editor.page(0).lines;
      if (r.changed && r.sent && after.length === baselines.length + 1) moved = after.filter((l, i) => i > at + 1 && Math.abs(l.baseline - baselines[i - 1]!) > 0.01).length;
    } catch {
      // 書き換えられない段落：次へ
    }
    if (editor.canUndo) editor.undo();
    if (moved >= 2) return { x: c.matrix[4], y: c.matrix[5], size: Math.hypot(c.matrix[2], c.matrix[3]), bounds: page.bounds, moved, ch: c.text };
  }
  return null;
}

/**
 * 2つの画（PNG の base64）の、目に見えて違う画素の割合。字の縁のぼかし方の小さな違いは数えない：5×5 でぼかしてから
 * 比べる（実在の4文書で、打った字の映しは 1.6% まで。色違いの字・ずれた行は 3% を越える）
 */
async function differing(page: Page, a: string, b: string): Promise<number> {
  return page.evaluate(async ([a, b]) => {
    const pixels = async (src: string) => {
      const img = new Image();
      img.src = `data:image/png;base64,${src}`;
      await img.decode();
      const c = document.createElement("canvas");
      [c.width, c.height] = [img.width, img.height];
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return { data: ctx.getImageData(0, 0, c.width, c.height).data, w: img.width, h: img.height };
    };
    const [{ data: p, w, h }, { data: q }] = [await pixels(a!), await pixels(b!)];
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
  }, [a, b]);
}

/**
 * 予算（ms）。CI の機械はこの作業環境より遅いことがあるので、測った値の 2〜3 倍ほど。打った字が見えるまでは、即時の
 * 映しで 0.03〜0.1 秒（目標 0.1 秒）。画面が固まる時間は、まだ目標（0.05 秒）から遠い：打つ手が止まったあとの
 * pdf.js の描き直しと、core の編集が画面の流れで動くため（docs/plan.md の次にやること 2）。行を足して後ろを送る
 * 改行（breakToScreen）は、映しで 0.17〜0.38 秒：core の編集（段落の組み直し・流れの推定・書いた後の確かめ）と、
 * 長い段落を組み直したときの映しの用意が大半
 */
const BUDGET = { open: 4500, keyToScreen: 300, longTaskWhileTyping: 1000, breakToScreen: 1000 };

describe("comfort", () => {
  it("measures opening and typing on real documents", async () => {
    const files = ["tracemonkey.pdf", "issue9262_reduced.pdf", "issue12120_reduced.pdf", "TAMReview.pdf"];
    const breakdown: string[] = [];
    const over: string[] = [];
    const rows: string[] = ["file\tMB\tpages\topen ms\tready ms\tkey→revision ms\tkey→visible ms\techoed\techo differs\tlong tasks while open (max/total ms)\tlong tasks while typing (max/total ms)"];
    for (const file of files) {
      const data = readFileSync(join(pdfDir, file));
      const t = await target(new Uint8Array(data), "end", 6);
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
        // 6 字を打つと断られる行（小さなページの1行）では、先に 6 字を消して空ける
        await makeRoom(page, "Backspace", t.clear);
        await page.evaluate(() => performance.clearMeasures());
        for (let k = 0; k < 6; k++) {
          const before = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
          const t0 = Date.now();
          await page.keyboard.type(t.ch);
          await page.waitForSelector(`main[data-revision="${before + 1}"]`, { timeout: 30_000 });
          const t1 = Date.now();
          // 見えるまで：即時の映しか、描き直し
          await page.waitForSelector(`${echoOf(before + 1)}, [data-page="1"][data-rendered-revision="${before + 1}"]`, { state: "attached", timeout: 60_000 });
          const t2 = Date.now();
          echoed += (await page.locator(echoOf(before + 1)).count()) > 0 ? 1 : 0;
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
        const clip = await echoClip(page, last);
        if (clip) {
          // 点滅するキャレットは比べない
          await page.addStyleTag({ content: "[data-caret] { visibility: hidden !important; }" });
          const shot = async () => (await page.screenshot({ clip })).toString("base64");
          const echoShot = await shot();
          await page.waitForSelector(`[data-page="1"][data-rendered-revision="${last}"]`, { timeout: 60_000 });
          await page.waitForSelector(ANY_ECHO, { state: "detached", timeout: 10_000 });
          differs = await differing(page, echoShot, await shot());
        }
      }
      const longType: number[] = await page.evaluate(() => (window as unknown as { __long: [number, number][] }).__long.map((e) => e[1]));
      // 打つたびの内訳（印の中央値）
      const parts: Record<string, number[]> = await page.evaluate(() => {
        const out: Record<string, number[]> = {};
        for (const m of performance.getEntriesByType("measure")) (out[m.name] ??= []).push(m.duration);
        return out;
      });
      breakdown.push(`${file}\t${["edit", "echo", "rewrite", "pdfjs-open", "page-render"].map((n) => `${n} ${parts[n]?.length ? Math.round(median(parts[n])) : "-"}`).join("\t")}`);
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

  it("shows a typed character at once, as it ends up", async () => {
    // 打った字が、worker の編集の答えを待たずに見え（打った字の予測：src/edit/predict.ts）、最初に見えた形が、描き直しの
    // 後の形と同じに見えること。画面の流れのコマを記録して（CDP の screencast）、打った字の所が変わった最初のコマを見る
    const files = ["tracemonkey.pdf", "issue9262_reduced.pdf", "issue12120_reduced.pdf", "TAMReview.pdf"];
    const over: string[] = [];
    const rows: string[] = ["file	key→first change ms (3 keys)	predicted	first shown differs"];
    for (const file of files) {
      const data = readFileSync(join(pdfDir, file));
      const t = await target(new Uint8Array(data), "start", 3);
      if (!t) continue;
      const s = await openApp(app, { width: 1100, height: 900 });
      const page = s.page;
      await upload(page, file, data);
      await waitRendered(page, 1);
      await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
      const box = (await slot(page, 1).boundingBox())!;
      const [x0, , x1, y1] = t.bounds;
      const scale = box.width / (x1! - x0!);
      await page.mouse.click(box.x + (t.x - x0! + t.size * 0.2) * scale, box.y + (y1! - t.y - t.size * 0.3) * scale);
      await page.waitForSelector("[data-caret]", { state: "attached", timeout: 10_000 });
      // 行の頭に打つ（監査と同じ。行の終わりの語が次の行へ移っても、打った字は、そこに残る）
      await page.keyboard.press("Home");
      // 3 字を打つと断られる行（小さなページの1行）では、先に 3 字を消して空ける
      await makeRoom(page, "Delete", t.clear);
      await page.waitForTimeout(500);
      // 点滅するキャレットは比べない
      await page.addStyleTag({ content: "[data-caret] { visibility: hidden !important; }" });
      const caret = (await page.locator("[data-caret]").boundingBox())!;
      const size = t.size * scale;
      // 打った字の所：キャレットから、字の大きさの 3 字ぶん（3 字打つ）。上下は、行の字の高さ
      const band = { x0: Math.floor(caret.x - 2), x1: Math.ceil(caret.x + 3 * size), y0: Math.floor(caret.y), y1: Math.ceil(caret.y + caret.height) };
      const before = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
      const cdp = await page.context().newCDPSession(page);
      const frames: { t: number; data: string }[] = [];
      cdp.on("Page.screencastFrame", (f: { data: string; metadata: { timestamp?: number }; sessionId: number }) => {
        frames.push({ t: (f.metadata.timestamp ?? Date.now() / 1000) * 1000, data: f.data });
        cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      });
      await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1 });
      await page.waitForTimeout(300);
      const keys: number[] = [];
      let predicted = 0;
      for (let k = 0; k < 3; k++) {
        keys.push(Date.now());
        await page.keyboard.type(t.ch);
        predicted += (await page.locator(PREDICTED).count()) > 0 ? 1 : 0;
        await page.waitForTimeout(150);
      }
      await page.waitForSelector(`[data-page="1"][data-rendered-revision="${before + 3}"]`, { timeout: 60_000 });
      await page.waitForSelector(ANY_ECHO, { state: "detached", timeout: 10_000 });
      await page.waitForTimeout(500);
      await cdp.send("Page.stopScreencast");
      if (process.env.PREDICT_DEBUG_DIR) {
        const { writeFileSync, mkdirSync } = await import("node:fs");
        mkdirSync(process.env.PREDICT_DEBUG_DIR, { recursive: true });
        frames.forEach((f, i) => writeFileSync(join(process.env.PREDICT_DEBUG_DIR!, `${file}-${String(i).padStart(3, "0")}-${Math.round(f.t - keys[0]!)}.png`), Buffer.from(f.data, "base64")));
        writeFileSync(join(process.env.PREDICT_DEBUG_DIR, `${file}-band.json`), JSON.stringify({ band, keys: keys.map((k) => k - keys[0]!), view: page.viewportSize() }));
      }
      // コマの大きさは、表示の大きさと違いうる：割合で切り出す
      const view = page.viewportSize()!;
      const result = await page.evaluate(
        async ({ frames, keys, band, view }) => {
          const decode = async (src: string) => {
            const img = new Image();
            img.src = `data:image/png;base64,${src}`;
            await img.decode();
            const c = document.createElement("canvas");
            [c.width, c.height] = [img.width, img.height];
            const ctx = c.getContext("2d")!;
            ctx.drawImage(img, 0, 0);
            const [sx, sy] = [img.width / view.width, img.height / view.height];
            const [x0, y0, x1, y1] = [Math.floor(band.x0 * sx), Math.floor(band.y0 * sy), Math.ceil(band.x1 * sx), Math.ceil(band.y1 * sy)];
            return { d: ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data, w: x1 - x0, h: y1 - y0 };
          };
          type Pic = { d: Uint8ClampedArray; w: number; h: number };
          const pics: Pic[] = [];
          for (const f of frames) pics.push(await decode(f.data));
          /** 4 列以上続けて変わった（監査の数え方） */
          const changed = (a: { d: Uint8ClampedArray; w: number; h: number }, b: { d: Uint8ClampedArray; w: number; h: number }) => {
            let run = 0;
            for (let x = 0; x < a.w; x++) {
              let col = false;
              for (let y = 0; y < a.h && !col; y++) {
                const o = (y * a.w + x) * 4;
                col = a.d[o] !== b.d[o] || a.d[o + 1] !== b.d[o + 1] || a.d[o + 2] !== b.d[o + 2];
              }
              run = col ? run + 1 : 0;
              if (run >= 4) return true;
            }
            return false;
          };
          /** ぼかして比べ、目に見えて違う画素の割合（上の differing と同じ） */
          const differs = (p: { d: Uint8ClampedArray; w: number; h: number }, q: { d: Uint8ClampedArray; w: number; h: number }) => {
            const blur = (d: Uint8ClampedArray, x: number, y: number, k: number) => {
              let [sum, n] = [0, 0];
              for (let dy = -2; dy <= 2; dy++)
                for (let dx = -2; dx <= 2; dx++) {
                  const [xx, yy] = [x + dx, y + dy];
                  if (xx < 0 || yy < 0 || xx >= p.w || yy >= p.h) continue;
                  sum += d[(yy * p.w + xx) * 4 + k]!;
                  n++;
                }
              return sum / n;
            };
            let n = 0;
            for (let y = 0; y < p.h; y++)
              for (let x = 0; x < p.w; x++) {
                let diff = 0;
                for (let k = 0; k < 3; k++) diff += Math.abs(blur(p.d, x, y, k) - blur(q.d, x, y, k));
                if (diff > 64) n++;
              }
            return n / (p.w * p.h);
          };
          const latency: (number | null)[] = [];
          let firstOfLast = -1;
          keys.forEach((k, i) => {
            let base = -1;
            frames.forEach((f, j) => {
              if (f.t <= k) base = j;
            });
            if (base < 0) return latency.push(null);
            const next = frames.findIndex((f, j) => j > base && f.t > k && changed(pics[base]!, pics[j]!));
            latency.push(next < 0 ? null : Math.round(frames[next]!.t - k));
            if (i === keys.length - 1) firstOfLast = next;
          });
          return { latency, differs: firstOfLast < 0 ? -1 : differs(pics[firstOfLast]!, pics[pics.length - 1]!) };
        },
        { frames, keys, band, view },
      );
      rows.push([file, result.latency.map((v) => (v === null ? "-" : v)).join(", "), `${predicted}/3`, result.differs < 0 ? "-" : `${(result.differs * 100).toFixed(1)}%`].join("\t"));
      expect(s.problems).toEqual([]);
      over.push(...[
        result.latency.some((v) => v === null || v > BUDGET.keyToScreen) ? `${file}: a key took ${result.latency.join(", ")} ms to show` : "",
        result.differs > 0.02 ? `${file}: what was first shown after the last key differs from the page drawn again in ${(result.differs * 100).toFixed(1)}% of its pixels` : "",
      ].filter(Boolean));
      await s.context.close();
    }
    const report = `### 打った字の予測\n\n${rows.map((r) => `| ${r.split("\t").join(" | ")} |`).join("\n").replace("\n", `\n|${" --- |".repeat(rows[0]!.split("\t").length)}\n`)}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    else process.stderr.write(report);
    expect(over).toEqual([]);
  }, 1_800_000);

  it("does not show ahead a typed character that is refused for want of room", async () => {
    // 行の頭に打っていくと、ある字で、編集が断られる（docs/decisions.md の「収まらない編集は断る」）。断られる字は、
    // 予測の映しに出さない（出すと、打った字が見えてから消える。core の caretRoom の full）。それまでの字は、予測で
    // 映る。行の頭に打つ：折り返すのが終わりの語なので、断られなければ、打った字は予測で映る所（行の終わりに打つと、
    // 打った字の語ごと折り返すので、予測しない）。2つの断られ方：
    // - issue1453：切り抜きの中の1行。足すと、段落として組み直せなくなり、行が、その場で伸びる：ページの外へ出る字が
    //   断られる。入る字は、どれも予測で映る（all）
    // - 160F-2019：書式の欄の中の行（伸ばせない囲みの中）。終わりの語が折り返す所で、足す行が、下のものに重なる。
    //   入る字のうち、語の間を詰めて入る字などは、予測しないことがある（予測できなければ、答えを待つ）
    // 前は、小さなページの1行（issue2931：足す行がページの外へ出る）で測っていた：今は、ページを足して通る
    const NOTICE = "編集しませんでした";
    for (const [file, all] of [["issue1453.pdf", true], ["160F-2019.pdf", false]] as const) {
      const data = readFileSync(join(pdfDir, file));
      const t = (await target(new Uint8Array(data), "start", 1))!;
      expect(t.clear).toBe(0);
      const s = await openApp(app, { width: 1100, height: 900 });
      const page = s.page;
      await upload(page, file, data);
      await waitRendered(page, 1);
      await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
      const box = (await slot(page, 1).boundingBox())!;
      const [x0, , x1, y1] = t.bounds;
      const scale = box.width / (x1! - x0!);
      await page.mouse.click(box.x + (t.x - x0! + t.size * 0.2) * scale, box.y + (y1! - t.y - t.size * 0.3) * scale);
      await page.waitForSelector("[data-caret]", { state: "attached", timeout: 10_000 });
      await page.keyboard.press("Home");
      // 予測の映しが出たかを、画面の変化のたびに見る（打鍵ごとに数え直す）
      await page.evaluate(() => {
        const w = window as unknown as { __ahead: number };
        w.__ahead = 0;
        new MutationObserver(() => {
          if (document.querySelector('[data-overlay=\"1\"] [data-predicted], [data-overlay^=\"1.\"] [data-predicted]')) w.__ahead++;
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
      });
      const revision = () => page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
      let [typed, ahead] = [0, 0];
      let refused: { ahead: number; revision: number; before: number } | null = null;
      for (let k = 0; k < 16 && !refused; k++) {
        // 見本（キャレットの書体の字と、折り返さない幅）が届くのを待つ
        await page.waitForTimeout(300);
        const before = await revision();
        await page.evaluate(() => ((window as unknown as { __ahead: number }).__ahead = 0));
        await page.keyboard.type(t.ch);
        // 署名のある文書（160F-2019）：最初の編集で、署名が検証できなくなることを確かめる窓が出る。押すと、その編集が入る
        const confirm = page.getByRole("button", { name: "確認して編集する", exact: true });
        if (k === 0 && (await confirm.waitFor({ timeout: 2_000 }).then(() => true, () => false))) await confirm.click();
        const outcome = await (
          await page.waitForFunction(
            ([rev, text]) => (Number(document.querySelector("main")!.getAttribute("data-revision")) > rev! ? "typed" : document.body.innerText.includes(text as string) ? "refused" : false),
            [before, NOTICE] as const,
            { timeout: 30_000 },
          )
        ).jsonValue();
        const shown = await page.evaluate(() => (window as unknown as { __ahead: number }).__ahead);
        if (outcome === "typed") {
          typed++;
          ahead += shown > 0 ? 1 : 0;
          await page.waitForSelector(`[data-page="1"][data-rendered-revision="${before + 1}"]`, { timeout: 60_000 });
          await page.waitForSelector(ANY_ECHO, { state: "detached", timeout: 10_000 });
        } else refused = { ahead: shown, revision: await revision(), before };
      }
      expect(s.problems).toEqual([]);
      await s.context.close();
      // 入る字は、予測で映った（この文書で、予測が働いている）。断られた字は、映らず、文書も変わらない
      expect(typed, file).toBeGreaterThan(0);
      if (all) expect(ahead, file).toBe(typed);
      else expect(ahead, file).toBeGreaterThan(0);
      expect(refused, file).toEqual({ ahead: 0, revision: refused?.before, before: refused?.before });
    }
  }, 600_000);

  it("shows at once a typed character the font lacks, until its glyph is added", async () => {
    // 部分だけ埋め込んだ和文の書体にない漢字は、core が似た書体から字形を足すまで待つ（大きな文書で 1 秒ほど）。その間は
    // 仮の字（ブラウザの書体。predict.ts の standIn）で、すぐ映す。段落の終わりの短い行の中ほどに打つ（行が埋まった
    // 段落では、足すと行が増えてページに収まらず、断られる編集もある：断られる字は映さない）。描き直しの後は、仮の字は
    // 残らない
    const file = "mhlw-5fa64dc4dd5e.pdf";
    const KANJI = "桜";
    const data = readFileSync(join(documentsDir, file));
    await loadPredefined("all");
    const editor = new DocumentEditor(PdfDocument.load(new Uint8Array(data)));
    const p0 = editor.page(0);
    const cjk = /\p{Script=Han}|\p{Script=Hiragana}/u;
    // 2行以上の段落の終わりの行で、段落のいちばん長い行の 6 割より短く、和文の字が 4 字以上あるもの
    const li =
      p0.paragraphs
        .filter((para) => para.length >= 2)
        .map((para) => {
          const last = para[para.length - 1]!;
          const width = (i: number) => p0.lines[i]!.line.end - p0.lines[i]!.line.start;
          const l = p0.lines[last]!;
          const ok = !l.locked && width(last) <= 0.6 * Math.max(...para.map(width)) && l.elements.filter((e) => e.kind === "cell" && cjk.test(e.text)).length >= 4;
          return ok ? last : -1;
        })
        .find((i) => i >= 0) ?? -1;
    expect(li).toBeGreaterThanOrEqual(0);
    const line = p0.lines[li]!;
    const mid = line.elements[Math.floor(line.elements.length / 2)]!;
    expect(mid.kind).toBe("cell");
    const c = p0.text.chars[mid.kind === "cell" ? mid.chars[0]! : -1]!;
    expect(editor.encoders.of(c.font).encode(KANJI)).toBeNull();
    const s = await openApp(app, { width: 1100, height: 900 });
    const page = s.page;
    await upload(page, file, data);
    await waitRendered(page, 1);
    await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
    const [x0, , x1, y1] = p0.bounds;
    const size = Math.hypot(c.matrix[0], c.matrix[1]);
    const point = async () => {
      const box = (await slot(page, 1).boundingBox())!;
      const scale = box.width / (x1! - x0!);
      return [box.x + (c.matrix[4] - x0! + size * 0.2) * scale, box.y + (y1! - c.matrix[5] - size * 0.3) * scale] as const;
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
    // 見本（キャレットの書体の字と、折り返さない幅）が届くのを待つ
    await page.waitForTimeout(500);
    const before = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
    const started = Date.now();
    await page.keyboard.insertText(KANJI);
    await page.waitForSelector('[data-overlay="1"] [data-stand-in]', { state: "attached", timeout: 10_000 });
    const shown = Date.now() - started;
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
    const report = `### 書体にない字の仮の映し\n\n${file}：打ってから映るまで ${shown} ms\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    else process.stderr.write(report);
    expect(s.problems).toEqual([]);
    await s.context.close();
    expect(shown).toBeLessThanOrEqual(BUDGET.keyToScreen);
    expect(left).toBe(0);
  }, 600_000);

  it("measures a line break that sends on the lines that follow", async () => {
    // 2段組の論文・1段の本・行の多いページ・注釈（書き込み・蛍光ペン・スタンプ）も一緒に送るもの
    const files = ["tracemonkey.pdf", "pdkids.pdf", "perf_text_type1.pdf", "tracemonkey_with_annotations.pdf"];
    const over: string[] = [];
    const rows: string[] = ["file\tlines sent on\tkey→revision ms\tkey→visible ms\techoed\techo differs\tedit ms\techo ms\tlong tasks (max/total ms)\ttyped on and erased: echo differs"];
    let measured = 0;
    for (const file of files) {
      const data = readFileSync(join(pdfDir, file));
      const t = await flowing(new Uint8Array(data));
      if (!t) {
        rows.push([file, "-", "-", "-", "-", "-", "-", "-", "-", "-"].join("\t"));
        continue;
      }
      measured++;
      const s = await openApp(app, { width: 1100, height: 1400, init: LONG_TASKS });
      const page = s.page;
      await upload(page, file, data);
      await waitRendered(page, 1);
      await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
      const box = (await slot(page, 1).boundingBox())!;
      const [x0, , x1, y1] = t.bounds;
      const scale = box.width / (x1! - x0!);
      await page.mouse.click(box.x + (t.x - x0! + t.size * 0.05) * scale, box.y + (y1! - t.y - t.size * 0.3) * scale);
      await page.waitForSelector("[data-caret]", { state: "attached", timeout: 10_000 });
      // 点滅するキャレットは比べない
      await page.addStyleTag({ content: "[data-caret] { visibility: hidden !important; }" });
      // 読む人は、押してすぐには打たない：手の空いたときの先読み（前後のページ）が済むだけ待つ
      await page.waitForTimeout(1000);
      await page.evaluate(() => {
        performance.clearMeasures();
        (window as unknown as { __long: unknown[] }).__long = [];
      });
      const before = await page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));
      await watchShown(page, before + 1);
      const t0 = Date.now();
      await page.keyboard.press("Enter");
      await page.waitForSelector(`main[data-revision="${before + 1}"]`, { timeout: 30_000 });
      const t1 = Date.now();
      await page.waitForSelector(`${echoOf(before + 1)}, [data-page="1"][data-rendered-revision="${before + 1}"]`, { state: "attached", timeout: 60_000 });
      const first = await readShown(page);
      const echoed = first.echo !== undefined && first.echo <= (first.page ?? Infinity);
      const visible = Math.round(Math.min(first.echo ?? Infinity, first.page ?? Infinity) - first.key);
      // ページの見えている所の全体で比べる（送った行は、打った所から離れた所にある）
      const clip = { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, 1400 - box.y) };
      const shot = async () => (await page.screenshot({ clip })).toString("base64");
      // 撮り終えたときに映しがもう描き直しに替わっていれば、映しの画ではない：比べない
      const taken = echoed ? await shot() : null;
      const echoShot = (await page.locator(echoOf(before + 1)).count()) > 0 ? taken : null;
      const parts: Record<string, number> = await page.evaluate(() => {
        const out: Record<string, number> = {};
        for (const m of performance.getEntriesByType("measure")) out[m.name] = (out[m.name] ?? 0) + m.duration;
        return out;
      });
      const long: number[] = await page.evaluate(() => (window as unknown as { __long: [number, number][] }).__long.map((e) => e[1]));
      await page.waitForSelector(`[data-page="1"][data-rendered-revision="${before + 1}"]`, { timeout: 60_000 });
      await page.waitForSelector(ANY_ECHO, { state: "detached", timeout: 10_000 });
      const differs = echoShot ? await differing(page, echoShot, await shot()) : -1;
      // 続けて、字を打ち、その字と改行を消す（送った行が戻る）：描き直しが届く前に重ねた映しも、描き直しと同じに見える
      let last = before + 1;
      for (const key of [t.ch, "Backspace", "Backspace"]) {
        if (key === t.ch) await page.keyboard.type(key);
        else await page.keyboard.press(key);
        await page.waitForSelector(`main[data-revision="${++last}"]`, { timeout: 30_000 });
      }
      const again = (await page.locator(echoOf(last)).count()) > 0 ? await shot() : null;
      await page.waitForSelector(`[data-page="1"][data-rendered-revision="${last}"]`, { timeout: 60_000 });
      await page.waitForSelector(ANY_ECHO, { state: "detached", timeout: 10_000 });
      const differsAgain = again ? await differing(page, again, await shot()) : -1;
      rows.push([file, t.moved, t1 - t0, visible, echoed ? "yes" : "no", differs < 0 ? "-" : `${(differs * 100).toFixed(2)}%`, Math.round(parts.edit ?? 0), Math.round(parts.echo ?? 0), `${Math.round(Math.max(0, ...long))}/${Math.round(long.reduce((a, b) => a + b, 0))}`, differsAgain < 0 ? "-" : `${(differsAgain * 100).toFixed(2)}%`].join("\t"));
      expect(s.problems).toEqual([]);
      over.push(...[
        visible > BUDGET.breakToScreen ? `${file}: a line break took ${visible} ms to show` : "",
        !echoed ? `${file}: the line break was not shown before the page was drawn again` : "",
        // 送った行が元の所に残る・ずれると、ページの全体の 1% を越える（実在の文書で、合っていれば 0.3% まで）
        differs > 0.01 ? `${file}: the instant echo of a line break differs from the page drawn again in ${(differs * 100).toFixed(2)}% of its pixels` : "",
        differsAgain > 0.01 ? `${file}: after typing on and erasing the line break, the instant echo differs from the page drawn again in ${(differsAgain * 100).toFixed(2)}% of its pixels` : "",
      ].filter(Boolean));
      await s.context.close();
    }
    const report = `### 行を足して後ろを送る改行（ms）\n\n${rows.map((r) => `| ${r.split("\t").join(" | ")} |`).join("\n").replace("\n", `\n|${" --- |".repeat(rows[0]!.split("\t").length)}\n`)}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    else process.stderr.write(report);
    // 測る文書がなくなっていたら（推定や流れの規則が変わって、どの段落も送らなくなった）、気づけるように
    expect(measured).toBe(files.length);
    expect(over).toEqual([]);
  }, 1_800_000);
});
