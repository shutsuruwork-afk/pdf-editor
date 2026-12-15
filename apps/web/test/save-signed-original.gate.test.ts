// 「原本のコピー」は署名範囲も含めてそのまま。本文を編集した紙の新しい書き出しとは混ぜない。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test } from "vitest";
import { checkSignatures, PdfDocument } from "@pdf-editor/core";
import { signedPdf } from "../../../packages/core/test/helpers/signed";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

const signed = (locked: boolean) => Buffer.from(signedPdf({
  content: "BT /F1 17 Tf 70 700 Td (Signed paper) Tj ET",
  resources: "<< /Font << /F1 7 0 R >> >>",
  objects: ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
  ...(locked ? { catalog: "/Perms << /DocMDP 5 0 R >>", sigExtra: "/Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /P 1 >> >>]" } : {}),
}));

const action = "原本のコピーをダウンロード";

test("編集できない認証つき原本を、上書きも書き直しもせず控えとして受け取る", async () => {
  const original = signed(true);
  const s = await openApp(app, { init: `
    window.pickerAttempts = 0;
    window.showSaveFilePicker = () => { window.pickerAttempts++; throw new Error("原本を書き込まない"); };
  ` });
  try {
    const { page: p } = s;
    await upload(p, "certified.pdf", original);
    await waitRendered(p, 1);
    await p.getByText("署名した人が変更を禁じているため、表示のみです", { exact: true }).first().waitFor();
    const copy = p.waitForEvent("download");
    await p.getByRole("button", { name: action, exact: true }).click();
    const result = await copy;
    const path = (await result.path())!;
    const data = readFileSync(path);
    expect(data).toEqual(original);
    expect(result.suggestedFilename()).toBe("certified_原本コピー.pdf");
    expect(checkSignatures(PdfDocument.load(new Uint8Array(data))).map(x => x.state)).toEqual(["intact"]);
    execFileSync("qpdf", ["--check", path]);
    expect(await p.evaluate(() => (window as unknown as { pickerAttempts: number }).pickerAttempts)).toBe(0);
    expect(await p.locator("main").getAttribute("data-revision")).toBe("0");
    expect(s.problems).toEqual([]);
  } finally {
    await s.context.close();
  }
}, 35_000);

test("原本をコピーする要求が遅れた間に編集を確定したら、旧版も書き直しも勝手に渡さない", async () => {
  const original = signed(false);
  const s = await openApp(app, { width: 1280, height: 920, init: `
    delete window.showSaveFilePicker;
    const Native = Worker;
    window.Worker = class extends Native {
      postMessage(message, ...rest) {
        if (message?.type === "render" && message.forSave && message.copySignedOriginal) {
          window.releaseOriginalCopy = () => super.postMessage(message, ...rest);
          return;
        }
        return super.postMessage(message, ...rest);
      }
    };
  ` });
  try {
    const { page: p } = s;
    let downloads = 0;
    p.on("download", () => { downloads++; });
    await upload(p, "certified.pdf", original);
    await waitRendered(p, 1);
    await p.getByRole("button", { name: action, exact: true }).click();
    await p.waitForFunction(() => !!(window as unknown as { releaseOriginalCopy?: () => void }).releaseOriginalCopy);
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 92 * b.width / 600, b.y + 91 * b.height / 800);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("End");
    await p.keyboard.insertText(" changed");
    await p.getByRole("button", { name: "確認して編集する", exact: true }).click();
    await p.waitForFunction(() => Number(document.querySelector("main")?.dataset.revision) > 0);
    await p.evaluate(() => (window as unknown as { releaseOriginalCopy: () => void }).releaseOriginalCopy());
    await p.getByText("原本をコピーできる状態が変わりました。", { exact: false }).waitFor();
    expect(downloads).toBe(0);
    expect(await p.getByRole("button", { name: action, exact: true }).count()).toBe(0);
    expect(await p.locator(".unsaved").count()).toBe(1);
    const download = p.waitForEvent("download");
    await p.getByRole("button", { name: "保存", exact: true }).click();
    const result = await download, path = (await result.path())!;
    expect(result.suggestedFilename()).toBe("certified_通常PDF.pdf");
    const data = readFileSync(path);
    expect(data).not.toEqual(original);
    expect(execFileSync("pdftotext", ["-raw", path, "-"], { encoding: "utf8" }).trim()).toBe("Signed paper changed");
    expect(checkSignatures(PdfDocument.load(new Uint8Array(data))).map(x => x.state)).toEqual(["broken"]);
    execFileSync("qpdf", ["--check", path]);
    expect(s.problems).toEqual([]);
  } finally {
    await s.context.close();
  }
}, 35_000);
