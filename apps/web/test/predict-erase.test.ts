import { expect, it } from "vitest";
import { DocumentEditor, OutlineTable, PdfDocument, pageView } from "@pdf-editor/core";
import { OutlineStore, PageView, SessionClient, type DocWorker } from "../src/edit/client";
import { lineString } from "../src/edit/lines";
import { predictErase } from "../src/edit/predict";
import type { Snapshot } from "../src/edit/session";
import { typingPalette } from "../src/edit/typing-palette";
import { empty, font, simple, square } from "../../../packages/core/test/helpers/truetype";
import { makePdf } from "./helpers/app";

function sample(text: string) {
  const glyphs = [empty, simple([square(20, 0, 590, 700)]), simple([square(40, 10, 550, 650)])];
  const embedded = font({ glyphs, advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
  return PdfDocument.load(
    makePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
      { dict: "", stream: `BT /F 14 Tf 20 150 Td (${text}) Tj ET` },
      "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>",
      "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
      { dict: "", stream: Buffer.from(embedded).toString("latin1") },
    ]),
  );
}

function fixture(text: string, index: number) {
  const editor = new DocumentEditor(sample(text));
  const page = editor.page(0);
  const outlines = new OutlineTable();
  const data = pageView(page, [0], outlines);
  const palette = typingPalette(page, 0, index, outlines, editor.encoders)!;
  const store = new OutlineStore();
  store.add(data.outlines);
  store.add(palette.outlines);
  const at = { line: 0, index };
  const real: Snapshot = { revision: 0, content: 0, undoContent: null, redoContent: null, selection: { page: 0, anchor: at, focus: at }, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null };
  return { editor, page, data, palette, view: new PageView(data, 1, store), real };
}

it("predicts the line that Backspace leaves, in the same place as the editor's erase", () => {
  for (const index of [6, 3]) {
    const { editor, palette, view, real } = fixture("ABBAAB", index);
    const p = predictErase(real, view, palette)!;
    expect(p).not.toBeNull();
    const erased = editor.page(0).erase({ line: 0, index }, -1);
    expect(erased.changed).toBe(true);
    const after = editor.page(0).lines[0]!;
    const predicted = p.view.lines[0]!;
    expect(lineString(predicted)).toBe(lineString(after));
    predicted.stops.forEach((s, i) => expect(s).toBeCloseTo(after.stops[i]!, 3));
    expect(p.snapshot.selection?.focus).toEqual(erased.position);
    expect(p.snapshot.predicted).toBe(1);
    // 消す前の行の字形を消し、予測の行を描く
    expect(p.snapshot.echo?.covers.length).toBe(1);
    expect([...p.snapshot.echo!.fresh.values()]).toEqual([1]);
  }
});

it("does not predict erasing the only character left, or with a palette of another caret", () => {
  const one = fixture("A", 1);
  expect(predictErase(one.real, one.view, one.palette)).toBeNull();
  const other = fixture("ABBAAB", 6);
  expect(predictErase(other.real, other.view, { ...other.palette, index: 5 })).toBeNull();
});

it("shows the erase before the worker answers, keeps it through later keys, and drops it at the answer", () => {
  const { palette, data, real } = fixture("ABBAAB", 6);
  const calls: unknown[] = [];
  const link: Pick<DocWorker, "send" | "onSession"> = { onSession: null, send: (m) => calls.push(m) };
  const client = new SessionClient(link, real);
  link.onSession!({ type: "view", index: 0, view: { ...data, version: 1, base: null } });
  link.onSession!({ type: "palette", seq: 0, palette });
  client.remove(-1);
  expect(lineString(client.page(0)!.lines[0]!)).toBe("ABBAA");
  expect(client.getSnapshot().predicted).toBe(1);
  // 答えを待つあいだの次の打鍵：予測しないが、消した予測は映したまま
  client.insert("A");
  expect(lineString(client.page(0)!.lines[0]!)).toBe("ABBAA");
  expect(calls.filter((c) => (c as { type: string }).type === "call").map((c) => (c as { method: string }).method)).toEqual(["remove", "insert"]);
  // 消した操作の答え：届いた状態を見せる
  const answered: Snapshot = { ...real, revision: 1, selection: { page: 0, anchor: { line: 0, index: 5 }, focus: { line: 0, index: 5 } } };
  link.onSession!({ type: "snapshot", snapshot: answered, views: [], stale: [], seq: 1 });
  expect(client.getSnapshot().predicted).toBeUndefined();
  expect(client.getSnapshot().revision).toBe(1);
});

function multiLineFixture(lines: readonly string[], line: number, index: number) {
  const glyphs = [empty, simple([square(20, 0, 590, 700)]), simple([square(40, 10, 550, 650)]), simple([square(20, 0, 200, 700)]), empty];
  const embedded = font({ glyphs, advances: [500, 667, 667, 250, 278], cmap: [[3, 1, { 32: 4, 97: 1, 98: 2, 105: 3 }]], post: [".notdef", "a", "b", "i", "space"] });
  const widths = Array.from({ length: 74 }, (_, i) => (i === 0 ? 278 : i === 73 ? 250 : i === 65 || i === 66 ? 667 : 0)).join(" ");
  const stream = `BT /F 10 Tf 20 150 Td ${lines.map((t, k) => `${k > 0 ? "0 -12 Td " : ""}(${t}) Tj`).join(" ")} ET`;
  const doc = PdfDocument.load(
    makePdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
      { dict: "", stream },
      `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 32 /LastChar 105 /Widths [${widths}] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>`,
      "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>",
      { dict: "", stream: Buffer.from(embedded).toString("latin1") },
    ]),
  );
  const editor = new DocumentEditor(doc);
  const page = editor.page(0);
  const outlines = new OutlineTable();
  const data = pageView(page, [0, 1], outlines);
  const palette = typingPalette(page, line, index, outlines, editor.encoders)!;
  const store = new OutlineStore();
  store.add(data.outlines);
  store.add(palette.outlines);
  const at = { line, index };
  const real: Snapshot = { revision: 0, content: 0, undoContent: null, redoContent: null, selection: { page: 0, anchor: at, focus: at }, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null };
  return { editor, page, data, palette, view: new PageView(data, 1, store), real };
}

it("predicts Backspace even when the next line's first word looks narrower than room.limit + width, if core keeps other lines unchanged", () => {
  const { editor, palette, view, real } = multiLineFixture(["ab ba ab ba", "ab bababa ab ba bababa", "ab ba"], 0, "ab ba ab ba".length);
  expect(palette.room!.erase).toBe("start");
  const next = view.lines[1]!;
  const k = next.elements.findIndex((e) => e.kind === "gap" || /^\s+$/u.test(e.text));
  const word = next.stops[k < 0 ? next.elements.length : k]! - next.stops[0]!;
  const width = view.lines[0]!.stops[11]! - view.lines[0]!.stops[10]!;
  // 見かけ上の余白より次の行の最初の語が狭くても、core の確認（room.erase）があれば予測する
  expect(word).toBeLessThanOrEqual(palette.room!.limit + width);
  const p = predictErase(real, view, palette)!;
  expect(p).not.toBeNull();
  const erased = editor.page(0).erase({ line: 0, index: 11 }, -1);
  expect(erased.changed).toBe(true);
  expect(lineString(p.view.lines[0]!)).toBe(lineString(editor.page(0).lines[0]!));
  p.view.lines[0]!.stops.forEach((s, i) => expect(s).toBeCloseTo(editor.page(0).lines[0]!.stops[i]!, 3));
  expect(p.snapshot.selection?.focus).toEqual(erased.position);
});

it("does not predict Backspace when core moves another line or refuses (room.erase === false), and uses room.erase as anchor", () => {
  const pulling = multiLineFixture(["ba ba ab ba", "i ba ba ab"], 0, "ba ba ab ba".length);
  expect(pulling.palette.room!.erase).toBe(false);
  expect(predictErase(pulling.real, pulling.view, pulling.palette)).toBeNull();

  const one = fixture("ABBAAB", 6);
  expect(predictErase(one.real, one.view, { ...one.palette, room: { ...one.palette.room!, erase: false } })).toBeNull();

  // limit === 0・anchor: "start" でも、room.erase の寄せ方（"end"）で予測する
  const endPred = predictErase(one.real, one.view, { ...one.palette, room: { limit: 0, anchor: "start", erase: "end" } })!;
  expect(endPred).not.toBeNull();
  const width = one.view.lines[0]!.stops[6]! - one.view.lines[0]!.stops[5]!;
  expect(endPred.view.lines[0]!.stops[0]).toBeCloseTo(one.view.lines[0]!.stops[0]! + width, 3);
  expect(endPred.view.lines[0]!.stops.at(-1)).toBeCloseTo(one.view.lines[0]!.stops.at(-1)!, 3);
});
