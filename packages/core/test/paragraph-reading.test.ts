import { expect, it } from "vitest";
import { changePdfSelection, lineText } from "../src";
import { open, placed } from "./helpers/edit";

const paragraph = Array.from({ length: 20 }, (_, i) =>
  `BT /F2 10 Tf 100 ${710 - 13 * i} Td (row ${10 + i} keep the spaces between words in this long paragraph) Tj ET`).join("\n");

it("remembers the home of many glyphs after line breaks move on each keystroke", () => {
  const apply = (pieces: string[]) => {
    const editor = open(paragraph + "\nBT /F1 12 Tf 80 120 Td (Fixed feet) Tj ET");
    let at = { line: 0, index: 2 };
    for (const text of pieces) {
      const r = changePdfSelection(editor.page(0), { from: at, to: at, text });
      expect(r).toMatchObject({ changed: true, rejected: [] });
      at = r.position!;
    }
    const p = editor.page(0);
    expect(p.composition(0)?.origins?.length).toBeGreaterThan(100);
    expect(p.lines.map(lineText).at(-1)).toBe("Fixed feet");
    return { lines: p.lines.map(lineText), placed: placed(p) };
  };
  const addition = "An extra sentence. ";
  expect(apply([...addition])).toEqual(apply([addition]));
});
