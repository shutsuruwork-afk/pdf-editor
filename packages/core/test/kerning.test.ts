// 文書の字詰めの表（src/edit/kerning.ts）。
import { describe, expect, it } from "vitest";
import { pageKerning, kernOf } from "../src";
import { open } from "./helpers/edit";

describe("the kerning of the document's text", () => {
  const objects = { 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>" };
  const chars = (content: string) => open(content, objects, "<< /Font << /F1 10 0 R >> >>").page(0).text.chars;

  it("takes each pair's TJ number, when the page always kerns the pair alike", () => {
    const c = chars("BT /F1 10 Tf 100 700 Td [(A) 80 (Vo) 30 (we) 100 (r) (A) 80 (V)] TJ 0 -20 Td [(o) 30 (w) (we)] TJ ET");
    const t = pageKerning(c);
    const font = c[0]!.font;
    const code = (s: string) => s.charCodeAt(0);
    expect(kernOf(t, font, code("A"), code("V"))).toBe(80);
    expect(kernOf(t, font, code("o"), code("w"))).toBe(30);
    // "e r" は 1 度だけ 100：数える（いつも同じ）。"V o" は字詰めなし（0）
    expect(kernOf(t, font, code("e"), code("r"))).toBe(100);
    expect(kernOf(t, font, code("V"), code("o"))).toBe(0);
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
    const c = chars("BT /F1 10 Tf 0.5 Tc 100 700 Td [(A) 80 (V) (A) 80 (V)] TJ ET");
    expect(kernOf(pageKerning(c), c[0]!.font, 65, 86)).toBe(80);
  });
});
