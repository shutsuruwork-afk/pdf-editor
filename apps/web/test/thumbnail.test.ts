import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { thumbnail } from "../src/view/thumbnail";

const make = (width: number, height: number) => {
  const g = { drawImage: vi.fn(), fillRect: vi.fn() };
  const canvas = { width, height, getContext: () => g } as unknown as HTMLCanvasElement;
  return { canvas, draw: g.drawImage };
};
beforeEach(() => { vi.stubGlobal("window", { devicePixelRatio: 2 }); });
afterEach(() => { vi.unstubAllGlobals(); });

test("a delayed preview releases the bitmap without resizing or painting a newer edition", async () => {
  const paper = make(800, 600), thumb = make(20, 30);
  const small = { width: 208, height: 156, close: vi.fn() };
  const resize = vi.fn(async () => small);
  vi.stubGlobal("createImageBitmap", resize);
  let current = true;
  const job = thumbnail(paper.canvas, thumb.canvas, () => current);
  current = false;
  expect(await job).toBe(false);
  expect([thumb.canvas.width, thumb.canvas.height]).toEqual([20, 30]);
  expect(thumb.draw).not.toHaveBeenCalled();
  expect(small.close).toHaveBeenCalledOnce();
  expect(await thumbnail(paper.canvas, thumb.canvas, () => true)).toBe(true);
  expect(thumb.draw).toHaveBeenCalledWith(small, 0, 0, 208, 156);
  expect(small.close).toHaveBeenCalledTimes(2);
  expect([paper.canvas.width, paper.canvas.height]).toEqual([800, 600]);
});

test("unavailable, rejected and ignored resizes use the same bounded direct copy", async () => {
  const paper = make(800, 1600), thumb = make(1, 1);
  const ignored = { width: 800, height: 1600, close: vi.fn() };
  for (const resize of [undefined, () => Promise.reject(Error()), () => Promise.resolve(ignored)]) {
    vi.stubGlobal("createImageBitmap", resize);
    expect(await thumbnail(paper.canvas, thumb.canvas, () => true)).toBe(true);
    expect(thumb.draw).toHaveBeenLastCalledWith(paper.canvas, 0, 0, 124, 248);
  }
  expect(ignored.close).toHaveBeenCalledOnce();
  expect(thumb.draw).toHaveBeenCalledTimes(3);
  expect(await thumbnail(paper.canvas, thumb.canvas, () => false)).toBe(false);
  expect(thumb.draw).toHaveBeenCalledTimes(3);
});
