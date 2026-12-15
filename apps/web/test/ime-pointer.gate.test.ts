// 日本語の変換中に別の場所を押しても、確定した字は変換を始めた場所に一度だけ入る。
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AuthorSession, PdfDocument } from "@pdf-editor/core";
import { proofFace } from "../../../packages/core/test/helpers/author";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

const a = "第一段落に書く", b = "第二段落はそのまま", c = "第三段落もそのまま";
const choice = "明日", preedit = "あした";
const width = 420, height = 595;
const orig = [
  { page: 1, x: 38, y: 76, width: 316 },
  { page: 1, x: 38, y: 182, width: 316 },
  { page: 2, x: 38, y: 76, width: 316 },
] as const;

function specimen() {
  const made = AuthorSession.create({
    language: "ja", paper: { width, height, margin: 30 },
    styles: { test: { font: "body", size: 20, leading: 1.35 } },
    blocks: [
      { kind: "paragraph", text: a, style: "test", at: orig[0] },
      { kind: "paragraph", text: b, style: "test", at: orig[1] },
      { kind: "break" },
      { kind: "paragraph", text: c, style: "test", at: orig[2] },
      { kind: "paragraph", text: "字形見本 " + choice + preedit, style: "test", at: { ...orig[2], y: 182 } },
    ],
  }, { fonts: { body: proofFace(a + b + c + "字形見本 " + choice + preedit) } });
  if (!made.ok) throw new Error(JSON.stringify(made.issue));
  const published = made.value.publish();
  if (!published.ok) throw new Error(JSON.stringify(published.issue));
  return Buffer.from(published.value);
}

const click = async (p: Page, i: 0 | 1 | 2) => {
  const at = orig[i];
  await slot(p, at.page).scrollIntoViewIfNeeded();
  const box = (await slot(p, at.page).boundingBox())!;
  await p.mouse.click(box.x + (at.x + 5) * box.width / width, box.y + (at.y + 14) * box.height / height);
};
const top = (p: Page) => p.locator(".edit-input").evaluate(x => parseFloat(x.style.top));
async function save(p: Page) {
  const event = p.waitForEvent("download");
  await p.getByRole("button", { name: "保存", exact: true }).click();
  const download = await event;
  const path = (await download.path())!;
  expect(PdfDocument.load(new Uint8Array(readFileSync(path))).getPages()).toHaveLength(2);
  return execFileSync("pdftotext", ["-raw", path, "-"], { encoding: "utf8" }).split("\f").map(x => x.trim());
}

it.each(["same", "shift", "cross", "cancel"] as const)(
  "preserves where composition started across %s pointer navigation",
  async (kind) => {
    const s = await openApp(app, { width: 1280, height: 900, init: "delete window.showSaveFilePicker" });
    const { page: p } = s;
    try {
      await upload(p, "ordinary-paper.pdf", specimen());
      await waitRendered(p, 1);
      await click(p, 0);
      await p.locator(".edit-input").waitFor();
      await p.keyboard.press("End");
      const sourceTop = await top(p);
      const ime = await s.context.newCDPSession(p);
      await ime.send("Input.imeSetComposition", { text: preedit, selectionStart: 3, selectionEnd: 3 });
      await p.locator(".edit-input.composing").waitFor();
      if (kind === "shift") await p.keyboard.down("Shift");
      await click(p, kind === "cross" ? 2 : 1);
      if (kind === "shift") await p.keyboard.up("Shift");
      expect(await p.locator('[data-overlay="1"] .edit-input.composing').count()).toBe(1);
      expect(await top(p)).toBe(sourceTop);
      if (kind === "cancel") await ime.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
      else await ime.send("Input.insertText", { text: choice });
      await p.locator('[data-overlay="' + (kind === "cross" ? 2 : 1) + '"] .edit-input:not(.composing)').waitFor();
      if (kind !== "cross") await expect.poll(() => top(p)).toBeGreaterThan(sourceTop + 40);
      const expected = a + (kind === "cancel" ? "" : choice) + "\n" + b;
      const next = c + "\n字形見本 " + choice + preedit;
      expect((await save(p)).slice(0, 2)).toEqual([expected, next]);
      if (kind === "same") {
        await p.getByRole("button", { name: "元に戻す", exact: true }).click();
        await p.waitForFunction(() => document.querySelector("main")?.dataset.revision === "2");
        expect((await save(p)).slice(0, 2)).toEqual([a + "\n" + b, next]);
        await p.getByRole("button", { name: "やり直す", exact: true }).click();
        await p.waitForFunction(() => document.querySelector("main")?.dataset.revision === "3");
        expect((await save(p)).slice(0, 2)).toEqual([expected, next]);
      }
      expect(s.problems).toEqual([]);
    } finally { await s.context.close(); }
  }, 40_000,
);
