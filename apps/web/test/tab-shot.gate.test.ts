// つないだ AI がページの一部を画像で見る（tab_shot、src/view/page-image.ts。docs/tab-bridge.md）。gate だけで走る。
// - 画像は MCP の image（PNG）で返り、範囲と幅の指定どおりの大きさ
// - 直した直後に頼んでも、直した後の版で描く（画面が描き終えるのを待つ）。元に戻せば元の画像
// - 範囲・ページの誤りは、次の手を添えて断る
// - 見取り図（tab_parts）：段落ごとの名前・場所（region と同じ測り方）・文の頭。その場所をそのまま region に渡せる。
//   名前と版で直せる（段落の全体も）。版が変われば古い名前は断る
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makePdf, openApp, startApp, waitRendered, type App } from "./helpers/app";
import { startBridge } from "./helpers/bridge";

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

const png = (data: string) => {
  const b = Buffer.from(data, "base64");
  return { signature: b.subarray(0, 8).toString("hex"), width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
};

it("shows the AI the part of the page it asks for, drawn after its own edit, and where each paragraph is", async () => {
  writeFileSync(join(docs, "letter.pdf"), makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 100 Td (Quick brown fox) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]));
  const bridge = await startBridge(docs, join(app.tmp, "dist"));
  try {
    const status = await bridge.tool("tab_status");
    const s = await openApp({ ...app, url: status.url }, { width: 700, height: 600 });
    const card = s.page.getByRole("dialog", { name: "AI をこのタブにつなぐ" });
    await card.getByLabel("直接直す").check();
    await card.getByRole("button", { name: "つなぐ" }).click();
    await expect.poll(async () => (await bridge.tool("tab_status")).connected).toBe(true);
    // つないだだけで、文書がなければ断る
    expect(await bridge.tool("tab_shot", { page: 1 })).toMatchObject({ issue: { code: "document" } });
    await bridge.tool("tab_open", { name: "letter.pdf" });
    await waitRendered(s.page, 1);

    // ページ全体（既定の幅 1000px）と、上の4分の1を幅 600px で
    const whole = await bridge.call("tab_shot", { page: 1 });
    expect(whole.isError).toBe(false);
    expect(whole.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(png(whole.content[0]!.data!)).toEqual({ signature: "89504e470d0a1a0a", width: 1000, height: 667 });
    expect(whole.structuredContent).toEqual({ page: 1, region: [0, 0, 1, 1], width: 1000, height: 667 });
    expect(JSON.parse(whole.content[1]!.text!)).toEqual(whole.structuredContent);
    const top = async () => (await bridge.call("tab_shot", { page: 1, region: [0, 0, 1, 0.5], width: 600 })).content[0]!.data!;
    const before = await top();
    expect(png(before)).toMatchObject({ width: 600, height: 200 });

    // 直した直後に頼んでも、直した後の版で描く。元に戻せば元の画像
    expect(await bridge.tool("tab_edit", { edits: [{ page: 1, find: "World", replace: "There" }] })).toMatchObject({ applied: 1 });
    const after = await top();
    expect(after).not.toBe(before);
    await bridge.tool("tab_undo");
    expect(await top()).toBe(before);

    // 見取り図：段落ごとの名前・場所・文の頭。場所は字のある所（ページ 300×200pt の 20pt 目から、上から 50pt の行）
    const map = await bridge.tool("tab_parts", { page: 1 });
    expect(map).toMatchObject({ page: 1, pages: 1, total: 2, parts: [{ name: "p1.b1", kind: "text", text: "Hello World", length: 11 }, { name: "p1.b2", text: "Quick brown fox", length: 15 }] });
    const [l, t, r, b] = map.parts[0].box as number[];
    expect(l).toBeGreaterThan(0.03);
    expect(l).toBeLessThan(20 / 300);
    expect(r).toBeGreaterThan(0.3);
    expect(r).toBeLessThan(0.45);
    expect(t).toBeLessThan(50 / 200 - 0.04);
    expect(b).toBeGreaterThan(50 / 200);
    expect(b).toBeLessThan(map.parts[1].box[1]);
    expect((await bridge.call("tab_shot", { page: 1, region: map.parts[0].box })).content[0]).toMatchObject({ type: "image" });
    expect(await bridge.tool("tab_parts", { page: 2 })).toMatchObject({ issue: { code: "page" } });

    // 部品の名前で直す：読んだ版の名前で。段落の文の全体も（find を省く）。版が変われば古い名前は断る
    expect(await bridge.tool("tab_edit", { version: map.version, edits: [{ part: "p1.b1", find: "o", occurrence: 2, replace: "0" }, { part: "p1.b2", replace: "Slow red cat" }] })).toMatchObject({ applied: 2, order: [2, 1] });
    expect((await bridge.tool("tab_read", { page: 1 })).text).toBe("Hello W0rld\nSlow red cat");
    expect(await bridge.tool("tab_edit", { version: map.version, edits: [{ part: "p1.b1", replace: "Hi" }] })).toMatchObject({ applied: 0, refused: { index: 1, code: "stale" } });
    await bridge.tool("tab_undo");

    // 誤った範囲・ページは断る
    expect(await bridge.tool("tab_shot", { page: 1, region: [0.5, 0, 0.4, 1] })).toMatchObject({ issue: { code: "region" } });
    expect(await bridge.tool("tab_shot", { page: 2 })).toMatchObject({ issue: { code: "page" } });
    expect(s.problems.filter((p) => !/^(POST|PUT) http:\/\/127\.0\.0\.1:\d+\/_bridge\/(answer|close|file\/[a-f0-9]{32})$/.test(p))).toEqual([]);
    await s.context.close();
  } finally {
    bridge.close();
  }
}, 120_000);
