import { chromium } from "playwright";
const file = process.argv[2];
const browser = await chromium.launch();
for (let r = 0; r < 2; r++) {
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
await page.goto("http://127.0.0.1:4174/pdf-editor/");
await page.waitForTimeout(1500);
await browser.startTracing(page, { categories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] });
await page.locator('input[type=file]').first().setInputFiles(file);
await page.waitForSelector("[data-page='1'][data-state='rendered']", { state: "attached", timeout: 20000 });
await page.waitForTimeout(2500);
const ev = JSON.parse((await browser.stopTracing()).toString()).traceEvents;
const main = ev.find((e) => e.name === "thread_name" && e.args?.name === "CrRendererMain" && ev.some((x) => x.pid === e.pid && x.name === "EventDispatch"));
const tasks = ev.filter((e) => e.pid === main.pid && e.tid === main.tid && e.name === "RunTask" && e.ph === "X").sort((a, b) => b.dur - a.dur).slice(0, 4);
for (const t of tasks) {
  const kids = ev.filter((e) => e.pid === t.pid && e.tid === t.tid && e.ph === "X" && e.ts >= t.ts && e.ts + (e.dur ?? 0) <= t.ts + t.dur && e !== t && (e.dur ?? 0) > 1500).map((e) => `${e.name}${e.args?.data?.functionName ? ":" + e.args.data.functionName : ""}${e.args?.data?.type ? ":" + e.args.data.type : ""}=${Math.round(e.dur / 1000)}`);
  console.log(`${(t.dur / 1000).toFixed(1)}ms [${kids.join(" ")}]`);
}
console.log("--");
await page.context().close();
}
await browser.close();
