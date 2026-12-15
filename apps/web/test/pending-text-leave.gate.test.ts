// 最初の文字に足りない字形を取り寄せている間も、本物の画面の「別の PDF」と再読み込みで捨てない。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { AuthorSession } from "@pdf-editor/core";
import { fontsDir } from "../../../packages/core/test/helpers/corpus";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

test("別紙選択とブラウザの再読み込みを断った後で、最初に入力した日本語を印刷できる", async () => {
  const width = 420, height = 595;
  const font = new Uint8Array(readFileSync(join(fontsDir, "notosansjp", "NotoSansJP[wght].ttf")));
  const made = AuthorSession.create({
    language: "ja", paper: { width, height, margin: 30 },
    styles: { test: { font: "body", size: 20, leading: 1.35 } },
    blocks: [
      { kind: "paragraph", text: "第一段落に書く", style: "test", at: { page: 1, x: 38, y: 76, width: 316 } },
      { kind: "paragraph", text: "この行はそのまま", style: "test", at: { page: 1, x: 38, y: 182, width: 316 } },
    ],
  }, { fonts: { body: font } });
  if (!made.ok) throw new Error(JSON.stringify(made.issue));
  const printed = made.value.publish();
  if (!printed.ok) throw new Error(JSON.stringify(printed.issue));
  const plain = Buffer.from(printed.value);
  const s = await openApp(app, { width: 1280, height: 920, init: `
    delete window.queryLocalFonts;
    delete window.showOpenFilePicker;
    delete window.showSaveFilePicker;
  ` });
  const { page: p, context } = s;
  let opened!: () => void, resume!: () => void, armed = false;
  const arrived = new Promise<void>(r => { opened = r; });
  const hold = new Promise<void>(r => { resume = r; });
  let limit: ReturnType<typeof setTimeout> | undefined;
  const actual: string[] = [];
  p.on("dialog", async d => { actual.push(d.type()); await d.dismiss(); });
  try {
    await p.route("**/fonts/**", async route => {
      if (armed && new URL(route.request().url()).pathname.endsWith(".ttf")) {
        opened();
        await hold;
      }
      await route.continue();
    });
    await upload(p, "working-paper.pdf", plain);
    await waitRendered(p, 1);
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 46 * b.width / width, b.y + 93 * b.height / height);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("Home");
    for (let i = 0; i < 3; i++) await p.keyboard.press("Shift+ArrowRight");
    armed = true;
    await p.keyboard.insertText("桜");
    await Promise.race([arrived, new Promise<void>((_, reject) => {
      limit = setTimeout(() => reject(new Error("試料の字形を取り寄せなかった")), 10_000);
    })]);
    expect(await p.locator("main").getAttribute("data-revision")).toBe("0");
    const picking = p.waitForEvent("filechooser");
    await p.getByRole("button", { name: "別の PDF", exact: true }).click();
    await (await picking).setFiles({ name: "other-paper.pdf", mimeType: "application/pdf", buffer: plain });
    await expect.poll(() => actual.length).toBe(1);
    expect(actual[0]).toBe("confirm");
    const cdp = await context.newCDPSession(p);
    await cdp.send("Page.enable");
    await cdp.send("Page.reload", { ignoreCache: true });
    await expect.poll(() => actual.length).toBe(2);
    expect(actual[1]).toBe("beforeunload");
    expect(await p.getByText("working-paper.pdf", { exact: true }).count()).toBe(1);
    expect(await p.getByText("other-paper.pdf", { exact: true }).count()).toBe(0);
    armed = false;
    resume();
    await p.waitForFunction(() => {
      const r = document.querySelector("main")?.dataset.revision;
      return Number(r) > 0 && document.querySelector('[data-page="1"]')?.getAttribute("data-rendered-revision") === r;
    }, null, { timeout: 20_000 });
    const saving = p.waitForEvent("download");
    await p.getByRole("button", { name: "保存", exact: true }).click();
    const saved = (await (await saving).path())!;
    expect(execFileSync("pdftotext", ["-raw", saved, "-"], { encoding: "utf8" })).toContain("桜落に書く");
    execFileSync("qpdf", ["--check", saved]);
    expect(s.problems).toEqual([]);
    await expect.poll(() => p.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true })))).toBe(true);
  } finally {
    clearTimeout(limit);
    armed = false;
    resume();
    await context.close();
  }
}, 45_000);
