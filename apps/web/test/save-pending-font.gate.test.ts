// 字形が届く前の早い書き直しは表示には使えても、保存先へ渡さない。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AuthorSession } from "@pdf-editor/core";
import { fontsDir } from "../../../packages/core/test/helpers/corpus";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

it("does not open the destination or save an earlier edition while a typed replacement is fetching glyphs", async () => {
  const width = 420, height = 595;
  const font = new Uint8Array(readFileSync(join(fontsDir, "notosansjp", "NotoSansJP[wght].ttf")));
  const made = AuthorSession.create({
    language: "ja", paper: { width, height, margin: 30 },
    styles: { test: { font: "body", size: 20, leading: 1.35 } },
    blocks: [
      { kind: "paragraph", text: "第一段落に書く", style: "test", at: { page: 1, x: 38, y: 76, width: 316 } },
      { kind: "paragraph", text: "第二段落はそのまま", style: "test", at: { page: 1, x: 38, y: 182, width: 316 } },
      { kind: "break" },
      { kind: "paragraph", text: "第三段落もそのまま", style: "test", at: { page: 2, x: 38, y: 76, width: 316 } },
      { kind: "paragraph", text: "字形見本 明日あした", style: "test", at: { page: 2, x: 38, y: 182, width: 316 } },
    ],
  }, { fonts: { body: font } });
  if (!made.ok) throw new Error(JSON.stringify(made.issue));
  const printed = made.value.publish();
  if (!printed.ok) throw new Error(JSON.stringify(printed.issue));

  const s = await openApp(app, { width: 1280, height: 920, init: `
    delete window.queryLocalFonts;
    window.saveProbe = { picked: 0, written: [] };
    window.showSaveFilePicker = async () => {
      window.saveProbe.picked++;
      return {name:"confirmed.pdf",createWritable:async () => ({
        write:async bytes => {window.saveProbe.written.push(Array.from(bytes));},
        close:async()=>{},
      })};
    };
  ` });
  const { page: p } = s;
  let opened!: () => void, resume!: () => void, armed = false, holding = true;
  const arrived = new Promise<void>(r => { opened = r; });
  const hold = new Promise<void>(r => { resume = r; });
  const writes = async () => p.evaluate(() => (window as unknown as {
    saveProbe: { picked: number; written: number[][] };
  }).saveProbe);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await p.route("**/fonts/**", async route => {
      if (armed && holding && new URL(route.request().url()).pathname.endsWith(".ttf")) {
        opened();
        await hold;
      }
      await route.continue();
    });
    await upload(p, "ready-glyphs.pdf", Buffer.from(printed.value));
    await waitRendered(p, 1);
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 46 * b.width / width, b.y + 93 * b.height / height);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("Home");
    for (let i = 0; i < 3; i++) await p.keyboard.press("Shift+ArrowRight");
    armed = true;
    await p.keyboard.insertText("桜");
    await Promise.race([arrived, new Promise<void>((_, fail) => {
      timeout = setTimeout(() => fail(new Error("試料の字形を取り寄せなかった")), 10_000);
    })]);
    const held = p.getByText("入力の処理中だったため、まだ保存していません。", { exact: false });
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await held.waitFor({ timeout: 5000 });
    await p.getByRole("button", { name: "別名で保存", exact: true }).click();
    await held.waitFor({ timeout: 5000 });
    expect(await writes()).toEqual({ picked: 0, written: [] });
    expect(await p.locator("main").getAttribute("data-revision")).toBe("0");

    holding = false;
    resume();
    await p.waitForFunction(() => {
      const r = document.querySelector("main")?.dataset.revision;
      return Number(r) > 0 && document.querySelector('[data-page="1"]')?.getAttribute("data-rendered-revision") === r;
    }, null, { timeout: 20_000 });
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(async () => (await writes()).written.length).toBe(1);
    const result = await writes();
    expect(result.picked).toBe(1);
    const text = execFileSync("pdftotext", ["-raw", "-", "-"], { input: Buffer.from(result.written[0]!) });
    expect(text.toString()).toContain("桜落に書く");
    expect(text.toString()).not.toContain("第一段落に書く");
    expect(s.problems).toEqual([]);
  } finally {
    clearTimeout(timeout);
    holding = false; resume();
    await s.context.close();
  }
}, 45_000);
