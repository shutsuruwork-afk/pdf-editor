import { expect, it, vi } from "vitest";
import { DocumentEditor, lineText, PdfDocument } from "@pdf-editor/core";
import { PdfBuilder, enc } from "../../../packages/core/test/helpers/build";
import { empty, font, simple, square } from "../../../packages/core/test/helpers/truetype";
import type { FromWorker, ToWorker } from "../src/edit/protocol";

const passphrase = "test pending glyph recovery";
const slot = vi.hoisted(() => ({
  bytes: new Uint8Array<ArrayBuffer>(new ArrayBuffer(0)),
  sealed: undefined as Promise<Uint8Array<ArrayBuffer>> | undefined,
}));

vi.mock("../src/edit/recovery-slot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/edit/recovery-slot")>();
  const secret = await actual.recoveryKey(passphrase, new Uint8Array(16).fill(1));
  const file = {
    getSize: () => slot.bytes.length,
    truncate: (n: number) => { slot.bytes = slot.bytes.slice(0, n); },
    flush: () => {},
    close: () => {},
    write: (bytes: Uint8Array<ArrayBuffer>) => { slot.bytes = bytes.slice(); return bytes.length; },
  };
  return {
    ...actual,
    deviceRecoveryKey: async () => secret,
    recoverySlot: async () => new actual.RecoverySlot(file as unknown as FileSystemSyncAccessHandle),
    sealRecovery: (...args: Parameters<typeof actual.sealRecovery>) => (slot.sealed = actual.sealRecovery(...args)),
  };
});

function draft() {
  const A = simple([square(10, 0, 600, 700)]);
  const B = simple([square(20, 0, 560, 700)]);
  const C = simple([square(40, -200, 560, 720)]);
  const subset = font({ glyphs: [empty, A, B], advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
  const full = font({ glyphs: [empty, A, B, C], advances: [500, 667, 667, 611], cmap: [[3, 1, { 65: 1, 66: 2, 0xc7: 3 }]] });
  const pdf = new PdfBuilder();
  pdf.obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>")
    .stream(4, "", enc("BT /F1 24 Tf 20 100 Td (AB) Tj ET"))
    .obj(5, "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>")
    .obj(6, "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>")
    .stream(7, "", subset)
    .xrefTable("<< /Size 8 /Root 1 0 R >>");
  return { source: Uint8Array.from(pdf.bytes()), full: Uint8Array.from(full) };
}

it("does not restore the earlier paper while a glyph is being fetched, and resumes at the accepted paper", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sent: FromWorker[] = [];
  const last = <T extends FromWorker["type"]>(type: T) =>
    [...sent].reverse().find((m): m is Extract<FromWorker, { type: T }> => m.type === type);
  const worker = { postMessage: (message: FromWorker) => sent.push(message), onmessage: (_e: { data: ToWorker }) => {} };
  vi.stubGlobal("self", worker);
  const send = (data: ToWorker) => worker.onmessage({ data });
  const { source, full } = draft();
  try {
    await import("../src/edit/worker");
    const { openRecovery, recoveryFingerprint } = await import("../src/edit/recovery-slot");
    send({ type: "load", id: 90, data: source, localFonts: true });
    send({ type: "start", id: 91, similar: false });
    await vi.waitFor(() => expect(sent.find((m) => m.type === "reply" && m.id === 91)).toBeDefined());
    send({ type: "recoveryEnable", id: 92 });
    await vi.waitFor(() => expect(sent).toContainEqual({ type: "reply", id: 92, value: true }));
    send({ type: "call", seq: 1, method: "press", args: [0, [30, 108], 5, "caret"] });
    send({ type: "call", seq: 2, method: "moveToEdge", args: ["end", false] });
    send({ type: "call", seq: 3, method: "insert", args: ["A"] });
    expect(last("snapshot")?.snapshot.revision).toBe(1);
    // 版1の復旧がまだ時刻待ちの間に、別の入力がフォントを待ち始める。
    send({ type: "call", seq: 4, method: "insert", args: ["Ç"] });
    const requested = last("localFonts");
    expect(requested?.postscriptNames).toEqual(["Test"]);
    await vi.advanceTimersByTimeAsync(1300);
    expect(slot.sealed).toBeUndefined();
    expect(slot.bytes.length).toBe(0);

    send({ type: "localFonts", id: requested!.id, fonts: [{ index: 0, family: "Test", fullName: "Test", postscriptName: "Test" }] });
    await vi.waitFor(() => expect(sent.some((m) => m.type === "localFontData")).toBe(true));
    const fontRequest = last("localFontData")!;
    send({ type: "localFontData", id: fontRequest.id, data: full.buffer });
    await vi.waitFor(() => expect(last("snapshot")?.snapshot.revision).toBe(3));
    await vi.advanceTimersByTimeAsync(700);
    expect(slot.sealed).toBeDefined();
    await slot.sealed;
    const restored = await openRecovery(slot.bytes, await recoveryFingerprint(source), passphrase);
    const lines = new DocumentEditor(PdfDocument.load(restored)).page(0).lines;
    expect(lines.map(lineText)).toEqual(["ABAÇ"]);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
