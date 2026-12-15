import { describe, expect, it, vi } from "vitest";
import { papers, type ViewPage } from "../src/view/papers";

const grouped = Array.from({ length: 1000 }, (_, i) => ({ ref: { num: i + 91, gen: 1 }, frame: i % 3 }));
function reader(pages: readonly ViewPage[], different = -1) {
  const getPage = vi.fn(async (n: number) => {
    const i = n - 1;
    const { ref, frame } = pages[i]!;
    return { ref, getViewport: () => ({
      width: frame === 1 ? 830 : 400, height: 300, transform: [1, 0, 0, -1, i === different ? 5 : 0, 300],
    }) };
  });
  return { getPage, numPages: pages.length } as unknown as Parameters<typeof papers>[0];
}

describe("first paper: measure each different frame, verify each page before display", () => {
  it("does not wait for unrelated pages, but leaves room for the widest one", async () => {
    const pdf = reader(grouped);
    const rematch = vi.fn();
    const book = await papers(pdf, grouped, undefined, rematch, true);
    expect(pdf.getPage).toHaveBeenCalledTimes(3);
    expect(book.slots).toHaveLength(1000);
    expect(book.slots[997]).toMatchObject({ index: 997, width: 830 });
    expect(book.slots[998]).toMatchObject({ index: 998, width: 400 });
    expect((await book.page(997))?.ref).toEqual(grouped[997]!.ref);
    expect(pdf.getPage).toHaveBeenLastCalledWith(998);
    expect(rematch).not.toHaveBeenCalled();
  });

  it("even a changed transform, a generation mismatch or a missing page warrants a full rematch first", async () => {
    for (const pdf of [reader(grouped, 98),
      reader(grouped.map((p, i) => i === 98 ? { ...p, ref: { num: p.ref.num, gen: 0 } } : p)),
      reader(grouped.map((p, i) => i === 98 ? { ...p, ref: null } : p))]) {
      const rematch = vi.fn();
      const book = await papers(pdf, grouped, undefined, rematch, true);
      expect(await book.page(98)).toBeNull();
      expect(await book.page(0)).toBeNull();
      expect(rematch).toHaveBeenCalledTimes(1);
      const next = await papers(pdf, grouped, undefined, rematch);
      expect(pdf.getPage).toHaveBeenCalledTimes(1004);
      expect((await next.page(0))?.ref).toEqual(grouped[0]!.ref);
    }
  });

  it("falls back to the full reference map if an inspected page moved or the count differs", async () => {
    const entries = [...grouped];
    [entries[0], entries[8]] = [grouped[8]!, grouped[0]!];
    for (const pdf of [reader(entries), reader(entries.slice(0, -1))]) {
      const book = await papers(pdf, grouped, undefined, vi.fn(), true);
      expect(book.reusable).toBeUndefined();
      expect(book.slots[0]?.index).toBe(8);
      expect((await book.page(0))?.ref).toEqual(grouped[0]!.ref);
    }
  });
});
