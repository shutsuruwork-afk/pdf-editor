import { afterEach, expect, it, vi } from "vitest";
import type { EditableLine, OutlineTable, PageEditor, PathSegment, ViewChar } from "@pdf-editor/core";
import type { PageView } from "../src/edit/client";
import type { PageGeometry } from "../src/view/PdfView";
import { otherRows } from "../src/edit/text-only";
import { prepareRow, rowInk } from "../src/edit/row-ink";

const outlines = { id: (_: object, g: number) => g } as unknown as OutlineTable;

function proof({ glyph = 7, x = 35, color = 0, line = 0, swap = false, n = 2 } = {}) {
  const active = { first: 0, count: 1 };
  const remaining = { first: 1, count: 1, fill: { space: "DeviceGray", values: [color] } };
  const other = { run: remaining, font: {}, glyph, matrix: [10, 0, 0, 10, x, 16] };
  const editor = {
    lines: [{ line: { chars: [0] } }, { line: { chars: [1] } }],
    text: { chars: [{ run: active }, ...Array(n - 1).fill(other)], runs: swap ? [remaining, active] : [active, remaining] },
  };
  return otherRows(editor as unknown as PageEditor, line, outlines);
}

it("keeps the paint order, every position and original color component, without rounding", () => {
  const value = proof();
  expect(value).toEqual([0, 0, 1, 1, 0, 7, 10, 0, 0, 10, 35, 16]);
  for (const change of [{ swap: true }, { glyph: 8 }, { x: 35 + 1e-10 }, { color: 1e-10 }]) {
    const changed = proof(change);
    expect(changed).toBeDefined();
    expect(changed).not.toEqual(value);
  }
});

it("does not guess at missing glyphs, invalid components, large pages or an unknown line", () => {
  for (const change of [{ line: 9 }, { glyph: -1 }, { x: NaN }, { color: Infinity }, { n: 97 }]) {
    expect(proof(change)).toBeUndefined();
  }
  expect(otherRows({} as PageEditor, 0, outlines)).toBeUndefined();
});

const outline: PathSegment[] = [{ op: "move", x: 0, y: 0 }, { op: "line", x: 0.4, y: 0.4 }];
function view(n: number, otherRows?: readonly number[]) {
  const line = {
    elements: Array.from({ length: n }, () => ({ kind: "cell", text: "A" })),
    line: { size: 10 }, direction: [1, 0], normal: [0, -1], baseline: -40,
    ascent: 8, descent: 2, stops: Array.from({ length: n + 1 }, (_, i) => 10 + i * 10),
  } as unknown as EditableLine;
  return {
    surface: "text", otherRows, lines: [line, {}],
    cellChars: (_: number, i: number): ViewChar[] => [{
      text: "A", matrix: [10, 0, 0, 10, 10 + i * 10, 40], fill: { space: "DeviceGray", values: [0], resource: null },
      outline: 3, fillAlpha: 1, hidden: false, renderMode: 0,
    }],
    outline: () => outline,
  } as unknown as PageView;
}

function source(before: PageView) {
  const noop = () => {};
  const context = {
    fillRect: noop, translate: noop, scale: noop, save: noop, restore: noop, setTransform: noop, resetTransform: noop, fill: noop,
    getImageData: () => ({ data: new Uint32Array([0xff000000, 0xffffffff]) }),
  };
  const canvas = { width: 100, height: 80, getBoundingClientRect: () => ({ width: 100, height: 80 }), getContext: () => context };
  vi.stubGlobal("window", { devicePixelRatio: 1 });
  vi.stubGlobal("Path2D", class { moveTo = noop; lineTo = noop; closePath = noop; });
  vi.stubGlobal("document", { createElement: () => ({ ...canvas }) });
  const geometry: PageGeometry = { canvas: () => canvas as unknown as HTMLCanvasElement, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  prepareRow(before, 0, geometry);
  return geometry;
}
afterEach(() => { vi.unstubAllGlobals(); });

it("without an edit quad both complete witnesses must agree on every other row", () => {
  const geometry = source(view(2, proof()));
  expect(rowInk(view(3, proof()), 0, null, geometry)).not.toBeNull();
  for (const stamp of [undefined, [], [1, ...proof()!], proof({ swap: true }), proof({ x: 35.00001 }), proof({ color: 1e-10 }), proof({ glyph: 9 })]) {
    expect(rowInk(view(3, stamp), 0, null, geometry)).toBeNull();
  }
  expect(rowInk(view(3, proof()), 0, null, source(view(2)))).toBeNull();
  expect(rowInk(view(3, proof()), 0, null, { ...geometry, rendered: 2 })).toBeNull();
});
