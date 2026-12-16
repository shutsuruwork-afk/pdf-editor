import { expect, it, vi } from "vitest";
import { checkedReader, layout, samePaper } from "../src/view/layout";
import type { PDFDocumentProxy } from "../src/view/pdfjs";

function page(num: number, gen = 0, width = 100, height = 200, transform = [1, 0, 0, -1, 0, 200]) {
  return { ref: { num, gen }, getViewport: () => ({ width, height, transform }) };
}
type Page = ReturnType<typeof page>;
function document(...pages: (Page | null)[]) {
  const getPage = vi.fn(async (n: number) => {
    if (!pages[n - 1]) throw new Error("cannot read this page");
    return pages[n - 1]!;
  });
  return { numPages: pages.length, getPage } as unknown as PDFDocumentProxy;
}

const refs = [page(3), page(7, 2), page(4)];
it("uses the page tree rather than the ordinal, falling back on a missing, direct or repeated page", async () => {
  const plan = await layout(document(page(4), page(3), page(7, 2)), refs);
  expect(plan.slots.map((s) => s.index)).toEqual([1, 2, 0]);
  expect(samePaper(plan, refs, 3)).toBe(false);
  expect((await layout(document(page(3), null, page(4)), refs)).ordered).toBe(false);
  expect((await layout(document(...refs), [{ ref: null }, ...refs.slice(1)])).ordered).toBe(false);
  expect((await layout(document(page(3), page(3)), [page(3), page(3)])).ordered).toBe(false);
});

it("requires the same immutable page tree with a one-to-one match and the same page count", async () => {
  const plan = await layout(document(...refs), refs);
  expect(samePaper(plan, refs, 3)).toBe(true);
  expect(samePaper(plan, [...refs], 3)).toBe(false);
  expect(samePaper(plan, refs, 4)).toBe(false);
  expect(samePaper(await layout(document(...refs, page(8)), refs), refs, 3)).toBe(false);
});

it("reads a fresh page from the new revision without reading the other pages", async () => {
  const plan = await layout(document(...refs), refs);
  const wanted = page(7, 2);
  const changed = document(page(3), wanted, page(4));
  const invalidate = vi.fn();
  const read = checkedReader(changed, plan, invalidate);
  expect(await read(1)).toBe(wanted);
  expect(changed.getPage).toHaveBeenCalledExactlyOnceWith(2);
  expect(invalidate).not.toHaveBeenCalled();
});

it.each([
  ["object", page(8, 2)],
  ["generation", page(7, 1)],
  ["width", page(7, 2, 100.0001)],
  ["height", page(7, 2, 100, 201)],
  ["rotation", page(7, 2, 100, 200, [-1, 0, 0, 1, 100, 0])],
  ["crop", page(7, 2, 100, 200, [1, 0, 0, -1, 2, 200])],
  ["viewport error", { ...page(7, 2), getViewport: () => { throw new Error("invalid view"); } }],
  ["missing", null],
] as const)("never hands out a mismatched page (%s), stops the entire pending pass and rescans once", async (_, changed) => {
  const plan = await layout(document(...refs), refs);
  const invalidate = vi.fn();
  const read = checkedReader(document(page(3), changed, page(4)), plan, invalidate);
  expect(await Promise.all([read(1), read(1)])).toEqual([null, null]);
  expect(await read(0)).toBeNull();
  expect(invalidate).toHaveBeenCalledTimes(1);
});
