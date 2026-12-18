import { expect, it, vi } from "vitest";
import { empty, font, simple, square } from "../../../packages/core/test/helpers/truetype";
import { DocWorker } from "../src/edit/client";
import type { FromWorker, ToWorker } from "../src/edit/protocol";
import { makePdf } from "./helpers/app";

it("a real pending glyph is not a completed human save or a clean AI save", async () => {
  const a = simple([square(10, 0, 600, 700)]), b = simple([square(20, 0, 560, 700)]), c = simple([square(40, -200, 560, 720)]);
  const subset = font({ revision: 0x00050000, glyphs: [empty, a, b], advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
  const full = font({ revision: 0x00050000, glyphs: [empty, a, b, c], advances: [500, 667, 667, 611], cmap: [[3, 1, { 65: 1, 66: 2, 199: 3 }]] });
  const file = makePdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 24 Tf 20 100 Td (AB) Tj ET" },
    "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>",
    "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
    { dict: "", stream: Buffer.from(subset).toString("latin1") }]);
  type Reply = Extract<FromWorker, { type: "reply" }>;
  const wait = new Map<number, (reply: Reply) => void>();
  let held!: (id: number) => void;
  const lookup = new Promise<number>(resolve => { held = resolve; });
  const port = { onmessage: (_: { data: ToWorker }) => {}, postMessage(m: FromWorker) {
    if (m.type === "reply") wait.get(m.id)?.(m);
    if (m.type === "localFonts") held(m.id);
    if (m.type === "localFontData") queueMicrotask(() => port.onmessage({ data: { type: "localFontData", id: m.id, data: new Uint8Array(full).buffer } }));
  } };
  const ask = (m: ToWorker & { id: number }) => new Promise<Reply>(resolve => { wait.set(m.id, resolve); port.onmessage({ data: m }); });
  const op = (data: ToWorker) => port.onmessage({ data });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("self", port); vi.stubGlobal("queryLocalFonts", undefined);
  try {
    await import("../src/edit/worker");
    expect((await ask({ type: "load", id: 1, data: new Uint8Array(file), localFonts: true })).error).toBeUndefined();
    expect((await ask({ type: "start", id: 2, similar: false })).error).toBeUndefined();
    expect((await ask({ type: "render", id: 8, save: { skipClean: true } })).value).toEqual({ unchanged: true, revision: 0, content: 0 });
    op({ type: "call", seq: 1, method: "press", args: [0, [30, 105], 5, "caret"] });
    op({ type: "call", seq: 2, method: "moveToEdge", args: ["end", false] });
    op({ type: "call", seq: 3, method: "insert", args: ["Ç"] });
    const id = await lookup;
    expect((await ask({ type: "render", id: 3, save: { skipClean: true } })).error).toContain("確定");
    expect((await ask({ type: "render", id: 4, save: {} })).error).toContain("確定");
    const afterwards = ask({ type: "pageText", id: 5, index: 0 });
    op({ type: "localFonts", id, fonts: [{ postscriptName: "Test", fullName: "Test", family: "Test", index: 0 }] });
    expect((await afterwards).value).toBe("ABÇ");
    const saved = await ask({ type: "render", id: 6, save: { skipClean: true } });
    expect(saved.error).toBeUndefined();
    expect(saved.value).toMatchObject({ data: expect.any(Uint8Array), revision: 2, content: 2 });
    const display = (await ask({ type: "render", id: 7 })).value;
    expect(display).toMatchObject({ data: expect.any(Uint8Array), revision: 2, content: 2 });
    op({ type: "call", seq: 4, method: "saved", args: [2] });
    expect((await ask({ type: "render", id: 9, save: { skipClean: true } })).value).toEqual({ unchanged: true, revision: 2, content: 2 });
  } finally {
    vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules();
  }
});

it("proposals do not invalidate a write but direct apply, undo and accepting a proposal do", () => {
  class Port { postMessage() {} }
  vi.stubGlobal("Worker", Port);
  try {
    const w = new DocWorker();
    const guard = w.saveGuard();
    w.send({ type: "aiPropose", id: 1, by: "Test", edits: [] });
    expect(guard()).toBe(true);
    const mutating: ToWorker[] = [
      { type: "aiEdit", id: 2, edits: [] },
      { type: "aiUndo", id: 3, revision: 1 },
      { type: "proposalAccept", id: 4, ids: [1] },
    ];
    for (const command of mutating) {
      const current = w.saveGuard();
      w.send(command);
      expect(current()).toBe(false);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
