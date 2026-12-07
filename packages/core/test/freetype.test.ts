// FreeType の顔の写し（src/font/freetype.ts）：受け入れる cmap、名前から作る (3,1) の表、開いたときの表、開けないフォント。
// 実際の FreeType（PDFium の中）との突き合わせは viewers-pdfium.external.gate.test.ts。
import { describe, expect, it } from "vitest";
import { freetypeFace, freetypeNameUnicode, parseSfnt } from "../src";
import { empty, font, simple, square } from "./helpers/truetype";

const u16 = (v: number) => [(v >> 8) & 255, v & 255];
const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const glyphs = (n: number) => Array.from({ length: n }, (_, i) => (i === 0 ? empty : simple([square(0, 0, 100 + i, 100)])));
/** 形式 0 の表（length の欄は len） */
const format0 = (map: Record<number, number>, len = 262) => {
  const t = new Array<number>(256).fill(0);
  for (const [c, g] of Object.entries(map)) t[Number(c)] = g;
  return [...u16(0), ...u16(len), ...u16(0), ...t];
};
/** cmap の表：[platform, encoding, 中身（null なら位置 0）] */
function cmap(subs: [number, number, number[] | null][]): number[] {
  const out = [...u16(0), ...u16(subs.length)];
  let at = 4 + subs.length * 8;
  const body: number[] = [];
  for (const [p, e, data] of subs) {
    out.push(...u16(p), ...u16(e), ...u32(data ? at : 0));
    if (data) (body.push(...data), (at += data.length));
  }
  return [...out, ...body];
}
const face = (o: { n?: number; cmap?: number[]; post?: string[]; unitsPerEm?: number }) => {
  const n = o.n ?? 4;
  return freetypeFace(parseSfnt(font({ glyphs: glyphs(n), advances: new Array(n).fill(500), unitsPerEm: o.unitsPerEm, post: o.post, extra: o.cmap ? { cmap: o.cmap } : {} })));
};

describe("the FreeType face", () => {
  it("takes the cmap subtables FreeType accepts, in directory order", () => {
    const f = face({ cmap: cmap([[1, 0, null], [3, 0, format0({ 65: 1 }, 100)], [1, 0, format0({ 65: 2 })], [3, 1, format0({ 65: 3 })]]) })!;
    // 位置 0 の項目と、length の欄が 262 より小さい形式 0 は捨てる
    expect(f.charmaps.map((c) => [c.platform, c.encoding, c.glyph(65)])).toEqual([[1, 0, 2], [3, 1, 3]]);
    expect(f.charmaps.map((c) => c.kind)).toEqual(["appleRoman", "unicode"]);
  });

  it("selects the last Unicode table when it opens", () => {
    const f = face({ cmap: cmap([[0, 3, format0({ 65: 1 })], [3, 1, format0({ 65: 2 })], [1, 0, format0({ 65: 3 })]]) })!;
    expect(f.unicode).toBe(1);
    expect(face({ cmap: cmap([[1, 0, format0({ 65: 3 })]]) })!.unicode).toBe(-1);
  });

  it("drops a format 4 table whose segment starts after it ends", () => {
    const seg = (starts: number[], ends: number[]) => {
      const n = starts.length;
      return [...u16(4), ...u16(16 + n * 8), ...u16(0), ...u16(n * 2), 0, 0, 0, 0, 0, 0, ...ends.flatMap(u16), 0, 0, ...starts.flatMap(u16), ...starts.flatMap(() => u16(1)), ...starts.flatMap(() => u16(0))];
    };
    expect(face({ cmap: cmap([[3, 1, seg([65, 0xffff], [66, 0xffff])]]) })!.charmaps[0]!.glyph(65)).toBe(66);
    expect(face({ cmap: cmap([[3, 1, seg([67, 0xffff], [66, 0xffff])]]) })!.charmaps).toEqual([]);
  });

  it("makes a (3,1) table from the glyph names when there is no Unicode or Symbol table", () => {
    const f = face({ n: 5, post: [".notdef", "A.sc", "A", "uni00E9", "space"], cmap: cmap([[1, 0, format0({ 65: 1 })]]) })!;
    expect(f.hasGlyphNames).toBe(true);
    const made = f.charmaps[1]!;
    expect([made.platform, made.encoding, made.format]).toEqual([3, 1, -1]);
    // 変種（"." の後ろがある名前）より、そのものの名前を
    expect(made.glyph(0x41)).toBe(2);
    expect(made.glyph(0xe9)).toBe(3);
    // space は、U+00A0 の名前のグリフがなければ U+00A0 にも
    expect(made.glyph(0xa0)).toBe(4);
    expect(f.unicode).toBe(1);
    expect(f.nameIndex("A")).toBe(2);
    expect(f.nameIndex("B")).toBe(0);
    // (3,0) があれば作らない
    expect(face({ n: 5, post: [".notdef", "A.sc", "A", "uni00E9", "space"], cmap: cmap([[3, 0, format0({ 65: 1 })]]) })!.charmaps).toHaveLength(1);
  });

  it("has no glyph names without a post table, and none come from a cmap", () => {
    const f = face({ cmap: cmap([[1, 0, format0({ 65: 1 })]]) })!;
    expect(f.hasGlyphNames).toBe(false);
    expect(f.charmaps).toHaveLength(1);
    expect(f.nameIndex(".notdef")).toBe(0);
  });

  it("refuses a program whose unitsPerEm is out of range", () => {
    expect(face({ unitsPerEm: 0 })).toBeNull();
    expect(face({ unitsPerEm: 20000 })).toBeNull();
    expect(face({ unitsPerEm: 16 })).not.toBeNull();
  });

  it("reads glyph names into Unicode as FreeType does", () => {
    const V = 0x80000000;
    expect(freetypeNameUnicode("uni0041")).toBe(0x41);
    expect(freetypeNameUnicode("uni0041.sc")).toBe(0x41 + V);
    expect(freetypeNameUnicode("u1F600")).toBe(0x1f600);
    expect(freetypeNameUnicode("A.swash")).toBe(0x41 + V);
    // 16進は大文字だけ。"_" でつないだ名前はグリフ一覧になければ 0
    expect(freetypeNameUnicode("uni00e9")).toBe(0);
    expect(freetypeNameUnicode("f_i")).toBe(0);
    expect(freetypeNameUnicode(".notdef")).toBe(0);
  });
});
