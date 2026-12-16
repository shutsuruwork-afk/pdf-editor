import { describe, expect, it } from "vitest";
import { linePoint, pageView, PdfDocument } from "@pdf-editor/core";
import { OutlineStore, PageView, SessionClient, type DocWorker } from "../src/edit/client";
import { lineString } from "../src/edit/lines";
import { navLine } from "../src/edit/navigate";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

const words = [
  "The first line of ordinary body text spans this area.",
  "Second line is slightly shorter in this report.",
  "The third line at the same margin should not jump in.",
  "The fourth line takes part in the navigation check.",
];

function fixture() {
  const bytes = makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    { dict: "", stream: "BT /F 10 Tf " + words.map((word, i) => `1 0 0 1 72 ${720 - i * 14} Tm (${word}) Tj`).join("\n") + " ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>",
  ]);
  const session = new EditSession(PdfDocument.load(bytes));
  const page = session.page(0)!;
  expect(page.paragraphs).toEqual([[0, 1], [2, 3]]);
  return { session, page };
}

function place(session: EditSession, row: number) {
  const line = session.page(0)!.lines[row]!;
  const stop = line.stops.at(-1)!;
  session.press(0, linePoint(line, stop, line.baseline - line.ascent / 2), 1, "caret");
  expect(session.getSnapshot().selection?.focus).toEqual({ line: row, index: line.elements.length });
}

describe("an arrow along the line feed stays in the current paragraph", () => {
  it("does not skip a short line and insert into the following paragraph", () => {
    const { session, page } = fixture();
    place(session, 0);
    session.moveLine(1);
    expect(session.getSnapshot().selection?.focus).toEqual({ line: 1, index: page.lines[1]!.elements.length });
    session.insert("X");
    expect(session.page(0)!.lines.map(lineString)).toEqual([words[0], words[1] + "X", words[2], words[3]]);
    session.undo();
    expect(session.page(0)!.lines.map(lineString)).toEqual(words);
    session.redo();
    expect(session.page(0)!.lines.map(lineString)).toEqual([words[0], words[1] + "X", words[2], words[3]]);
  });

  it("shows the same adjacent-line shift selection before the worker has replied", () => {
    const { session, page } = fixture();
    place(session, 0);
    const calls: unknown[] = [];
    const link: Pick<DocWorker, "send" | "onSession"> = { onSession: null, send: (m) => calls.push(m) };
    const client = new SessionClient(link, session.getSnapshot());
    link.onSession!({ type: "view", index: 0, view: { ...pageView(page, []), version: 1, base: null } });
    client.moveLine(1, true);
    expect(client.getSnapshot().selection).toEqual({
      page: 0, anchor: { line: 0, index: page.lines[0]!.elements.length }, focus: { line: 1, index: page.lines[1]!.elements.length },
    });
    expect(calls).toEqual([{ type: "call", seq: 1, method: "moveLine", args: [1, true] }]);
    session.moveLine(1, true);
    expect(client.getSnapshot().selection).toEqual(session.getSnapshot().selection);
    expect(client.selectedText()).toBe(session.selectedText());
    expect(client.selectedText()).toContain(words[1]);
    expect(client.selectedText()).not.toContain(words[2]);
  });

  it("uses the same rule upwards from the lower line of an inferred paragraph", () => {
    const { session, page } = fixture();
    place(session, 2);
    const view = new PageView({ ...pageView(page, []), paragraphs: [[0, 1, 2, 3]] }, 1, new OutlineStore());
    const at = session.getSnapshot().selection;
    expect(view.neighbour(2, -1, page.lines[2]!.stops.at(-1)!)?.line).toBe(0);
    expect(navLine(view, at, -1, false)).toEqual({
      kind: "show", selection: { page: 0, anchor: { line: 1, index: page.lines[1]!.elements.length }, focus: { line: 1, index: page.lines[1]!.elements.length } },
    });
  });

  it("does not cross a lock or choose a line lying in the wrong direction", () => {
    const { session, page } = fixture();
    place(session, 0);
    const data = pageView(page, []);
    const patch = (f: (row: (typeof data.lines)[number]) => (typeof data.lines)[number]) =>
      new PageView({ ...data, lines: data.lines.map((r, i) => i===1 ? f(r) : r) }, 1, new OutlineStore());
    const at = session.getSnapshot().selection;
    expect(navLine(patch(r=>({...r,locked:"license"})), at, 1, false)).toBeNull();
    const rotated = patch(r=>({...r,direction:[0,1],normal:[-1,0]}));
    const fallback = rotated.neighbour(0,1,page.lines[0]!.stops.at(-1)!);
    expect(fallback?.line).toBe(2);
    expect(navLine(rotated, at, 1, false)?.selection?.focus).toEqual(fallback);
  });

  it("does not mistake an overlapping fragment or disconnected column for a full line", () => {
    const { session, page } = fixture();
    place(session, 0);
    const data = pageView(page, []);
    const first = page.lines[0]!;
    const at = session.getSnapshot().selection;
    for (const change of [
      { baseline: first.baseline + 3 },
      { stops: data.lines[1]!.stops.map(x => x + 400) },
    ]) {
      const view = new PageView({ ...data, lines: data.lines.map((r, i) => i === 1 ? { ...r, ...change } : r) }, 1, new OutlineStore());
      const expected = view.neighbour(0, 1, first.stops.at(-1)!);
      expect(expected?.line).toBe(2);
      expect(navLine(view, at, 1, false)?.selection?.focus).toEqual(expected);
    }
  });

  it("keeps geometric movement when there is no next line within the paragraph", () => {
    const { session, page } = fixture();
    place(session, 2);
    const expected = page.neighbour(2,-1,page.lines[2]!.stops.at(-1)!)!;
    session.moveLine(-1);
    expect(session.getSnapshot().selection?.focus).toEqual(expected);
  });
});
