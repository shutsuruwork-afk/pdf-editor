// 描き直しの読み込みの途中で pdf.js の流れが壊れて読み直すときも、紙面と入力欄を消さず、そのあいだに打った字を失わない。
// 手元の子の claude/steady-paper-redraw（6ae9ba3）で見つかった欠け：読み直しを決める前に、片づけた読み込みの失敗が
// 届いて「ページを表示できませんでした」になり、入力欄が消えて、続けて打った字が入らなかった。
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Page } from "playwright";
import { DocumentEditor, PdfDocument, lineText, loadPredefined, predefinedResources } from "@pdf-editor/core";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

const paper = makePdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
  { dict: "", stream: "BT /F1 17 Tf 70 700 Td (ORIGINAL BODY) Tj ET" },
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
]);

// pdf.js の解析の流れ（pdf.worker）へ送るものを、__hold のあいだ止めておく。止めた流れに error を起こせるよう、作った
// Worker を覚える。画面の文書の流れ（編集）は止めない。
const init = `
  const Native = window.Worker;
  window.__pdfWorkers = [];
  window.__hold = false;
  window.__alerts = 0;
  window.Worker = function (url, options) {
    const w = new Native(url, options);
    if (String(url).includes("pdf.worker")) {
      window.__pdfWorkers.push(w);
      const send = w.postMessage.bind(w);
      const held = [];
      w.postMessage = (...args) => { if (window.__hold) held.push(args); else send(...args); };
      w.__release = () => { while (held.length) send(...held.shift()); };
    }
    return w;
  };
  window.Worker.prototype = Native.prototype;
  new MutationObserver(() => {
    if ([...document.querySelectorAll('[role="alert"]')].some((e) => e.textContent?.includes("ページを表示できませんでした"))) window.__alerts++;
  }).observe(document, { subtree: true, childList: true, characterData: true });
`;

const rev = async (p: Page) => Number(await p.locator("main").getAttribute("data-revision"));

async function linesOf(data: Uint8Array): Promise<string[]> {
  const doc = PdfDocument.load(new Uint8Array(data));
  await loadPredefined(predefinedResources(doc));
  return new DocumentEditor(doc).page(0).lines.map(lineText);
}

test("pdf.js が読み直しになっても、入力欄を保ち、そのあいだに打った字をすべて入れる", async () => {
  const s = await openApp(app, { width: 1280, height: 920, init: "delete window.showOpenFilePicker; delete window.showSaveFilePicker;" + init });
  const p = s.page;
  try {
    await upload(p, "work.pdf", paper);
    await waitRendered(p, 1);
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 97 * b.width / 612, b.y + 84 * b.height / 792);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("End");
    // 次の版の読み込みを pdf.js の流れの手前で止め、読み込みの途中にする
    await p.evaluate(() => { (window as unknown as { __hold: boolean }).__hold = true; });
    await p.keyboard.insertText("A");
    await p.waitForFunction(() => Number(document.querySelector("main")?.dataset.revision) >= 1);
    await p.waitForTimeout(1200);
    // 途中の読み込みがあるまま、pdf.js の流れが壊れる（読み直しになる）
    await p.evaluate(() => {
      const w = window as unknown as { __hold: boolean; __pdfWorkers: (Worker & { __release: () => void })[] };
      for (const worker of w.__pdfWorkers) worker.dispatchEvent(new Event("error"));
      w.__hold = false;
      for (const worker of w.__pdfWorkers) worker.__release();
    });
    await p.keyboard.insertText("B");
    await p.keyboard.insertText("C");
    await p.waitForFunction((from) => {
      const r = document.querySelector("main")?.dataset.revision;
      return Number(r) >= from + 2 && document.querySelector('[data-page="1"]')?.getAttribute("data-rendered-revision") === r;
    }, await rev(p) - 2, { timeout: 20_000 }).catch(() => {});
    expect(await p.evaluate(() => (window as unknown as { __alerts: number }).__alerts)).toBe(0);
    const [d] = await Promise.all([p.waitForEvent("download"), p.getByRole("button", { name: "保存", exact: true }).click()]);
    const saved = new Uint8Array(await (await import("node:fs/promises")).readFile((await d.path())!));
    expect(await linesOf(saved)).toEqual(["ORIGINAL BODYABC"]);
  } finally {
    await s.context.close();
  }
}, 120_000);
