// 人が見ているタブにつなぐ橋渡し（scripts/bridge/tab.mjs、docs/tab-bridge.md）：つなげる相手の確かめ方。
// 本物のタブとの往復は apps/web の tab-bridge.gate.test.ts。ここは、ブラウザの代わりに HTTP で頼み、断ることを確かめる。
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
// @ts-expect-error 型のない .mjs（MCP の入口と同じものを試す）
import { options, tabBridge } from "../scripts/bridge/tab.mjs";
// @ts-expect-error 型のない .mjs
import { serve } from "../scripts/bridge/stdio.mjs";
import { PassThrough } from "node:stream";

type Bridge = { url: string; code: string; call: (name: string, args: object) => Promise<any>; spec: { onClient: (c: object) => void }; close: () => void };

let dir: string;
let bridge: Bridge;
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tab-bridge-"));
  mkdirSync(join(dir, "app/assets"), { recursive: true });
  writeFileSync(join(dir, "app/index.html"), '<!doctype html><html><head><script type="module" src="/pdf-editor/assets/a.js"></script></head><body></body></html>');
  writeFileSync(join(dir, "app/assets/a.js"), "export {}");
  mkdirSync(join(dir, "docs/sub"), { recursive: true });
  writeFileSync(join(dir, "docs/a.pdf"), "%PDF-1.7 a");
  writeFileSync(join(dir, "docs/sub/b.PDF"), "%PDF-1.7 b");
  writeFileSync(join(dir, "docs/notes.txt"), "no");
  writeFileSync(join(dir, "secret.pdf"), "%PDF-1.7 secret");
  symlinkSync(join(dir, "secret.pdf"), join(dir, "docs/link.pdf"));
  bridge = await tabBridge(options(["--allow", join(dir, "docs"), "--app", join(dir, "app")]));
});
afterEach(() => {
  bridge?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 橋渡しへの HTTP の頼み（ブラウザが付ける Sec-Fetch-Site と Host を、試しごとに変える） */
function http(path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string; res: IncomingMessage }> {
  const u = new URL(bridge.url);
  return new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port: u.port, path, method, headers: { host: u.host, ...headers } }, (res) => {
      if (res.headers["content-type"] === "text/event-stream") return done({ status: res.statusCode!, headers: res.headers, body: "", res });
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString("utf8"), res }));
    });
    req.on("error", fail);
    req.end(body);
  });
}
const same = { "sec-fetch-site": "same-origin" };
const pageKey = async () => /content="([a-f0-9]{32})"/.exec((await http("/pdf-editor/")).body)![1]!;

/** つないだタブの代わり：頼みを受け取り、answer で答える */
const connect = (save = false) => connectWith(save ? "&save=1" : "");
async function connectWith(query: string) {
  const r = await http(`/_bridge/events?key=${await pageKey()}${query}`, { headers: same });
  expect(r.status).toBe(200);
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  let text = "";
  let session = "";
  r.res.setEncoding("utf8");
  r.res.on("data", (c: string) => {
    text += c;
    for (let i; (i = text.indexOf("\n\n")) >= 0; text = text.slice(i + 2)) {
      const block = text.slice(0, i);
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (!data) continue;
      if (block.startsWith("event: hello")) session = JSON.parse(data).session;
      else queue.push(JSON.parse(data));
      wake?.();
    }
  });
  const next = async () => {
    while (!queue.length) await new Promise<void>((w) => (wake = w));
    return queue.shift();
  };
  while (!session) await new Promise((w) => setTimeout(w, 5));
  const auth = { ...same, "x-bridge-session": session };
  const answer = (body: object) => http("/_bridge/answer", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { r, next, answer, auth, session };
}

it("refuses to start without an allowed folder or with unknown flags", () => {
  expect(() => options([])).toThrow();
  expect(() => options(["--allow"])).toThrow();
  expect(() => options(["--allow", dir, "--save"])).toThrow();
  expect(() => options(["--allow", dir, "--port", "99999"])).toThrow();
});

it("serves the app with a single-use key, the AI's escaped name and the pairing code, and refuses framing", async () => {
  bridge.spec.onClient({ name: 'Evil"><script>x</script>', version: "1" });
  const r = await http("/pdf-editor/");
  expect(r.status).toBe(200);
  expect(r.headers["x-frame-options"]).toBe("DENY");
  expect(r.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(r.headers["cache-control"]).toBe("no-store");
  expect(r.body).toContain(`data-code="${bridge.code}"`);
  expect(r.body).not.toContain("<script>x</script>");
  expect(r.body).toContain("Evil&#34;&#62;&#60;script&#62;");
  expect((await http("/pdf-editor/assets/a.js")).status).toBe(200);
  for (const p of ["/pdf-editor/../secret.pdf", "/pdf-editor/%2e%2e/secret.pdf", "/pdf-editor/assets/../../secret.pdf", "/secret.pdf"]) {
    expect((await http(p)).status, p).toBe(404);
  }
  expect((await http("/pdf-editor/", { method: "POST" })).status).toBe(405);
});

it("accepts a connection only from its own page: same origin, its Host, an unused key", async () => {
  const key = await pageKey();
  // 名前を付け替えた別の出どころ（DNS の付け替え）
  expect((await http(`/_bridge/events?key=${key}`, { headers: { ...same, host: "evil.example:80" } })).status).toBe(421);
  // ほかのページ・ブラウザの外
  expect((await http(`/_bridge/events?key=${key}`, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  expect((await http(`/_bridge/events?key=${key}`)).status).toBe(403);
  expect((await http(`/_bridge/events?key=${"0".repeat(32)}`, { headers: same })).status).toBe(403);
  const ok = await http(`/_bridge/events?key=${key}`, { headers: same });
  expect(ok.status).toBe(200);
  ok.res.destroy();
  await new Promise((w) => setTimeout(w, 50));
  // 鍵は1回きり
  expect((await http(`/_bridge/events?key=${key}`, { headers: same })).status).toBe(403);
});

it("lets one tab at a time connect, and answers only with that tab's session", async () => {
  const tab = await connect();
  expect((await http(`/_bridge/events?key=${await pageKey()}`, { headers: same })).status).toBe(409);
  expect((await http("/_bridge/answer", { method: "POST", headers: { ...same, "x-bridge-session": "0".repeat(32) }, body: "{}" })).status).toBe(403);
  expect((await http("/_bridge/answer", { method: "POST", headers: { "x-bridge-session": tab.session }, body: "{}" })).status).toBe(403);
  const status = bridge.call("tab_status", {});
  const m = await tab.next();
  expect(m).toMatchObject({ op: "status" });
  expect((await tab.answer({ id: m.id, value: { document: { name: "a.pdf", pages: 1 } } })).status).toBe(204);
  expect(await status).toMatchObject({ connected: true, code: bridge.code, edit: "off", document: { name: "a.pdf" } });
  // 同じ頼みに2度は答えられない
  expect((await tab.answer({ id: m.id, value: {} })).status).toBe(409);
});

it("opens only allowed PDFs by name, never a path, a symlink or another file type", async () => {
  expect(await bridge.call("tab_files", {})).toEqual({ files: ["a.pdf", "sub/b.PDF"], total: 2 });
  await expect(bridge.call("tab_open", { name: "a.pdf" })).rejects.toMatchObject({ info: { code: "tab" } });
  const tab = await connect();
  for (const name of [join(dir, "secret.pdf"), "../secret.pdf", "link.pdf", "notes.txt", "sub/../a.pdf"]) {
    await expect(bridge.call("tab_open", { name }), name).rejects.toMatchObject({ info: { code: "file" } });
  }
  await expect(bridge.call("tab_open", { name: "a.pdf", path: "/etc" })).rejects.toMatchObject({ info: { code: "input" } });
  const opening = bridge.call("tab_open", { name: "sub/b.PDF" });
  const m = await tab.next();
  expect(m).toMatchObject({ op: "open", name: "b.PDF" });
  expect((await http(`/_bridge/file/${m.file}`, { headers: same })).status).toBe(403);
  const got = await http(`/_bridge/file/${m.file}`, { headers: tab.auth });
  expect(got.body).toBe("%PDF-1.7 b");
  expect(got.headers.etag).toBe(`"${sha("%PDF-1.7 b")}"`);
  expect((await http(`/_bridge/file/${"0".repeat(32)}`, { headers: tab.auth })).status).toBe(404);
  await tab.answer({ id: m.id, value: { document: { name: "b.PDF", pages: 1 } } });
  expect(await opening).toEqual({ document: { name: "b.PDF", pages: 1 } });
});

it("writes the opened file only over the content the tab last read, and saves only when the human allowed it", async () => {
  let tab = await connect();
  await expect(bridge.call("tab_save", {})).rejects.toMatchObject({ info: { code: "permission" } });
  const opening = bridge.call("tab_open", { name: "a.pdf" });
  const m = await tab.next();
  await tab.answer({ id: m.id, value: {} });
  await opening;
  const path = join(dir, "docs/a.pdf");
  const put = (etag: string | null, body = "%PDF-1.7 new") => http(`/_bridge/file/${m.file}`, { method: "PUT", headers: { ...tab.auth, ...(etag && { "if-match": `"${etag}"` }) }, body });
  expect((await put(null)).status).toBe(428);
  expect((await put(sha("other"))).status).toBe(412);
  expect(readFileSync(path, "utf8")).toBe("%PDF-1.7 a");
  const r = await put(sha("%PDF-1.7 a"));
  expect(r.status).toBe(204);
  expect(readFileSync(path, "utf8")).toBe("%PDF-1.7 new");
  expect(r.headers.etag).toBe(`"${sha("%PDF-1.7 new")}"`);
  // 人がタブを閉じたら、待っている頼みは断られ、ファイルにも届かない
  const reading = bridge.call("tab_read", { page: 1 });
  await tab.next();
  tab.r.res.destroy();
  await expect(reading).rejects.toMatchObject({ info: { code: "tab" } });
  expect((await put(sha("%PDF-1.7 new"), "late")).status).toBe(403);
  // 保存を任せてつなぎ直せば、保存を頼める
  tab = await connect(true);
  const saving = bridge.call("tab_save", {}).catch((x: any) => x.info);
  const s = await tab.next();
  expect(s).toMatchObject({ op: "save" });
  await tab.answer({ id: s.id, issue: { code: "unsaved", next: "x".repeat(900) } });
  const e = await saving;
  expect(e.code).toBe("unsaved");
  expect(e.next.length).toBe(500);
});

it("passes direct edits to the tab only when the human allowed them, and checks their shape first", async () => {
  let tab = await connect();
  const edits = [{ page: 1, find: "a", replace: "b", occurrence: 2 }];
  await expect(bridge.call("tab_edit", { edits })).rejects.toMatchObject({ info: { code: "direct" } });
  await expect(bridge.call("tab_undo", {})).rejects.toMatchObject({ info: { code: "direct" } });
  tab.r.res.destroy();
  await new Promise((w) => setTimeout(w, 50));
  const r = await http(`/_bridge/events?key=${await pageKey()}&edit=1`, { headers: same });
  expect(r.status).toBe(200);
  r.res.destroy();
  await new Promise((w) => setTimeout(w, 50));
  for (const bad of [[], [{ page: 0, find: "a", replace: "b" }], [{ page: 1, find: "", replace: "b" }], [{ page: 1, find: "a" }], [{ page: 1, find: "a", replace: "b", path: "/x" }]]) {
    await expect(bridge.call("tab_edit", { edits: bad }), JSON.stringify(bad)).rejects.toMatchObject({ info: { code: "input" } });
  }
  tab = await connectWith("&edit=1");
  const editing = bridge.call("tab_edit", { edits });
  const m = await tab.next();
  expect(m).toMatchObject({ op: "edit", edits });
  await tab.answer({ id: m.id, value: { applied: 1 } });
  expect(await editing).toEqual({ applied: 1 });
});

it("lists form fields for anyone connected, and passes fills only when the human allowed edits", async () => {
  let tab = await connect();
  const listing = bridge.call("tab_fields", { page: 2 });
  const asked = await tab.next();
  expect(asked).toMatchObject({ op: "fields", page: 2, offset: 0, limit: 50 });
  await tab.answer({ id: asked.id, value: { fields: [], total: 0 } });
  expect(await listing).toEqual({ fields: [], total: 0 });
  const fills = [{ name: "topmostSubform[0].Page1[0].TaxpayerName[0]", value: "Hanako" }, { name: "agree", checked: true }, { name: "langs", values: ["en"] }];
  await expect(bridge.call("tab_fill", { fills })).rejects.toMatchObject({ info: { code: "direct" } });
  for (const bad of [[], [{ value: "x" }], [{ name: "", value: "x" }], [{ name: "a", checked: "yes" }], [{ name: "a", value: "x", path: "/x" }]]) {
    await expect(bridge.call("tab_fill", { fills: bad }), JSON.stringify(bad)).rejects.toMatchObject({ info: { code: "input" } });
  }
  tab.r.res.destroy();
  await new Promise((w) => setTimeout(w, 50));
  tab = await connectWith("&edit=1");
  const filling = bridge.call("tab_fill", { fills });
  const m = await tab.next();
  expect(m).toMatchObject({ op: "fill", fills });
  await tab.answer({ id: m.id, value: { applied: 3 } });
  expect(await filling).toEqual({ applied: 3 });
});

it("shows part of a page as a PNG to anyone connected, and passes only a PNG on", async () => {
  const tab = await connect();
  for (const bad of [{}, { page: 0 }, { page: 1, region: [0, 0, 1] }, { page: 1, region: [0, 0, 1.5, 1] }, { page: 1, width: 50 }, { page: 1, width: 3000 }, { page: 1, path: "/x" }]) {
    await expect(bridge.call("tab_shot", bad), JSON.stringify(bad)).rejects.toMatchObject({ info: { code: "input" } });
  }
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString("base64");
  const whole = bridge.call("tab_shot", { page: 2 });
  let m = await tab.next();
  expect(m).toMatchObject({ op: "shot", page: 2, region: [0, 0, 1, 1], width: 1000 });
  await tab.answer({ id: m.id, value: { page: 2, width: 1000, height: 1294, image: png } });
  expect(await whole).toEqual({ page: 2, width: 1000, height: 1294, image: png });
  // タブの答えが PNG でなければ、AI に渡さない
  for (const image of [undefined, "PHN2Zz4=", "iVBORw0KGgo<script>"]) {
    const shot = expect(bridge.call("tab_shot", { page: 1, region: [0.5, 0, 1, 0.25], width: 400 })).rejects.toMatchObject({ info: { code: "local" } });
    m = await tab.next();
    expect(m).toMatchObject({ op: "shot", page: 1, region: [0.5, 0, 1, 0.25], width: 400 });
    await tab.answer({ id: m.id, value: { page: 1, image } });
    await shot;
  }
  // MCP では画像の中身と、残りの文字に分けて返す
  const input = new PassThrough(), output = new PassThrough();
  const lines: any[] = [];
  output.setEncoding("utf8").on("data", (d: string) => lines.push(...d.trim().split("\n").map((l) => JSON.parse(l))));
  const served = serve(bridge.call, input, output, bridge.spec);
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "tab_shot", arguments: { page: 1 } } }) + "\n");
  m = await tab.next();
  await tab.answer({ id: m.id, value: { page: 1, region: [0, 0, 1, 1], width: 1000, height: 1294, image: png } });
  input.end();
  await served;
  const result = lines.find((l) => l.id === 2).result;
  expect(result).toEqual({
    isError: false,
    content: [{ type: "image", data: png, mimeType: "image/png" }, { type: "text", text: JSON.stringify({ page: 1, region: [0, 0, 1, 1], width: 1000, height: 1294 }) }],
    structuredContent: { page: 1, region: [0, 0, 1, 1], width: 1000, height: 1294 },
  });
});

it("maps a page into parts for anyone connected", async () => {
  const tab = await connect();
  for (const bad of [{}, { page: 0 }, { page: 1, limit: 0 }, { page: 1, path: "/x" }]) {
    await expect(bridge.call("tab_parts", bad), JSON.stringify(bad)).rejects.toMatchObject({ info: { code: "input" } });
  }
  const mapping = bridge.call("tab_parts", { page: 3 });
  const m = await tab.next();
  expect(m).toMatchObject({ op: "parts", page: 3, offset: 0, limit: 100 });
  const value = { page: 3, pages: 3, parts: [{ name: "p3.b1", kind: "text", box: [0.1, 0.1, 0.9, 0.2], text: "Hello", length: 5 }], offset: 0, total: 1 };
  await tab.answer({ id: m.id, value });
  expect(await mapping).toEqual(value);
});

it("passes edits that name a part with the version they were read in, never mixed with page and find", async () => {
  const tab = await connectWith("&edit=1");
  const bad = [
    { edits: [{ part: "p1.b2", replace: "x" }, { page: 1, find: "a", replace: "b" }], version: 3 },
    { edits: [{ part: "p1.b2", page: 1, replace: "x" }], version: 3 },
    { edits: [{ page: 1, replace: "x" }] },
    { edits: [{ page: 1, find: "a", replace: "b" }], version: 3 },
    { edits: [{ part: "p0.b1", replace: "x" }], version: 3 },
    { edits: [{ part: "../p1.b1", replace: "x" }], version: 3 },
    { edits: [{ part: "p1.b1", replace: "x" }], version: -1 },
  ];
  for (const args of bad.slice(1)) await expect(bridge.call("tab_edit", args), JSON.stringify(args)).rejects.toMatchObject({ info: { code: "input" } });
  // 混ぜた依頼は、形はよいのでタブが断る（どれが名前で指したかはタブが見る）
  const mixed = expect(bridge.call("tab_edit", bad[0]!)).rejects.toMatchObject({ info: { code: "mixed" } });
  let m = await tab.next();
  expect(m).toMatchObject({ op: "edit", ...bad[0] });
  await tab.answer({ id: m.id, issue: { code: "mixed", next: "別の依頼に" } });
  await mixed;
  const named = bridge.call("tab_edit", { edits: [{ part: "p2.b3", find: "Hello", replace: "Hi" }, { part: "p2.b1", replace: "Whole" }], version: 7 });
  m = await tab.next();
  expect(m).toMatchObject({ op: "edit", version: 7, edits: [{ part: "p2.b3", find: "Hello", replace: "Hi" }, { part: "p2.b1", replace: "Whole" }] });
  await tab.answer({ id: m.id, value: { applied: 2, order: [1, 2] } });
  expect(await named).toEqual({ applied: 2, order: [1, 2] });
});
