// 形式をまたいだ輪郭の写し（src/font/outline.ts）と、それを使った字形の書き足し（truetype-write.ts・cff-write.ts）。
import { describe, expect, it } from "vitest";
import {
  QUADRATIC_TOLERANCE,
  appendCffGlyphs,
  appendTrueTypeGlyphs,
  cffGlyphOutline,
  cubicToQuads,
  outlineDistance,
  parseCff,
  parseSfnt,
  reversePath,
  runType2,
  toCubic,
  trueTypeGlyphOutline,
  trueTypeOutline,
  type GlyphOutline,
  type OutlineSegment,
} from "../src";
import { cffFont, rect, type CffStep } from "./helpers/cff";
import { rng } from "./helpers/random";
import { empty, font, simple, square, type P } from "./helpers/truetype";

type Pt = [number, number];
const cubicAt = (p: Pt[], t: number): Pt => {
  const u = 1 - t;
  const k = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
  return [0, 1].map((i) => k.reduce((s, w, j) => s + w * p[j]![i]!, 0)) as Pt;
};
const quadAt = (p: Pt[], t: number): Pt => {
  const u = 1 - t;
  const k = [u * u, 2 * u * t, t * t];
  return [0, 1].map((i) => k.reduce((s, w, j) => s + w * p[j]![i]!, 0)) as Pt;
};

/** 輪郭の囲む面積（向きつき：反時計回りが正。曲線は細かく分けて） */
function area(g: GlyphOutline): number {
  let sum = 0;
  let start: Pt = [0, 0];
  let at: Pt = [0, 0];
  const edge = (to: Pt) => {
    sum += at[0] * to[1] - to[0] * at[1];
    at = to;
  };
  for (const s of g.path) {
    if (s.op === "move") {
      edge(start);
      start = [s.x, s.y];
      at = start;
    } else if (s.op === "line") edge([s.x, s.y]);
    else {
      const from = at;
      for (let i = 1; i <= 64; i++) edge(s.op === "curve" ? cubicAt([from, [s.x1, s.y1], [s.x2, s.y2], [s.x, s.y]], i / 64) : quadAt([from, [s.x1, s.y1], [s.x, s.y]], i / 64));
    }
  }
  edge(start);
  return sum / 2;
}

/** 円に近い輪郭（3次の曲線4本、反時計回り） */
const circle = (cx: number, cy: number, r: number): CffStep[] => {
  const k = Math.round(r * 0.5523);
  return [
    ["m", cx + r, cy],
    ["c", cx + r, cy + k, cx + k, cy + r, cx, cy + r],
    ["c", cx - k, cy + r, cx - r, cy + k, cx - r, cy],
    ["c", cx - r, cy - k, cx - k, cy - r, cx, cy - r],
    ["c", cx + k, cy - r, cx + r, cy - k, cx + r, cy],
  ];
};

describe("converting curves", () => {
  it("approximates a cubic curve by quadratic ones within the tolerance, joined end to end", () => {
    const r = rng(7);
    for (let k = 0; k < 500; k++) {
      const p = Array.from({ length: 4 }, () => [Math.floor(r() * 2000) - 1000, Math.floor(r() * 2000) - 1000] as Pt);
      const tolerance = [0.5, 1, 0.05][k % 3]!;
      const quads = cubicToQuads(p[0]!, p[1]!, p[2]!, p[3]!, tolerance);
      expect(quads.at(-1)![1]).toEqual(p[3]);
      let worst = 0;
      let from: Pt = p[0]!;
      quads.forEach(([q, end], i) => {
        for (let j = 0; j <= 100; j++) {
          const a = cubicAt(p, (i + j / 100) / quads.length);
          const b = quadAt([from, [q[0], q[1]], [end[0], end[1]]], j / 100);
          worst = Math.max(worst, Math.hypot(a[0] - b[0], a[1] - b[1]));
        }
        from = [end[0], end[1]];
      });
      expect(worst).toBeLessThanOrEqual(tolerance * (1 + 1e-9));
    }
  });

  it("writes a quadratic curve as the same cubic curve", () => {
    const r = rng(11);
    for (let k = 0; k < 100; k++) {
      const p = Array.from({ length: 3 }, () => [r() * 1000, r() * 1000] as Pt);
      const [c] = toCubic([{ op: "move", x: p[0]![0], y: p[0]![1] }, { op: "quad", x1: p[1]![0], y1: p[1]![1], x: p[2]![0], y: p[2]![1] }]).slice(1);
      if (c?.op !== "curve") throw new Error("not a curve");
      for (let j = 0; j <= 10; j++) {
        const a = quadAt(p, j / 10);
        const b = cubicAt([p[0]!, [c.x1, c.y1], [c.x2, c.y2], [c.x, c.y]], j / 10);
        expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThan(1e-9);
      }
    }
  });

  it("reverses the direction of every contour without changing the shape", () => {
    const path: OutlineSegment[] = [
      { op: "move", x: 0, y: 0 },
      { op: "line", x: 500, y: 0 },
      { op: "curve", x1: 600, y1: 200, x2: 600, y2: 400, x: 500, y: 600 },
      { op: "quad", x1: 250, y1: 800, x: 0, y: 600 },
      { op: "move", x: 100, y: 100 },
      { op: "line", x: 100, y: 300 },
      { op: "line", x: 300, y: 300 },
      { op: "line", x: 100, y: 100 },
    ];
    const g: GlyphOutline = { path, advance: 700, em: 1000, clockwise: false };
    const back: GlyphOutline = { ...g, path: reversePath(path) };
    expect(outlineDistance(g, back)).toBeLessThan(1e-9);
    expect(area(back)).toBeCloseTo(-area(g), 6);
    expect(back.path.filter((s) => s.op === "move")).toEqual([{ op: "move", x: 0, y: 0 }, { op: "move", x: 100, y: 100 }]);
    expect(outlineDistance({ ...g, path: reversePath(back.path) }, g)).toBeLessThan(1e-9);
  });

  it("measures how far two shapes are apart, whatever their direction, start and degree", () => {
    const sq = (dx: number): GlyphOutline => ({ path: [{ op: "move", x: 100 + dx, y: 0 }, { op: "line", x: 600 + dx, y: 0 }, { op: "line", x: 600 + dx, y: 700 }, { op: "line", x: 100 + dx, y: 700 }], advance: 700, em: 1000, clockwise: false });
    expect(outlineDistance(sq(0), sq(0))).toBeLessThan(1e-12);
    expect(outlineDistance(sq(0), sq(2))).toBeCloseTo(0.002, 9);
    expect(outlineDistance(sq(0), { ...sq(0), path: reversePath(sq(0).path) })).toBeLessThan(1e-12);
    // 長い斜めの辺（升目を多くまたぐ）と、辺の途中のふくらみ（頂点だけでは見えない）
    const slash = (bend: number): GlyphOutline => ({ path: [{ op: "move", x: 0, y: 0 }, { op: "line", x: 50, y: 0 }, { op: "line", x: 950 + bend, y: 1000 }, { op: "line", x: 900, y: 1000 }], advance: 1000, em: 1000, clockwise: false });
    expect(outlineDistance(slash(0), { ...slash(0), path: reversePath(slash(0).path) }, 0.003)).toBeLessThan(1e-12);
    const bent: GlyphOutline = { ...slash(0), path: [...slash(0).path.slice(0, 2), { op: "line", x: 502, y: 500 }, ...slash(0).path.slice(2)] };
    expect(outlineDistance(slash(0), bent, 0.01)).toBeGreaterThan(0.0013);
    // 単位が違っても、em あたりで
    const big = sq(2);
    expect(outlineDistance(sq(0), { ...big, path: big.path.map((s) => ({ ...s, x: s.x * 2, y: s.y * 2 })), em: 2000 })).toBeCloseTo(0.002, 9);
    // 許容（limit）より遠ければ Infinity。何も描かないものどうしは 0、一方だけなら Infinity
    expect(outlineDistance(sq(0), sq(50), 0.01)).toBe(Infinity);
    const none: GlyphOutline = { path: [], advance: 250, em: 1000, clockwise: false };
    expect(outlineDistance(none, none)).toBe(0);
    expect(outlineDistance(none, sq(0))).toBe(Infinity);
  });
});

describe("adding a glyph of another format", () => {
  it("writes a CFF glyph into a TrueType font as quadratic curves, clockwise, within the tolerance", () => {
    const source = parseCff(cffFont({ glyphs: [{ name: ".notdef", width: 0, path: [] }, { name: "O", width: 700, path: circle(350, 350, 300) }], nominalWidthX: 500 }));
    const glyph = cffGlyphOutline(source, 1);
    expect(glyph).toMatchObject({ advance: 700, em: 1000, clockwise: false });
    const A: P[] = square(100, 0, 1100, 1400);
    const target = font({ unitsPerEm: 2048, glyphs: [empty, simple([A])], advances: [1000, 1300], cmap: [[3, 1, { 65: 1 }]] });
    const r = appendTrueTypeGlyphs(target, [{ outline: glyph, codes: [{ platform: 3, encoding: 1, code: 0x4f }] }]);
    expect(r.gids).toEqual([2]);
    expect(r.advances).toEqual([Math.round((700 * 2048) / 1000)]);
    const sfnt = parseSfnt(r.data);
    expect(sfnt.cmaps.find((c) => c.platform === 3)!.glyph(0x4f)).toBe(2);
    const written = trueTypeGlyphOutline(sfnt, 2);
    // 近似の許容と、座標の丸め（0.5 単位まで、斜めに √2 倍）
    expect(outlineDistance(glyph, written, 0.01)).toBeLessThanOrEqual(QUADRATIC_TOLERANCE + Math.SQRT1_2 / 2048);
    expect(written.path.some((s) => s.op === "quad")).toBe(true);
    // 外側の輪郭は時計回り（面積が負）。左の余白は字形の左端（描くソフトがずらさない）
    expect(area(written)).toBeLessThan(0);
    expect(Math.sign(area(written))).toBe(-Math.sign(area(glyph)));
    const o = trueTypeOutline(sfnt, 2);
    if (o.kind !== "simple") throw new Error("not simple");
    expect(sfnt.advance(2)).toBe(r.advances[0]);
    // 前からの字形は同じ
    expect(trueTypeOutline(sfnt, 1)).toEqual(trueTypeOutline(parseSfnt(target), 1));
  });

  it("writes a TrueType glyph into a CFF font as cubic curves with whole coordinates, counter-clockwise, where it is drawn", () => {
    // 2次の曲線を持つ字形（左の余白 10 と左端 60 が違う：描くソフトは左へ 50 ずらす）
    const O: P[] = [[60, 700, true], [60, 1400, false], [700, 1400, true], [1340, 1400, false], [1340, 700, true], [1340, 0, false], [700, 0, true], [60, 0, false]];
    const source = parseSfnt(font({ unitsPerEm: 2048, glyphs: [empty, simple([O])], advances: [1000, 1400], cmap: [[3, 1, { 0x4f: 1 }]] }));
    const glyph = trueTypeGlyphOutline(source, 1);
    expect(glyph.path[0]).toEqual({ op: "move", x: 10, y: 700 });
    const target = cffFont({ glyphs: [{ name: ".notdef", width: 500, path: [] }, { name: "A", width: 600, path: rect(10, 0, 590, 700) }], defaultWidthX: 500, nominalWidthX: 600 });
    const r = appendCffGlyphs(target, [{ outline: glyph, name: "O" }]);
    expect(r.gids).toEqual([2]);
    expect(r.advances).toEqual([Math.round((1400 * 1000) / 2048)]);
    const cff = parseCff(r.data);
    expect(cff.glyphNames).toEqual([".notdef", "A", "O"]);
    const written = cffGlyphOutline(cff, 2);
    expect(written.advance).toBe(r.advances[0]);
    // 同じ曲線の3次の制御点を、整数に丸めたもの（0.5 単位まで、斜めに √2 倍）
    expect(outlineDistance(glyph, written, 0.01)).toBeLessThanOrEqual(Math.SQRT1_2 / 1000);
    expect(outlineDistance(glyph, written, 0.01)).toBeGreaterThan(0);
    expect(Math.sign(area(written))).toBe(1);
    expect(Math.sign(area(glyph))).toBe(-1);
    // 前からの字形は同じ
    const old = parseCff(target);
    for (const g of [0, 1]) {
      const run = (c: typeof cff) => runType2(c.charStrings[g]!, { localSubrs: [], globalSubrs: [], nominalWidthX: 600, defaultWidthX: 500 });
      expect(run(cff)).toEqual(run(old));
    }
  });

  it("writes into the design units of a CFF font: the slant and the width scale of its matrix apply to the new glyph too", () => {
    const glyph: GlyphOutline = { path: [{ op: "move", x: 0, y: 0 }, { op: "line", x: 100, y: 0 }, { op: "line", x: 100, y: 500 }], advance: 500, em: 1000, clockwise: false };
    // 傾けて作った斜体（どの字形も、FontMatrix で同じに傾く）：字形は戻さずに書く
    const skewed = cffFont({ glyphs: [{ name: ".notdef", width: 0, path: [] }], fontMatrix: ["0.001", "0", "0.0002", "0.001", "0", "0"] });
    expect(parseCff(skewed).fontMatrices).toEqual([[0.001, 0, 0.0002, 0.001, 0, 0]]);
    const r = appendCffGlyphs(skewed, [{ outline: glyph, name: "x" }]);
    expect(cffGlyphOutline(parseCff(r.data), 1).path).toEqual(glyph.path);
    // 字形を回す単位は扱わない
    const turned = cffFont({ glyphs: [{ name: ".notdef", width: 0, path: [] }], fontMatrix: ["0", "0.001", "-0.001", "0", "0", "0"] });
    expect(() => appendCffGlyphs(turned, [{ outline: glyph, name: "x" }])).toThrow(/rotates or mirrors/);
    const half = cffFont({ glyphs: [{ name: ".notdef", width: 0, path: [] }], fontMatrix: ["0.0005", "0", "0", "0.0005", "0", "0"] });
    // 2000 単位の CFF には、2倍にして書く
    expect(appendCffGlyphs(half, [{ outline: { ...glyph, advance: 500 }, name: "x" }]).advances).toEqual([1000]);
  });
});
