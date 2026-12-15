// 本番と同じビルドを配信してから、node apps/web/test/pending-work-warning.browser.mts URL。
import assert from "node:assert/strict";
import { chromium } from "playwright";
// @ts-expect-error Node resolves this TypeScript helper directly in the standalone probe.
import { makePdf, slot, upload } from "./helpers/app.ts";

const target = process.argv[2] ?? "http://localhost:5173/";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const pdf = makePdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 595] /Contents 5 0 R /Resources << /Font << /F 4 0 R >> >> >>",
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  { dict: "", stream: "BT /F 21 Tf 30 520 Td (First document Content.) Tj 0 -52 Td (Second untouched line.) Tj ET" },
]);
const text = "PASTEABLE".repeat(6); // 予測の上限を超え、worker の答えを待つ。
type Probe = { held: number; release: () => void };
type ProbeWindow = Window & typeof globalThis & { pendingWorkProbe: Probe };

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  let confirmed = false;
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => { if (d.type() === "beforeunload") confirmed = true; void d.dismiss(); });
  await page.addInitScript(marker => {
    const host = window as ProbeWindow;
    host.pendingWorkProbe = { held: 0, release: () => {} };
    const Native = window.Worker;
    window.Worker = class extends Native {
      override postMessage(message: unknown, ...rest: unknown[]) {
        const m = message as { type?: string; method?: string; args?: unknown[] };
        const post = () => super.postMessage(message, ...(rest as [StructuredSerializeOptions]));
        if (m?.type === "call" && m.method === "insert" && m.args?.[0] === marker) {
          host.pendingWorkProbe.held++;
          host.pendingWorkProbe.release = post;
        } else post();
      }
    };
  }, text);
  await page.goto(target);
  await upload(page, "work.pdf", pdf);
  const paper = slot(page, 1);
  await page.locator("main[data-revision='0'] [data-page='1'][data-rendered-revision='0']").waitFor();
  assert.equal(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), true);
  const box = (await paper.boundingBox())!;
  await page.mouse.click(box.x + box.width * 45 / 420, box.y + box.height * 78 / 595);
  await paper.locator(".edit-input").waitFor();
  await page.keyboard.insertText(text);
  await page.waitForFunction(() => (window as ProbeWindow).pendingWorkProbe.held === 1);
  assert.equal(await page.locator("main[data-revision]").getAttribute("data-revision"), "0");
  // 合成イベントだけでなく、実際の再読み込みでブラウザーの確認を確かめる。
  await page.reload({ waitUntil: "domcontentloaded", timeout: 5_000 }).catch(() => {});
  assert.equal(confirmed, true);
  assert.equal(await page.locator(".file-name").first().textContent(), "work.pdf");
  await page.evaluate(() => (window as ProbeWindow).pendingWorkProbe.release());
  await page.locator("main[data-revision='1'] [data-page='1'][data-rendered-revision='1']").waitFor();
  assert.deepEqual(errors, []);
  console.log("A real reload while a paste awaits acknowledgment was canceled; the paste then finished on the original paper.");
} finally {
  await browser.close();
}
