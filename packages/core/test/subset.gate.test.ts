// TrueType の部分集合（font/truetype-subset.ts）：同梱の似た書体のすべてで、入れた字の字形の輪郭と送り幅が、元の
// フォントと同じこと（可変フォントは、軸の両端と途中の位置でも）。似た書体の計算（SimilarFont）にも同じ字形が出る。
// 配る大きさも出す。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OUTLINE_TABLES, SimilarFont, parseSfnt, subsetTrueType, trueTypeGlyphOutline, variationAxes, type Sfnt } from "../src";
import { fontsDir } from "./helpers/corpus";
import { rng } from "./helpers/random";

const BASE = [..." ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"].map((c) => c.codePointAt(0)!);

function unicodeGlyph(sfnt: Sfnt, cp: number): number {
  const cmap = sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 10) ?? sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 1) ?? sfnt.cmaps.find((c) => c.platform === 0)!;
  return cmap.glyph(cp);
}

/** フォントの字（Unicode の cmap に載っている字） */
function codepointsOf(sfnt: Sfnt): number[] {
  const out: number[] = [];
  for (let cp = 0x20; cp < 0x10000; cp++) if (unicodeGlyph(sfnt, cp) > 0) out.push(cp);
  return out;
}

describe("TrueType subsets of the bundled fonts", () => {
  it("keep the outlines and advances of the glyphs they keep, at every axis position tried", () => {
    expect(existsSync(fontsDir), "同梱の書体がない：node scripts/fonts.mts fetch").toBe(true);
    const rand = rng(20261207);
    const files = readdirSync(fontsDir)
      .sort()
      .flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf")).sort().map((f) => join(fontsDir, d, f)));
    expect(files.length).toBeGreaterThan(20);
    let [whole, parts] = [0, 0];
    for (const file of files) {
      const data = new Uint8Array(readFileSync(file));
      const full = parseSfnt(data);
      const all = codepointsOf(full);
      // 土台（英数字）と、ほかの字から 40 字（どの書体でも、複合字形を含む字が入る）
      const others = all.filter((cp) => !BASE.includes(cp));
      const picked = new Set(BASE);
      for (let k = 0; k < 40 && others.length > 0; k++) picked.add(others[Math.floor(rand() * others.length)]!);
      const sub = subsetTrueType(data, picked);
      whole += data.length;
      parts += sub.data.length;
      const small = parseSfnt(sub.data);
      expect(sub.codepoints, file).toEqual([...picked].filter((cp) => unicodeGlyph(full, cp) > 0).sort((a, b) => a - b));
      expect(small.problems, file).toEqual([]);
      const axes = variationAxes(full);
      expect(variationAxes(small), file).toEqual(axes);
      const locations: (Record<string, number> | undefined)[] = [undefined];
      if (axes.length > 0) {
        locations.push(Object.fromEntries(axes.map((a) => [a.tag, a.min])), Object.fromEntries(axes.map((a) => [a.tag, a.max])));
        locations.push(Object.fromEntries(axes.map((a) => [a.tag, a.min + rand() * (a.max - a.min)])));
      }
      for (const cp of sub.codepoints) {
        const [g, h] = [unicodeGlyph(full, cp), unicodeGlyph(small, cp)];
        expect(h, `${file} U+${cp.toString(16)}`).toBeGreaterThan(0);
        for (const at of locations) expect(trueTypeGlyphOutline(small, h, at), `${file} U+${cp.toString(16)} ${JSON.stringify(at)}`).toEqual(trueTypeGlyphOutline(full, g, at));
      }
      // 似た書体の計算が読む字形も同じ
      const [a, b] = [new SimilarFont("full", "f", full), new SimilarFont("small", "s", small)];
      for (const ch of ["A", "g", "0", String.fromCodePoint(...[...picked].slice(-1))]) expect(b.glyph(ch, locations.at(-1)), `${file} ${ch}`).toEqual(a.glyph(ch, locations.at(-1)));
      // 配る部分（輪郭と送り幅に要る表だけ）も、字形は同じ
      const bare = parseSfnt(subsetTrueType(data, picked, { keep: OUTLINE_TABLES }).data);
      expect(variationAxes(bare), file).toEqual(axes);
      for (const cp of sub.codepoints)
        for (const at of [undefined, locations.at(-1)]) expect(trueTypeGlyphOutline(bare, unicodeGlyph(bare, cp), at), `${file} U+${cp.toString(16)} bare`).toEqual(trueTypeGlyphOutline(full, unicodeGlyph(full, cp), at));
    }
    console.log(`subsets: ${files.length} fonts, ${(whole / 1048576).toFixed(1)} MB → ${(parts / 1048576).toFixed(2)} MB (base and 40 more characters each)`);
  }, 600_000);
});
