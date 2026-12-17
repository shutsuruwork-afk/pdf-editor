// クラッシュしたときの復旧（docs/recovery.md）：有効にした文書で打った字が、画面が落ちたあとも、同じ元のPDFを選べば
// 別のPDFとして取り出せる。違うPDFを選んでも取り出せない。取り出しても元のファイルは変えず、コピーは破棄できる。
import { afterAll, beforeAll, expect, test } from "vitest";
import { readFile } from "node:fs/promises";
import type { Page } from "playwright";
import { DocumentEditor, PdfDocument, lineText, loadPredefined, predefinedResources } from "@pdf-editor/core";
import { makePdf, openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

const pdf = (body: string) => makePdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
  { dict: "", stream: `BT /F1 17 Tf 70 700 Td (${body}) Tj ET` },
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
]);
const original = pdf("ORIGINAL BODY");

async function linesOf(data: Uint8Array): Promise<string[]> {
  const doc = PdfDocument.load(new Uint8Array(data));
  await loadPredefined(predefinedResources(doc));
  return new DocumentEditor(doc).page(0).lines.map(lineText);
}

/** 最初の画面の「クラッシュした作業の復旧」で、元のPDFを選んで取り出す。取り出せたらそのバイト列、なければ知らせの文 */
async function recover(p: Page, source: Buffer): Promise<Uint8Array | string> {
  await p.getByText("クラッシュした作業の復旧").click();
  await p.getByLabel("復旧する元のPDF").setInputFiles({ name: "work.pdf", mimeType: "application/pdf", buffer: source });
  const download = p.waitForEvent("download", { timeout: 15_000 }).then((d) => d.path()).then((f) => readFile(f!));
  const notice = p.locator(".recovery-door [role=status]").waitFor({ timeout: 15_000 }).then(() => p.locator(".recovery-door [role=status]").innerText());
  await p.getByRole("button", { name: "照合して復旧PDFをダウンロード" }).click();
  const first = await Promise.race([download.then((b) => new Uint8Array(b)), notice.then(async (text) => (text.includes("ダウンロード") ? new Uint8Array(await download) : text))]);
  return first;
}

test("有効にして打った字は、画面が落ちても同じ元のPDFで別のPDFとして取り出せる。違うPDFでは取り出せない", async () => {
  const s = await openApp(app, { width: 1280, height: 920, init: "delete window.showOpenFilePicker; delete window.showSaveFilePicker;" });
  const p = s.page;
  try {
    p.on("dialog", (d) => void d.accept());
    await upload(p, "work.pdf", original);
    await waitRendered(p, 1);
    await p.getByRole("button", { name: "復旧用コピー", exact: true, pressed: false }).click();
    await p.locator(".recovery-mode [role=status]", { hasText: "編集すると、復旧用コピーを作ります" }).waitFor({ state: "attached" });
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 97 * b.width / 612, b.y + 84 * b.height / 792);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("End");
    await p.keyboard.insertText("X");
    await p.keyboard.insertText("Y");
    await p.locator(".recovery-mode [role=status]", { hasText: "復旧用コピーを更新しました" }).waitFor({ state: "attached", timeout: 15_000 });
    // 画面（タブの描画の流れ）を落とす。保存も閉じる確かめもしない
    const cdp = await s.context.newCDPSession(p);
    // Page.crash は答えを返さない（タブが落ちる）：待ちすぎない
    await Promise.race([cdp.send("Page.crash").catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
    await p.close().catch(() => {});

    const q = await s.context.newPage();
    q.on("dialog", (d) => void d.accept());
    await q.goto(app.url);
    // 同じ名前でも中身の違うPDFでは取り出せない
    expect(await recover(q, pdf("ORIGINAL BODZ"))).toMatch(/確認できません|ありません/);
    await q.reload();
    const back = await recover(q, original);
    expect(typeof back).not.toBe("string");
    expect(await linesOf(back as Uint8Array)).toEqual(["ORIGINAL BODYXY"]);
    // 破棄すると、もう取り出せない
    await q.reload();
    await q.getByText("クラッシュした作業の復旧").click();
    await q.getByRole("button", { name: "復旧用コピーを破棄" }).click();
    await q.getByText("復旧用コピーを破棄しました。").waitFor();
    await q.reload();
    expect(await recover(q, original)).toContain("復旧できるコピーがありません");
  } finally {
    await s.context.close();
  }
}, 120_000);

test("有効にしたまま文書を閉じると、復旧用コピーは残らない", async () => {
  const s = await openApp(app, { width: 1280, height: 920, init: "delete window.showOpenFilePicker; delete window.showSaveFilePicker;" });
  const p = s.page;
  try {
    p.on("dialog", (d) => void d.accept());
    await upload(p, "work.pdf", original);
    await waitRendered(p, 1);
    await p.getByRole("button", { name: "復旧用コピー", exact: true, pressed: false }).click();
    await p.locator(".recovery-mode [role=status]", { hasText: "編集すると、復旧用コピーを作ります" }).waitFor({ state: "attached" });
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 97 * b.width / 612, b.y + 84 * b.height / 792);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("End");
    await p.keyboard.insertText("X");
    await p.locator(".recovery-mode [role=status]", { hasText: "復旧用コピーを更新しました" }).waitFor({ state: "attached", timeout: 15_000 });
    // 変更を捨てて別のファイルを開く（確かめには「はい」）
    await upload(p, "other.pdf", pdf("OTHER"));
    await waitRendered(p, 1);
    await p.goto(app.url);
    expect(await recover(p, original)).toContain("復旧できるコピーがありません");
  } finally {
    await s.context.close();
  }
}, 120_000);
