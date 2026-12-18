import { expect, it } from "vitest";
import { RecentPaper } from "../src/view/recent-paper";

function paper(width = 900, height = 1100, isConnected = false) {
  return { width, height, isConnected } as HTMLCanvasElement;
}
const metadata = (canvas: HTMLCanvasElement) => ({ key: "page ref / zoom / DPR / transform", revision: 11, content: 7, canvas });

it("returns a detached bitmap exactly once, only to the same scope, page, geometry, revision and content", () => {
  const recent = new RecentPaper(), anotherDocument = new RecentPaper(), image = paper();
  recent.keep(4, metadata(image));
  expect(recent.take(5, metadata(image).key, 11, 7)).toBeNull();
  expect(anotherDocument.take(4, metadata(image).key, 11, 7)).toBeNull();
  expect(recent.take(4, metadata(image).key, 11, 7)).toBe(image);
  expect(recent.take(4, metadata(image).key, 11, 7)).toBeNull();
  expect(image.width).toBe(900);
});

it("never revives incompatible size, transform, revision or content, releasing detached pixels", () => {
  const recent = new RecentPaper();
  for (const [key, revision, content] of [["zoomed / DPR", 11, 7], ["page ref / zoom / DPR / transform", 12, 7], ["page ref / zoom / DPR / transform", 11, 8]] as const) {
    const old = paper();
    recent.keep(1, metadata(old));
    expect(recent.take(1, key, revision, content)).toBeNull();
    expect(old.width).toBe(0);
  }
});

it("keeps no more than two entries and never retains more than the pixel budget", () => {
  const recent = new RecentPaper(), a = paper(), b = paper(), c = paper(), huge = paper(3000, 2000), large1 = paper(1500, 1500), large2 = paper(1500, 1500);
  recent.keep(0, metadata(a)); recent.keep(1, metadata(b)); recent.keep(2, metadata(c));
  expect(a.width).toBe(0); expect(b.width).toBeGreaterThan(0); expect(c.width).toBeGreaterThan(0);
  recent.clear();
  expect(b.width).toBe(0); expect(c.width).toBe(0);
  recent.keep(3, metadata(huge)); expect(huge.width).toBe(0);
  recent.keep(4, metadata(large1)); recent.keep(5, metadata(large2));
  expect(large1.width).toBe(0); expect(large2.width).toBeGreaterThan(0);
});

it("does not take ownership of a still-visible DOM canvas on a failed eviction", () => {
  const recent = new RecentPaper(), visible = paper(200, 200, true);
  recent.keep(1, metadata(visible));
  recent.clear();
  expect(visible.width).toBe(200);
  expect(recent.take(1, metadata(visible).key, 11, 7)).toBeNull();
});
