import { describe, expect, it, vi } from "vitest";
import { papers, type ViewPage } from "../src/view/papers";

const entry = (num: number, gen = 0) => ({ ref: { num, gen } });
const original = Array.from({ length: 1000 }, (_, n) => entry(n + 8));
function reader(refs: readonly (ViewPage | null)[], rotateAt = -1) {
  const getPage = vi.fn(async (n: number) => {
    const p = refs[n - 1];
    if (!p) throw new Error("bad page");
    return { ...p, n, getViewport: () => ({
      width: 300, height: 300,
      // Same dimensions for a half-turn; comparing width alone would miss it.
      transform: n !== rotateAt ? [1, 0, 0, -1, 0, 300] : [-1, 0, 0, 1, 300, 0],
    }) };
  });
  return { numPages: refs.length, getPage } as unknown as Parameters<typeof papers>[0];
}

describe("checked paper and thumbnail lookups", () => {
  it("does not ask for 1,000 pages after each edit or reuse old page objects", async () => {
    const rematch = vi.fn();
    const initial = await papers(reader(original), original, undefined, rematch);
    const next = reader(original);
    const updated = await papers(next, original, initial.reusable, rematch);
    expect(next.getPage).not.toHaveBeenCalled();
    const p = await updated.page(737);
    expect(p?.ref).toEqual(original[737]!.ref);
    expect(p).not.toBe(await initial.page(737));
    expect(next.getPage).toHaveBeenCalledExactlyOnceWith(738);
    expect(rematch).not.toHaveBeenCalled();
  });

  it("checks every requested paper, never showing a changed box, generation or wrong page", async () => {
    const initial = await papers(reader(original), original, undefined, vi.fn());
    for (const unexpected of [
      reader(original, 3),
      reader(original.map((e,i) => i === 2 ? entry(10, 1) : e)),
      reader(original.map((e,i) => i === 2 ? null : e)),
      reader(original.map((e,i) => i === 2 ? original[3]! : i === 3 ? original[2]! : e)),
    ]) {
      const retry = vi.fn();
      const next = await papers(unexpected, original, initial.reusable, retry);
      expect((await next.page(1))?.ref).toEqual(original[1]!.ref);
      expect(await Promise.all([next.page(2), next.page(2)])).toEqual([null, null]);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(await next.page(3)).toBeNull();
    }
  });

  it("rematches reordered, missing, repeated, direct and changed-length pages in full", async () => {
    const refs = [entry(1), entry(2)];
    const first = await papers(reader(refs), refs, undefined, vi.fn());
    for (const changed of [[entry(2), entry(1)], [entry(1), null], [entry(2), entry(2)], [entry(1)], [entry(1), { ref: null }]]) {
      const full = await papers(reader(changed), refs, undefined, vi.fn());
      expect(full.reusable).toBeUndefined();
      for (const i of [0, 1]) {
        const p = await full.page(i);
        expect(p?.ref ?? null).toEqual(changed.find(x => x?.ref?.num === i + 1)?.ref ?? null);
      }
    }
    const direct = [entry(1), { ref: null }];
    const ambiguous = await papers(reader(direct), direct, first.reusable, vi.fn());
    expect(await ambiguous.page(1)).not.toBeNull();
    expect(ambiguous.reusable).toBeUndefined();
    const short = await papers(reader([entry(2)]), refs, first.reusable, vi.fn());
    expect(await short.page(0)).toBeNull();
    expect((await short.page(1))?.ref).toEqual(refs[1]!.ref);
  });
});
