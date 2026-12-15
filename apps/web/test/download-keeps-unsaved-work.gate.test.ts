// ブラウザにダウンロードを頼んだだけでは、編集を保存済みにしない。
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Page } from "playwright";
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
const browserDownload = "delete window.showOpenFilePicker; delete window.showSaveFilePicker;";
const requested = "のダウンロードを要求しました。保存完了は確認できていません。";

const guard = (p: Page) => p.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
const rev = async (p: Page) => Number(await p.locator("main").getAttribute("data-revision"));
const ready = (p: Page, from: number) => p.waitForFunction(from => {
  const r = document.querySelector("main")?.dataset.revision;
  return Number(r) > from && document.querySelector('[data-page="1"]')?.getAttribute("data-rendered-revision") === r;
}, from, { timeout: 15_000 });

async function edit(p: Page) {
  await upload(p, "work.pdf", paper);
  await waitRendered(p, 1);
  const b = (await slot(p, 1).boundingBox())!;
  await p.mouse.click(b.x + 97 * b.width / 612, b.y + 84 * b.height / 792);
  await p.locator(".edit-input").waitFor();
  await p.keyboard.press("End");
  await p.keyboard.insertText(" NEW");
  await ready(p, 0);
}

test("Chromiumの実ダウンロード拒否の後も、再読み込みと別の紙への切替で未保存の編集を守る", async () => {
  const s = await openApp(app, { width: 1280, height: 920, init: browserDownload });
  const { page: p, context } = s;
  const tab = await context.newCDPSession(p), control = await app.browser.newBrowserCDPSession();
  const { targetInfo } = await tab.send("Target.getTargetInfo");
  let discarded = false;
  const dialogs: string[] = [];
  p.on("dialog", async d => {
    dialogs.push(d.type());
    if (discarded) await d.accept();
    else await d.dismiss();
  });
  const cancelled: number[] = [];
  control.on("Browser.downloadProgress", event => {
    if (event.state === "canceled") cancelled.push(event.receivedBytes);
  });
  try {
    expect(targetInfo.browserContextId).toBeTruthy();
    await tab.send("Page.enable");
    await control.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId: targetInfo.browserContextId, eventsEnabled: true });
    await edit(p);
    const version = await rev(p);
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await p.getByText(requested, { exact: false }).waitFor();
    await expect.poll(() => cancelled).toEqual([0]);
    expect(await guard(p)).toBe(true);
    await tab.send("Page.reload", { ignoreCache: true });
    await expect.poll(() => dialogs).toEqual(["beforeunload"]);
    expect(await rev(p)).toBe(version);
    await upload(p, "other.pdf", paper);
    await expect.poll(() => dialogs).toEqual(["beforeunload", "confirm"]);
    expect(await p.getByText("work.pdf", { exact: true }).count()).toBe(1);
    expect(await rev(p)).toBe(version);
    discarded = true;
    await upload(p, "third.pdf", paper);
    await p.getByText("third.pdf", { exact: true }).waitFor();
    await expect.poll(() => dialogs).toEqual(["beforeunload", "confirm", "confirm"]);
    expect(await rev(p)).toBe(0);
    expect(await guard(p)).toBe(false);
    await upload(p, "fourth.pdf", paper);
    await p.getByText("fourth.pdf", { exact: true }).waitFor();
    expect(dialogs).toHaveLength(3);
    expect(s.problems).toEqual([]);
  } finally {
    await control.detach();
    await context.close();
  }
}, 40_000);

test("実ダウンロード成功と権限拒否は保存済みにしない。取り消しと再適用後、実ファイルが閉じて初めて解除する", async () => {
  const s = await openApp(app, { width: 1280, height: 920, init: browserDownload });
  const { page: p, context } = s;
  const tab = await context.newCDPSession(p);
  const dialogs: string[] = [];
  p.on("dialog", async d => { dialogs.push(d.type()); await d.dismiss(); });
  try {
    await edit(p);
    const version = await rev(p);
    const downloaded = p.waitForEvent("download");
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await p.getByText(requested, { exact: false }).waitFor();
    const result = await downloaded, pdf = (await result.path())!;
    expect(execFileSync("pdftotext", ["-raw", pdf, "-"], { encoding: "utf8" }).trim()).toBe("ORIGINAL BODY NEW");
    execFileSync("qpdf", ["--check", pdf]);
    expect(await guard(p)).toBe(true);
    await tab.send("Page.reload", { ignoreCache: true });
    await expect.poll(() => dialogs).toEqual(["beforeunload"]);
    expect(await rev(p)).toBe(version);
    await p.getByRole("button", { name: "元に戻す", exact: true }).click();
    await ready(p, version);
    const undone = await rev(p);
    await p.getByRole("button", { name: "やり直す", exact: true }).click();
    await ready(p, undone);
    await p.evaluate(async () => {
      const handle = await (await navigator.storage.getDirectory()).getFileHandle("confirmed.pdf", { create: true });
      const create = handle.createWritable.bind(handle);
      const probe = {
        deny: true,
        bytes: async () => Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer())),
      };
      handle.createWritable = options => probe.deny
        ? Promise.reject(new DOMException("書込みを許可しませんでした。", "NotAllowedError"))
        : create(options);
      (window as unknown as { probe: unknown; showSaveFilePicker: () => Promise<FileSystemFileHandle> }).probe = probe;
      (window as unknown as { showSaveFilePicker: () => Promise<FileSystemFileHandle> }).showSaveFilePicker = async () => handle;
    });
    type Probe = { deny: boolean; bytes: () => Promise<number[]> };
    const bytes = () => p.evaluate(() => (window as unknown as { probe: Probe }).probe.bytes());
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await p.getByText("書込みを許可しませんでした。", { exact: false }).waitFor();
    expect(await bytes()).toHaveLength(0);
    expect(await guard(p)).toBe(true);
    await p.evaluate(() => { (window as unknown as { probe: Probe }).probe.deny = false; });
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await p.getByText("「confirmed.pdf」に保存しました。", { exact: true }).waitFor();
    expect(execFileSync("pdftotext", ["-raw", "-", "-"], { encoding: "utf8", input: Buffer.from(await bytes()) }).trim()).toBe("ORIGINAL BODY NEW");
    await expect.poll(() => guard(p)).toBe(false);
    expect(s.problems).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);
