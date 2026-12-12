// 文書の字詰めの表（src/edit/kerning.ts）。
import { describe, expect, it } from "vitest";
import { pageKerning, kernOf } from "../src";
import { open } from "./helpers/edit";

describe("the kerning of the document's text", () => {
  const objects = { 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>" };
  const chars = (content: string) => open(content, objects, "<< /Font << /F1 10 0 R >> >>").page(0).text.chars;

  it("takes how far each pair is set from the usual spacing, when the page always sets the pair alike", () => {
    // ふつうの字間（TJ の数なし）の組が多い行に、A V（80）・o w（30）・e r（100）を詰める
    const c = chars("BT /F1 10 Tf 100 700 Td [(A) 80 (Vbcdgh) (o) 30 (wijkl) (e) 100 (rmnpq) (A) 80 (V)] TJ 0 -20 Td [(o) 30 (wstuvxyz)] TJ ET");
    const t = pageKerning(c);
    const font = c[0]!.font;
    const code = (s: string) => s.charCodeAt(0);
    expect(kernOf(t, font, code("A"), code("V"))).toBe(80);
    expect(kernOf(t, font, code("o"), code("w"))).toBe(30);
    // "e r" は 1 度だけ 100：数える（いつも同じ）。"V o" は字詰めなし（0）
    expect(kernOf(t, font, code("e"), code("r"))).toBe(100);
    expect(kernOf(t, font, code("V"), code("o"))).toBe(0);
  });

  it("reads an even spacing of every pair in a line as letter spacing, not as kerning", () => {
    const c = chars("BT /F1 10 Tf 100 700 Td [(a) -100 (b) -100 (c) -100 (d) -100 (e) -100 (f) -100 (g)] TJ ET");
    expect(pageKerning(c).size).toBe(0);
  });

  it("leaves out pairs kerned differently across the page, word gaps and pairs split between operators", () => {
    const c = chars("BT /F1 10 Tf 100 700 Td [(T) 60 (o) (T) 20 (o)] TJ 0 -20 Td [(a) -333 (b)] TJ 0 -20 Td (x) Tj 3 0 Td (y) Tj ET");
    const t = pageKerning(c);
    const font = c[0]!.font;
    const code = (s: string) => s.charCodeAt(0);
    expect(kernOf(t, font, code("T"), code("o"))).toBe(0);
    expect(kernOf(t, font, code("a"), code("b"))).toBe(0);
    expect(kernOf(t, font, code("x"), code("y"))).toBe(0);
  });

  it("counts the character spacing as part of the advance, not as kerning", () => {
    const c = chars("BT /F1 10 Tf 0.5 Tc 100 700 Td [(A) 80 (Vbcdgh) (A) 80 (Vijkl)] TJ ET");
    expect(kernOf(pageKerning(c), c[0]!.font, 65, 86)).toBe(80);
  });
});

describe("typing pairs the document kerns", () => {
  const objects = { 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>" };
  const xOf = (e: ReturnType<typeof open>, ch: string, nth: number) => e.page(0).text.chars.filter((c) => c.text === ch)[nth]!.matrix[4];

  it("sets a typed pair as close as the page sets it", () => {
    // ページの A V はいつも 80 詰めてある（字の大きさ 10：0.8pt）
    const e = open("BT /F1 10 Tf 100 700 Td [(A) 80 (Vast) ( ) (lands) ( ) (A) 80 (V)] TJ ET", objects, "<< /Font << /F1 10 0 R >> >>");
    const end = e.page(0).lines[0]!.elements.length;
    expect(e.page(0).replace(0, { from: end, to: end, text: " AV" })).toMatchObject({ changed: true });
    // Helvetica の A の送りは 667：打った A から V までは 6.67 − 0.8
    expect(xOf(e, "V", 2) - xOf(e, "A", 2)).toBeCloseTo(6.67 - 0.8, 3);
  });

  it("leaves a pair alone that the page does not kern", () => {
    const e = open("BT /F1 10 Tf 100 700 Td [(A) 80 (Vast) ( ) (lands) ( ) (A) 80 (V)] TJ ET", objects, "<< /Font << /F1 10 0 R >> >>");
    const end = e.page(0).lines[0]!.elements.length;
    expect(e.page(0).replace(0, { from: end, to: end, text: " VA" })).toMatchObject({ changed: true });
    // V の送りは 667：V A は詰めない
    expect(xOf(e, "A", 2) - xOf(e, "V", 2)).toBeCloseTo(6.67, 3);
  });
});
