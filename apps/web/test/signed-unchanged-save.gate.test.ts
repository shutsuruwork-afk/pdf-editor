// 署名の生きている文書を直していなければ、保存で書き直さない（署名を壊さない）。知らせるだけで、ボタンは替えない。
// 別名で保存を選べば、原本の全バイトをそのまま書く。直して取り消しで戻した場合も同じ。
// 本番と同じビルドを本物のブラウザで動かす。gate だけで走る。Chromium（Playwright）が必要。
import { afterAll, beforeAll, expect, test } from "vitest";
import { signedPdf } from "../../../packages/core/test/helpers/signed";
import { openApp, slot, startApp, waitRendered, type App } from "./helpers/app";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

test("does not rewrite an unchanged signed document; Save As writes the original bytes", async () => {
  const source = Buffer.from(signedPdf({
    content: "BT /F1 17 Tf 70 700 Td (Signed paper) Tj ET",
    resources: "<< /Font << /F1 7 0 R >> >>",
    objects: ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"],
  }));
  const s = await openApp(app, { width: 1280, height: 920, init: `
    const saved = (async () => {
      const dir = await navigator.storage.getDirectory();
      const f = await dir.getFileHandle("signed-source.pdf", { create: true });
      const seed = await f.createWritable();
      await seed.write(Uint8Array.from(atob(${JSON.stringify(source.toString("base64"))}), c => c.charCodeAt(0)));
      await seed.close();
      return { dir, f, copy: await dir.getFileHandle("copy.pdf", { create: true }) };
    })();
    window.showOpenFilePicker = async () => [(await saved).f];
    window.showSaveFilePicker = async () => (await saved).copy;
    window.proof = { bytes: async which => Array.from(new Uint8Array(await (await (await saved)[which].getFile()).arrayBuffer())) };
  ` });
  const { page: p } = s;
  type Proof = { bytes: (which: "f" | "copy") => Promise<number[]> };
  const read = async (which: "f" | "copy") => Buffer.from(await p.evaluate(
    which => (window as unknown as { proof: Proof }).proof.bytes(which), which));
  const unchanged = "直していないので、原本はそのままです";
  try {
    await p.getByRole("button", { name: "ファイルを選ぶ", exact: true }).click();
    await waitRendered(p, 1);
    // 直していない：保存しても書かずに知らせる
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await p.getByText(unchanged, { exact: false }).waitFor();
    expect(await read("f")).toEqual(source);
    expect(await read("copy")).toEqual(Buffer.alloc(0));

    // 直して取り消しで戻した：中身は開いたときのまま。やはり書かない
    const b = (await slot(p, 1).boundingBox())!;
    await p.mouse.click(b.x + 92 * b.width / 600, b.y + 91 * b.height / 800);
    await p.locator(".edit-input").waitFor();
    await p.keyboard.press("End");
    await p.keyboard.insertText("!");
    await p.getByRole("button", { name: "確認して編集する", exact: true }).click();
    await p.waitForFunction(() => Number(document.querySelector("main")?.dataset.revision) > 0);
    await p.keyboard.press("Control+z");
    await expect.poll(() => p.getByRole("button", { name: "元に戻す" }).isDisabled(), { timeout: 15_000 }).toBe(true);
    await p.getByRole("button", { name: "保存", exact: true }).click();
    await expect.poll(() => p.getByText(unchanged, { exact: false }).count()).toBe(1);
    expect(await read("f")).toEqual(source);

    // 別名で保存：原本の全バイトをそのまま
    await p.getByRole("button", { name: "別名で保存", exact: true }).click();
    await p.getByText("署名を保つため、原本のまま「copy.pdf」に保存しました。", { exact: true }).waitFor();
    expect(await read("copy")).toEqual(source);
    expect(await read("f")).toEqual(source);
    expect(s.problems).toEqual([]);
  } finally {
    await s.context.close();
  }
}, 60_000);
