// TrueType のプログラムへの字形の書き足し（src/font/truetype-write.ts）。小さなフォントを組み立てて確かめる。
// 実在のフォントでの確かめ（fontTools で読めること、poppler の描画が取り寄せ元と同じこと）はコーパスの gate にある。
import { describe, expect, it } from "vitest";
import { appendTrueTypeGlyphs, parseSfnt, trueTypeOutline, type Sfnt } from "../src";
import { composite, empty, font, simple, square, type P } from "./helpers/truetype";

const target = () =>
  font({ glyphs: [empty, simple([square(10, 0, 490, 700)]), simple([square(20, 0, 300, 500), [[50, 50, true], [100, 200, false], [150, 50, true]]])], advances: [500, 520, 340], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] });
const source = (unitsPerEm = 1000) =>
  parseSfnt(font({ unitsPerEm, glyphs: [empty, simple([square(0, 0, 10, 10)]), simple([square(40, -10, 400, 720), [[100, 100, true], [-300, 400, false], [600, 1000, true]]]), composite([[1, 100, 0], [2, -5, 30]])], advances: [500, 300, 610, 700] }));

/** グリフの中身（loca の範囲のバイト列） */
function glyphBytes(s: Sfnt, gid: number): number[] {
  const head = s.table("head")!;
  const long = head[51] === 1;
  const loca = s.table("loca")!;
  const at = (i: number) => (long ? ((loca[i * 4]! << 24) | (loca[i * 4 + 1]! << 16) | (loca[i * 4 + 2]! << 8) | loca[i * 4 + 3]!) >>> 0 : ((loca[i * 2]! << 8) | loca[i * 2 + 1]!) * 2);
  return [...s.table("glyf")!.subarray(at(gid), at(gid + 1))];
}

describe("appending glyphs to a TrueType program", () => {
  it("adds the outline at the end, keeps every existing glyph, metric and mapping, and maps the new code", () => {
    const before = parseSfnt(target());
    const src = source();
    const r = appendTrueTypeGlyphs(target(), [{ source: src, gid: 2, name: "Ccedilla", codes: [{ platform: 3, encoding: 1, code: 0xc7 }] }]);
    const after = parseSfnt(r.data);
    expect(after.problems).toEqual([]);
    expect(r.gids).toEqual([3]);
    expect(r.advances).toEqual([610]);
    expect(after.numGlyphs).toBe(4);
    for (const gid of [0, 1, 2]) {
      expect(glyphBytes(after, gid)).toEqual(glyphBytes(before, gid));
      expect(after.advance(gid)).toBe(before.advance(gid));
    }
    expect(after.advance(3)).toBe(610);
    // 輪郭は取り寄せ元と同じ点。命令は除く
    const outline = trueTypeOutline(after, 3);
    expect(outline).toEqual({ ...trueTypeOutline(src, 2) });
    expect(glyphBytes(after, 3).slice(10 + 2 * 2, 10 + 2 * 2 + 2)).toEqual([0, 0]);
    const cmap = after.cmaps.find((c) => c.platform === 3 && c.encoding === 1)!;
    expect([...cmap.entries()]).toEqual([[65, 1], [66, 2], [0xc7, 3]]);
    expect(after.glyphNames).toEqual([".notdef", "A", "B", "Ccedilla"]);
  });

  it("copies the components of a composite glyph, renumbered", () => {
    const src = source();
    const r = appendTrueTypeGlyphs(target(), [{ source: src, gid: 3, name: "Dcomp" }]);
    const after = parseSfnt(r.data);
    expect(after.numGlyphs).toBe(6);
    expect(r.gids).toEqual([5]);
    const o = trueTypeOutline(after, 5);
    expect(o.kind).toBe("composite");
    if (o.kind !== "composite") return;
    expect(o.components.map((c) => [c.glyph, c.arg1, c.arg2, c.flags & 0x0120])).toEqual([[3, 100, 0, 0x0020], [4, -5, 30, 0]]);
    expect(trueTypeOutline(after, 3)).toEqual(trueTypeOutline(src, 1));
    expect(trueTypeOutline(after, 4)).toEqual(trueTypeOutline(src, 2));
    // 名前のない部品には "glyph<番号>"（.notdef を増やさない）
    expect(after.glyphNames).toEqual([".notdef", "A", "B", "glyph3", "glyph4", "Dcomp"]);
    // 同じ字形を2度頼んでも1度だけ書き足す
    const twice = appendTrueTypeGlyphs(target(), [{ source: src, gid: 2 }, { source: src, gid: 2 }]);
    expect(twice.gids).toEqual([3, 3]);
    expect(parseSfnt(twice.data).numGlyphs).toBe(4);
  });

  it("scales a glyph from a font with another unitsPerEm", () => {
    const r = appendTrueTypeGlyphs(target(), [{ source: source(2048), gid: 2 }]);
    const o = trueTypeOutline(parseSfnt(r.data), 3);
    if (o.kind !== "simple") throw new Error(o.kind);
    const k = 1000 / 2048;
    expect(o.contours[0]!.map((p) => [p.x, p.y])).toEqual([[40, -10], [40, 720], [400, 720], [400, -10]].map(([x, y]) => [Math.round(x! * k), Math.round(y! * k)]));
    expect(o.bbox).toEqual([Math.round(-300 * k), Math.round(-10 * k), Math.round(600 * k), Math.round(1000 * k)]);
    expect(r.advances).toEqual([Math.round(610 * k)]);
  });

  it("gives every glyph its own advance when the last ones shared one, without changing them", () => {
    const shared = font({ glyphs: [empty, simple([square(0, 0, 9, 9)]), simple([square(0, 0, 8, 8)])], advances: [500, 600, 600], hmetrics: 2 });
    const before = parseSfnt(shared);
    const after = parseSfnt(appendTrueTypeGlyphs(shared, [{ source: source(), gid: 1 }]).data);
    expect([0, 1, 2, 3].map((g) => after.advance(g))).toEqual([500, 600, 600, 300]);
    expect([0, 1, 2].map((g) => before.advance(g))).toEqual([500, 600, 600]);
  });

  it("extends the vertical metrics too, keeping the old ones", () => {
    // vhea（縦の寸法が2つ）と vmtx（2つの寸法と、残り1つの上の余白）
    const vhea = [...new Array<number>(34).fill(0), 0, 2];
    const vmtx = [0x03, 0xe8, 0, 50, 0x03, 0x84, 0, 60, 0, 70];
    const data = font({ glyphs: [empty, simple([square(0, 0, 500, 700)]), simple([square(0, 0, 400, 600)])], advances: [500, 600, 600], extra: { vhea, vmtx, hhea: [0, 1, 0, 0, 0x03, 0x20, ...new Array<number>(28).fill(0), 0, 3] } });
    const r = appendTrueTypeGlyphs(data, [{ source: parseSfnt(data), gid: 2 }]);
    const out = parseSfnt(r.data);
    const v = out.table("vmtx")!;
    expect(new DataView(out.table("vhea")!.buffer, out.table("vhea")!.byteOffset).getUint16(34)).toBe(4);
    // 前の寸法はそのまま（3つ目は送りの高さが最後の寸法と同じになる）、足した字形は送りの高さ 900、上の余白 800 - 600
    expect([...v]).toEqual([0x03, 0xe8, 0, 50, 0x03, 0x84, 0, 60, 0x03, 0x84, 0, 70, 0x03, 0x84, 0, 200]);
  });

  it("switches loca to the long form when the glyphs grow past its reach, keeping the offsets", () => {
    // 短い loca は 0x1FFFE までしか指せない
    // 点の間が 255 を超えるので、座標はどれも 2 バイト（書き足す字形も同じ大きさ：約 15KB）
    const big = simple([Array.from({ length: 3000 }, (_, i): P => [i % 2 ? 1000 : 0, i % 2 ? 900 : 0, i % 2 === 0])]);
    const many = font({ glyphs: [empty, ...Array.from({ length: 8 }, () => big)], advances: new Array<number>(9).fill(500) });
    const before = parseSfnt(many);
    expect(before.table("head")![51]).toBe(0);
    const after = parseSfnt(appendTrueTypeGlyphs(many, [{ source: parseSfnt(many), gid: 1 }]).data);
    expect(after.table("head")![51]).toBe(1);
    for (let g = 0; g < 9; g++) expect(glyphBytes(after, g)).toEqual(glyphBytes(before, g));
    expect(trueTypeOutline(after, 9)).toEqual(trueTypeOutline(before, 1));
  });

  it("creates a cmap subtable that is not there, and leaves the others as they were", () => {
    const r = appendTrueTypeGlyphs(target(), [{ source: source(), gid: 2, codes: [{ platform: 3, encoding: 0, code: 0xf041 }, { platform: 1, encoding: 0, code: 0x41 }] }]);
    const after = parseSfnt(r.data);
    expect(after.cmaps.map((c) => [c.platform, c.encoding, c.format, [...c.entries()]])).toEqual([
      [1, 0, 0, [[0x41, 3]]],
      [3, 0, 4, [[0xf041, 3]]],
      [3, 1, 0, [[65, 1], [66, 2]]],
    ]);
  });

  it("keeps an old cmap subtable and every byte after it, for readers that read past its length", () => {
    // 形式 6 で、数（256）が長さ（2 字分）より多い表：pdf.js・poppler は続くバイト列まで読む
    const six = [0, 6, 0, 14, 0, 0, 0, 0, 1, 0, 0, 1, 0, 2];
    const old = [0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 12, ...six];
    const f = font({ glyphs: [empty, simple([square(0, 0, 9, 9)]), simple([square(0, 0, 8, 8)])], advances: [500, 600, 600], extra: { cmap: old } });
    const r = appendTrueTypeGlyphs(f, [{ source: source(), gid: 1, codes: [{ platform: 3, encoding: 1, code: 0x41 }] }]);
    const cmap = parseSfnt(r.data).table("cmap")!;
    // 元の表は、新しい cmap の終わりに、そのままの並びで
    expect([...cmap.subarray(cmap.length - six.length)]).toEqual(six);
    const after = parseSfnt(r.data);
    expect(after.cmaps.map((c) => [c.platform, c.encoding, c.format, [...c.entries()]])).toEqual([
      [1, 0, 6, [[0, 1], [1, 2]]],
      [3, 1, 0, [[0x41, 3]]],
    ]);
  });

  it("drops the per-glyph tables it does not extend, and keeps the rest byte for byte", () => {
    const withExtra = font({ glyphs: [empty, simple([square(0, 0, 9, 9)])], advances: [500, 600], extra: { hdmx: [0, 0, 0, 1], "cvt ": [0, 5, 0, 6], fpgm: [0xb0, 1], name: [1, 2, 3, 4] } });
    const after = parseSfnt(appendTrueTypeGlyphs(withExtra, [{ source: source(), gid: 1 }]).data);
    expect(after.table("hdmx")).toBeNull();
    expect([...after.table("cvt ")!]).toEqual([0, 5, 0, 6]);
    expect([...after.table("fpgm")!]).toEqual([0xb0, 1]);
    expect([...after.table("name")!]).toEqual([1, 2, 3, 4]);
  });
});
