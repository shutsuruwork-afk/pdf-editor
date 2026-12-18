// 似た書体で字を補う（src/font/similar.ts と、編集での使い方）。
import { describe, expect, it } from "vitest";
import { SimilarFont, bestFit, decodeFontName, fitSimilar, glyphDifference, similarRaster, isIdeograph, isTeXFontName, japaneseStyle, matchSimilar, similarScript, outlineDistance, parseSfnt, rankSimilar, similarGlyph, similarPart, similarSamples, similarSignature, subsetTrueType, textSpacePath, trueTypeGlyphOutline, type GlyphOutline } from "../src";
import { lineOf, lines, open } from "./helpers/edit";
import { empty, font, simple, type P } from "./helpers/truetype";
import { rng } from "./helpers/random";

/** 字の形（左端 10・下端 0 の、いくつかの長方形。字ごとに比率を変える） */
const SHAPES: Record<string, [number, number][]> = {
  A: [[600, 700]],
  B: [[450, 700]],
  C: [[500, 520]],
  D: [[300, 700], [520, 400]],
  E: [[560, 300]],
  F: [[200, 720]],
  G: [[480, 600], [380, 200]],
  H: [[620, 690]],
  Z: [[520, 700], [300, 350]],
};

/** 字の形を、x を sx 倍・y を sy 倍し、x に k·y を足して写したフォント（送り幅も sx 倍）。shape は字の形の取り替え */
function shapes(chars: string, sx = 1, sy = 1, k = 0, shape = (ch: string) => ch): Uint8Array {
  const list = [...chars];
  const glyph = (ch: string) =>
    simple(
      SHAPES[shape(ch)]!.map(([w, h], i): P[] => {
        const pts: [number, number][] = [[10, i * 20], [10, h], [w, h], [w, i * 20]];
        return pts.map(([x, y]) => [Math.round(10 + (x - 10) * sx + k * y * sy), Math.round(y * sy), true]);
      }),
    );
  return font({
    glyphs: [empty, ...list.map(glyph)],
    advances: [500, ...list.map((ch) => Math.round((SHAPES[shape(ch)]![0]![0] + 60) * sx))],
    cmap: [[3, 1, Object.fromEntries(list.map((ch, i) => [ch.charCodeAt(0), i + 1]))]],
  });
}

const outlines = (data: Uint8Array, chars: string): Map<string, GlyphOutline> => {
  const sfnt = parseSfnt(data);
  return new Map([...chars].map((ch, i) => [ch, trueTypeGlyphOutline(sfnt, i + 1)]));
};

describe("matching a similar typeface", () => {
  it("finds the scales and the slant that turn a candidate into the document's typeface, and draws a missing character with them", () => {
    const own = outlines(shapes("ABCDEFGH"), "ABCDEFGH");
    // 候補：横に 1.25 倍・縦に 0.8 倍・傾き 0.2（候補の単位で）の、同じ骨組みの書体（Z もある）
    const candidate = new SimilarFont("wide", "Wide", parseSfnt(shapes("ABCDEFGHZ", 1.25, 0.8, 0.2)));
    const samples = similarSamples(own)!;
    const match = matchSimilar(samples, [candidate])!;
    expect(match.sx).toBeCloseTo(0.8, 2);
    expect(match.sy).toBeCloseTo(1.25, 2);
    // 戻す傾きは、元の書体の単位で -0.2 × 0.8 × 0.8（傾きの刻みは 0.015）
    expect(Math.abs(match.shear - -0.128)).toBeLessThan(0.008);
    expect(match.difference).toBeLessThan(0.004);
    // 作った Z は、元の書体の比率で描いた Z に近い（丸めと傾きの刻みの分だけ違う）
    const z = similarGlyph(match, "Z")!;
    const truth = outlines(shapes("Z"), "Z").get("Z")!;
    expect(outlineDistance(z, truth, 0.05)).toBeLessThan(0.01);
    expect(z.advance / z.em).toBeCloseTo(truth.advance / truth.em, 2);
  });

  it("narrows the candidates by their proportions alone, from a small index", () => {
    const own = outlines(shapes("ABCDEFGH"), "ABCDEFGH");
    const same = new SimilarFont("same", "Same", parseSfnt(shapes("ABCDEFGHZ", 1.1, 1.1)));
    // 骨組みの違う書体：字の形を入れ替えたもの
    const swap: Record<string, string> = { A: "F", B: "E", C: "H", D: "G", E: "B", F: "A", G: "D", H: "C", Z: "Z" };
    const other = new SimilarFont("other", "Other", parseSfnt(shapes("ABCDEFGHZ", 1, 1, 0, (ch) => swap[ch]!)));
    const ranked = rankSimilar(similarSamples(own)!, [similarSignature(other), similarSignature(same)], 1);
    expect(ranked).toEqual(["same"]);
    // 目録は小さい（字ごとに2つの数）
    expect(JSON.stringify(similarSignature(same)).length).toBeLessThan(400);
  });

  it("offers the Computer Modern Unicode fonts only for TeX fonts, whose design they share", () => {
    const own = outlines(shapes("ABCDEFGH"), "ABCDEFGH");
    const cmu = new SimilarFont("cmuserif/cmu-serif-500-roman.ttf", "CMU Serif", parseSfnt(shapes("ABCDEFGHZ", 1.1, 1.1)));
    const index = [similarSignature(cmu)];
    expect(rankSimilar(similarSamples(own, "ABCDEF+CMR10")!, index)).toEqual([cmu.id]);
    expect(rankSimilar(similarSamples(own, "LMRoman10-Regular")!, index)).toEqual([cmu.id]);
    expect(rankSimilar(similarSamples(own, "MinionPro-Regular")!, index)).toEqual([]);
    expect(rankSimilar(similarSamples(own)!, index)).toEqual([]);
    expect(["CMR10", "CMBX12", "CMTT10", "CMTI9", "ECRM1000", "SFTI1200", "TCRM1000", "LMSans10-Bold", "ABCDEF+CMSL10"].every(isTeXFontName)).toBe(true);
    // 数式の書体は、本文の書体と字の形が違う
    expect(["Calibri", "Cambria", "CMYKFont", "Helvetica", "LMNOP", "CMMI9", "ABCDEF+CMSY10", "CMEX10", "CMMIB10"].some(isTeXFontName)).toBe(false);
  });

  it("needs at least four sample characters", () => {
    expect(similarSamples(outlines(shapes("ABC"), "ABC"))).toBeNull();
  });
});

/** 和文の書体：かな（と漢字）を SHAPES の形で、送り幅は advance（全角）。名前を付ける */
const KANA_SHAPES: Record<string, string> = { あ: "A", い: "B", う: "C", え: "D", お: "E", か: "F", 漢: "G", 字: "H", 国: "Z", 日: "A", 一: "E", 会: "D", 人: "B", ...Object.fromEntries([..."ABCDEFGH"].map((c) => [c, c])) };
/** lift は漢字を上げる量（単位） */
function japanese(chars: string, s = 1, k = 0, advance = 1000, lift = 0): Uint8Array {
  const list = [...chars];
  const be = (v: number, n: number) => Array.from({ length: n }, (_, i) => (v >>> (8 * (n - 1 - i))) & 0xff);
  // cmap の (3,10) の format 12（字ごとに1つの組）
  const groups = list.map((ch, i) => [ch.codePointAt(0)!, i + 1] as const).sort((a, b) => a[0] - b[0]);
  const sub = [...be(12, 2), ...be(0, 2), ...be(16 + groups.length * 12, 4), ...be(0, 4), ...be(groups.length, 4), ...groups.flatMap(([c, g]) => [...be(c, 4), ...be(c, 4), ...be(g, 4)])];
  return font({
    glyphs: [empty, ...list.map((ch) => simple(SHAPES[KANA_SHAPES[ch]!]!.map(([w, h], i): P[] => [[10, i * 20], [10, h], [w, h], [w, i * 20]].map(([x, y]): P => [Math.round(10 + (x! - 10) * s + k * y! * s), Math.round(y! * s) + (isIdeograph(ch) ? lift : 0), true]))))],
    advances: [500, ...list.map(() => Math.round(advance * s))],
    extra: { cmap: [...be(0, 2), ...be(1, 2), ...be(3, 2), ...be(10, 2), ...be(12, 4), ...sub] },
  });
}

describe("matching a similar Japanese typeface", () => {
  it("fits by the kana with one scale and no slant, and sets a kanji on the document's full-width advance", () => {
    const own = outlines(japanese("あいうえおか漢"), "あいうえおか漢");
    // 候補：1.1 倍で、傾いた（和文の書体では、傾きは合わせない）
    const candidate = new SimilarFont("notosansjp/NotoSansJP[wght].ttf", "Noto Sans JP", parseSfnt(japanese("あいうえおか漢字", 1.1, 0.1)));
    const samples = similarSamples(own, "MS-Gothic")!;
    expect(samples.kana).toBe(true);
    expect(samples.style).toBe("gothic");
    expect(samples.fullWidth).toBeCloseTo(1, 6);
    const match = matchSimilar(samples, [candidate])!;
    expect(match.shear).toBe(0);
    expect(match.sx).toBeCloseTo(match.sy, 6);
    expect(match.sy).toBeCloseTo(1 / 1.1, 2);
    // 漢字は、元の書体の全角の送り幅（1 em）で、真ん中に置く
    const made = similarGlyph(match, "字")!;
    expect(made.advance / made.em).toBeCloseTo(1, 6);
  });

  it("fits a kanji by the document's sample kanji, also to the height they sit at in the em", () => {
    expect(["漢", "あ", "ア", "Ａ", "。", "A"].map(similarScript)).toEqual(["ideograph", "kana", "kana", "kana", "kana", "latin"]);
    // 元の書体：漢字が 60 単位上にある（メイリオの漢字は、Noto の漢字より上）
    const own = outlines(japanese("あいうえおか日一会人国字", 1, 0, 1000, 60), "あいうえおか日一会人国字");
    const candidate = new SimilarFont("notosansjp/a.ttf", "Noto Sans JP", parseSfnt(japanese("あいうえおか日一会人国字", 1.1)));
    // かなを手本に：縦はずらさない
    const byKana = matchSimilar(similarSamples(own, "MS-Gothic", "kana")!, [candidate])!;
    expect(byKana.dy).toBe(0);
    // 手本の漢字（日・一・会・人・国）を手本に：倍率は同じで、漢字の高さに上げる。候補はかなで絞る
    const samples = similarSamples(own, "MS-Gothic", "ideograph")!;
    expect(samples.ideograph).toBe(true);
    expect([...samples.glyphs.keys()].sort()).toEqual([..."一人会国日"].sort());
    expect([...samples.rank!.keys()].sort()).toEqual([..."あいうえおか"].sort());
    expect(rankSimilar(samples, [similarSignature(candidate)])).toEqual([candidate.id]);
    const match = matchSimilar(samples, [candidate])!;
    expect(match.sy).toBeCloseTo(1 / 1.1, 2);
    expect(match.dy).toBeCloseTo(0.06, 2);
    // 作った漢字（手本でない字）は本物と重なる（かなで合わせると、低い）
    const top = (g: GlyphOutline) => Math.max(...g.path.map((p) => p.y));
    expect(top(similarGlyph(match, "字")!) - top(similarGlyph(byKana, "字")!)).toBeCloseTo(60, 0);
    expect(glyphDifference(own.get("字")!, similarGlyph(match, "字")!)).toBeLessThan(0.002);
    expect(glyphDifference(own.get("字")!, similarGlyph(byKana, "字")!)).toBeGreaterThan(0.02);
    // 手本の漢字が 4 字に満たなければ、かなを手本に
    const few = similarSamples(outlines(japanese("あいうえおか日一会", 1, 0, 1000, 60), "あいうえおか日一会"), "MS-Gothic", "ideograph")!;
    expect(few.ideograph).toBe(false);
    expect(few.kana).toBe(true);
  });

  it("offers Japanese typefaces only for Japanese fonts, and only of the style their name tells", () => {
    const kana = outlines(japanese("あいうえおか"), "あいうえおか");
    const latin = outlines(shapes("ABCDEFGH"), "ABCDEFGH");
    const gothic = similarSignature(new SimilarFont("notosansjp/a.ttf", "Noto Sans JP", parseSfnt(japanese("あいうえおか"))));
    const mincho = similarSignature(new SimilarFont("notoserifjp/a.ttf", "Noto Serif JP", parseSfnt(japanese("あいうえおか"))));
    const maru = similarSignature(new SimilarFont("mplusrounded1c/a.ttf", "M PLUS Rounded 1c", parseSfnt(japanese("あいうえおか"))));
    const western = similarSignature(new SimilarFont("arimo/a.ttf", "Arimo", parseSfnt(shapes("ABCDEFGH"))));
    const index = [gothic, mincho, maru, western];
    const ranked = (name?: string, glyphs = kana) => rankSimilar(similarSamples(glyphs, name)!, index).sort();
    // Word が Shift_JIS のまま書いた名前（ＭＳ明朝）
    expect(ranked("ABCDEF+\x82l\x82r\x96\xbe\x92\xa9")).toEqual([mincho.id]);
    expect(ranked("MS-PGothic")).toEqual([gothic.id]);
    expect(ranked("HG丸ｺﾞｼｯｸM-PRO")).toEqual([maru.id]);
    // 名前が系統を言わなければ、和文の書体のどれも
    expect(ranked("UDDigiKyokashoN-R")).toEqual([gothic.id, maru.id, mincho.id].sort());
    expect(ranked(undefined)).toEqual([gothic.id, maru.id, mincho.id].sort());
    // 欧文の書体には、和文の書体を使わない
    expect(ranked("Helvetica", latin)).toEqual([western.id]);
    // 和文の書体の英字・数字は、その書体の英字を手本に欧文の書体から（英字がなければ、かなを手本に和文の書体から）
    const both = new Map([...kana, ...latin]);
    expect(rankSimilar(similarSamples(both, "MS-Mincho", "latin")!, index)).toEqual([western.id]);
    expect(rankSimilar(similarSamples(both, "MS-Mincho", "kana")!, index)).toEqual([mincho.id]);
    expect(rankSimilar(similarSamples(kana, "MS-Mincho", "latin")!, index)).toEqual([mincho.id]);
  });

  it("supplies kana and kanji to a font without kana from a Japanese typeface, chosen and fitted by its Latin letters (B19)", () => {
    const latin = outlines(shapes("ABCDEFGH"), "ABCDEFGH");
    // 和文の同梱の書体（英字とかなを持つ。1.1 倍）と、欧文の同梱の書体
    const candidate = new SimilarFont("notoserifjp/a.ttf", "Noto Serif JP", parseSfnt(japanese("ABCDEFGHあいうえおか漢字", 1.1)));
    const western = new SimilarFont("tinos/a.ttf", "Tinos", parseSfnt(shapes("ABCDEFGH")));
    const index = [similarSignature(candidate), similarSignature(western)];
    for (const script of ["kana", "ideograph"] as const) {
      // かなのない書体でも、英字を手本に和文の書体から（前は手本がなく、何も入らなかった）
      const samples = similarSamples(latin, "NimbusRomNo9L-Regu", script)!;
      expect(samples.kana).toBe(true);
      expect(samples.fullWidth).toBeNull();
      expect(samples.kanaFixed).toBe(false);
      expect([...samples.glyphs.keys()].every((ch) => /^[A-H]$/.test(ch))).toBe(true);
      expect(rankSimilar(samples, index)).toEqual([candidate.id]);
      // 和文の書体として合わせる：縦横は同じ倍率で、傾けない。英字の大きさに合わせたかな・漢字ができる
      const match = matchSimilar(samples, [candidate])!;
      expect(match.shear).toBe(0);
      expect(match.sx).toBeCloseTo(match.sy, 6);
      expect(match.sy).toBeCloseTo(1 / 1.1, 2);
      const made = similarGlyph(match, "あ")!;
      const truth = outlines(japanese("あ"), "あ").get("あ")!;
      expect(outlineDistance(made, truth, 0.05)).toBeLessThan(0.01);
      expect(similarGlyph(match, "漢")).not.toBeNull();
    }
    // 欧文の字は、これまでどおり欧文の書体から
    expect(rankSimilar(similarSamples(latin, "NimbusRomNo9L-Regu", "latin")!, index)).toEqual([western.id]);
  });

  it("reads Japanese font names written in Shift_JIS, also when they went through Windows-1252", () => {
    const latin1 = (b: number[]) => String.fromCharCode(...b);
    const utf8 = (text: string) => latin1([...new TextEncoder().encode(text)]);
    expect(decodeFontName(`ABCDEF+${latin1([0x82, 0x6c, 0x82, 0x72, 0x96, 0xbe, 0x92, 0xa9])}`)).toBe("ＭＳ明朝");
    expect(decodeFontName(utf8("‚l‚r‚o–¾’©"))).toBe("ＭＳＰ明朝");
    expect(decodeFontName(utf8("游明朝Regular"))).toBe("游明朝Regular");
    expect(decodeFontName("MS-Gothic")).toBe("MS-Gothic");
    expect(japaneseStyle(latin1([0x82, 0x6c, 0x82, 0x72, 0x83, 0x53, 0x83, 0x56, 0x83, 0x62, 0x83, 0x4e]))).toBe("gothic");
    expect(["YuMincho-Regular", "KozMinPr6N-Regular", "TsukuMinPro-L", "Batang"].map(japaneseStyle)).toEqual(["mincho", "mincho", "mincho", "mincho"]);
    expect(["Meiryo", "YuGothic-Bold", "KozGoPr6N-Regular", "SourceHanSansJP-Regular", "BIZ-UDPGothic", "HGPGothicE"].map(japaneseStyle)).toEqual(Array(6).fill("gothic"));
    expect(["HiraMaruPro-W4", "UDDigiKyokashoN-R", "Century"].map(japaneseStyle)).toEqual(["maru", null, null]);
  });
});

describe("typing a character the typeface lacks, with similar typefaces allowed", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const objects = {
    10: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 72 /Widths [660 510 560 360 620 260 540 680] /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>",
    12: "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
    14: ["", str(shapes("ABCDEFGH"))] as [string, string],
  };
  const content = "BT /F1 12 Tf 100 700 Td (ABCDEFGH) Tj ET";
  const resources = "<< /Font << /F1 10 0 R >> >>";
  const similar = shapes("ABCDEFGHZ", 1.25, 0.8);

  it("takes the glyph from a similar typeface only when asked, after asking for the typeface it needs", () => {
    const e = open(content, objects, resources);
    const at = (s: string) => lineOf(e.page(0), s);
    // 頼まなければ似た書体は使わない（同じ書体がパソコンにあれば、そちらが先）
    expect(e.page(0).replace(at("ABCDEFGH"), { from: 8, to: 8, text: "Z" })).toMatchObject({ changed: false, rejected: ["Z"] });
    // 目録だけがあり、書体はまだ：その書体を頼む
    e.setSimilarIndex([similarSignature(new SimilarFont("similar.ttf", "Similar", parseSfnt(similar)))]);
    expect(e.page(0).replace(at("ABCDEFGH"), { from: 8, to: 8, text: "Z" }, { similar: true })).toMatchObject({ changed: false, rejected: ["Z"], wantedSimilar: ["similar.ttf"] });
    expect(e.canUndo).toBe(false);
    // 書体を渡すと、形を合わせて足し、似た書体で作ったことを返す
    expect(e.addSimilarFont("similar.ttf", "Similar", similar)).toBe(true);
    const r = e.page(0).replace(at("ABCDEFGH"), { from: 8, to: 8, text: "Z" }, { similar: true });
    expect(r).toMatchObject({ changed: true, rejected: [], supplied: ["Z"], similar: [{ char: "Z", typeface: "Similar" }] });
    expect(r.similar![0]!.difference).toBeLessThan(0.004);
    expect(lines(e)).toEqual(["ABCDEFGHZ"]);
    // 足した字の幅は、元の書体の比率（Z の幅 520 + 60）
    const z = e.page(0).text.chars.find((c) => c.text === "Z")!;
    expect(Math.round(z.glyph.width)).toBe(580);
    // 取り消すと、フォントも内容も元に戻る
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["ABCDEFGH"]);
    // 足したあとも、似た書体と目録は覚えている
    expect(e.page(0).replace(at("ABCDEFGH"), { from: 8, to: 8, text: "Z" }, { similar: true })).toMatchObject({ changed: true, similar: [{ char: "Z" }] });
  });

  it("types kana into a line whose typeface has none, from a Japanese typeface fitted by its Latin letters (B19)", () => {
    const e = open(content, objects, resources);
    const at = (s: string) => lineOf(e.page(0), s);
    const japaneseFont = japanese("ABCDEFGHあいうえおか", 1.1);
    e.setSimilarIndex([similarSignature(new SimilarFont("similar.ttf", "Similar", parseSfnt(similar))), similarSignature(new SimilarFont("notoserifjp/a.ttf", "Noto Serif JP", parseSfnt(japaneseFont)))]);
    // 欧文の書体は候補にせず、和文の書体を頼む（前は手本がなく、何も頼まずに断っていた）
    expect(e.page(0).replace(at("ABCDEFGH"), { from: 8, to: 8, text: "あ" }, { similar: true })).toMatchObject({ changed: false, rejected: ["あ"], wantedSimilar: ["notoserifjp/a.ttf"] });
    expect(e.addSimilarFont("notoserifjp/a.ttf", "Noto Serif JP", japaneseFont)).toBe(true);
    const r = e.page(0).replace(at("ABCDEFGH"), { from: 8, to: 8, text: "あ" }, { similar: true });
    expect(r).toMatchObject({ changed: true, rejected: [], supplied: ["あ"], similar: [{ char: "あ", typeface: "Noto Serif JP" }] });
    expect(lines(e)).toEqual(["ABCDEFGHあ"]);
    // 英字の大きさに合わせる（候補は 1.1 倍）：あ（A の形）の送り幅は、候補の 1100 を 1/1.1 倍
    const a = e.page(0).text.chars.find((c) => c.text === "あ")!;
    expect(Math.round(a.glyph.width)).toBe(1000);
  });

  it("fits with the base of a split typeface, then asks only for the part that has the character", () => {
    const cps = (s: string) => [...s].map((c) => c.codePointAt(0)!);
    const run = (e: ReturnType<typeof open>) => e.page(0).replace(lineOf(e.page(0), "ABCDEFGH"), { from: 8, to: 8, text: "Z" }, { similar: true });
    // 丸ごと渡したとき
    const whole = open(content, objects, resources);
    whole.setSimilarIndex([similarSignature(new SimilarFont("similar.ttf", "Similar", parseSfnt(similar)))]);
    whole.addSimilarFont("similar.ttf", "Similar", similar);
    const expected = run(whole);
    // 土台（手本の字）と、Z を含む部分（Unicode の 128 字ごと：Z は 0 番）に分けて渡す
    const e = open(content, objects, resources);
    e.setSimilarIndex([similarSignature(new SimilarFont("similar.ttf", "Similar", parseSfnt(similar)))]);
    expect(run(e)).toMatchObject({ changed: false, wantedSimilar: ["similar.ttf"] });
    expect(similarPart("Z".codePointAt(0)!)).toBe(0);
    expect(e.addSimilarFont("similar.ttf", "Similar", subsetTrueType(similar, cps("ABCDEFGH")).data, [0])).toBe(true);
    expect(run(e)).toMatchObject({ changed: false, rejected: ["Z"], wantedSimilar: ["similar.ttf#0"] });
    expect(e.canUndo).toBe(false);
    expect(e.addSimilarPart("similar.ttf", 0, subsetTrueType(similar, cps("Z")).data)).toBe(true);
    const r = run(e);
    expect(r).toMatchObject({ changed: true, supplied: ["Z"], similar: [{ char: "Z", typeface: "Similar" }] });
    expect(r.similar![0]!.difference).toBe(expected.similar![0]!.difference);
    // 書いた字形は、丸ごと渡したときと同じ
    const z = (x: ReturnType<typeof open>) => x.page(0).text.chars.find((c) => c.text === "Z")!;
    expect(z(e).glyph.width).toBe(z(whole).glyph.width);
    expect(textSpacePath(z(e).font, z(e).glyph)).toEqual(textSpacePath(z(whole).font, z(whole).glyph));
    // 土台にある字には、部分を頼まない（同じ 0 番の部分でも）
    const base = new SimilarFont("similar.ttf", "Similar", parseSfnt(subsetTrueType(similar, cps("ABCDEFGH")).data), [0]);
    expect([base.wantedPart("A"), base.wantedPart("Z")]).toEqual([null, 0]);
    // 部分は1度だけ足す・ない書体の部分は渡せない
    expect(e.addSimilarPart("other.ttf", 0, subsetTrueType(similar, cps("Z")).data)).toBe(false);
  });

  it("tells which similar typefaces to read ahead for a line, before any character is typed", () => {
    const e = open(content, objects, resources);
    e.setSimilarIndex([similarSignature(new SimilarFont("similar.ttf", "Similar", parseSfnt(similar)))]);
    const line = lineOf(e.page(0), "ABCDEFGH");
    expect(e.similarWantedAt(0, line)).toEqual(["similar.ttf"]);
    // 先に渡しておけば、打ったときには頼まずに補う（文書は、渡しただけでは変わらない）
    expect(e.addSimilarFont("similar.ttf", "Similar", similar)).toBe(true);
    expect([e.similarWantedAt(0, line), e.canUndo]).toEqual([[], false]);
    expect(e.page(0).replace(line, { from: 8, to: 8, text: "Z" }, { similar: true })).toMatchObject({ changed: true, supplied: ["Z"] });
    // 編集器を作っていないページ・ない行は、何も頼まない
    expect(e.similarWantedAt(3, 0)).toEqual([]);
    expect(e.similarWantedAt(0, 99)).toEqual([]);
  });

  it("tells, for a Latin line, which Japanese typefaces to read and fit ahead before kana is typed (B57)", () => {
    const japaneseFont = japanese("ABCDEFGHあいうえおか", 1.1);
    const index = [similarSignature(new SimilarFont("similar.ttf", "Similar", parseSfnt(similar))), similarSignature(new SimilarFont("notoserifjp/a.ttf", "Noto Serif JP", parseSfnt(japaneseFont)))];
    const run = (e: ReturnType<typeof open>) => e.page(0).replace(lineOf(e.page(0), "ABCDEFGH"), { from: 8, to: 8, text: "あ" }, { similar: true });
    const inline = open(content, objects, resources);
    inline.setSimilarIndex(index);
    inline.addSimilarFont("notoserifjp/a.ttf", "Noto Serif JP", japaneseFont);
    const expected = run(inline);
    const e = open(content, objects, resources);
    e.setSimilarIndex(index);
    const line = lineOf(e.page(0), "ABCDEFGH");
    // 行の書き方（欧文）では欧文の書体、和文の字を渡せば和文の書体
    expect(e.similarWantedAt(0, line)).toEqual(["similar.ttf"]);
    expect(e.similarWantedAt(0, line, "あ")).toEqual(["notoserifjp/a.ttf"]);
    const job = e.similarJobAt(0, line, "あ")!;
    expect([job.script, job.ids]).toEqual(["kana", ["notoserifjp/a.ttf"]]);
    // 先に読んで合わせておけば、打ったときには合わせずに、1字目で合わせたのと同じ字形を書く。文書は変えない
    e.addSimilarFont("notoserifjp/a.ttf", "Noto Serif JP", japaneseFont);
    const file = { id: "notoserifjp/a.ttf", name: "Noto Serif JP", data: japaneseFont, parts: [] };
    expect(e.rememberSimilarFit(job, fitSimilar(structuredClone(job.samples), [file])!)).toBe(true);
    expect([e.similarJobAt(0, line, "あ"), e.canUndo]).toEqual([null, false]);
    const r = run(e);
    expect(r).toMatchObject({ changed: true, supplied: ["あ"], similar: [{ char: "あ", typeface: "Noto Serif JP" }] });
    expect(r.similar![0]!.difference).toBe(expected.similar![0]!.difference);
    const a = (x: ReturnType<typeof open>) => x.page(0).text.chars.find((c) => c.text === "あ")!;
    expect(textSpacePath(a(e).font, a(e).glyph)).toEqual(textSpacePath(a(inline).font, a(inline).glyph));
  });

  it("takes the fit made in another flow ahead of time, and writes the same glyph as fitting on the first character", () => {
    const run = (e: ReturnType<typeof open>) => e.page(0).replace(lineOf(e.page(0), "ABCDEFGH"), { from: 8, to: 8, text: "Z" }, { similar: true });
    const index = [similarSignature(new SimilarFont("similar.ttf", "Similar", parseSfnt(similar)))];
    // 1字目で合わせたとき
    const inline = open(content, objects, resources);
    inline.setSimilarIndex(index);
    inline.addSimilarFont("similar.ttf", "Similar", similar);
    const expected = run(inline);
    // 先に頼みを取り、書体のファイルだけから合わせ（別の流れ：編集器を持たない）、覚えさせる
    const e = open(content, objects, resources);
    e.setSimilarIndex(index);
    const line = lineOf(e.page(0), "ABCDEFGH");
    // 頼みは、候補を渡す前から出る（読みながら、届いた候補から合わせる）。候補がそろうまでは覚えない
    const job = e.similarJobAt(0, line)!;
    expect(job.ids).toEqual(["similar.ttf"]);
    const file = { id: "similar.ttf", name: "Similar", data: similar, parts: [] };
    const fit = fitSimilar(structuredClone(job.samples), [file]);
    expect(fit?.id).toBe("similar.ttf");
    expect(e.rememberSimilarFit(job, fit!)).toBe(false);
    e.addSimilarFont("similar.ttf", "Similar", similar);
    // 候補ごとに合わせて選んでも、まとめて合わせたのと同じ
    expect(bestFit([null, fitSimilar(job.samples, [file])!, fitSimilar(job.samples, [file])!])).toEqual(fit);
    expect(e.rememberSimilarFit(job, fit!)).toBe(true);
    // 覚えたら、もう頼まない。同じ頼みを2度渡しても、使わない
    expect(e.similarJobAt(0, line)).toBeNull();
    expect(e.rememberSimilarFit(job, fit!)).toBe(false);
    expect(e.canUndo).toBe(false);
    const r = run(e);
    expect(r).toMatchObject({ changed: true, supplied: ["Z"], similar: [{ char: "Z", typeface: "Similar" }] });
    expect(r.similar![0]!.difference).toBe(expected.similar![0]!.difference);
    const z = (x: ReturnType<typeof open>) => x.page(0).text.chars.find((c) => c.text === "Z")!;
    expect(z(e).glyph.width).toBe(z(inline).glyph.width);
    expect(textSpacePath(z(e).font, z(e).glyph)).toEqual(textSpacePath(z(inline).font, z(inline).glyph));
    // 1字目で合わせた後に届いた先回りは、使わない。読めない書体のファイルなら、合わせない
    expect(inline.rememberSimilarFit(job, fit!)).toBe(false);
    expect(fitSimilar(job.samples, [{ id: "similar.ttf", name: "Similar", data: Uint8Array.of(1, 2, 3), parts: [] }])).toBeUndefined();
  });

  it("does not take a glyph from a typeface that is not a TrueType font", () => {
    const e = open(content, objects, resources);
    expect(e.addSimilarFont("x", "X", Uint8Array.of(1, 2, 3))).toBe(false);
  });
});

describe("drawing outlines to compare their shapes", () => {
  // 形を比べる画（font/similar.ts の raster）は、辺ごとに横切りうる行だけを見る。行ごとにすべての辺を見る素直な形と、
  // 1画素も違わないこと（似た書体の選び方と、形の違いの値を変えない）
  type Pt = [number, number];
  const reference = (polys: Pt[][], resolution: number): Uint8Array => {
    const [x0, x1, y0, y1] = [-0.5, 1.7, -0.5, 1.3];
    const w = Math.round((x1 - x0) * resolution);
    const h = Math.round((y1 - y0) * resolution);
    const img = new Uint8Array(w * h);
    for (let row = 0; row < h; row++) {
      const yy = y1 - (row + 0.5) / resolution;
      const cross: [number, number][] = [];
      for (const c of polys) {
        for (let i = 0; i < c.length; i++) {
          const [ax, ay] = c[i]!;
          const [bx, by] = c[(i + 1) % c.length]!;
          if ((ay <= yy && by > yy) || (by <= yy && ay > yy)) {
            const x = ax + ((yy - ay) / (by - ay)) * (bx - ax);
            let k = cross.length;
            cross.push([x, by > ay ? 1 : -1]);
            while (k > 0 && cross[k - 1]![0] > x) {
              [cross[k], cross[k - 1]] = [cross[k - 1]!, cross[k]!];
              k--;
            }
          }
        }
      }
      let wind = 0;
      cross.forEach(([x, dir], i) => {
        const before = wind;
        wind += dir;
        if (before === 0 || i === 0) return;
        const from = Math.max(0, Math.ceil((cross[i - 1]![0] - x0) * resolution - 0.5));
        const to = Math.min(w - 1, Math.floor((x - x0) * resolution - 0.5));
        for (let p = from; p <= to; p++) img[row * w + p] = 1;
      });
    }
    return img;
  };
  const same = (polys: Pt[][], resolution: number) => expect(Buffer.from(similarRaster(polys, resolution)).equals(Buffer.from(reference(polys, resolution)))).toBe(true);

  it("draws random outlines exactly as drawing every edge on every row does", () => {
    const random = rng(7);
    for (let n = 0; n < 300; n++) {
      const polys: Pt[][] = [];
      for (let c = 0; c < 1 + Math.floor(random() * 4); c++) {
        const points: Pt[] = [];
        for (let k = 0; k < 3 + Math.floor(random() * 30); k++) points.push([-0.6 + random() * 2.4, -0.6 + random() * 2]);
        polys.push(points);
      }
      for (const resolution of [40, 64]) same(polys, resolution);
    }
  });

  it("draws the edge cases the same: points on pixel centres, rows through corners, coincident and opposite edges", () => {
    for (const resolution of [40, 64]) {
      // 画素の中心・行の y にちょうど乗る座標
      const px = (i: number) => (i + 0.5) / resolution - 0.5;
      const py = (row: number) => 1.3 - (row + 0.5) / resolution;
      const square: Pt[] = [[px(10), py(30)], [px(30), py(30)], [px(30), py(10)], [px(10), py(10)]];
      same([square], resolution);
      // 同じ辺を逆向きに重ねた輪郭（同じ x で、向きの逆の横切りが並ぶ）
      same([square, [...square].reverse()], resolution);
      same([square, square], resolution);
      // 自分と交わる輪郭（8の字）と、水平な辺だけの輪郭
      same([[[px(5), py(5)], [px(40), py(40)], [px(40), py(5)], [px(5), py(40)]]], resolution);
      same([[[0, 0.5], [1, 0.5], [0.5, 0.5]]], resolution);
      // 範囲の外にはみ出す輪郭
      same([[[-3, -3], [5, -2], [4, 6], [-2, 5]]], resolution);
    }
  });
});
