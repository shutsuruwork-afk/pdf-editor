// 実際の Chromium のファイルを使い、後の Ctrl+S が先の書き込みを追い越さないか見る。
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "vitest";
import { signedPdf } from "../../../packages/core/test/helpers/signed";
import { makePdf, openApp, slot, startApp, waitRendered, type App } from "./helpers/app";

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

test("先の上書きの完了を待ち、あとで打った字を保存済みとしない", async () => {
  const s = await openApp(app, { width: 1280, height: 920, init: `
    let opened = 0, closes = 0, firstClose = false, release;
    const hold = new Promise(r => { release = r; });
    const ready = (async () => {
      const dir = await navigator.storage.getDirectory();
      const h = await dir.getFileHandle("working.pdf", { create: true });
      const make = h.createWritable.bind(h);
      const seed = await make();
      await seed.write(Uint8Array.from(atob(${JSON.stringify(paper.toString("base64"))}), c => c.charCodeAt(0)));
      await seed.close();
      h.createWritable = async (...args) => {
        const id = ++opened;
        const out = await make(...args);
        return {
          write: out.write.bind(out), abort: out.abort.bind(out),
          close: async () => {
            if (id === 1) { firstClose = true; await hold; }
            await out.close(); closes++;
          },
        };
      };
      return h;
    })();
    window.showOpenFilePicker = async () => [await ready];
    window.showSaveFilePicker = async () => { throw new Error("別の保存先を勝手に聞かない"); };
    window.saveOrder = {
      release, state: () => ({ opened, closes, firstClose }),
      bytes: async () => Array.from(new Uint8Array(await (await (await ready).getFile()).arrayBuffer())),
    };
  ` });
  const { page: p } = s;
  type Probe = { release: () => void; state: () => { opened: number; closes: number; firstClose: boolean }; bytes: () => Promise<number[]> };
  // Playwright のブラウザ側では、Node側の関数自体を参照しない。
  const state = () => p.evaluate(() => (window as unknown as { saveOrder: Probe }).saveOrder.state());
  const text = async () => {
    const bytes = await p.evaluate(() => (window as unknown as { saveOrder: Probe }).saveOrder.bytes());
    return execFileSync("pdftotext", ["-raw", "-", "-"], { input: Buffer.from(bytes), encoding: "utf8" }).trim();
  };
  const next = (from: number) => p.waitForFunction(from => {
    const revision = document.querySelector("main")?.dataset.revision;
    return Number(revision) > from && document.querySelector('[data-page="1"]')?.getAttribute("data-rendered-revision") === revision;
  }, from, { timeout: 15_000 });
  const save = p.getByRole("button", { name: "保存", exact: true });
  try {
    await p.getByRole("button", { name: "ファイルを選ぶ", exact: true }).click();
    await waitRendered(p, 1);
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 97 * b.width / 612, b.y + 84 * b.height / 792);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("End");
    await p.keyboard.insertText(" A1");
    await next(0);
    await save.click();
    await expect.poll(async () => (await state()).firstClose).toBe(true);
    expect(await text()).toBe("ORIGINAL BODY");
    const rev = Number(await p.locator("main").getAttribute("data-revision"));
    await p.locator(".edit-input").focus();
    await p.keyboard.press("End");
    await p.keyboard.insertText(" B2");
    await next(rev);
    await p.keyboard.press("Control+s");
    expect(await save.isDisabled()).toBe(true);
    expect(await state()).toEqual({ opened: 1, closes: 0, firstClose: true });
    await p.evaluate(() => (window as unknown as { saveOrder: Probe }).saveOrder.release());
    await p.getByText("保存した後に変更がありました。", { exact: false }).waitFor();
    expect(await text()).toBe("ORIGINAL BODY A1");
    expect(await p.locator(".unsaved").count()).toBe(1);
    await save.click();
    await p.getByText("「working.pdf」に保存しました。", { exact: true }).waitFor();
    expect(await text()).toBe("ORIGINAL BODY A1 B2");
    expect(await p.locator(".unsaved").count()).toBe(0);
    expect(await state()).toEqual({ opened: 2, closes: 2, firstClose: true });
    expect(s.problems).toEqual([]);
  } finally {
    await p.evaluate(() => (window as unknown as { saveOrder: Probe }).saveOrder.release()).catch(() => {});
    await s.context.close();
  }
}, 45_000);

test("署名を変更してよいと答えても、保存窓で同じ原本を選べば書かない", async () => {
  const source = Buffer.from(signedPdf({
    content: "BT /F1 17 Tf 70 700 Td (Signed paper) Tj ET",
    resources: "<< /Font << /F1 7 0 R >> >>",
    objects: ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
  }));
  const s = await openApp(app, { width: 1280, height: 920, init: `
    let distinct = false;
    const saved = (async () => {
      const dir = await navigator.storage.getDirectory();
      const f = await dir.getFileHandle("signed-source.pdf", { create: true });
      const seed = await f.createWritable();
      await seed.write(Uint8Array.from(atob(${JSON.stringify(source.toString("base64"))}), c => c.charCodeAt(0)));
      await seed.close();
      return { dir, f, copy: await dir.getFileHandle("edited-copy.pdf", { create: true }) };
    })();
    window.showOpenFilePicker = async () => [(await saved).f];
    window.showSaveFilePicker = async () => {
      const { dir, copy } = await saved;
      return distinct ? copy : dir.getFileHandle("signed-source.pdf");
    };
    window.proof = {
      chooseDistinct: () => { distinct = true; },
      bytes: async which => Array.from(new Uint8Array(await (await (await saved)[which].getFile()).arrayBuffer())),
    };
  ` });
  const { page: p } = s;
  type Proof = { chooseDistinct: () => void; bytes: (which: "f" | "copy") => Promise<number[]> };
  const read = async (which: "f" | "copy") => Buffer.from(await p.evaluate(
    which => (window as unknown as { proof: Proof }).proof.bytes(which),
    which,
  ));
  try {
    await p.getByRole("button", { name: "ファイルを選ぶ", exact: true }).click();
    await waitRendered(p, 1);
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 92 * b.width / 600, b.y + 91 * b.height / 800);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("End");
    await p.keyboard.insertText(" changed");
    await p.getByRole("button", { name: "確認して編集する", exact: true }).click();
    await p.waitForFunction(() => Number(document.querySelector("main")?.dataset.revision) > 0);
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await p.getByText("元のファイルは上書きせず", { exact: false }).waitFor();
    expect(await read("f")).toEqual(source);
    expect(await p.locator(".unsaved").count()).toBe(1);
    await p.evaluate(() => (window as unknown as { proof: Proof }).proof.chooseDistinct());
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await p.getByText("「edited-copy.pdf」に保存しました。", { exact: true }).waitFor();
    expect(await read("f")).toEqual(source);
    expect(execFileSync("pdftotext", ["-raw", "-", "-"], { input: await read("copy"), encoding: "utf8" }).trim())
      .toBe("Signed paper changed");
    expect(s.problems).toEqual([]);
  } finally {
    await s.context.close();
  }
}, 35_000);
