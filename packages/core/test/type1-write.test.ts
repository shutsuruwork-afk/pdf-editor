// Type 1 の charstring の実行（src/font/type1-charstring.ts）と、字形の書き足し（type1-write.ts）。
import { describe, expect, it } from "vitest";
import { CHARSTRING_KEY, appendType1Glyphs, decrypt, outlineDistance, parseType1, runType1, type GlyphOutline } from "../src";
import { rect } from "./helpers/cff";
import { type1Charstring, type1Font } from "./helpers/type1";

/** 字形を、形式によらない字形に（比べるため） */
const outline = (data: Uint8Array, name: string): GlyphOutline => {
  const g = runType1(parseType1(data), name);
  return { path: g.path, advance: g.width, em: 1000, clockwise: false };
};

describe("Type 1 charstrings", () => {
  it("draw lines and curves from the left side bearing, with the width of hsbw", () => {
    const data = type1Font({ glyphs: [{ name: ".notdef", width: 500 }, { name: "A", width: 600, sbx: 30, path: [["m", 30, 0], ["l", 570, 0], ["c", 600, 300, 600, 400, 570, 700], ["l", 30, 700]] }] });
    const g = runType1(parseType1(data), "A");
    expect(g.width).toBe(600);
    expect(g.sidebearing).toBe(30);
    expect(g.path).toEqual([
      { op: "move", x: 30, y: 0 },
      { op: "line", x: 570, y: 0 },
      { op: "curve", x1: 600, y1: 300, x2: 600, y2: 400, x: 570, y: 700 },
      { op: "line", x: 30, y: 700 },
    ]);
  });

  it("calls subroutines, draws flex as two curves, and puts an accent over a base with seac", () => {
    // サブルーチン 0〜3 は慣習のもの（flex・ヒントの差し替え）。4 は線を引く
    const subrs = [
      [3, 0, 12, 16, 12, 17, 12, 17, 12, 33, 11].map((v, i) => (i < 2 ? v + 139 : v)),
      [139, 140, 12, 16, 11],
      [139, 141, 12, 16, 11],
      [11],
      [139 + 100, 139, 5, 11],
    ];
    // flex：サブルーチン 1 で始め、基準の点（相対 0, 0）と 6 つの点（相対）を rmoveto・サブルーチン 2 で渡し、
    // 高さ 50・終わり (360, 100) をサブルーチン 0 に
    const call = (n: number) => [139 + n, 10];
    const point = (dx: number, dy: number) => [139 + dx, 139 + dy, 21, ...call(2)];
    const flex = [...call(1), ...point(0, 0), ...point(10, 20), ...point(10, 0), ...point(10, -20), ...point(10, -20), ...point(10, 0), ...point(10, 20), 139 + 50, 247, 252, 139 + 100, ...call(0)];
    const data = type1Font({
      subrs,
      glyphs: [
        { name: ".notdef", width: 500 },
        // hsbw 300 500、rmoveto 0 100、flex、サブルーチン 4（rlineto 100 0）、closepath、endchar
        { name: "F", width: 500, raw: [247, 192, 248, 136, 13, 139, 139 + 100, 21, ...flex, ...call(4), 9, 14] },
        { name: "a", width: 500, path: rect(50, 0, 450, 500) },
        { name: "acute", width: 300, path: rect(100, 600, 200, 700) },
        // aacute：hsbw 0 500、seac asb 0・adx 150・ady 20・a（97）・acute（194）
        { name: "aacute", width: 500, raw: [139, 248, 136, 13, 139, 247, 42, 139 + 20, 139 + 97, 247, 86, 12, 6] },
      ],
    });
    const p = parseType1(data);
    expect(p.subrs).toHaveLength(5);
    const f = runType1(p, "F");
    expect(f.width).toBe(500);
    expect(f.path).toEqual([
      { op: "move", x: 300, y: 100 },
      { op: "curve", x1: 310, y1: 120, x2: 320, y2: 120, x: 330, y: 100 },
      { op: "curve", x1: 340, y1: 80, x2: 350, y2: 80, x: 360, y: 100 },
      { op: "line", x: 460, y: 100 },
    ]);
    const accented = runType1(p, "aacute");
    // 基の字のあとに、アクセントを (adx + sbx - asb, ady) = (150, 20) ずらして
    expect(accented.path.slice(4)).toEqual([
      { op: "move", x: 250, y: 620 },
      { op: "line", x: 350, y: 620 },
      { op: "line", x: 350, y: 720 },
      { op: "line", x: 250, y: 720 },
    ]);
  });
});

describe("appending glyphs to a Type 1 program", () => {
  const glyphs = [
    { name: ".notdef", width: 500 },
    { name: "A", width: 600, path: rect(30, 0, 570, 700) },
    { name: "B", width: 640, path: rect(40, 0, 600, 700) },
  ];
  const added: GlyphOutline = {
    path: [{ op: "move", x: 50, y: 0 }, { op: "quad", x1: 300, y1: 600, x: 550, y: 0 }, { op: "line", x: 300, y: -100 }],
    advance: 600.4,
    em: 1000,
    clockwise: true,
  };

  for (const [form, tokens] of [["binary", ["RD", "ND", "NP"]], ["hex", ["-|", "|-", "|"]]] as const) {
    it(`adds a glyph and keeps every old charstring byte for byte (${form}, ${tokens[0]} ${tokens[1]})`, () => {
      const data = type1Font({ glyphs, form, tokens });
      const before = parseType1(data);
      const r = appendType1Glyphs(data, [{ name: "Ccedilla", outline: added }]);
      expect(r.advances).toEqual([600]);
      expect([r.length1, r.length2, r.length3].reduce((a, b) => a + b)).toBe(r.data.length);
      // 平文の部分と終わりの部分はそのまま
      const text = String.fromCharCode(...r.data);
      expect(text.slice(0, r.length1)).toBe(String.fromCharCode(...data).slice(0, r.length1));
      expect(text.slice(r.length1 + r.length2)).toBe(`\n${"0".repeat(64)}\n`.repeat(8) + "cleartomark\n");
      const after = parseType1(r.data);
      expect([...after.charStrings.keys()]).toEqual([".notdef", "A", "B", "Ccedilla"]);
      for (const [name, cs] of before.charStrings) expect(after.charStrings.get(name)).toEqual(cs);
      // 足した字形：同じ曲線を3次で、整数に丸めて、外側を反時計回りに
      expect(outlineDistance(outline(r.data, "Ccedilla"), added, 0.01)).toBeLessThanOrEqual(Math.SQRT1_2 / 1000);
      expect(runType1(after, "Ccedilla").width).toBe(600);
      // charstring の先頭の乱数のバイトと暗号
      expect([...decrypt(after.charStrings.get("Ccedilla")!, CHARSTRING_KEY).subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    });
  }

  it("uses /Length1 and /Length2 to find the end of the encrypted part", () => {
    const data = type1Font({ glyphs });
    const text = String.fromCharCode(...data);
    const length1 = text.indexOf("eexec") + 6;
    const length2 = text.indexOf("\n0000") - length1;
    const r = appendType1Glyphs(data, [{ name: "C", outline: added }], { length1, length2 });
    expect(r.length3).toBe(data.length - length1 - length2);
    expect([...parseType1(r.data).charStrings.keys()]).toContain("C");
  });

  it("refuses a name the program already has, and a font matrix that turns the glyphs; keeps the slant of a skewed one", () => {
    expect(() => appendType1Glyphs(type1Font({ glyphs }), [{ name: "A", outline: added }])).toThrow(/cannot be added/);
    expect(() => appendType1Glyphs(type1Font({ glyphs, matrix: "0 0.001 -0.001 0 0 0" }), [{ name: "C", outline: added }])).toThrow(/rotates or mirrors/);
    // 傾けて作った斜体・細めた書体：設計の単位（縦の倍率）で書き、傾き・横の倍率は FontMatrix がほかの字と同じにかける
    for (const matrix of ["0.001 0 0.000167 0.001 0 0", "0.0005 0 0 0.001 0 0"]) {
      const r = appendType1Glyphs(type1Font({ glyphs, matrix }), [{ name: "C", outline: added }]);
      expect(r.advances).toEqual([600]);
      expect(outlineDistance(outline(r.data, "C"), added, 0.01)).toBeLessThanOrEqual(Math.SQRT1_2 / 1000);
    }
  });

  it("writes the charstring from the outline", () => {
    // 1 本の線の輪郭は、hsbw・rmoveto・rlineto・closepath・endchar
    const r = appendType1Glyphs(type1Font({ glyphs }), [{ name: "C", outline: { path: [{ op: "move", x: 10, y: 20 }, { op: "line", x: 110, y: 20 }], advance: 300, em: 1000, clockwise: false } }]);
    const cs = decrypt(parseType1(r.data).charStrings.get("C")!, CHARSTRING_KEY).subarray(4);
    expect([...cs]).toEqual(type1Charstring({ width: 300, path: [["m", 10, 20], ["l", 110, 20]] }));
  });
});
