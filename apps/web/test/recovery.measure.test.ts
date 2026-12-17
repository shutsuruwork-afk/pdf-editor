// クラッシュ時の復旧（docs/recovery.md）を有効にしたとき・しないときで、打ってから見えるまでと正しい紙が出るまでを
// 測る（RECOVERY_MEASURE=1 のときだけ）。打ち方は3通り：見えるのを待って打つ（wait）、120 ms おきに続けて打つ（burst）、
// 1字ごとに手を止める（pause：復旧用コピーができてから次を打つ。前のコピーを消す費用が毎回かかる）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, it } from "vitest";
import { DocumentEditor, PdfDocument, loadPredefined } from "@pdf-editor/core";
import { pdfDir } from "../../../packages/core/test/helpers/corpus";
import type { Page } from "playwright";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

const run = process.env.RECOVERY_MEASURE === "1";
let app: App;
beforeAll(async () => { if (run) app = await startApp(); }, 180_000);
afterAll(async () => { await app?.close(); });

const WATCH = `
  window.__keys = []; window.__paper = []; window.__echo = []; window.__long = [];
  addEventListener("keydown", (e) => { if (e.key.length === 1) window.__keys.push(performance.now()); }, true);
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ type: "longtask", buffered: true });
  new MutationObserver((list) => {
    const t = performance.now();
    for (const m of list) {
      if (m.type === "attributes" && m.attributeName === "data-rendered-revision" && m.target.getAttribute("data-page") === "1")
        window.__paper.push([t, Number(m.target.getAttribute("data-rendered-revision"))]);
      if (m.type === "childList") for (const n of m.addedNodes) {
        const all = n.nodeType === 1 ? [n, ...n.querySelectorAll("[data-echo]")] : [];
        for (const e of all) if (e.getAttribute && e.getAttribute("data-echo")) window.__echo.push([t, Number(e.getAttribute("data-echo"))]);
      }
      if (m.type === "attributes" && m.attributeName === "data-echo") window.__echo.push([t, Number(m.target.getAttribute("data-echo"))]);
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-rendered-revision", "data-echo"] });
`;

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
  await page.waitForSelector(`[data-overlay="1"] [data-echo]`, { state: "detached", timeout: 10_000 });
}


const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
const rev = (page: Page) => page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));

it.runIf(run)("recovery off / on", async () => {
  const files = (process.env.RECOVERY_FILES ?? "tracemonkey.pdf,issue9262_reduced.pdf,issue12120_reduced.pdf,TAMReview.pdf").split(",");
  const rounds = Number(process.env.RECOVERY_ROUNDS ?? 1);
  const out: string[] = ["file\trecovery\tmode\tkey→paper median/max ms\tkey→visible median ms\tlong max/total ms"];
  for (let round = 0; round < rounds; round++) for (const file of files) for (const mode of ["wait", "burst", "pause"] as const) for (const recovery of ["off", "on"] as const) {
    const data = readFileSync(join(pdfDir, file));
    const t = await target(new Uint8Array(data), "end", 6);
    if (!t) continue;
    const s = await openApp(app, { width: 1100, height: 900, init: WATCH });
    const page = s.page;
    page.on("dialog", (d) => void d.accept());
    await upload(page, file, data);
    await waitRendered(page, 1);
    await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor({ timeout: 60_000 });
    const box = (await slot(page, 1).boundingBox())!;
    const [x0, , x1, y1] = t.bounds;
    const scale = box.width / (x1! - x0!);
    if (recovery === "on") {
      await page.getByRole("button", { name: "復旧用コピー", exact: true, pressed: false }).click();
      await page.locator(".recovery-mode [role=status]", { hasText: "編集すると、復旧用コピーを作ります" }).waitFor({ state: "attached" });
    }
    await page.mouse.click(box.x + (t.x - x0! + t.size * 0.2) * scale, box.y + (y1! - t.y - t.size * 0.3) * scale);
    await page.waitForSelector("[data-caret]", { state: "attached", timeout: 10_000 });
    await page.keyboard.press("End");
    await makeRoom(page, "Backspace", t.clear);
    await page.waitForTimeout(500);
    const base = await rev(page);
    await page.evaluate(() => { const w = window as any; w.__keys = []; w.__paper = []; w.__echo = []; w.__long = []; });
    for (let k = 0; k < 6; k++) {
      await page.keyboard.type(t.ch);
      if (mode !== "burst") await page.waitForSelector(`[data-overlay="1"] [data-echo="${base + k + 1}"], [data-page="1"][data-rendered-revision="${base + k + 1}"]`, { state: "attached", timeout: 60_000 });
      else await page.waitForTimeout(120);
      // 手を止める：描き直しが届き、（有効なら）復旧用コピーができるまで
      if (mode === "pause") {
        await page.waitForSelector(`[data-page="1"][data-rendered-revision="${base + k + 1}"]`, { timeout: 60_000 });
        if (recovery === "on") await page.locator(".recovery-mode [role=status]", { hasText: "復旧用コピーを更新しました" }).waitFor({ state: "attached", timeout: 30_000 });
        else await page.waitForTimeout(900);
      }
    }
    await page.waitForFunction((r) => Number(document.querySelector('[data-page="1"]')?.getAttribute("data-rendered-revision")) >= r, base + 6, { timeout: 60_000 });
    await page.waitForTimeout(300);
    const w = await page.evaluate(() => { const w = window as any; return { keys: w.__keys as number[], paper: w.__paper as [number, number][], echo: w.__echo as [number, number][], long: w.__long as number[] }; });
    const paper: number[] = [], visible: number[] = [];
    w.keys.slice(0, 6).forEach((tk, i) => {
      const r = base + i + 1;
      const p = w.paper.find(([tt, rr]) => tt >= tk && rr >= r);
      if (p) paper.push(p[0] - tk);
      const e = [...w.echo.filter(([tt, rr]) => tt >= tk && rr >= r), ...(p ? [p] : [])].sort((a, b) => a[0] - b[0])[0];
      if (e) visible.push(e[0] - tk);
    });
    const r = (v: number) => Math.round(v);
    out.push([file, recovery, mode, paper.length ? `${r(median(paper))}/${r(Math.max(...paper))}` : "-", visible.length ? r(median(visible)) : "-", `${r(Math.max(0, ...w.long))}/${r(w.long.reduce((a, b) => a + b, 0))}`].join("\t"));
    // 次の回に復旧用コピーを残さない（有効にしたまま閉じると、次に有効にできない）
    if (recovery === "on") await page.getByRole("button", { name: "復旧用コピー", exact: true, pressed: true }).click();
    await s.context.close();
  }
  process.stderr.write(out.join("\n") + "\n");
}, 3_600_000);
