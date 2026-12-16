import { expect, it } from "vitest";
import type { EditableLine, PathSegment, ViewChar } from "@pdf-editor/core";
import type { PageView } from "../src/edit/client";
import { drawEcho, paintEcho, warmColors } from "../src/edit/echo";
import { lineKey } from "../src/edit/lines";
import type { Echo } from "../src/edit/session";
import type { PageGeometry } from "../src/view/PdfView";

// 同じ位置・同じ輪郭番号・同じ版番号。番号は文書ごとに始まる。別の文書の形を一瞬でも混ぜてはいけない。
function source(name: string, x: number) {
  const line = { elements: [{ kind: "cell", text: name }], baseline: 8, stops: [0, 10] } as unknown as EditableLine;
  const contour: PathSegment[] = [{ op: "move", x: 0, y: 0 }, { op: "line", x, y: 6 }];
  const ch: ViewChar = { text: name, matrix: [1, 0, 0, 1, 0, 0], outline: 1, renderMode: 0,
    fill: { space: "DeviceGray", resource: null, values: [0] }, fillAlpha: 1, hidden: false };
  const editor = { lines: [line], cellChars: () => [ch], outline: () => contour } as unknown as PageView;
  const echo: Echo = {
    page: 0, since: 0, fresh: new Map([[lineKey(line), 1]]), moves: [], marks: [],
    covers: [{ born: 0, revision: 1, quad: [[0, 0], [10, 0], [10, 10], [0, 10]], glyphs: [[1, 2, 1, x, 7]] }],
  };
  const canvas = {
    width: 12, height: 12, clientWidth: 12,
    getBoundingClientRect: () => ({ width: 12, height: 12 }),
    getContext: () => ({ getImageData: (_a: number, _b: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }) }),
  } as unknown as HTMLCanvasElement;
  const geometry: PageGeometry = { rendered: 0, canvas: () => canvas, toView: [1, 0, 0, 1, 0, 0] };
  return (offset = 0) => {
    const preview = drawEcho(editor, echo, { ...geometry, toView: [1, 0, 0, 1, offset, 0] });
    if (!preview || "row" in preview) throw new Error("expected a vector preview");
    return preview;
  };
}

it("isolates both the drawn and erased paths between two PDFs with identical coordinates", () => {
  const a = source("あ", 3);
  const b = source("た", 9);
  const first = a();
  const second = b();
  expect(second.glyphs[0]!.d).toBe("M0.00 0.00L9.00 6.00");
  expect(second.steps[0]!.erase[0]!.d).toBe("M1.00 2.00L9.00 7.00Z");
  expect(a()).toEqual(first);
  expect(b()).toEqual(second);
  expect(first.glyphs[0]!.d).toBe("M0.00 0.00L3.00 6.00");
  expect(first.steps[0]!.erase[0]!.d).toBe("M1.00 2.00L3.00 7.00Z");
});

it("uses the actual outlines, including a different typeface for the same text, and the current transform", () => {
  const a = source("字", 5);
  const b = source("字", 8);
  expect(a().glyphs[0]!.d).not.toBe(b().glyphs[0]!.d);
  expect(b(1).glyphs[0]!.d).toBe("M1.00 0.00L9.00 6.00");
  expect(b().glyphs[0]!.d).toBe("M0.00 0.00L8.00 6.00");
});

it("a lost preview surface never produces a partial backdrop and does not escape into the editor", () => {
  const picture = source("字", 8)();
  const fail = () => { throw new Error("canvas unavailable"); };
  const sheet = { width: 20, height: 20, getContext: fail, getBoundingClientRect: () => ({ width: 20, height: 20 }) } as unknown as HTMLCanvasElement;
  for (const getContext of [fail, () => null, () => ({ drawImage: fail })]) {
    const target = { getContext } as unknown as HTMLCanvasElement;
    expect(paintEcho(target, sheet, 20, picture)).toBeNull();
  }
  const line = { line: { size: 6 }, direction: [1, 0], normal: [0, 1], stops: [0, 7], ascent: 3, descent: 1, baseline: 6 } as unknown as EditableLine;
  for (const getContext of [fail, () => ({ getImageData: fail })]) {
    const canvas = { ...sheet, getContext } as unknown as HTMLCanvasElement;
    expect(() => warmColors([line], { canvas: () => canvas, rendered: 0, toView: [1, 0, 0, 1, 0, 0] })).not.toThrow();
  }
});
