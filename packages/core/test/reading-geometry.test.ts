import { expect, it } from "vitest";
import { lineText } from "../src";
import { open } from "./helpers/edit";

const row = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x} ${y} Td (${s}) Tj ET`;

it("a late overprint changes the reading even after many clean rows", () => {
  const rows = Array.from({ length: 36 }, (_, i) => row(50, 740 - 13 * i, "AA B C")).join("\n");
  const page = open(rows + "\n" + row(50.2, 739.8, "A")).page(0);
  expect(page.layout.duplicates.get(36 * 6)).toBe(0);
  expect(page.lines.map(lineText)).toEqual(Array(36).fill("AA B C"));
  expect(page.lines[0]!.elements[0]).toMatchObject({ kind: "cell", chars: [0, 216] });
});

it("compares a glyph against earlier rows, not just its immediate predecessor", () => {
  const page = open([row(50, 700, "A"), row(50, 500, "x"), row(50.3, 700, "A")].join("\n")).page(0);
  expect([...page.layout.duplicates]).toEqual([[2, 0]]);
});

it("a tight pair of narrow glyphs keeps its lock and repeated glyphs do not vanish", () => {
  const page = open("BT /F2 10 Tf 50 700 Td [(A) 350 (B) 350 (C) 350 (D)] TJ ET").page(0);
  expect(page.lines.map(lineText)).toEqual(["ABCD"]);
  expect(page.lines[0]!.locked).toBe("metrics");
  const normal = open(row(50, 700, "AA...BB")).page(0);
  expect(normal.layout.duplicates.size).toBe(0);
  expect(normal.lines[0]!.locked).toBeNull();
  expect(normal.lines.map(lineText)).toEqual(["AA...BB"]);
});
