// 人が見ているタブに AI をつなぐ（src/tab-bridge.tsx と packages/core/scripts/tab-mcp.mjs。docs/tab-bridge.md）。
// gate だけで走る。Chromium（Playwright）が必要。橋渡しを MCP の標準入出力で動かし、本番と同じビルドを配らせて、
// - 人が「つなぐ」を押すまで、AI は何も頼めない（確かめの窓に、AI の名乗った名前と合言葉が出る）
// - つないだら、AI が許された PDF を OS の窓なしに開き、人が直した字も含めてページの字を読める
// - 保存は、人が「保存も任せる」を選んだときだけ、開いたファイルそのものに書く。人の Ctrl+S も同じファイルに書く
// - AI の直しは、既定では提案（右の一覧と、紙面の黄色い印・取り消し線・直した後の字。人が反映するまで文書は変わらない。反映は「元に戻す」1回で戻る）。
//   人が「直接直す」を選んだときだけ、直接直す。1回の依頼は「元に戻す」1回で戻り、断る判定は人と同じ。注意の要る直しから
//   後は、直接でも提案に回す。「直させない」もある
// - 記入欄：AI は欄の一覧（名前・見出し・値）を読み、値の記入を直しと同じく提案に出す。断る判定は人の記入と同じ
// - 人が「切る」を押せば、もう頼めない。橋渡しの配ったページでなければ、窓は出ない
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makePdf, openApp, startApp, waitRendered, type App } from "./helpers/app";

const script = fileURLToPath(new URL("../../../packages/core/scripts/tab-mcp.mjs", import.meta.url));
let app: App;
let docs: string;

beforeAll(async () => {
  app = await startApp();
  docs = join(app.tmp, "docs");
  mkdirSync(docs);
}, 120_000);

afterAll(async () => {
  await app?.close();
});

function sample(): Buffer {
  return makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 100 Td (Quick brown fox) Tj ET BT /F1 14 Tf 20 84 Td (jumps over) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 7 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Second page) Tj ET" },
  ]);
}

/** 橋渡しを起こし、MCP の道具を呼ぶ */
async function startBridge() {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [script, "--allow", docs, "--app", join(app.tmp, "dist")]);
  let buf = "";
  const waits = new Map<number, (m: { result: { structuredContent: Record<string, unknown> } }) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const m = JSON.parse(buf.slice(0, i));
      waits.get(m.id)?.(m);
    }
  });
  let n = 0;
  const rpc = (method: string, params: object) => new Promise<{ result: { structuredContent: Record<string, unknown> } }>((done) => {
    const id = ++n;
    waits.set(id, done);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "Test Agent", version: "1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tool = async (name: string, args: object = {}): Promise<any> => (await rpc("tools/call", { name, arguments: args })).result.structuredContent;
  return { tool, close: () => child.kill() };
}

describe("tab bridge", () => {
  it("connects only when the human agrees, then opens, reads and saves the file the human allowed", async () => {
    const path = join(docs, "letter.pdf");
    writeFileSync(path, sample());
    const bridge = await startBridge();
    try {
      const status = await bridge.tool("tab_status");
      expect(status).toMatchObject({ connected: false, document: null });
      expect(status.code).toMatch(/^\d{4}$/);
      // 人がつなぐまで、AI は開けない
      expect(await bridge.tool("tab_open", { name: "letter.pdf" })).toMatchObject({ issue: { code: "tab" } });

      const s = await openApp({ ...app, url: status.url }, { width: 700, height: 600 });
      const { page } = s;
      const card = page.getByRole("dialog", { name: "AI をこのタブにつなぐ" });
      await expect.poll(() => card.innerText()).toContain("「Test Agent」");
      expect(await card.innerText()).toContain(status.code);
      await card.getByLabel("保存も任せる").check();
      await card.getByLabel("直させない").check();
      await card.getByRole("button", { name: "つなぐ" }).click();
      await expect.poll(async () => (await bridge.tool("tab_status")).connected).toBe(true);

      expect(await bridge.tool("tab_files")).toEqual({ files: ["letter.pdf"], total: 1 });
      expect(await bridge.tool("tab_open", { name: "letter.pdf" })).toEqual({ document: { name: "letter.pdf", pages: 2, pageInView: 1, unsaved: false, proposals: 0 } });
      await waitRendered(page, 1);
      expect(await bridge.tool("tab_read", { page: 1 })).toEqual({ page: 1, pages: 2, text: "Hello World\nQuick brown fox jumps over", offset: 0, total: 38 });
      expect(await bridge.tool("tab_read", { page: 2, offset: 7, limit: 2 })).toEqual({ page: 2, pages: 2, text: "pa", offset: 7, total: 11, next: 9 });
      expect(await bridge.tool("tab_read", { page: 3 })).toMatchObject({ issue: { code: "page" } });
      // 直しは任されていない
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "World", replace: "There" }] })).toMatchObject({ issue: { code: "direct" } });
      // 変えていなければ、保存してもファイルを書き直さない
      expect(await bridge.tool("tab_save")).toEqual({ saved: "letter.pdf", unchanged: true });
      expect(readFileSync(path).equals(sample())).toBe(true);

      // 人が直した字も読める。保存していない変更があるあいだは、AI は別の PDF を開けない
      await page.locator('[data-text-layer="1"][data-complete]').getByText("brown", { exact: true }).dblclick();
      await page.keyboard.type("red");
      await expect.poll(async () => (await bridge.tool("tab_read", { page: 1 })).text).toBe("Hello World\nQuick red fox jumps over");
      expect(await bridge.tool("tab_status")).toMatchObject({ document: { unsaved: true } });
      expect(await bridge.tool("tab_open", { name: "letter.pdf" })).toMatchObject({ issue: { code: "unsaved" } });

      // 保存は、開いたファイルそのものに書く
      expect(await bridge.tool("tab_save")).toEqual({ saved: "letter.pdf" });
      const saved = readFileSync(path);
      expect(saved.equals(sample())).toBe(false);
      expect(await bridge.tool("tab_status")).toMatchObject({ document: { unsaved: false } });
      // ほかのアプリがファイルを書いたら、上書きしない（人の Ctrl+S も同じファイルへ）
      await page.locator('[data-text-layer="1"][data-complete]').getByText("Hello", { exact: true }).dblclick();
      await page.keyboard.type("Hi");
      writeFileSync(path, sample());
      await page.keyboard.press("Control+s");
      await expect.poll(() => page.getByRole("status").filter({ hasText: "保存できませんでした" }).count()).toBe(1);
      expect(readFileSync(path).equals(sample())).toBe(true);

      // 人が切れば、もう頼めない
      await page.getByRole("status").filter({ hasText: "とつないでいます" }).getByRole("button", { name: "切る" }).click();
      await expect.poll(async () => (await bridge.tool("tab_status")).connected).toBe(false);
      expect(await bridge.tool("tab_read", { page: 1 })).toMatchObject({ issue: { code: "tab" } });
      // 頼み・答え・ファイルの読み書きは、橋渡しの /_bridge/ だけ。ほかの出どころへの通信も、失敗も、エラーもない
      expect(s.problems.filter((p) => !/^(POST|PUT) http:\/\/127\.0\.0\.1:\d+\/_bridge\/(answer|close|file\/[a-f0-9]{32})$/.test(p))).toEqual([]);
      await s.context.close();
    } finally {
      bridge.close();
    }
  });

  it("edits directly only when the human allows it: one request is one undo step, refused exactly like the human's edit", async () => {
    writeFileSync(join(docs, "direct.pdf"), sample());
    const bridge = await startBridge();
    try {
      const { url } = await bridge.tool("tab_status");
      const s = await openApp({ ...app, url }, { width: 700, height: 600 });
      const { page } = s;
      const card = page.getByRole("dialog", { name: "AI をこのタブにつなぐ" });
      await card.getByLabel("直接直す").check();
      await card.getByRole("button", { name: "つなぐ" }).click();
      await expect.poll(async () => (await bridge.tool("tab_status")).edit).toBe("direct");
      await bridge.tool("tab_open", { name: "direct.pdf" });
      await waitRendered(page, 1);
      expect(await page.getByRole("status").filter({ hasText: "が直接編集中" }).count()).toBe(1);

      // 2か所を1回の依頼で。続く直しは、前の直しの後の字で探す
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "brown", replace: "red" }, { page: 1, find: "red fox", replace: "red cat" }, { page: 2, find: "Second", replace: "Next" }] }))
        .toMatchObject({ applied: 3 });
      expect((await bridge.tool("tab_read", { page: 1 })).text).toBe("Hello World\nQuick red cat jumps over");
      expect((await bridge.tool("tab_read", { page: 2 })).text).toBe("Next page");
      await expect.poll(() => page.getByRole("status").filter({ hasText: "3 か所を直しました" }).count()).toBe(1);
      // 字の層にも出る
      await expect.poll(() => page.locator('[data-text-layer="1"][data-complete]').getByText("cat", { exact: true }).count()).toBe(1);

      // 見つからない・いくつもある・人の編集と同じく断る（切れ目のない語がページの外にはみ出す）は、止まった所と理由を返す
      // （空白で切れる長い文は、収まらない分が足したページへ流れる：B34。断る場面は、折り返せない語で）
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "Hello", replace: "Hi" }, { page: 1, find: "nowhere", replace: "x" }] }))
        .toMatchObject({ applied: 1, refused: { index: 2, code: "missing" } });
      expect(await bridge.tool("tab_undo")).toEqual({ undone: true });
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "o", replace: "0" }] })).toMatchObject({ applied: 0, refused: { index: 1, code: "ambiguous" } });
      const long = await bridge.tool("tab_edit", { edits: [{ page: 1, find: "Hello World", replace: "HelloWorld".repeat(60) }] });
      expect(long).toMatchObject({ applied: 0, refused: { index: 1, code: "refused" } });
      expect(long.refused.next).toContain("はみ出す");
      expect((await bridge.tool("tab_read", { page: 1 })).text).toBe("Hello World\nQuick red cat jumps over");

      // 人の「元に戻す」1回で、1回の依頼の3か所がまとめて戻る
      await page.getByRole("button", { name: "元に戻す" }).click();
      await expect.poll(async () => (await bridge.tool("tab_read", { page: 1 })).text).toBe("Hello World\nQuick brown fox jumps over");
      expect((await bridge.tool("tab_read", { page: 2 })).text).toBe("Second page");
      expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);
      // 人が後で直したら、AI は自分の直しを取り消せない
      expect(await bridge.tool("tab_undo")).toMatchObject({ issue: { code: "changed" } });

      // 直しの結果に、組み直しが何をしたかが付く（字を入れ替えただけの直しには付かない）
      const grown = await bridge.tool("tab_edit", { edits: [{ page: 1, find: "Hello", replace: "Hi" }, { page: 1, find: "jumps over", replace: "jumps over the lazy dog and keeps running" }] });
      expect(grown).toMatchObject({ applied: 2, effects: [{ edit: 2, linesAdded: 2 }] });
      expect(grown.effects).toHaveLength(1);
      expect((await bridge.tool("tab_read", { page: 1 })).text).toBe("Hi World\nQuick brown fox jumps over the lazy dog and keeps running");
      expect(await bridge.tool("tab_undo")).toEqual({ undone: true });

      // 人が提案に戻したら、もう直接は直せない（提案になる）
      await page.getByRole("button", { name: "提案に戻す" }).click();
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "World", replace: "There" }] })).toMatchObject({ proposed: 1 });
      expect((await bridge.tool("tab_read", { page: 1 })).text).toBe("Hello World\nQuick brown fox jumps over");
      expect(s.problems.filter((p) => !/^(POST|PUT) http:\/\/127\.0\.0\.1:\d+\/_bridge\/(answer|close|file\/[a-f0-9]{32})$/.test(p))).toEqual([]);
      await s.context.close();
    } finally {
      bridge.close();
    }
  });

  it("turns a direct edit that needs care into a proposal, keeping the edits before it", async () => {
    // Courier 10pt の4行の段落。"eeee" の下線は、1行目だけが見える切り抜きの中：その語を次の行へ送る直しは、下線を元の所に
    // 残す（注意）。直接編集でも、そこから後は直さずに提案に回す（設計 §6）
    const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];
    writeFileSync(join(docs, "care.pdf"), makePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F2 5 0 R >> >> >>",
      { dict: "", stream: `BT /F2 10 Tf 100 700 Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET 90 690 200 22 re W n 0.5 w 220 698.5 m 244 698.5 l S` },
      "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
    ]));
    const bridge = await startBridge();
    try {
      const { url } = await bridge.tool("tab_status");
      const s = await openApp({ ...app, url }, { width: 900, height: 600 });
      const { page } = s;
      const card = page.getByRole("dialog", { name: "AI をこのタブにつなぐ" });
      await card.getByLabel("直接直す").check();
      await card.getByRole("button", { name: "つなぐ" }).click();
      await expect.poll(async () => (await bridge.tool("tab_status")).edit).toBe("direct");
      await bridge.tool("tab_open", { name: "care.pdf" });
      await waitRendered(page, 1);
      const before = (await bridge.tool("tab_read", { page: 1 })).text;

      const r = await bridge.tool("tab_edit", { edits: [{ page: 1, find: "pppppp", replace: "rrrrrr" }, { page: 1, find: "bbbb", replace: "xxxbbbb" }] });
      expect(r).toMatchObject({ applied: 1, proposed: 1, caution: { index: 2 } });
      expect(r.caution.reason).toContain("動かせない");
      expect((await bridge.tool("tab_read", { page: 1 })).text).toBe(before.replace("pppppp", "rrrrrr"));
      expect(await bridge.tool("tab_status")).toMatchObject({ document: { proposals: 1, requests: [{ edits: ["pending"] }] } });
      const ledger = page.getByRole("complementary", { name: "AI の提案" });
      await expect.poll(() => ledger.locator("[data-proposal-entry]").count()).toBe(1);
      await expect.poll(() => page.getByRole("status").filter({ hasText: "注意の要る 1 か所を提案に回しました" }).count()).toBe(1);
      // 直接直した分は「元に戻す」1回で戻り、提案に回した直しは、やり直しにも残らない
      await page.getByRole("button", { name: "元に戻す" }).click();
      await expect.poll(async () => (await bridge.tool("tab_read", { page: 1 })).text).toBe(before);
      expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);
      await page.getByRole("button", { name: "やり直す" }).click();
      await expect.poll(async () => (await bridge.tool("tab_read", { page: 1 })).text).toBe(before.replace("pppppp", "rrrrrr"));
      expect(await page.getByRole("button", { name: "やり直す" }).isDisabled()).toBe(true);
      expect(s.problems.filter((p) => !/^(POST|PUT) http:\/\/127\.0\.0\.1:\d+\/_bridge\/(answer|close|file\/[a-f0-9]{32})$/.test(p))).toEqual([]);
      await s.context.close();
    } finally {
      bridge.close();
    }
  });

  it("lists the AI's edits as proposals the human applies or drops, marked in yellow, without changing the document until then", async () => {
    writeFileSync(join(docs, "proposal.pdf"), sample());
    const bridge = await startBridge();
    try {
      const { url } = await bridge.tool("tab_status");
      const s = await openApp({ ...app, url }, { width: 900, height: 600 });
      const { page } = s;
      // 既定は提案
      await page.getByRole("dialog", { name: "AI をこのタブにつなぐ" }).getByRole("button", { name: "つなぐ" }).click();
      await expect.poll(async () => (await bridge.tool("tab_status")).edit).toBe("proposal");
      await bridge.tool("tab_open", { name: "proposal.pdf" });
      await waitRendered(page, 1);
      const ledger = page.getByRole("complementary", { name: "AI の提案" });
      const text = async (n: number) => (await bridge.tool("tab_read", { page: n })).text;

      // 載せるだけで、文書は変えない。続く直しは前の直しの後の字で探す（直接と同じ）
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "brown", replace: "red" }, { page: 1, find: "red fox", replace: "red cat" }, { page: 2, find: "Second", replace: "Next" }] }))
        .toMatchObject({ proposed: 3 });
      expect(await text(1)).toBe("Hello World\nQuick brown fox jumps over");
      expect(await bridge.tool("tab_status")).toMatchObject({ document: { unsaved: false, proposals: 3, requests: [{ edits: ["pending", "pending", "pending"] }] } });
      await expect.poll(() => ledger.locator("[data-proposal-entry]").count()).toBe(3);
      await expect.poll(() => page.getByRole("status").filter({ hasText: "3 か所の直しの提案があります" }).count()).toBe(1);
      // 紙面の黄色い印：今の字に当たる所だけ（2つめは1つめを反映した後の字）
      await expect.poll(() => page.locator('[data-overlay] [data-proposal]').count()).toBeGreaterThan(0);
      const first = await ledger.locator("[data-proposal-entry]").first().getAttribute("data-proposal-entry");
      expect(await page.locator(`[data-proposal="${first}"]`).count()).toBe(1);
      // 今の字に取り消し線、直した後の字を黄色の帯で行の上に（紙面の字は、反映するまで動かさない）
      expect(await page.locator(`[data-proposal="${first}"] [data-proposal-text]`).textContent()).toBe("red");
      expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);
      // 見つからない直しのある依頼は、どれも載せない
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "Hello", replace: "Hi" }, { page: 1, find: "nowhere", replace: "x" }] }))
        .toMatchObject({ proposed: 0, refused: { index: 2, code: "missing" } });
      expect(await ledger.locator("[data-proposal-entry]").count()).toBe(3);

      // 人が「すべて反映」：人の編集と同じ入口で直し、「元に戻す」1回でまとめて戻る
      await ledger.getByRole("button", { name: "すべて反映" }).click();
      await expect.poll(() => text(1)).toBe("Hello World\nQuick red cat jumps over");
      expect(await text(2)).toBe("Next page");
      await expect.poll(() => ledger.count()).toBe(0);
      // AI は、人が反映したか捨てたかを tab_status で知る
      expect((await bridge.tool("tab_status")).document.requests).toEqual([{ edits: ["applied", "applied", "applied"] }]);
      expect(await page.locator("[data-proposal]").count()).toBe(0);
      await page.getByRole("button", { name: "元に戻す" }).click();
      await expect.poll(() => text(1)).toBe("Hello World\nQuick brown fox jumps over");
      expect(await text(2)).toBe("Second page");
      expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);

      // 1か所だけ反映・捨てる
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "brown", replace: "red" }, { page: 1, find: "jumps", replace: "leaps" }] })).toMatchObject({ proposed: 2 });
      await expect.poll(() => ledger.locator("[data-proposal-entry]").count()).toBe(2);
      await ledger.locator("[data-proposal-entry]").nth(1).getByRole("button", { name: "反映" }).click();
      await expect.poll(() => text(1)).toBe("Hello World\nQuick brown fox leaps over");
      await expect.poll(() => ledger.locator("[data-proposal-entry]").count()).toBe(1);
      await ledger.getByRole("button", { name: "捨てる", exact: true }).click();
      await expect.poll(() => ledger.count()).toBe(0);
      expect(await text(1)).toBe("Hello World\nQuick brown fox leaps over");
      expect((await bridge.tool("tab_status")).document.requests).toEqual([{ edits: ["dropped", "applied"] }, { edits: ["applied", "applied", "applied"] }]);

      // AI は、まだ残っている自分の提案を取り下げられる
      expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "World", replace: "There" }] })).toMatchObject({ proposed: 1 });
      await expect.poll(() => ledger.count()).toBe(1);
      expect(await bridge.tool("tab_undo")).toEqual({ withdrawn: 1 });
      await expect.poll(() => ledger.count()).toBe(0);
      expect((await bridge.tool("tab_status")).document.requests[0]).toEqual({ edits: ["withdrawn"] });
      expect(await bridge.tool("tab_undo")).toMatchObject({ issue: { code: "changed" } });
      expect(await text(1)).toBe("Hello World\nQuick brown fox leaps over");
      expect(s.problems.filter((p) => !/^(POST|PUT) http:\/\/127\.0\.0\.1:\d+\/_bridge\/(answer|close|file\/[a-f0-9]{32})$/.test(p))).toEqual([]);
      await s.context.close();
    } finally {
      bridge.close();
    }
  });

  it("lists form fields and fills them as proposals the human applies, refused exactly like the human's input", async () => {
    // 印刷された見出し「Name」の右に文字の欄、その下にチェック（/TU はない）
    writeFileSync(join(docs, "form.pdf"), makePdf([
      "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R 7 0 R] /DA (/Helv 0 Tf 0 g) /DR << /Font << /Helv 5 0 R >> >> >> >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> /Annots [6 0 R 7 0 R] >>",
      { dict: "", stream: "BT /F1 10 Tf 20 150 Td (Name) Tj ET" },
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
      "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [60 146 200 162] /P 3 0 R >>",
      "<< /Type /Annot /Subtype /Widget /FT /Btn /T (agree) /V /Off /AS /Off /Rect [60 120 72 132] /P 3 0 R /AP << /N << /Yes 8 0 R /Off 9 0 R >> >> >>",
      { dict: "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", stream: "0 0 12 12 re f" },
      { dict: "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", stream: "" },
    ]));
    const bridge = await startBridge();
    try {
      const { url } = await bridge.tool("tab_status");
      const s = await openApp({ ...app, url }, { width: 900, height: 600 });
      const { page } = s;
      await page.getByRole("dialog", { name: "AI をこのタブにつなぐ" }).getByRole("button", { name: "つなぐ" }).click();
      await expect.poll(async () => (await bridge.tool("tab_status")).edit).toBe("proposal");
      await bridge.tool("tab_open", { name: "form.pdf" });
      await waitRendered(page, 1);
      const ledger = page.getByRole("complementary", { name: "AI の提案" });

      // 欄の一覧：名前・種類・見出し（左に印刷された字）・今の値・選べる値
      const listed = await bridge.tool("tab_fields");
      expect(listed).toMatchObject({ total: 2, fields: [{ name: "name", kind: "text", caption: "Name", value: "", page: 1 }, { name: "agree", kind: "checkbox", value: false, options: ["Yes"] }] });

      // 欄の書体にも、補う同梱の書体にもない字・選べない値は、人の記入と同じく断る（どれも載せない）
      expect(await bridge.tool("tab_fill", { fills: [{ name: "name", value: "\u{1F600}" }] })).toMatchObject({ proposed: 0, refused: { index: 1, code: "font" } });
      expect(await bridge.tool("tab_fill", { fills: [{ name: "name", value: "Kim", checked: true }] })).toMatchObject({ issue: { code: "value" } });

      // 提案：一覧と紙面の欄の黄色い印に入れる値。文書は変えない
      expect(await bridge.tool("tab_fill", { fills: [{ name: "name", value: "Hanako" }, { name: "agree", checked: true }] })).toMatchObject({ proposed: 2 });
      await expect.poll(() => ledger.locator("[data-proposal-entry]").count()).toBe(2);
      await expect.poll(() => page.locator("[data-proposal-field] [data-proposal-text]").first().textContent()).toBe("Hanako");
      expect((await bridge.tool("tab_fields")).fields[0].value).toBe("");

      // 人が「すべて反映」：「元に戻す」1回でまとめて戻る
      await ledger.getByRole("button", { name: "すべて反映" }).click();
      await expect.poll(async () => (await bridge.tool("tab_fields")).fields.map((f: { value: unknown }) => f.value)).toEqual(["Hanako", true]);
      expect((await bridge.tool("tab_read", { page: 1 })).text).toContain("Hanako");
      expect((await bridge.tool("tab_status")).document.requests[0]).toEqual({ edits: ["applied", "applied"] });
      await page.getByRole("button", { name: "元に戻す" }).click();
      await expect.poll(async () => (await bridge.tool("tab_fields")).fields.map((f: { value: unknown }) => f.value)).toEqual(["", false]);
      expect(await page.getByRole("button", { name: "元に戻す" }).isDisabled()).toBe(true);
      expect(s.problems.filter((p) => !/^(POST|PUT) http:\/\/127\.0\.0\.1:\d+\/_bridge\/(answer|close|file\/[a-f0-9]{32})$/.test(p))).toEqual([]);
      await s.context.close();
    } finally {
      bridge.close();
    }
  });

  it("does not offer a connection on pages the bridge did not serve, or after a reload until the human agrees again", async () => {
    const plain = await openApp(app);
    await plain.page.getByText("PDF", { exact: false }).first().waitFor();
    expect(await plain.page.getByRole("dialog", { name: "AI をこのタブにつなぐ" }).count()).toBe(0);
    await plain.context.close();

    const bridge = await startBridge();
    try {
      const { url } = await bridge.tool("tab_status");
      const s = await openApp({ ...app, url });
      await s.page.getByRole("dialog", { name: "AI をこのタブにつなぐ" }).getByRole("button", { name: "つなぐ" }).click();
      await expect.poll(async () => (await bridge.tool("tab_status")).connected).toBe(true);
      await s.page.reload();
      await expect.poll(async () => (await bridge.tool("tab_status")).connected).toBe(false);
      await s.page.getByRole("dialog", { name: "AI をこのタブにつなぐ" }).getByRole("button", { name: "つながない" }).click();
      expect(await bridge.tool("tab_status")).toMatchObject({ connected: false });
      expect(await s.page.getByRole("dialog", { name: "AI をこのタブにつなぐ" }).count()).toBe(0);
      await s.context.close();
    } finally {
      bridge.close();
    }
  });
});
