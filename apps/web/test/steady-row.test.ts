import { afterEach, expect, it, vi } from "vitest";
import { samePaper, rowInk, prepareRow, type RowInk } from "../src/edit/row-ink";
import type { PageGeometry } from "../src/view/PdfView";
import type { EditableLine, PathSegment, ViewChar } from "@pdf-editor/core";
import type { PageView } from "../src/edit/client";
import { lineQuad } from "../src/edit/lines";

afterEach(() => { vi.unstubAllGlobals(); });

it("retains a confirmed row only while its original, older paper is still visible at exactly the same scale", () => {
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  const source = { width: 600, height: 400, getBoundingClientRect: () => ({ width: 300, height: 200 }) } as HTMLCanvasElement;
  const view: PageGeometry = { rendered: 3, canvas: () => source, toView: [1, 0, 0, -1, 0, 200] };
  const ink = { source, width: 300, height: 200, basis: { ratio: 2, rendered: 3, view: view.toView } } as RowInk;
  expect(samePaper(ink, view, 4)).toBe(true);
  expect(samePaper(ink, view, 3)).toBe(false);
  for (const rendered of [null, 2, 4, 5]) expect(samePaper(ink, { ...view, rendered }, 4)).toBe(false);
  expect(samePaper(ink, { ...view, canvas: () => ({ ...source }) }, 4)).toBe(false);
  expect(samePaper(ink, { ...view, toView: [0, 1, 1, 0, 0, 0] }, 4)).toBe(false);
  expect(samePaper({ ...ink, width: 300.01 }, view, 4)).toBe(false);
  vi.stubGlobal("window", { devicePixelRatio: 1 });
  expect(samePaper(ink, view, 4)).toBe(false);
});

it("requires all previous edits, known glyphs with their original advances, a fixed prefix and intact neighboring rows", () => {
  const noop = () => {};
  const ctx = { fillRect: noop, translate: noop, scale: noop, save: noop, restore: noop, setTransform: noop, resetTransform: noop, fill: noop,
    getImageData: () => ({ data: new Uint32Array([0xff000000]) }) };
  const paper = { width: 120, height: 80, getBoundingClientRect: () => ({ width: 120, height: 80 }), getContext: () => ctx };
  vi.stubGlobal("window", { devicePixelRatio: 1 });
  vi.stubGlobal("Path2D", class { moveTo = noop; lineTo = noop; closePath = noop; });
  vi.stubGlobal("document", { createElement: () => ({ ...paper }) });
  const geometry: PageGeometry = { canvas: () => paper as unknown as HTMLCanvasElement, rendered: 4, toView: [1, 0, 0, -1, 0, 80] };
  const paths: PathSegment[][] = [0.4, 0.6, 0.7].map((x) => [{ op: "move", x: 0, y: 0 }, { op: "line", x, y: 0.4 }]);
  const view = (text: string, otherRows = [0, 1, 2], offset = 0, last = 0) => {
    const chars = Array.from(text);
    const widths = chars.map((ch, i) => (ch === "A" ? 7 : 10) + (i === chars.length - 1 ? last : 0));
    const stops = [10];
    for (const w of widths) stops.push(stops[stops.length - 1]! + w);
    const line = { line: { size: 10 }, direction: [1, 0], normal: [0, -1], baseline: -40, ascent: 8, descent: 2, stops,
      elements: chars.map((ch, i) => ({ kind: "cell", text: ch, advance: widths[i] })) } as unknown as EditableLine;
    return { surface: "text", otherRows, lines: [line, {}],
      cellChars: (_: number, i: number) => [{ text: chars[i], hidden: false, renderMode: 0, fillAlpha: 1, outline: "ABC".indexOf(chars[i]!),
        fill: { space: "DeviceGray", values: [0] }, matrix: [10, 0, 0, 10, stops[i]! + (i === 2 ? offset : 0), 40] }],
      outline: (ch: ViewChar) => paths[ch.outline] } as unknown as PageView;
  };
  const before = view("AB");
  prepareRow(before, 0, geometry);
  const quad = lineQuad(before.lines[0]!);
  const next = view("ABBAAB");
  const prefix = rowInk(next, 0, quad, geometry, 4);
  expect(prefix?.row.glyphs).toHaveLength(6);
  for (const count of [0, 1, 3, 5]) expect(rowInk(next, 0, quad, geometry, count)).toBeNull();
  expect(rowInk(next, 0, null, geometry, 4)).toBeNull();
  for (const invalid of [view("ABBAAB", [0, 1, 3]), view("ABBAAB", []), view("ABBAAC"), view("BABAAB"),
      view("ABBAAB", undefined, 0.01), view("ABBAAB", undefined, 0, 0.01)]) {
    expect(rowInk(invalid, 0, quad, geometry, 4)).toBeNull();
  }
});
