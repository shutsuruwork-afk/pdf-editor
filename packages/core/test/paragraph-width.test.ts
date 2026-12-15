import { expect, it } from "vitest";
import { planParagraphEdit } from "../src/edit/paragraph";
import { contentOf, open } from "./helpers/edit";

const title = "BT /F2 10 Tf 110 700 Td (A title) Tj ET";
const paragraph = "BT /F2 10 Tf 100 700 Td (a line with gaps) Tj 0 -13 Td (a line with more) Tj 0 -13 Td (at the end) Tj ET";

it("predicts widths with the same rows, caret, refusal and clipping as a complete edit plan", () => {
  const cases = [
    title, paragraph, "q 0 1 -1 0 800 0 cm " + paragraph + " Q",
    "100 680 90 35 re W n " + title,
    "100 697 43 12 re W n " + title,
    "0 0 m 400 0 l 300 780 l 0 760 l h W n " + title,
    "110 698 m 152 698 l S " + title,
    "BT /F2 10 Tf 200 700 Td [(A) 350 (B) 350 (C)] TJ ET",
  ];
  const problems = new Set<string>();
  let wraps = 0;
  for (const content of cases) {
    const editor = open(content), page = editor.page(0);
    const bytes = contentOf(editor);
    for (const [line, l] of page.lines.entries()) {
      for (const index of [0, 2, l.elements.length]) for (const text of ["", "W", "WWWW", "W".repeat(32), "漢"]) {
        const at = { line, index: Math.min(index, l.elements.length) };
        const full = planParagraphEdit(page, at, at, text, editor.encoders, 0, { flow: false, decor: false });
        const test = planParagraphEdit(page, at, at, text, editor.encoders, 0, { flow: false, decor: false, measure: true });
        if (full.problem) problems.add(full.problem);
        if (full.added) wraps++;
        expect(test.caretAt).toEqual(full.caretAt);
        expect(test.rejected).toEqual(full.rejected);
        expect(test.problem).toBe(full.problem);
        expect(test.added).toBe(full.added);
        const span = ({ baseline, start, end }: { baseline: number; start: number; end: number }) => [baseline, start, end];
        expect(test.lines.map(span)).toEqual(full.lines.map(span));
      }
    }
    expect(editor.canUndo).toBe(false);
    expect(contentOf(editor)).toEqual(bytes);
  }
  expect(problems.has("clip")).toBe(true);
  expect(problems.has("locked")).toBe(true);
  expect(wraps).toBeGreaterThan(0);
});
