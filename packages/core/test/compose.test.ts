// 部品からの字の組み立て（src/font/compose.ts と、編集での使い方）。
import { describe, expect, it } from "vitest";
import { composeAccented, letterParts, textSpacePath, type ComposeParts, type GlyphOutline, type OutlineSegment } from "../src";
import { lineOf, lines, open } from "./helpers/edit";
import { empty, font, simple, type P } from "./helpers/truetype";

type Rect = [x0: number, y0: number, x1: number, y1: number];
/** 長方形の輪郭（時計回り）を並べた字形 */
const glyph = (rects: Rect[], advance = 500): GlyphOutline => ({
  path: rects.flatMap(([x0, y0, x1, y1]): OutlineSegment[] => [
    { op: "move", x: x0, y: y0 },
    { op: "line", x: x0, y: y1 },
    { op: "line", x: x1, y: y1 },
    { op: "line", x: x1, y: y0 },
  ]),
  advance,
  em: 1000,
  clockwise: true,
});
/** 字形の、輪郭ごとの外接矩形 */
const boxes = (g: GlyphOutline | null): Rect[] => {
  const out: Rect[] = [];
  for (const s of g?.path ?? []) {
    if (s.op === "move") out.push([s.x, s.y, s.x, s.y]);
    const b = out[out.length - 1]!;
    out[out.length - 1] = [Math.min(b[0], s.x), Math.min(b[1], s.y), Math.max(b[2], s.x), Math.max(b[3], s.y)];
  }
  return out;
};

/** x の高さ 500・大文字の高さ 700 の書体。´ は小文字の上に 60 空けて付く形 */
const FONT: Record<string, GlyphOutline> = {
  x: glyph([[0, 0, 400, 500]]),
  H: glyph([[0, 0, 600, 700]]),
  e: glyph([[50, 0, 450, 500]]),
  E: glyph([[50, 0, 550, 700]], 600),
  i: glyph([[50, 0, 150, 500], [50, 600, 150, 700]], 200),
  l: glyph([[50, 0, 150, 750]], 200),
  c: glyph([[50, 0, 400, 500]], 450),
  "´": glyph([[0, 560, 100, 700]], 300),
  "¸": glyph([[0, -200, 100, 0]], 300),
};
const parts = (glyphs: Record<string, GlyphOutline>, more: Partial<ComposeParts> = {}): ComposeParts => ({ glyph: (ch) => glyphs[ch] ?? null, xHeight: null, capHeight: null, slant: 0, ...more });

describe("splitting an accented letter into its parts", () => {
  it("takes a Latin letter with one mark that sits above it, or a cedilla", () => {
    expect(letterParts("é")).toEqual({ base: "e", mark: "́", upper: false });
    expect(letterParts("Å")).toEqual({ base: "A", mark: "̊", upper: true });
    expect(letterParts("ç")).toEqual({ base: "c", mark: "̧", upper: false });
  });

  it("leaves letters whose mark changes form or place with the letter", () => {
    // ď ľ ť Ľ の caron はアポストロフィの形、ģ ķ ļ ņ ŗ のセディーユはコンマの形、ą の ogonek は付く位置が字ごとに違う
    for (const ch of ["ď", "ľ", "ť", "Ľ", "ģ", "ķ", "ļ", "ņ", "ŗ", "ą", "Ę"]) expect(letterParts(ch)).toBeNull();
    // 印が2つ・分解できない字・印のない字
    for (const ch of ["ǘ", "ế", "ł", "ø", "e", "1"]) expect(letterParts(ch)).toBeNull();
  });
});

describe("building an accented letter from the letter and the accent", () => {
  it("sets the accent over the middle of the letter's top, as high above it as the accent was drawn", () => {
    const g = composeAccented("é", parts(FONT))!;
    expect(boxes(g)).toEqual([[50, 0, 450, 500], [200, 560, 300, 700]]);
    expect(g.advance).toBe(500);
  });

  it("sets it closer over a capital, as designers do", () => {
    // 小文字の上のすきま 60 の 3/4
    expect(boxes(composeAccented("É", parts(FONT)))).toEqual([[50, 0, 550, 700], [250, 745, 350, 885]]);
  });

  it("puts an accent on i without its dot, and above a letter that rises over the x-height", () => {
    expect(boxes(composeAccented("í", parts(FONT)))).toEqual([[50, 0, 150, 500], [50, 560, 150, 700]]);
    expect(boxes(composeAccented("ĺ", parts(FONT)))).toEqual([[50, 0, 150, 750], [50, 810, 150, 950]]);
  });

  it("takes the accent, its form and height, from another letter of the font with the same mark", () => {
    const withA = { ...FONT, a: glyph([[50, 0, 400, 500]]), "á": glyph([[50, 0, 400, 500], [0, 590, 80, 720]]) };
    delete (withA as Record<string, GlyphOutline>)["´"];
    expect(boxes(composeAccented("é", parts(withA)))).toEqual([[50, 0, 450, 500], [210, 590, 290, 720]]);
  });

  it("shifts the accent along the slant of an italic", () => {
    // 付け根（下から 1/8）の高さ 577.5 と、上の線のあたり 500 の差 × 0.2
    expect(boxes(composeAccented("é", parts(FONT, { slant: 0.2 })))).toEqual([[50, 0, 450, 500], [216, 560, 316, 700]]);
  });

  it("hangs a cedilla under the middle of the letter's foot, where it was drawn", () => {
    expect(boxes(composeAccented("ç", parts(FONT)))).toEqual([[50, 0, 400, 500], [175, -200, 275, 0]]);
  });

  it("uses the heights the font descriptor gives when no flat letter tells them", () => {
    const { x: _x, H: _h, ...rest } = FONT;
    expect(boxes(composeAccented("É", parts(rest, { xHeight: 500, capHeight: 700 })))).toEqual([[50, 0, 550, 700], [250, 745, 350, 885]]);
  });

  it("builds nothing without the letter or an accent", () => {
    expect(composeAccented("ó", parts(FONT))).toBeNull();
    const { "´": _acute, ...rest } = FONT;
    expect(composeAccented("é", parts(rest))).toBeNull();
    expect(composeAccented("ą", parts(FONT))).toBeNull();
  });
});

describe("typing an accented letter the font lacks", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const rect = ([x0, y0, x1, y1]: Rect): P[] => [[x0, y0, true], [x0, y1, true], [x1, y1, true], [x1, y0, true]];
  // 部分集合：a・e・x・H と á（a の上に印）。é はない
  const program = font({
    glyphs: [empty, simple([rect([50, 0, 400, 500])]), simple([rect([50, 0, 450, 500])]), simple([rect([0, 0, 400, 500])]), simple([rect([0, 0, 600, 700])]), simple([rect([50, 0, 400, 500]), rect([0, 590, 80, 720])])],
    advances: [500, 450, 500, 400, 600, 450],
    cmap: [[3, 1, { 0x61: 1, 0x65: 2, 0x78: 3, 0x48: 4, 0xe1: 5 }]],
  });
  const objects = {
    10: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 72 /LastChar 225 /Widths [600 " + "0 ".repeat(24) + "450 0 0 0 500 " + "0 ".repeat(18) + "400 " + "0 ".repeat(104) + "450] /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>",
    12: "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
    14: ["", str(program)] as [string, string],
  };
  const content = "BT /F1 12 Tf 100 700 Td (aexH\\341) Tj ET";
  const resources = "<< /Font << /F1 10 0 R >> >>";

  it("builds it from the font's own letter and accent, without asking for a similar typeface", () => {
    const e = open(content, objects, resources);
    expect(lines(e)).toEqual(["aexHá"]);
    const r = e.page(0).replace(lineOf(e.page(0), "aexHá"), { from: 5, to: 5, text: "é" });
    expect(r).toMatchObject({ changed: true, rejected: [], supplied: ["é"] });
    expect(r.similar ?? []).toEqual([]);
    expect(lines(e)).toEqual(["aexHáé"]);
    const typed = e.page(0).text.chars.find((c) => c.text === "é")!;
    expect(Math.round(typed.glyph.width)).toBe(500);
    // e の輪郭と、á から取った印（高さは á のまま、e の真ん中に）。このフォントは、どの字形も左の余白 10 で描く
    // （hmtx）ので、e は 10〜410 に描かれ、真ん中は 210。á の中の a も、a だけのときと違う位置に描かれる
    const path = textSpacePath(typed.font, typed.glyph)!;
    const ys = path.map((s) => s.y);
    const xs = path.filter((s) => s.y > 0.55).map((s) => s.x);
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([0, 0.72]);
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([0.17, 0.25]);
    // 取り消すと元に戻る
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["aexHá"]);
  });
});

describe("typing an accented letter whose accent the typeface lacks, with similar typefaces allowed", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const rect = ([x0, y0, x1, y1]: Rect): P[] => [[x0, y0, true], [x0, y1, true], [x1, y1, true], [x1, y0, true]];
  // 字ごとに幅の違う、高さ 690 の長方形（D・G は2つ）
  const WIDTHS: Record<string, number> = { A: 600, B: 450, C: 500, D: 300, E: 560, F: 200, G: 480, H: 620 };
  const letter = (ch: string, sx = 1, sy = 1): Rect[] => [[10, 0, Math.round(10 + (WIDTHS[ch]! - 10) * sx), Math.round(690 * sy)], ...(ch === "D" || ch === "G" ? [[10, Math.round(720 * sy), 100, Math.round(760 * sy)] as Rect] : [])];
  const chars = Object.keys(WIDTHS);
  const original = font({
    glyphs: [empty, ...chars.map((ch) => simple(letter(ch).map(rect)))],
    advances: [500, ...chars.map((ch) => WIDTHS[ch]! + 60)],
    cmap: [[3, 1, Object.fromEntries(chars.map((ch, i) => [ch.charCodeAt(0), i + 1]))]],
  });
  // 似た書体：横 1.25 倍・縦 0.8 倍。´ と、形の違う É も持つ（É は使わない：字は元の書体の E）
  const similarFont = font({
    glyphs: [empty, ...chars.map((ch) => simple(letter(ch, 1.25, 0.8).map(rect))), simple([rect([0, 480, 125, 576])]), simple([rect([10, 0, 300, 400])])],
    advances: [500, ...chars.map((ch) => Math.round((WIDTHS[ch]! + 60) * 1.25)), 300, 700],
    cmap: [[3, 1, { ...Object.fromEntries(chars.map((ch, i) => [ch.charCodeAt(0), i + 1])), 0xb4: chars.length + 1, 0xc9: chars.length + 2 }]],
  });
  const objects = {
    10: `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 72 /Widths [${chars.map((ch) => WIDTHS[ch]! + 60).join(" ")}] /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>`,
    12: "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 690 /StemV 80 /FontFile2 14 0 R >>",
    14: ["", str(original)] as [string, string],
  };

  it("keeps the typeface's own letter and takes only the accent, fitted, from the similar typeface", () => {
    const e = open("BT /F1 12 Tf 100 700 Td (ABCDEFGH) Tj ET", objects, "<< /Font << /F1 10 0 R >> >>");
    // 似た書体がなければ、組み立てられない（この書体にはアクセントがない）
    const type = () => e.page(0).replace(lineOf(e.page(0), "ABCDEFGH"), { from: 8, to: 8, text: "É" }, { similar: true });
    expect(type()).toMatchObject({ changed: false, rejected: ["É"] });
    expect(e.addSimilarFont("similar.ttf", "Similar", similarFont)).toBe(true);
    const r = type();
    expect(r).toMatchObject({ changed: true, supplied: ["É"], similar: [{ char: "É", typeface: "Similar", accentOnly: true }] });
    const typed = e.page(0).text.chars.find((c) => c.text === "É")!;
    expect(Math.round(typed.glyph.width)).toBe(620);
    const contours: number[][] = [];
    for (const s of textSpacePath(typed.font, typed.glyph)!) {
      if (s.op === "move") contours.push([s.x, s.y, s.x, s.y]);
      const b = contours[contours.length - 1]!;
      contours[contours.length - 1] = [Math.min(b[0]!, s.x), Math.min(b[1]!, s.y), Math.max(b[2]!, s.x), Math.max(b[3]!, s.y)];
    }
    // E は元の書体のまま。´ は、似た書体の形を元の書体の比率に合わせ（0..100 × 600..720）、x の高さ（H の 0.7 と
    // 見積もる：483）の上 117 のすきまを大文字向けに 3/4 にして H の高さ 690 の上に、E の真ん中に
    expect(contours.map((b) => b.map((v) => Math.round(v * 1000)))).toEqual([
      [10, 0, 560, 690],
      [235, 778, 335, 898],
    ]);
  });
});
