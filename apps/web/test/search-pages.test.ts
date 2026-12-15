import { expect, test } from "vitest";
import { searchPages, type MatchesSoFar } from "../src/desk/search-pages";

const hit = (page: number) => ({ page, from: 0, to: 1, left: "", right: "", box: [1,2,3,4] as const });

test("show the first match even when an earlier page is unreadable; preserve order, cap and total", async () => {
  const seen: MatchesSoFar[] = [];
  const limits: number[] = [];
  await searchPages(4, async (p,limit) => {
    limits.push(limit);
    if (p === 0) throw new Error("not readable");
    return { matches: Array.from({length: Math.min(400,limit)}, () => hit(p)), total: 400 };
  }, () => true, x => seen.push(x));
  expect(limits).toEqual([600,600,200,0]);
  expect(seen[0]).toMatchObject({ unreadable: 1, hits: [], searching: true });
  expect(seen[1]!.hits).toHaveLength(400);
  expect(seen[1]).toMatchObject({ total: 400, pages: 2, searching: true });
  expect(seen.at(-1)).toMatchObject({ total: 1200, pages: 4, unreadable: 1, searching: false });
  expect(seen.at(-1)!.hits).toHaveLength(600);
  expect(seen.at(-1)!.hits[599]!.page).toBe(2);
});

test("a reply for a closed search or old revision is discarded before publishing or asking for more", async () => {
  let current = true, calls = 0;
  const seen: MatchesSoFar[] = [];
  await searchPages(10, async p => {
    calls++;
    if (p === 1) current = false;
    return { matches: [hit(p)], total: 1 };
  }, () => current, x => seen.push(x));
  expect(calls).toBe(2);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.total).toBe(1);
});
