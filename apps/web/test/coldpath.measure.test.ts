// 初めての操作の速さ（事前の用意で縮められるもの）を測る：開く・ページが見える・初めて押す・初めて打つ・別のページで
// 初めて押して打つ・初めて元に戻す。時刻は画面の側で、入力のイベントの時刻から、その結果が DOM に出た次のこままで。
// 予算はまだ置かず、表を出すだけ（docs/plan.md の 16 ms・50 ms の目標と比べる）。数分かかるので、gate では走らせず、
// 測るときだけ COLD_MEASURE=1 で走らせる（コーパス scripts/corpus.sh が要る）。比べるときは、比べる相手（main の
// worktree など）と交互に回す（同時に回すと、CPU を奪い合って数字が壊れる）：
//   COLD_MEASURE=1 npx vitest run test/coldpath.measure.test.ts
// 環境変数：COLD_FILES（pdf.js のコーパスのファイル名、カンマ区切り）・COLD_PAUSES（開いてから手を動かすまでの ms）・
// COLD_NET（配信元までの通信を遅くする：往復の ms と、Mbps。例 "40,10"。GitHub Pages から読むときを模す）・COLD_LACK（3字打ったあとに続けて打つ、書体にない字。見えるまでを測る）・COLD_GAP（押してから打ち始めるまでの ms）・COLD_ROUNDS（回数。中央値を出す）・COLD_CHOOSE（画面が出てからファイルを選ぶまでの ms）・COLD_TRACE（計測の印を出す）・COLD_WRAP（1字目で打った語が次の行へ折り返す行を選ぶ）
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText, loadPredefined, type EditableLine } from "@pdf-editor/core";
import { pdfDir } from "../../../packages/core/test/helpers/corpus";
import type { Page } from "playwright";
import { openApp, slot, startApp, upload, type App } from "./helpers/app";

let app: App;
beforeAll(async () => {
  if (!process.env.COLD_MEASURE) return;
  app = await startApp();
}, 180_000);
afterAll(async () => {
  await app?.close();
});


/**
 * 条件 cond（画面で評価する式）が成り立ってから、次のこまが描かれた時刻（エポックからの ms）。条件は、こまごとに見る
 */
async function painted(page: Page, cond: string, timeout = 60_000): Promise<number> {
  const key = `__p${++waits}`;
  const h = await page.waitForFunction(
    `(() => {
      const w = window;
      if (w["${key}"] === undefined && (${cond})) { w["${key}"] = 0; requestAnimationFrame(() => (w["${key}"] = performance.timeOrigin + performance.now())); }
      return w["${key}"] || false;
    })()`,
    undefined,
    { polling: "raf", timeout },
  );
  return (await h.jsonValue()) as number;
}
let waits = 0;
/** selector が DOM に出て、次のこまが描かれた時刻 */
const until = (page: Page, selector: string, timeout = 60_000) => painted(page, `document.querySelector(${JSON.stringify(selector)})`, timeout);
/** 入力を送る直前の時刻（エポックからの ms。画面の側の時刻と同じ時計） */
let sentAt = 0;
const stamp = () => (sentAt = Date.now());
/** COLD_TRACE があれば、since（画面の時計）からの印を出す */
async function trace(page: Page, label: string, since: number) {
  if (!process.env.COLD_TRACE) return;
  const list: [string, number, number][] = await page.evaluate((t) => performance.getEntriesByType("measure").map((m) => [m.name, m.startTime + performance.timeOrigin - t, m.duration] as [string, number, number]).filter(([, s, d]) => s + d >= 0), since);
  process.stderr.write(`${label}: ${list.map(([n, s, d]) => `${n}@${Math.round(s)}+${Math.round(d)}`).join(" ")}\n`);
}
const revision = (page: Page) => page.evaluate(() => Number(document.querySelector("main")!.getAttribute("data-revision")));

/** 編集の前後の行 before・after で、行 li の終わりの語が次の行の頭へ移っただけか */
function onlyWrapped(before: readonly EditableLine[], after: readonly EditableLine[], li: number): boolean {
  const text = (l: EditableLine | undefined) => (l ? lineText(l).trim() : "");
  return after.length === before.length && after.every((l, j) => j === li || j === li + 1 || text(l) === text(before[j])) && text(after[li + 1]).endsWith(text(before[li + 1])) && text(after[li + 1]) !== text(before[li + 1]);
}

/** ページ index の、行の終わりに同じ字を打てる行（字の原点・大きさ・字） */
async function target(data: Uint8Array, index: number) {
  await loadPredefined("all");
  const doc = PdfDocument.load(data);
  if (index >= doc.getPages().length) return null;
  const editor = new DocumentEditor(doc);
  const page = editor.page(index);
  for (const [li, line] of page.lines.entries()) {
    if (line.locked || line.direction[0] !== 1 || line.direction[1] !== 0) continue;
    const cells = line.elements.filter((e) => e.kind === "cell");
    const last = cells[cells.length - 1];
    if (!last || last.kind !== "cell" || cells.length < 4) continue;
    const c = page.text.chars[last.chars[0]!]!;
    if ([...c.text].length !== 1 || c.text.trim() === "") continue;
    const tried = new DocumentEditor(PdfDocument.load(data));
    let pos = { line: li, index: line.elements.length };
    let ok = true;
    for (let k = 0; k < 3 && ok; k++) {
      const r = tried.page(index).edit(pos, pos, c.text);
      ok = r.changed && !!r.position;
      // COLD_WRAP：1字目で、打った語が次の行の頭へ移るだけの行（ほかの行は変わらない）
      if (WRAP && k === 0) ok &&= r.position?.line === li + 1 && onlyWrapped(page.lines, tried.page(index).lines, li);
      if (r.position) pos = r.position;
    }
    if (!ok) continue;
    return { x: c.matrix[4], y: c.matrix[5], size: Math.hypot(c.matrix[2], c.matrix[3]), bounds: page.bounds, ch: c.text };
  }
  return null;
}

async function clickLine(page: Page, n: number, t: NonNullable<Awaited<ReturnType<typeof target>>>) {
  const point = async () => {
    const box = (await slot(page, n).boundingBox())!;
    const [x0, , x1, y1] = t.bounds;
    const scale = box.width / (x1! - x0!);
    return [box.x + (t.x - x0! + t.size * 0.2) * scale, box.y + (y1! - t.y - t.size * 0.3) * scale] as const;
  };
  let [x, y] = await point();
  if (y < 60 || y > 840) {
    await page.mouse.move(550, 450);
    await page.mouse.wheel(0, y - 450);
    await page.waitForTimeout(400);
    [x, y] = await point();
  }
  stamp();
  await page.mouse.click(x, y);
}

/** 打って、目に見えるまで（打った字の予測・映し・描き直しのどれか）と、worker の答え（版が進む）まで（ms） */
async function key(page: Page, n: number, ch: string): Promise<[number, number]> {
  const before = await revision(page);
  const predicted = await page.evaluate((n) => Number(document.querySelector(`[data-overlay="${n}"] [data-predicted]`)?.getAttribute("data-predicted") ?? 0), n);
  stamp();
  await page.keyboard.type(ch);
  const shown = await painted(page, `(() => {
    const p = document.querySelector('[data-overlay="${n}"] [data-predicted]');
    return (p && Number(p.getAttribute("data-predicted")) > ${predicted}) || !!document.querySelector('[data-overlay="${n}"] [data-echo="${before + 1}"], [data-page="${n}"][data-rendered-revision="${before + 1}"]');
  })()`);
  const answered = await until(page, `main[data-revision="${before + 1}"]`);
  const t = sentAt;
  await trace(page, `key p${n} shown ${Math.round(shown - t)} answered ${Math.round(answered - t)}`, t);
  return [shown - t, answered - t];
}

const FILES = (process.env.COLD_FILES ?? "tracemonkey.pdf,TAMReview.pdf,issue9262_reduced.pdf,issue12120_reduced.pdf").split(",");
/** 開いてから手を動かすまでの間（ms）：すぐ動かす人と、少し読んでから動かす人 */
const PAUSES = (process.env.COLD_PAUSES ?? "0,1500").split(",").map(Number);
const ROUNDS = Number(process.env.COLD_ROUNDS ?? 3);
/** 押してから打ち始めるまで（ms）：速く打つ人でも 0.2 秒ほどはかかる */
const GAP = Number(process.env.COLD_GAP ?? 200);
/** 配信元までの通信の遅さ（往復 ms・Mbps）。なければ遅くしない */
const NET = process.env.COLD_NET ? process.env.COLD_NET.split(",").map(Number) : null;
/** 続けて打つ、書体にない字（似た書体で補う） */
const LACK = [...(process.env.COLD_LACK ?? "")];
const WRAP = !!process.env.COLD_WRAP;

describe.runIf(!!process.env.COLD_MEASURE)("cold path", () => {
  it("measures first-time operations", async () => {
    const head = ["file", "pause", "p1 visible", "p2 visible", "ready", "click→caret", "key1", "key2", "key3", "key1 answer", "key3 answer", "p2 click→caret", "p2 key1", "p2 key1 answer", "undo", ...LACK.map((ch, i) => `lack${i + 1} ${ch}`)];
    const rows: string[][] = [];
    for (const file of FILES) {
      const data = readFileSync(join(pdfDir, file));
      const t1 = await target(new Uint8Array(data), 0);
      const t2 = await target(new Uint8Array(data), 1);
      for (const pause of PAUSES) {
        const runs: number[][] = [];
        for (let round = 0; round < ROUNDS; round++) {
          const s = await openApp(app, { width: 1100, height: 900, init: `addEventListener("change", () => { window.__changed = performance.timeOrigin + performance.now(); }, true);` });
          const page = s.page;
          if (NET) {
            const cdp = await s.context.newCDPSession(page);
            await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: NET[0]!, downloadThroughput: (NET[1]! * 1e6) / 8, uploadThroughput: (NET[1]! * 1e6) / 8 });
          }
          // ファイルを選ぶあいだ（人は、画面が出てからファイルを選ぶまでに少なくとも1秒はかかる）
          await page.waitForTimeout(Number(process.env.COLD_CHOOSE ?? 1000));
          const p1 = until(page, `[data-page="1"][data-state="rendered"]`);
          const p2 = until(page, `[data-page="2"][data-state="rendered"]`, 15_000).catch(() => NaN);
          const start = stamp();
          await upload(page, file, data);
          const ready = painted(page, `document.body.innerText.includes("文字をクリックすると、その行を書き換えられます")`);
          const lack: number[] = [];
          const r: number[] = [(await p1) - start];
          r.push((await page.locator("[data-page]").count()) > 1 ? (await p2) - start : NaN);
          r.push((await ready) - start);
          await trace(page, `open ${file} (file delivered at ${Math.round((await page.evaluate(() => (window as unknown as { __changed: number }).__changed)) - start)})`, start);
          if (pause) await page.waitForTimeout(pause);
          if (t1) {
            await clickLine(page, 1, t1);
            const pressed = sentAt;
            r.push((await until(page, "[data-caret]")) - pressed);
            await trace(page, `click p1 ${Math.round(r[r.length - 1]!)}`, pressed);
            await page.keyboard.press("End");
            await page.waitForTimeout(GAP);
            const keys: [number, number][] = [];
            for (let k = 0; k < 3; k++) keys.push(await key(page, 1, t1.ch));
            r.push(...keys.map((k) => k[0]), keys[0]![1], keys[2]![1]);
            // 書体にない字：似た書体で補うまで（見えるのは、補った字の映しか、描き直し）。字ごとに、落ち着くまで待つ
            for (const ch of LACK) {
              const r0 = await revision(page);
              stamp();
              await page.keyboard.type(ch);
              const t = sentAt;
              const shown = await painted(page, `!!document.querySelector('[data-overlay="1"] [data-predicted]') || (Number(document.querySelector("main").getAttribute("data-revision")) > ${r0} && (!!document.querySelector('[data-overlay="1"] [data-echo]:not([data-echo="${r0}"])') || Number(document.querySelector('[data-page="1"]').getAttribute("data-rendered-revision")) > ${r0}))`);
              lack.push(shown - t);
              await trace(page, `lack ${ch} shown ${Math.round(shown - t)}`, t);
              await page.waitForFunction(`document.querySelector('[data-page="1"]').getAttribute("data-rendered-revision") === document.querySelector("main").getAttribute("data-revision")`, undefined, { polling: 100, timeout: 30_000 });
            }
          } else r.push(NaN, NaN, NaN, NaN, NaN, NaN);
          if (t2) {
            await clickLine(page, 2, t2);
            const pressed = sentAt;
            const caret = await until(page, '[data-overlay="2"] [data-caret]', 5000).catch(() => NaN);
            r.push(caret - pressed);
            await trace(page, `click p2 ${Math.round(r[r.length - 1]!)}`, pressed);
            await page.keyboard.press("End");
            await page.waitForTimeout(GAP);
            r.push(...(Number.isNaN(caret) ? [NaN, NaN] : await key(page, 2, t2.ch)));
          } else r.push(NaN, NaN, NaN);
          if (t1 || t2) {
            const before = await revision(page);
            stamp();
            await page.keyboard.press("Control+z");
            r.push((await until(page, `main[data-revision="${before + 1}"]`)) - sentAt);
          } else r.push(NaN);
          r.push(...LACK.map((_, i) => lack[i] ?? NaN));
          runs.push(r);
          await s.context.close();
        }
        const med = runs[0]!.map((_, i) => {
          const v = runs.map((r) => r[i]!).filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
          return v.length ? String(Math.round(v[Math.floor(v.length / 2)]!)) : "-";
        });
        rows.push([file, String(pause), ...med]);
      }
    }
    const report = `### 初めての操作（ms、${ROUNDS}回の中央値）\n\n| ${head.join(" | ")} |\n|${" --- |".repeat(head.length)}\n${rows.map((r) => `| ${r.join(" | ")} |`).join("\n")}\n`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
    else process.stderr.write(report);
  }, 3_600_000);
});
