import { expect, it } from "vitest";
import { DocumentEditor, OutlineTable, PdfDocument, caretPalette, pageView, type EditableLine, type ViewChar } from "@pdf-editor/core";
import { OutlineStore, PageView, SessionClient, type DocWorker } from "../src/edit/client";
import { predictTyping } from "../src/edit/predict";
import type { Snapshot } from "../src/edit/session";
import { typingPalette } from "../src/edit/typing-palette";
import { empty, font, simple, square } from "../../../packages/core/test/helpers/truetype";
import { makePdf } from "./helpers/app";

function sample(extra = "", count = 1100) {
  const paths = Array.from({ length: count }, (_, i) => `${i % 50 * 5} ${Math.floor(i / 50) * 3} 2 1 re f`).join("\n");
  const glyphs = [empty, simple([square(20, 0, 590, 700)]), simple([square(40, 10, 550, 650)])];
  const embedded = font({ glyphs, advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
  return PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    { dict: "", stream: `BT /F 14 Tf 20 150 Td (ABBAAB) Tj ET\n${paths}\n${extra}` },
    "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>",
    "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
    { dict: "", stream: Buffer.from(embedded).toString("latin1") },
  ]));
}

const at = { line: 0, index: 0 };
const first: Snapshot = { revision: 0, content: 0, undoContent: null, redoContent: null, selection: { page: 0, anchor: at, focus: at }, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null, divided: [] };

function fixture(extra = "", count = 1100) {
  const editor = new DocumentEditor(sample(extra, count));
  const page = editor.page(0);
  const outlines = new OutlineTable();
  const data = pageView(page, [0], outlines);
  const palette = typingPalette(page, 0, 0, outlines, editor.encoders)!;
  const store = new OutlineStore();
  store.add(palette.outlines);
  const view = new PageView(data, 1, store);
  return { editor, page, data, palette, view };
}

it("preserves the full page's glyphs, advances and same-line limit but never predicts flow from an inline sample", () => {
  const { editor, page, palette, view } = fixture();
  expect(palette.inlineOnly).toBe(true);
  const table = new OutlineTable();
  pageView(page, [0], table);
  const complete = caretPalette(page, 0, 0, table, editor.encoders)!;
  expect(page.text.shapes).toHaveLength(1100);
  expect(palette.chars).toEqual(complete.chars);
  expect(palette.outlines).toEqual(complete.outlines);
  expect(palette.room).toEqual({ limit: complete.room!.limit, anchor: complete.room!.anchor });
  expect(palette.room!.limit).toBeGreaterThan(0);
  expect(predictTyping(first, view, palette, ["A"])?.snapshot.selection?.focus.index).toBe(1);
  // 使い切ったところで1字。折り返し自体は可能でも、予測ではなく正式な編集の答えを待つ。
  expect(predictTyping(first, view, palette, ["A"], palette.room!.limit)).toBeNull();
});

it("keeps a rule on the line and handles small pages as before", () => {
  expect(fixture("20 149 61 1 re f").palette.inlineOnly).toBeUndefined();
  expect(fixture("", 1).palette.inlineOnly).toBeUndefined();
});

it("does not replay a late palette over an edit already answered, or discard a real insert", () => {
  const { data, palette } = fixture("", 2);
  const sent: unknown[] = [];
  const link: Pick<DocWorker, "send" | "onSession"> = { onSession: null, send: (m) => sent.push(m) };
  const session = new SessionClient(link, first);
  link.onSession!({ type: "view", index: 0, view: { ...data, version: 1, base: null } });
  session.insert("A");
  session.insert("B");
  const snapshot = { ...first, revision: 2, dirty: true };
  link.onSession!({ type: "snapshot", seq: 2, snapshot, stale: [], views: [] });
  link.onSession!({ type: "palette", seq: 0, palette });
  expect(session.getSnapshot()).toBe(snapshot);
  expect(sent).toEqual(["A", "B"].map((text, i) => ({ type: "call", seq: i + 1, method: "insert", args: [text] })));
});

it("withdraws the previous preview when a later key no longer fits; both edits still go to the worker", () => {
  const { data, palette } = fixture("", 1);
  const sent: unknown[] = [];
  const link: Pick<DocWorker, "send" | "onSession"> = { onSession: null, send: (m) => sent.push(m) };
  const session = new SessionClient(link, first);
  link.onSession!({ type: "view", index: 0, view: { ...data, version: 1, base: null } });
  const limit = palette.chars.find(([t]) => t === "A")![1].advance;
  link.onSession!({ type: "palette", seq: 0, palette: { ...palette, inlineOnly: true, room: { anchor: "start", limit } } });
  session.insert("A");
  expect(session.getSnapshot().predicted).toBe(1);
  session.insert("A");
  expect(session.getSnapshot().predicted).toBeUndefined();
  expect(session.getSnapshot().selection).toEqual(first.selection);
  expect(session.page(0)?.lines).toEqual(data.lines);
  expect(sent).toEqual([1, 2].map((seq) => ({ type: "call", seq, method: "insert", args: ["A"] })));
});

it("does not leave an old prediction behind when the new sample arrives with less room", () => {
  const { data, palette } = fixture("", 1);
  const link: Pick<DocWorker, "send" | "onSession"> = { onSession: null, send: () => {} };
  const session = new SessionClient(link, first);
  link.onSession!({ type: "view", index: 0, view: { ...data, version: 1, base: null } });
  link.onSession!({ type: "palette", seq: 0, palette });
  session.insert("A");
  session.insert("B");
  expect(session.getSnapshot().predicted).toBe(2);
  const focus = { line: 0, index: 1 };
  const answer = { ...first, revision: 1, selection: { page: 0, anchor: focus, focus }, dirty: true };
  link.onSession!({ type: "snapshot", seq: 1, snapshot: answer, stale: [], views: [] });
  expect(session.getSnapshot().predicted).toBe(1);
  link.onSession!({ type: "palette", seq: 1, palette: { ...palette, index: 1, inlineOnly: true, room: { anchor: "start", limit: 0 } } });
  expect(session.getSnapshot()).toBe(answer);
  expect(session.page(0)?.lines).toEqual(data.lines);
});

it("moves the typed word to the head of the next line as the edit does, where the worker found that the line only wraps", () => {
  // 始まりぞろえの段落（埋め込みの書体：a・b・空白。大文字だけの行は見出しと読まれる）。いちばん長い行の終わりに打つと、打った語が次の行の頭へ移る。
  // 予測の2行の字の並びと位置は、実際の編集の答えと同じ
  const glyphs = [empty, simple([square(20, 0, 590, 700)]), simple([square(40, 10, 550, 650)]), empty];
  const embedded = font({ glyphs, advances: [500, 667, 667, 278], cmap: [[3, 1, { 32: 3, 97: 1, 98: 2 }]], post: [".notdef", "a", "b", "space"] });
  const widths = Array.from({ length: 67 }, (_, i) => (i === 0 ? 278 : i >= 65 ? 667 : 0)).join(" ");
  const load = () =>
    new DocumentEditor(PdfDocument.load(makePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
      { dict: "", stream: "BT /F 10 Tf 20 150 Td (ab ba ab ba ab ba ab ba) Tj 0 -12 Td (ab ba ab ba ab ba) Tj 0 -12 Td (abbabab ba ab ba) Tj 0 -12 Td (ab) Tj ET" },
      `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 32 /LastChar 98 /Widths [${widths}] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>`,
      "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
      { dict: "", stream: Buffer.from(embedded).toString("latin1") },
    ])));
  const editor = load();
  const page = editor.page(0);
  expect(page.paragraphs).toEqual([[0, 1, 2, 3]]);
  const end = page.lines[0]!.elements.length;
  const outlines = new OutlineTable();
  const palette = typingPalette(page, 0, end, outlines, editor.encoders)!;
  expect(palette.room!.wrap).toBeGreaterThan(0);
  const store = new OutlineStore();
  store.add(palette.outlines);
  const view = new PageView(pageView(page, [0, 1], outlines), 1, store);
  const at = { line: 0, index: end };
  const real: Snapshot = { ...first, selection: { page: 0, anchor: at, focus: at } };
  const origins = (v: { lines: readonly EditableLine[]; cellChars(l: number, k: number): readonly ViewChar[] | null }, l: number) =>
    v.lines[l]!.elements.flatMap((e, k) => (e.kind === "cell" ? (v.cellChars(l, k) ?? []) : [])).filter((c) => c.text.trim()).map((c) => [c.text, +c.matrix[4].toFixed(3), +c.matrix[5].toFixed(3)]);
  let wrapped = 0;
  // 次の行も折り返すほど打てば、予測しない
  for (let k = 1; k <= 8; k++) {
    const predicted = predictTyping(real, view, palette, Array(k).fill("a"));
    if (!predicted) break;
    const done = load();
    const r = done.page(0).edit(at, at, "a".repeat(k));
    const after = done.page(0);
    const answer = new PageView(pageView(after, [0, 1], new OutlineTable()), 2, new OutlineStore());
    for (const l of [0, 1]) expect(origins(predicted.view, l), `${k} a, line ${l}`).toEqual(origins(answer, l));
    const caret = predicted.snapshot.selection!.focus;
    expect(after.lines[caret.line]!.stops[caret.index], `${k}`).toBeCloseTo(r.caret[0], 3);
    if (caret.line === 1) wrapped++;
  }
  expect(wrapped).toBeGreaterThanOrEqual(2);
  expect(predictTyping(real, view, palette, Array(8).fill("a"))).toBeNull();
});
