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
  const real: Snapshot = { revision: 0, content: 0, undoContent: null, redoContent: null, selection: { page: 0, anchor: at, focus: at }, ghost: null, notice: null, canUndo: false, canRedo: false, dirty: false, echo: null, divided: [] };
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
