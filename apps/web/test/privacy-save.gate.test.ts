// 実際の本番ビルドで、ファイルに渡ったものを開き直す。外部 PDF・利用者のファイルは使わない。
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Page } from "playwright";
import { PdfDocument, TextExtractor } from "@pdf-editor/core";
import { openApp, slot, startApp, upload, waitRendered, type App } from "./helpers/app";
import { book, readBook } from "./helpers/privacy";

let app: App;
beforeAll(async () => { app = await startApp(); }, 120_000);
afterAll(async () => { await app?.close(); });

const noPicker = "delete window.showSaveFilePicker;";
const mod = process.platform === "darwin" ? "Meta" : "Control";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const dirty = (page: Page) => page.getByText("保存していない変更があります");
const state = (page: Page, n: number) => page.locator('main[data-revision="' + n + '"]').waitFor();
const alert = (page: Page) => page.locator(".save-check [role=alert]");

async function ready(page: Page) {
  await page.getByText("文字をクリックすると、その行を書き換えられます").waitFor();
  await waitRendered(page, 1);
}
async function select(page: Page) {
  const box = (await slot(page, 1).boundingBox())!;
  await page.mouse.dblclick(box.x + box.width * 32 / 300, box.y + box.height * 46 / 200);
  await page.locator("[data-selection]").first().waitFor();
}
async function download(page: Page, action: () => Promise<unknown> = () => button(page, "保存").click()) {
  const [d] = await Promise.all([page.waitForEvent("download"), action()]);
  await dirty(page).waitFor({ state: "detached" });
  return readFileSync(await d.path());
}

test("選択を貼付で置換 → 保存 → 元に戻す → 保存 → やり直し → 保存 → 同名で開き直す", async () => {
  const s = await openApp(app, { width: 1000, height: 940, init: noPicker, permissions: ["clipboard-read", "clipboard-write"] });
  try {
    const { page } = s;
    await upload(page, "sample.pdf", book());
    await ready(page);
    await select(page);
    await page.evaluate(() => navigator.clipboard.writeText("Palm"));
    await page.keyboard.press(mod + "+v");
    await state(page, 1);
    const edited = readBook(await download(page, () => page.keyboard.press(mod + "+s")));
    expect(edited).toEqual({ title: null, author: "Keep", subject: "Public",
      pages: [{ visible: "PalmKeep", invisible: "", images: 0 }, { visible: "Public", invisible: "", images: 0 }] });
    expect(readBook(await download(page))).toEqual(edited);
    await button(page, "元に戻す").click();
    await state(page, 2);
    expect(readBook(await download(page))).toEqual(readBook(book()));
    await button(page, "やり直す").click();
    await state(page, 3);
    const bytes = await download(page);
    expect(readBook(bytes)).toEqual(edited);
    await upload(page, "sample.pdf", bytes);
    await state(page, 0);
    await ready(page);
    expect(readBook(await download(page))).toEqual(edited);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain("Orchid");
    expect(s.fetched.join(" ")).not.toContain("Orchid");
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("見える同文・未確認の画像は先に通知。同意はその版だけ、確認の取消・Undo で古い候補を破棄", async () => {
  const s = await openApp(app, { width: 390, height: 844, init: noPicker });
  try {
    const { page } = s;
    const bytes = book({ second: "Orchid", image: true });
    await upload(page, "sample.pdf", bytes);
    await ready(page);
    await select(page);
    await page.keyboard.press("Delete");
    await state(page, 1);
    let downloads = 0;
    page.on("download", () => downloads++);
    await button(page, "保存").click();
    await alert(page).waitFor();
    const warning = await alert(page).innerText();
    expect(warning).toContain("2ページの本文");
    expect(warning).toContain("画像");
    expect(warning).not.toContain("Orchid");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.keyboard.press(mod + "+s");
    await button(page, "保存をやめる").click();
    await button(page, "保存").click();
    await alert(page).waitFor();
    await button(page, "元に戻す").click();
    await state(page, 2);
    await alert(page).waitFor({ state: "detached" });
    expect(downloads).toBe(0);
    expect(readBook(await download(page))).toEqual(readBook(bytes));
    await button(page, "やり直す").click();
    await state(page, 3);
    await button(page, "保存").click();
    await alert(page).waitFor();
    const accepted = readBook(await download(page, () => button(page, "未確認のまま保存").click()));
    expect(accepted.title).toBeNull();
    expect(accepted.pages).toEqual([{ visible: "Keep", invisible: "", images: 1 }, { visible: "Orchid", invisible: "", images: 0 }]);
    expect(downloads).toBe(2);
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("署名は表示のみ。消した語と部分一致する文書情報を勝手に編集せず、保存も拒否", async () => {
  const s = await openApp(app, { init: noPicker });
  try {
    const { page } = s;
    await upload(page, "doc.pdf", book({ signed: true }));
    await waitRendered(page, 1);
    await page.locator(".state").filter({ hasText: "署名" }).waitFor();
    expect(await button(page, "保存").isDisabled()).toBe(true);
    await upload(page, "doc.pdf", book({ title: "Orchid collection" }));
    await ready(page);
    await select(page);
    await page.keyboard.press("Backspace");
    await state(page, 1);
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.keyboard.press(mod + "+s");
    await alert(page).filter({ hasText: "保存を止めました" }).waitFor();
    expect(await alert(page).innerText()).toContain("文書情報");
    expect(await alert(page).innerText()).not.toContain("Orchid");
    expect(await button(page, "未確認のまま保存").count()).toBe(0);
    expect(await dirty(page).isVisible()).toBe(true);
    expect(downloads).toBe(0);
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

// 選択窓だけを差し替える。タブ間で共有するファイル、isSameEntry、書き込み・破棄は Chromium の実物。
const picker = [
  "window.showOpenFilePicker = async () => [(await (await navigator.storage.getDirectory()).getFileHandle('same.pdf'))];",
  "window.showSaveFilePicker = async () => (await navigator.storage.getDirectory()).getFileHandle(window.destination || 'copy.pdf', {create:true});",
].join("\n");

async function setupDisk(page: Page) {
  await page.evaluate(async bytes => {
    const f = await (await navigator.storage.getDirectory()).getFileHandle("same.pdf", { create: true });
    const out = await f.createWritable();
    await out.write(new Uint8Array(bytes));
    await out.close();
  }, [...book()]);
}
async function disk(page: Page, name = "same.pdf") {
  const bytes = await page.evaluate(async n => {
    const f = await (await navigator.storage.getDirectory()).getFileHandle(n);
    return [...new Uint8Array(await (await f.getFile()).arrayBuffer())];
  }, name);
  return readBook(Uint8Array.from(bytes));
}

// 最後のファイル照合より前で書き出しを一時停止できるようにする。元の書込処理はそのまま実行。
async function pauseWrite(page: Page) {
  await page.evaluate(() => {
    const proto = FileSystemWritableFileStream.prototype;
    const write = proto.write;
    proto.write = async function (value) {
      proto.write = write;
      await write.call(this, value);
      await new Promise<void>(resume => { (window as unknown as {resume: () => void}).resume = resume; });
    };
  });
}

const release = (page: Page) => page.evaluate(() => (window as unknown as { resume: () => void }).resume());

test("同じ文書の別タブからの古い上書きを拒否。別名保存の保存先は独立", async () => {
  const s = await openApp(app, { init: picker });
  try {
    const a = s.page;
    await setupDisk(a);
    const b = await s.context.newPage();
    await b.addInitScript(picker);
    await b.goto(app.url);
    for (const page of [a, b]) {
      await button(page, "ファイルを選ぶ").click();
      await ready(page);
      await select(page);
      await page.keyboard.insertText(page === a ? "Palm" : "Rose");
      await state(page, 1);
    }
    await pauseWrite(a);
    await button(a, "保存").click();
    await a.waitForFunction(() => "resume" in window);
    await button(b, "保存").click();
    await b.waitForFunction(async () => (await navigator.locks.query()).pending?.some(l => l.name === "pdf-editor:write"));
    await release(a);
    await dirty(a).waitFor({ state: "detached" });
    expect((await disk(a)).pages[0]).toEqual({ visible: "PalmKeep", invisible: "", images: 0 });
    await alert(b).filter({ hasText: "別のタブ" }).waitFor();
    expect(await dirty(b).isVisible()).toBe(true);
    await b.evaluate(() => { (window as unknown as {destination:string}).destination = "same.pdf"; });
    await button(b, "別名で保存").click();
    await alert(b).filter({ hasText: "別のタブ" }).waitFor();
    await b.evaluate(() => { (window as unknown as {destination:string}).destination = "copy.pdf"; });
    await b.keyboard.press(mod + "+Shift+s");
    await dirty(b).waitFor({ state: "detached" });
    expect((await disk(b, "copy.pdf")).pages[0]).toEqual({ visible: "RoseKeep", invisible: "", images: 0 });
    expect((await disk(a)).pages[0]?.visible).toBe("PalmKeep");
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("書き込み途中の取り消しはファイルに反映しない。押し直した保存だけが通る", async () => {
  const s = await openApp(app, { init: picker });
  try {
    const { page } = s;
    await setupDisk(page);
    await button(page, "ファイルを選ぶ").click();
    await ready(page);
    await select(page);
    await page.keyboard.insertText("Palm");
    await state(page, 1);
    await pauseWrite(page);
    await button(page, "保存").click();
    await page.waitForFunction(() => "resume" in window);
    await button(page, "元に戻す").click();
    await state(page, 2);
    await release(page);
    await alert(page).filter({ hasText: "編集内容が変わりました" }).waitFor();
    expect(await disk(page)).toEqual(readBook(book()));
    await button(page, "やり直す").click();
    await state(page, 3);
    await button(page, "保存").click();
    await dirty(page).waitFor({ state: "detached" });
    expect((await disk(page)).title).toBeNull();
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("暗号化PDFの置換・再検査は解除に使ったパスワードで行い、出力の暗号化を維持", async () => {
  const s = await openApp(app, { init: noPicker });
  try {
    const { page } = s;
    const original = readFileSync(new URL("../../../packages/core/test/fixtures/aes-128-user.pdf", import.meta.url));
    await upload(page, "locked.pdf", original);
    await page.getByLabel("パスワード").fill("secret");
    await button(page, "開く").click();
    await ready(page);
    const box = (await slot(page, 1).boundingBox())!;
    await page.mouse.dblclick(box.x + box.width * 90 / 612, box.y + box.height * (792 - 708) / 792);
    await page.locator("[data-selection]").first().waitFor();
    await page.keyboard.insertText("Bye");
    await state(page, 1);
    const bytes = await download(page);
    const doc = PdfDocument.load(bytes);
    expect(doc.needsPassword).toBe(true);
    expect(doc.unlock("secret")).toBe(true);
    const chars = new TextExtractor(doc).page(doc.getPages()[0]!.dict).chars.map(c => c.text).join("");
    expect(chars).toContain("Bye");
    expect(chars).not.toContain("Hello");
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("切り取り直後の保存は、その打鍵が届いた版だけ。以前の文を通知や保存先の名前に出さない", async () => {
  const s = await openApp(app, { init: noPicker, permissions: ["clipboard-read", "clipboard-write"] });
  try {
    const { page } = s;
    await upload(page, "test.pdf", book());
    await ready(page);
    await select(page);
    const data = await download(page, async () => {
      await page.keyboard.press(mod + "+x");
      await page.keyboard.press(mod + "+s");
    });
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Orchid");
    expect(readBook(data).title).toBeNull();
    expect(readBook(data).pages[0]).toEqual({ visible: "Keep", invisible: "", images: 0 });
    expect(await page.locator(".toolbar").innerText()).not.toContain("Orchid");
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("確認中の文書を捨てて同名の別ファイルを開き直したら、古い版を確定できない", async () => {
  const s = await openApp(app, { init: noPicker });
  try {
    const { page } = s;
    await upload(page, "same.pdf", book({ second: "Orchid" }));
    await ready(page);
    await select(page);
    await page.keyboard.press("Delete");
    await state(page, 1);
    await button(page, "保存").click();
    await button(page, "同じ文字を残して保存").waitFor();
    let downloads = 0;
    page.on("download", () => downloads++);
    const other = book({ word: "Rose" });
    page.once("dialog", dialog => void dialog.accept());
    await upload(page, "same.pdf", other);
    await state(page, 0);
    await ready(page);
    expect(await alert(page).count()).toBe(0);
    expect(await button(page, "同じ文字を残して保存").count()).toBe(0);
    expect(readBook(await download(page))).toEqual(readBook(other));
    expect(downloads).toBe(1);
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("先に選んだファイルの読み込みが遅くても、同じ名前の後から開いた文書に戻さない", async () => {
  const s = await openApp(app, { init: noPicker });
  try {
    const { page } = s;
    await page.evaluate(() => {
      const proto = File.prototype;
      const read = proto.arrayBuffer;
      proto.arrayBuffer = async function () {
        proto.arrayBuffer = read;
        const data = await read.call(this);
        await new Promise<void>(resume => { (window as unknown as { resume: () => void }).resume = resume; });
        return data;
      };
    });
    await upload(page, "same.pdf", book());
    await page.waitForFunction(() => "resume" in window);
    const other = book({ word: "Rose" });
    await upload(page, "same.pdf", other);
    await ready(page);
    await release(page);
    expect(readBook(await download(page))).toEqual(readBook(other));
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("同文が何ページにもあるときは場所を最後まで表示し、消した語は出さない", async () => {
  const s = await openApp(app, { init: noPicker, width: 390, height: 844 });
  try {
    const { page } = s;
    await upload(page, "many.pdf", book({ second: "Orchid", image: true, extra: 6 }));
    await ready(page);
    await select(page);
    await page.keyboard.press("Delete");
    await state(page, 1);
    await button(page, "保存").click();
    await page.getByText("場所をすべて見る").click();
    const text = await page.locator(".save-reason details").innerText();
    expect(text).toContain("2ページの本文");
    expect(text).toContain("8ページの本文");
    expect(text).not.toContain("Orchid");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await button(page, "保存をやめる").click();
    expect(await dirty(page).isVisible()).toBe(true);
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("入力がまだ変換中なら書き出さず、確定した置き換えだけを残す", async () => {
  const s = await openApp(app, { init: noPicker });
  try {
    const { page } = s;
    await upload(page, "notice.pdf", book());
    await ready(page);
    await select(page);
    let downloads = 0;
    page.on("download", () => downloads++);
    const ime = await s.context.newCDPSession(page);
    await ime.send("Input.imeSetComposition", { text: "Pa", selectionStart: 2, selectionEnd: 2 });
    await page.locator(".edit-input.composing").waitFor();
    await button(page, "保存").click();
    await page.getByText("文字の変換を確定してから保存してください。").waitFor();
    expect(downloads).toBe(0);
    await ime.send("Input.insertText", { text: "Palm" });
    await state(page, 1);
    const saved = readBook(await download(page));
    expect(saved.title).toBeNull();
    expect(saved.pages[0]).toEqual({ visible: "PalmKeep", invisible: "", images: 0 });
    expect(downloads).toBe(1);
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);

test("書き出し中に保存先を選ぶ時間が切れたら、同じ版で押し直すまで書かない", async () => {
  const s = await openApp(app, { init: picker });
  try {
    const { page } = s;
    await setupDisk(page);
    await button(page, "ファイルを選ぶ").click();
    await ready(page);
    await select(page);
    await page.keyboard.insertText("Palm");
    await state(page, 1);
    await page.evaluate(() => { Object.defineProperty(navigator, "userActivation", { value: { isActive: false }, configurable: true }); });
    await button(page, "保存").click();
    await button(page, "この版を保存").waitFor();
    expect(await disk(page)).toEqual(readBook(book()));
    await button(page, "元に戻す").click();
    await state(page, 2);
    await button(page, "この版を保存").waitFor({ state: "detached" });
    await button(page, "やり直す").click();
    await state(page, 3);
    await button(page, "保存").click();
    await button(page, "この版を保存").waitFor();
    await page.evaluate(() => Reflect.deleteProperty(navigator, "userActivation"));
    await button(page, "この版を保存").click();
    await dirty(page).waitFor({ state: "detached" });
    const saved = await disk(page);
    expect(saved.title).toBeNull();
    expect(saved.pages[0]).toEqual({ visible: "PalmKeep", invisible: "", images: 0 });
    expect(s.problems).toEqual([]);
  } finally { await s.context.close(); }
}, 90_000);
