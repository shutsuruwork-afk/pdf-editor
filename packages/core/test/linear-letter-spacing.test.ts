import { expect, it } from "vitest";
import { runLeads } from "../src/edit/line";

it("uses exactly the same closest letter spacing as checking every candidate, including left ties", () => {
  const n = 10, items = Array.from({length: n}, (_, i) => i);
  for (const gaps of [0, 0b1000100010, 0b10100101, 0b1101000000, (1 << n) - 1]) {
    const letter = (i: number) => !(gaps & (1 << i));
    for (let mask = 0; mask < 1 << n; mask++) {
      const known = (i: number) => (mask & (1 << i)) === 0 ? undefined : (i - 4) / 100;
      const reference = new Map<number, number>();
      for (let start = 0; start < n;) {
        if (!letter(start)) { start++; continue; }
        let end = start;
        while (end < n && letter(end)) end++;
        for (let i = start + 1; i < end; i++) {
          let best = Infinity;
          for (let q = start; q < end; q++) {
            const spacing = known(q);
            if (spacing === undefined) continue;
            const distance = q <= i - 1 ? i - 1 - q : q - i;
            if (distance < best) {
              best = distance;
              reference.set(i, spacing);
            }
          }
        }
        start = end;
      }
      expect(runLeads(items, letter, known)).toEqual(reference);
    }
  }
});
