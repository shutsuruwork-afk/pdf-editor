import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { groundFor, offerGround, prepareGround } from "../src/view/ground";
import type { PageGeometry } from "../src/view/PdfView";

const quad = [[2, 2], [6, 2], [6, 5], [2, 5]] as const;
const view = [1, 0, 0, 1, 0, 0] as const;

function canvas(...black: number[]) {
  const all = new Uint32Array(64).fill(0xffffffff);
  for (const pos of black) all[pos] = 0xff000000;
  return { width: 8, height: 8, getContext: () => ({
    getImageData: () => ({ data: new Uint8ClampedArray(all.buffer) }),
  }) } as unknown as HTMLCanvasElement;
}

function setup() {
  const source = canvas(19, 20, 63);
  const picture = canvas(63);
  const geo: PageGeometry = { rendered: 1, canvas: () => source, toView: view };
  return { source, picture, geo };
}

beforeEach(() => vi.stubGlobal("window", { devicePixelRatio: 1 }));
afterEach(() => vi.unstubAllGlobals());

it("uses a genuine backing picture only for this paper, first line and transform", async () => {
  const { source, picture, geo } = setup();
  const start = vi.fn(() => ({ promise: Promise.resolve(picture), cancel: vi.fn() }));
  const close = offerGround(source, start);
  await Promise.all([prepareGround(geo, "AB", quad), prepareGround(geo, "AB", quad)]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledWith("AB");
  expect(groundFor(source, quad, view)).toBe(picture);
  expect(groundFor(canvas(), quad, view)).toBeNull();
  expect(groundFor(source, quad.slice(1), view)).toBeNull();
  expect(groundFor(source, quad, [1, 0, 0, 1, 0, 1])).toBeNull();
  close();
});

it("falls back for a missing line, a changed pixel outside the row, a denied read or a different size", async () => {
  for (const image of [null, canvas(19, 20, 63), canvas(62), { ...canvas(), width: 9 }, { ...canvas(), getContext: () => null }]) {
    const { source, geo } = setup();
    offerGround(source, () => ({ promise: Promise.resolve(image as HTMLCanvasElement | null), cancel: vi.fn() }));
    await prepareGround(geo, "AB", quad);
    expect(groundFor(source, quad, view)).toBeNull();
  }
});

it("drops a late backing picture after retiring the page even if the renderer still replies", async () => {
  const { source, picture, geo } = setup();
  const cancel = vi.fn();
  const close = offerGround(source, () => ({ promise: Promise.resolve(picture), cancel }));
  const pending = prepareGround(geo, "AB", quad);
  close();
  await pending;
  expect(cancel).toHaveBeenCalledOnce();
  expect(groundFor(source, quad, view)).toBeNull();
});
