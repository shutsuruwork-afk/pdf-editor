import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DocumentEditor, PdfDocument, type EditableLine, type PathSegment, type ViewChar } from "@pdf-editor/core";
import type { PageView } from "../src/edit/client";
import { predictTyping } from "../src/edit/predict";
import type { TypingPalette } from "../src/edit/protocol";
import type { Snapshot } from "../src/edit/session";
import { lineQuad } from "../src/edit/lines";
import { paintRow, prepareRow, rowInk } from "../src/edit/row-ink";
import { surface, textOnly } from "../src/edit/text-only";
import type { PageGeometry } from "../src/view/PdfView";
import { makePdf } from "./helpers/app";

function page(extra = "", entry = "", before = "") {
  return new DocumentEditor(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 80] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> ${entry} >>`,
    { dict: "", stream: `${before} BT /F 10 Tf 10 40 Td (AB) Tj ET\n${extra}` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Annot /Subtype /Text /Rect [32 38 36 42] /Contents (a) >>",
  ]))).page(0);
}

it("excludes a white occluder, a clipping path and an annotation even on white paper", () => {
  expect(textOnly(page())).toBe(true);
  expect(surface(page())).toBe("single");
  expect(surface(page("1 g 21 38 20 12 re f"))).toBe("obstructed");
  expect(surface(page("1 g BT /F 14 Tf 24 36 Td (C) Tj ET"))).toBe("obstructed");
  expect(surface(page("1 1 1 rg BT /F 14 Tf 24 40 Td (C) Tj ET"))).toBe("obstructed");
  expect(surface(page("", "", "0 0 24 80 re W n"))).toBe("obstructed");
  expect(surface(page("1 g 21 2 20 12 re f"))).toBeUndefined();
  expect(surface(page("", "", "1 g 21 38 20 12 re f 0 g"))).toBeUndefined();
  expect(textOnly(page("1 g 32 38 20 12 re f"))).toBe(false);
  expect(textOnly(page("", "", "0 0 32 80 re W n"))).toBe(false);
  expect(textOnly(page("", "/Annots [6 0 R]"))).toBe(false);
});

it("checks the order of a foreground figure on the affected line, not on the first line only", () => {
  const second = "BT /F 10 Tf 10 16 Td (CD) Tj ET";
  const mask = "1 g 25 14 10 12 re f 0 g";
  const before = page(mask + " " + second);
  const after = page(second + " " + mask);
  expect(before.lines).toHaveLength(2);
  expect(surface(before, [1])).toBeUndefined();
  expect(surface(after, [0])).toBeUndefined();
  expect(surface(after, [1])).toBe("obstructed");
  expect(surface(page("0 0 24 24 re W n " + second), [1])).toBe("obstructed");
  expect(surface(after, [0, 1])).toBe("obstructed");
  expect(surface({ get text() { throw new Error("bad reader"); } } as unknown as ReturnType<typeof page>)).toBe("obstructed");
});

const path = (u: number): PathSegment[] => [
  { op: "move", x: 0, y: 0 }, { op: "line", x: u, y: 0 },
  { op: "curve", x1: u, y1: 0.4, x2: u * 2 / 3, y2: 0.6, x: 0, y: 0.6 },
];
const paths = [path(0.7), path(0.4), path(0.3)];

function view(seq: number[], change: Partial<ViewChar> = {}, outlines = paths): PageView {
  const line = {
    elements: seq.map(() => ({ kind: "cell", text: "A" })), line: { size: 10 }, direction: [1, 0],
    normal: [0, -1], baseline: -40, ascent: 8, descent: 2, stops: [...seq, 0].map((_, i) => 10 + i * 10),
  } as unknown as EditableLine;
  return {
    surface: "single", lines: [line],
    cellChars: (_: number, i: number): ViewChar[] => [{
      text: "A", matrix: [10, 0, 0, 10, 10 + i * 10, 40], fill: { space: "DeviceGray", values: [0], resource: null },
      outline: seq[i]!, fillAlpha: 1, hidden: false, renderMode: 0, ...change,
    }],
    outline: (ch: ViewChar) => outlines[ch.outline],
  } as unknown as PageView;
}

function canvas(ink: number) {
  const ctx = {
    fillRect: vi.fn(), translate: vi.fn(), scale: vi.fn(), save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), transform: vi.fn(), fill: vi.fn(), resetTransform: vi.fn(),
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const pixels = new Uint32Array(w * h).fill(0xffffffff);
      pixels[0] = ink;
      return { data: new Uint8ClampedArray(pixels.buffer) };
    },
  };
  const target = { width: 100, height: 80, getBoundingClientRect: () => ({ width: 100, height: 80 }), getContext: vi.fn(() => ctx) };
  return { ctx, target: target as unknown as HTMLCanvasElement };
}

function fixture(ink = 0xff000000) {
  const source = canvas(ink).target;
  const geometry: PageGeometry = { canvas: () => source, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  const before = view([0, 1]);
  const quad = lineQuad(before.lines[0]!);
  prepareRow(before, 0, geometry);
  const after = view([0, 0, 1]);
  return { source, quad, geometry, after, preview: (v = after) => rowInk(v, 0, quad, geometry) };
}

const quadTo = vi.fn();
beforeEach(() => {
  vi.stubGlobal("window", { devicePixelRatio: 1 });
  vi.stubGlobal("Path2D", class { moveTo = vi.fn(); lineTo = vi.fn(); quadraticCurveTo = quadTo; closePath = vi.fn(); bezierCurveTo = vi.fn(); });
  vi.stubGlobal("document", { createElement: () => canvas(0xff000000).target });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("paints precisely the supplied glyphs on an opaque surface only after matching the entire source", () => {
  const { preview } = fixture();
  const ink = preview()!;
  expect(ink).not.toBeNull();
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  expect(target.getContext).toHaveBeenCalledWith("2d", { alpha: false, willReadFrequently: true });
  expect(ctx.translate.mock.calls).toEqual([[10, 40], [0, 0], [16, 0], [32, 0]]);
  expect(ctx.scale.mock.calls).toEqual([[1, -1], [10 / 16, 10 / 16], [16, -16], [16, -16], [16, -16]]);
  expect(ctx.fill).toHaveBeenCalledTimes(3);
  expect(paintRow(target, preview()!)).toBe(true);
  expect(ctx.fill).toHaveBeenCalledTimes(3);
  expect(paintRow(target, preview(view([0, 1, 1]))!)).toBe(true);
  expect(ctx.fill).toHaveBeenCalledTimes(6);
  expect(quadTo).toHaveBeenCalled();
  expect(preview(view([0]))).not.toBeNull();
  expect(fixture(0xff000001).preview()).toBeNull();
  vi.stubGlobal("document", { createElement: () => canvas(0xffffffff).target });
  expect(fixture(0xffffffff).preview()).toBeNull();
});

it("does not reuse a proof for the next page, another line, resolution, grid, quad or revision", () => {
  const { after, geometry, quad } = fixture();
  expect(rowInk(after, 0, quad, { ...geometry, canvas: () => canvas(0xff000000).target })).toBeNull();
  expect(rowInk(after, 0, quad, { ...geometry, rendered: 2 })).toBeNull();
  expect(rowInk(after, 1, quad, geometry)).toBeNull();
  expect(rowInk(after, 0, quad, { ...geometry, toView: [1, 0, 0, -1, 1, 80] })).toBeNull();
  expect(rowInk(after, 0, quad.slice(1), geometry)).toBeNull();
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  expect(rowInk(after, 0, quad, geometry)).toBeNull();
});

it("recognizes a proportional row without rounding the real pen positions", () => {
  const variable = (seq: number[], xs: number[]) => {
    const row = view(seq);
    return { ...row, cellChars: (_: number, i: number) => {
      const ch = row.cellChars(0, i)![0]!;
      return [{ ...ch, matrix: [10, 0, 0, 10, xs[i], 40] }];
    } } as unknown as PageView;
  };
  const { geometry, quad } = fixture();
  prepareRow(variable([0, 1], [10, 17.6875]), 0, geometry);
  const ink = rowInk(variable([0, 0, 1], [10, 17.6875, 25.375]), 0, quad, geometry)!;
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  expect(ctx.translate.mock.calls).toEqual([[10, 40], [0, 0], [12.3, 0], [24.6, 0]]);
  expect(rowInk(variable([0, 0, 1], [10, 17.6875, 17]), 0, quad, geometry)).toBeNull();
  expect(rowInk(variable([0, 0, 1], [10, 17.6875, 32]), 0, quad, geometry)).toBeNull();
});

it("moves the runway and its two-pixel clearance with each quarter turn, never with a shear", () => {
  const { geometry, quad, after } = fixture();
  const turns: PageGeometry["toView"][] = [[0, 1, 1, 0, 0, 0], [-1, 0, 0, 1, 100, 0], [0, -1, -1, 0, 100, 80]];
  for (const toView of turns) {
    const rotated = { ...geometry, toView };
    prepareRow(view([0, 1]), 0, rotated);
    const ink = rowInk(after, 0, quad, rotated);
    expect(ink).not.toBeNull();
    expect(ink!.area.width > ink!.area.height).toBe(toView[0] !== 0);
  }
  const skewed: PageGeometry = { ...geometry, toView: [1, 0, 0.05, -1, 0, 80] };
  prepareRow(view([0, 1]), 0, skewed);
  expect(rowInk(after, 0, quad, skewed)).toBeNull();
});

it("does not turn a change of shape, letter order, unknown glyph, opacity or color into a simple insertion", () => {
  const { preview } = fixture();
  for (const edit of [[0, 1], [1, 0, 0], [0, 2, 1], [0, 1, 0, 1], []]) expect(preview(view(edit))).toBeNull();
  expect(preview(view([0, 1, 0], {}, [path(0.7), path(0.4)]))).toBeNull();
  for (const ch of [{ hidden: true }, { fillAlpha: 0.8 }, { renderMode: 2 }, { fill: { space: "DeviceGray", values: [0.4], resource: null } }]) {
    expect(preview(view([0, 1, 0], ch))).toBeNull();
  }
});

it("fails closed on a canvas which cannot be created, queried or painted", () => {
  const { preview } = fixture();
  const ink = preview()!;
  const fail = () => { throw new Error("no context"); };
  expect(paintRow({ getContext: fail } as unknown as HTMLCanvasElement, ink)).toBe(false);
  vi.stubGlobal("document", { createElement: fail });
  expect(fixture().preview()).toBeNull();
});

it("needs a whole-page witness on both sides to reconstruct Undo or Redo without an edit quad", () => {
  const { after, geometry, quad } = fixture();
  const many = { ...after, surface: "text" } as unknown as PageView;
  expect(rowInk(after, 0, null, geometry)).not.toBeNull();
  expect(rowInk(many, 0, null, geometry)).toBeNull();
  expect(rowInk(many, 0, quad, geometry)).not.toBeNull();
  prepareRow({ ...view([0, 1]), surface: "text" } as unknown as PageView, 0, geometry);
  expect(rowInk(after, 0, null, geometry)).toBeNull();
});

it("leaves erase paths lazy for a prediction, but provides the same old outlines when a vector preview needs them", () => {
  const page = view([0, 1]);
  const spy = vi.spyOn(page, "outline");
  const original = page.cellChars(0, 0)![0]!;
  const editor = { ...page, outline: spy, index: 0, withLine: () => page } as unknown as PageView;
  const at = { line: 0, index: 0 };
  const real = { revision: 0, selection: { page: 0, anchor: at, focus: at } } as unknown as Snapshot;
  const palette = { page: 0, line: 0, chars: [["A", { ...original, advance: 10 }]], room: { anchor: "start", limit: 20 } } as unknown as TypingPalette;
  const cover = predictTyping(real, editor, palette, ["A"])!.snapshot.echo!.covers[0]!;
  expect(spy).not.toHaveBeenCalled();
  const contours = cover.glyphs!;
  expect(contours).toHaveLength(2);
  expect(contours[0]!.slice(0, 2)).toEqual([10, 40]);
  expect(cover.glyphs).toBe(contours);
  expect(spy).toHaveBeenCalledTimes(2);
});

it("does not lose a foreground letter behind an unrelated drawing or a colored ground behind the removed ink", () => {
  const letter = "1 g BT /F 14 Tf 24 40 Td (C) Tj ET";
  expect(surface(page("1 g 10 2 10 2 re f " + letter), [0])).toBe("obstructed");
  expect(surface(page("1 G BT /F 14 Tf 1 Tr 24 35 Td (C) Tj ET"), [0])).toBe("obstructed");
  expect(surface(page("1 g BT /F 14 Tf 4 Tr 24 35 Td (C) Tj ET"), [0])).toBe("obstructed");
  expect(surface(page(letter, "", "1 g 10 2 10 2 re f 0 g"), [0])).toBe("obstructed");
  expect(surface(page("", "", "0.6 g 10 39 8 4 re f 0 g"), [0])).toBe("obstructed");
  expect(surface(page("", "", "0.6 g 10 2 8 4 re f 0 g"), [0])).toBeUndefined();
});

it("does not hide the tail of a line when the width probe could not prove that the new character fits", () => {
  const row = view([0, 1, 0, 1, 0]);
  const seq = ["文", "の", "終", "わ", "り"];
  const editor = { ...row, index: 0, lines: [{ ...row.lines[0]!, elements: seq.map(text => ({ kind: "cell", text })) }], withLine: () => row } as unknown as PageView;
  const at = { line: 0, index: 1 };
  const real = { revision: 0, selection: { page: 0, anchor: at, focus: at } } as unknown as Snapshot;
  const palette = { page: 0, line: 0, chars: [["文", { ...row.cellChars(0, 0)![0]!, advance: 10 }]], room: { anchor: "start", limit: 0 } } as unknown as TypingPalette;
  expect(predictTyping(real, editor, palette, ["文"])).toBeNull();
  const fits = { ...palette, room: { anchor: "start" as const, limit: 10 } };
  expect(predictTyping(real, editor, fits, ["文"])?.snapshot.predicted).toBe(1);
  expect(predictTyping(real, editor, fits, ["文", "文"])).toBeNull();
});
