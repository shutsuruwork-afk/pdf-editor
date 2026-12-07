// 文字の抽出（§9.4）：位置・送り・テキスト状態・フォーム XObject・元の命令への対応。
import { describe, expect, it } from "vitest";
import { PdfDocument, PdfRef, TextExtractor, parseContent, type PageText, type TextExtractorOptions } from "../src";
import { PdfBuilder, basicObjects, enc } from "./helpers/build";

const HELVETICA = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const COURIER = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>";

/** 1: カタログ、2: ページ木（resources を受け継がせる）、3: ページ、4: コンテンツ。ほかは objects（[辞書, 中身] はストリーム）。 */
function pageText(content: string, objects: Record<number, string | [string, string]> = {}, resources = "<< /Font << /F1 10 0 R >> >>", options: TextExtractorOptions = {}): PageText {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources ${resources} >>`);
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R >>");
  b.stream(4, "", enc(content));
  const all = { 10: HELVETICA, ...objects };
  for (const [n, o] of Object.entries(all)) {
    if (typeof o === "string") b.obj(Number(n), o);
    else b.stream(Number(n), o[0], enc(o[1]));
  }
  b.xrefTable(`<< /Size ${Math.max(...Object.keys(all).map(Number)) + 1} /Root 1 0 R >>`);
  const doc = PdfDocument.load(b.bytes());
  return new TextExtractor(doc, options).page(doc.getPages()[0]!.dict);
}

const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
const at = (t: PageText) => t.chars.map((c) => [c.text, round(c.matrix[4]), round(c.matrix[5])]);
const text = (t: PageText) => t.chars.map((c) => c.text).join("");

describe("text extraction", () => {
  it("places each glyph by the text rendering matrix", () => {
    const t = pageText("BT /F1 12 Tf 100 700 Td (Hi) Tj ET");
    expect(at(t)).toEqual([["H", 100, 700], ["i", 108.664, 700]]);
    expect(t.chars[0]!.matrix).toEqual([12, 0, 0, 12, 100, 700]);
    expect(t.chars[0]!.advance.map(round)).toEqual([8.664, 0]);
    expect(t.chars[0]!.fontSize).toBe(12);
    expect(t.chars[0]!.font.name).toBe("Helvetica");
    expect(t.problems).toEqual([]);
  });

  it("applies character and word spacing, horizontal scaling and rise", () => {
    // a：(5.56 + 2) × 0.5 = 3.78。空白：(2.78 + 2 + 5) × 0.5 = 4.89
    const t = pageText("BT /F1 10 Tf 2 Tc 5 Tw 50 Tz 3 Ts (a b) Tj ET");
    expect(at(t)).toEqual([["a", 0, 3], [" ", 3.78, 3], ["b", 8.67, 3]]);
    expect(t.chars[0]!.matrix.slice(0, 4)).toEqual([5, 0, 0, 10]);
    expect(t.chars.map((c) => round(c.advance[0]))).toEqual([3.78, 4.89, 3.78]);
  });

  it("moves to the next line with T*, ' and \"", () => {
    const t = pageText("BT /F1 10 Tf 14 TL 0 100 Td (a) Tj T* (b) Tj (c) ' 1 2 (d) \" 0 -20 TD (e) Tj T* (f) Tj ET");
    expect(at(t)).toEqual([["a", 0, 100], ["b", 0, 86], ["c", 0, 72], ["d", 0, 58], ["e", 0, 38], ["f", 0, 18]]);
    // " は語間・文字間を設定してから行を送る
    expect(round(t.chars[3]!.advance[0])).toBe(7.56);
  });

  it("applies TJ adjustments in thousandths of the font size", () => {
    const t = pageText("BT /F1 10 Tf [(A) -500 (B) 1000 (C)] TJ ET");
    expect(at(t)).toEqual([["A", 0, 0], ["B", 11.67, 0], ["C", 8.34, 0]]);
    expect(t.chars.map((c) => c.source.element)).toEqual([0, 2, 4]);
  });

  it("follows cm, q and Q", () => {
    const t = pageText("q 2 0 0 2 10 10 cm BT /F1 10 Tf (A) Tj ET Q BT /F1 10 Tf (A) Tj ET 0 1 -1 0 300 0 cm BT /F1 10 Tf 5 0 Td (A) Tj ET");
    expect(t.chars.map((c) => c.matrix.map(round))).toEqual([
      [20, 0, 0, 20, 10, 10],
      [10, 0, 0, 10, 0, 0],
      [0, 10, -10, 0, 300, 5],
    ]);
    expect(t.chars[0]!.advance.map(round)).toEqual([13.34, 0]);
    expect(t.chars[2]!.advance.map(round)).toEqual([0, 6.67]);
  });

  it("keeps the text state across q and Q, and resets the text matrix at BT", () => {
    const t = pageText("BT /F1 10 Tf 100 100 Td q 5 Tc Q (A) Tj ET BT (A) Tj ET");
    expect(at(t)).toEqual([["A", 100, 100], ["A", 0, 0]]);
    expect(round(t.chars[0]!.advance[0])).toBe(6.67);
  });

  it("reads inside form XObjects, in their own space and resources", () => {
    const t = pageText("BT /F1 10 Tf (a) Tj ET q 1 0 0 1 0 100 cm /X1 Do Q BT /F1 10 Tf (b) Tj ET", {
      11: ["/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Matrix [1 0 0 1 50 0] /Resources << /Font << /F1 12 0 R >> /XObject << /X2 13 0 R >> >>", "BT /F1 10 Tf (c) Tj ET /X2 Do"],
      12: COURIER,
      13: ["/Type /XObject /Subtype /Form /BBox [0 0 10 10]", "BT /F1 20 Tf (d) Tj ET /X2 Do"],
    }, "<< /Font << /F1 10 0 R >> /XObject << /X1 11 0 R >> >>");
    expect(at(t)).toEqual([["a", 0, 0], ["c", 50, 100], ["d", 50, 100], ["b", 0, 0]]);
    expect(t.chars.map((c) => c.font.name)).toEqual(["Helvetica", "Courier", "Courier", "Helvetica"]);
    expect(t.chars.map((c) => c.source.form?.num ?? null)).toEqual([null, 11, 13, null]);
    expect(t.chars[2]!.source.op).toBe(2);
    expect(t.problems).toEqual(["form XObject X2 draws itself; not read"]);
  });

  it("keeps the marked content around each glyph, through forms", () => {
    const t = pageText(
      "/Span BMC BT /F1 10 Tf (a) Tj ET EMC /P << /MCID 3 >> BDC BT /F1 10 Tf (b) Tj ET /X Do EMC EMC /Art /M1 BDC BT /F1 10 Tf (c) Tj ET EMC BT /F1 10 Tf (d) Tj ET",
      { 11: ["/Type /XObject /Subtype /Form /BBox [0 0 100 100]", "/Span << /MCID 0 >> BDC BT /F1 10 Tf (e) Tj ET EMC EMC BT /F1 10 Tf (f) Tj ET /Q BMC"], 12: "<< /MCID 7 /Lang (en) >>" },
      "<< /Font << /F1 10 0 R >> /XObject << /X 11 0 R >> /Properties << /M1 12 0 R >> >>",
    );
    const marks = t.chars.map((c) => [c.text, c.marks.map((m) => `${m.tag}:${m.mcid ?? "-"}:${m.form?.num ?? "page"}`).join(" ")]);
    expect(marks).toEqual([
      ["a", "Span:-:page"],
      ["b", "P:3:page"],
      ["e", "P:3:page Span:0:11"],
      // フォームの中の余分な EMC は呼んだ側の印を閉じず、閉じない BMC はフォームの終わりで閉じる
      ["f", "P:3:page"],
      // 余分な EMC は読み流す。/Properties の名前で属性を引く
      ["c", "Art:7:page"],
      ["d", ""],
    ]);
    expect(t.chars[4]!.marks[0]!.properties?.get("Lang")).toBeDefined();
    expect(t.chars[0]!.marks[0]!.properties).toBeNull();
    expect(t.problems).toEqual([]);
  });

  it("lets forms inherit the graphics state of the caller, without passing their changes back", () => {
    const t = pageText("BT /F1 12 Tf 2 Tc ET 1 0 0 rg /X Do BT (b) Tj ET", {
      11: ["/Type /XObject /Subtype /Form /BBox [0 0 100 100]", "BT (a) Tj ET 0 g BT /F1 20 Tf (c) Tj ET"],
    }, "<< /Font << /F1 10 0 R >> /XObject << /X 11 0 R >> >>");
    expect(t.chars.map((c) => [c.text, c.fontSize, c.fill.values])).toEqual([["a", 12, [1, 0, 0]], ["c", 20, [0]], ["b", 12, [1, 0, 0]]]);
    expect(round(t.chars[0]!.advance[0])).toBe(8.672);
    expect(t.problems).toEqual([]);
  });

  it("keeps the fill and stroke colors of each glyph", () => {
    const t = pageText("BT /F1 10 Tf (a) Tj 1 0 0 rg 0 0 1 RG (b) Tj /Cs1 cs 0.5 sc (c) Tj /Pattern cs 0.2 /P1 scn (d) Tj 0.1 0.2 0.3 0.4 k /Cs2 CS (e) Tj /Cs9 cs (f) Tj /DeviceCMYK CS (g) Tj ET", {
      11: "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0.2 1 0] /N 1 >>",
      12: ["/N 4", ""],
    }, "<< /Font << /F1 10 0 R >> /ColorSpace << /Cs1 [/Separation /Gold /DeviceCMYK 11 0 R] /Cs2 [/ICCBased 12 0 R] >> >>");
    expect(t.chars.map((c) => c.fill)).toEqual([
      { space: "DeviceGray", resource: null, values: [0] },
      { space: "DeviceRGB", resource: null, values: [1, 0, 0] },
      { space: "Separation", resource: "Cs1", values: [0.5] },
      { space: "Pattern", resource: null, values: [0.2], pattern: "P1" },
      { space: "DeviceCMYK", resource: null, values: [0.1, 0.2, 0.3, 0.4] },
      { space: "DeviceCMYK", resource: null, values: [0.1, 0.2, 0.3, 0.4] }, // 見つからない色空間：色は変えない
      { space: "DeviceCMYK", resource: null, values: [0.1, 0.2, 0.3, 0.4] },
    ]);
    expect(t.chars.map((c) => c.stroke.space)).toEqual(["DeviceGray", "DeviceRGB", "DeviceRGB", "DeviceRGB", "ICCBased", "ICCBased", "DeviceCMYK"]);
    expect(t.chars[4]!.stroke.values).toEqual([0, 0, 0, 0]);
    expect(t.chars[6]!.stroke.values).toEqual([0, 0, 0, 1]);
    expect(t.problems).toEqual(["color space Cs9 is not in the resources"]);
  });

  it("maps every glyph back to its operator and bytes", () => {
    const t = pageText("BT /F1 10 Tf (ab) Tj [(c) 10 (de)] TJ /F2 10 Tf <0001000200030004> Tj ET", {
      11: "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [12 0 R] >>",
      12: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /DW 500 >>",
    }, "<< /Font << /F1 10 0 R /F2 11 0 R >> >>");
    expect(t.chars.map((c) => [c.source.op, c.source.element, c.source.start, c.source.end])).toEqual([
      [2, 0, 0, 1], [2, 0, 1, 2],
      [3, 0, 0, 1], [3, 2, 0, 1], [3, 2, 1, 2],
      [5, 0, 0, 2], [5, 0, 2, 4], [5, 0, 4, 6], [5, 0, 6, 8],
    ]);
    const ops = parseContent(enc("BT /F1 10 Tf (ab) Tj [(c) 10 (de)] TJ /F2 10 Tf <0001000200030004> Tj ET"));
    expect(ops[5]!.operator).toBe("Tj");
    // (a b c d e の送り 5.56 + 5.56 + 5 + 5.56 + 5.56) - TJ の 10/1000 × 10 = 27.14 から、DW 500 ずつ
    expect(t.chars.slice(5).map((c) => round(c.matrix[4]))).toEqual([27.14, 32.14, 37.14, 42.14]);
  });

  it("moves down for vertical fonts", () => {
    const t = pageText("BT /F1 10 Tf 100 500 Td <00010002> Tj [<0003> -500 <0004>] TJ ET", {
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /V /Encoding /Identity-V /DescendantFonts [11 0 R] >>",
      11: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /V /W2 [2 [-800 500 880]] >>",
    });
    // 縦書きの TJ の数は縦の座標から引く：-500 は上へ 5（ty = -(-500)/1000 × 10）
    expect(at(t)).toEqual([["", 100, 500], ["", 100, 490], ["", 100, 482], ["", 100, 477]]);
    expect(t.chars[1]!.advance.map(round)).toEqual([0, -8]);
  });

  it("scales Type 3 glyphs by their font matrix", () => {
    const t = pageText("BT /F1 10 Tf (AB) Tj ET", {
      10: "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 100 100] /FontMatrix [0.01 0 0 0.01 0 0] /CharProcs << >> /Encoding << /Differences [65 /A /B] >> /FirstChar 65 /LastChar 66 /Widths [100 50] >>",
    });
    expect(at(t)).toEqual([["A", 0, 0], ["B", 10, 0]]);
    expect(t.chars[0]!.matrix).toEqual([10, 0, 0, 10, 0, 0]);
  });

  it("takes the font from an ExtGState", () => {
    const t = pageText("/G1 gs BT (A) Tj ET", { 11: "<< /Type /ExtGState /Font [10 0 R 20] >>" }, "<< /ExtGState << /G1 11 0 R >> >>");
    expect(at(t)).toEqual([["A", 0, 0]]);
    expect(t.chars[0]!.fontSize).toBe(20);
  });

  it("keeps, for each text-showing operation, what is needed to set the same state again", () => {
    const t = pageText("BT /F1 10 Tf 2 0 0 2 100 700 Tm (a) Tj 5 -10 Td 95 Tz (b) Tj ET q 3 0 0 3 10 20 cm BT /F2 8 Tf 1 2 Td (c) Tj ET Q", { 11: COURIER }, "<< /Font << /F1 10 0 R /F2 11 0 R >> >>");
    const [a, b, c] = t.runs;
    // 行の行列（Tm・Td の数のまま）と CTM。matrix はその積
    expect(a!.line).toEqual([2, 0, 0, 2, 100, 700]);
    expect(b!.line).toEqual([2, 0, 0, 2, 110, 680]);
    expect(c!.line).toEqual([1, 0, 0, 1, 1, 2]);
    expect(c!.ctm).toEqual([3, 0, 0, 3, 10, 20]);
    expect(c!.matrix).toEqual([3, 0, 0, 3, 13, 26]);
    // Tz は書かれた数のまま、書体は資源の名前
    expect([a!.scaling, b!.scaling, b!.hScale]).toEqual([100, 95, 0.95]);
    expect([a!.fontName, c!.fontName]).toEqual(["F1", "F2"]);
  });

  it("tells whether the font and the colors can be set again by operators of the same content", () => {
    const t = pageText("BT /F1 12 Tf (a) Tj ET /Cs1 cs 0.5 sc /X Do /G1 gs BT (e) Tj ET", {
      11: ["/Type /XObject /Subtype /Form /BBox [0 0 100 100]", "BT (b) Tj 0 0 1 RG (c) Tj /F1 9 Tf 1 0 0 rg (d) Tj ET"],
      12: "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0.2 1 0] /N 1 >>",
      13: "<< /Type /ExtGState /Font [10 0 R 20] >>",
    }, "<< /Font << /F1 10 0 R >> /XObject << /X 11 0 R >> /ColorSpace << /Cs1 [/Separation /Gold /DeviceCMYK 12 0 R] >> /ExtGState << /G1 13 0 R >> >>");
    const run = (text: string) => t.chars.find((c) => c.text === text)!.run;
    // ページの初期の黒は、名前の要らない色
    expect([run("a").fontName, run("a").fillLocal, run("a").strokeLocal]).toEqual(["F1", true, true]);
    // フォームが受け継いだ書体と、資源の名前で決まる色は、フォームの命令では設定し直せない
    expect([run("b").fontName, run("b").fillLocal, run("b").strokeLocal]).toEqual([null, false, true]);
    expect([run("c").fillLocal, run("c").strokeLocal]).toEqual([false, true]);
    expect([run("d").fontName, run("d").fillLocal]).toEqual(["F1", true]);
    // ExtGState が設定した書体には、資源の名前がない
    expect([run("e").fontName, run("e").fontSize, run("e").fillLocal]).toEqual([null, 20, true]);
  });

  it("gives the same context to operations under the same clip, ExtGState and line attributes", () => {
    const line = (y: number, text: string) => `q 0 ${y} 500 20 re W n /G1 gs BT /F1 10 Tf 10 ${y} Td (${text}) Tj ET Q`;
    const t = pageText(
      `BT /F1 10 Tf (a) Tj 1 0 0 rg 3 Tr /F1 12 Tf (b) Tj ET 2 w BT (c) Tj ET q 0 0 10 10 re W n BT (d) Tj ET Q BT (e) Tj ET ${line(100, "f")} ${line(100, "g")} ${line(200, "h")} q 1 0 0 1 5 5 cm BT (i) Tj ET Q`,
      { 11: "<< /Type /ExtGState /CA 0.5 >>" },
      "<< /Font << /F1 10 0 R >> /ExtGState << /G1 11 0 R >> >>",
    );
    const context = (text: string) => t.chars.find((c) => c.text === text)!.run.context;
    // 書体・色・描画モードは、設定して戻せる：文脈は変わらない
    expect(context("b")).toBe(context("a"));
    // 線の太さ・切り抜き・ExtGState は戻せない
    expect(context("c")).not.toBe(context("a"));
    expect(context("d")).not.toBe(context("c"));
    // Q で戻れば、前と同じ
    expect(context("e")).toBe(context("c"));
    // 同じ命令を同じ順に重ねた状態は、同じ文脈（行ごとに q … Q で囲む文書）。切り抜く形が違えば別
    expect(context("g")).toBe(context("f"));
    expect(context("h")).not.toBe(context("f"));
    // 座標系は入らない
    expect(context("i")).toBe(context("c"));
  });

  it("gives a new context after glyphs have been added to the clip", () => {
    const t = pageText("BT /F1 10 Tf (a) Tj ET BT 7 Tr (b) Tj 0 Tr ET BT (c) Tj ET");
    expect(t.runs[1]!.context).toBe(t.runs[0]!.context);
    expect(t.runs[2]!.context).not.toBe(t.runs[0]!.context);
  });

  it("tells whether the clip is exactly its box", () => {
    const t = pageText(
      "BT /F1 10 Tf (a) Tj ET q 10 20 300 40 re W n BT (b) Tj ET 50 0 100 100 re W* n BT (c) Tj ET Q " +
        "q 0 0 m 100 0 l 50 80 l h W n BT (d) Tj ET Q q 0 0 m 100 0 l 100 50 l 0 50 l h W n BT (e) Tj ET Q " +
        "q 0.8 0.6 -0.6 0.8 0 0 cm 0 0 100 50 re W n BT (f) Tj ET Q q 0 0 100 50 re 200 0 100 50 re W n BT (g) Tj ET Q " +
        "BT 7 Tr (h) Tj 0 Tr ET BT (i) Tj ET",
    );
    const run = (text: string) => t.chars.find((c) => c.text === text)!.run;
    expect([run("a").clip, run("a").clipExact]).toEqual([null, true]);
    // 矩形の重なりは、矩形
    expect([run("b").clip, run("b").clipExact]).toEqual([[10, 20, 310, 60], true]);
    expect([run("c").clip, run("c").clipExact]).toEqual([[50, 20, 150, 60], true]);
    // 三角形・回した矩形・2つの矩形は、囲む矩形より狭い。線で描いた矩形は、矩形
    expect([run("d").clip, run("d").clipExact]).toEqual([[0, 0, 100, 80], false]);
    expect([run("e").clip, run("e").clipExact]).toEqual([[0, 0, 100, 50], true]);
    expect(run("f").clipExact).toBe(false);
    expect([run("g").clip, run("g").clipExact]).toEqual([[0, 0, 300, 50], false]);
    // 字の形で切り抜いた後は、どこに置いても見えるとは限らない
    expect([run("h").clipExact, run("i").clipExact]).toEqual([true, false]);
  });

  it("reads on when a font is missing, and says so", () => {
    const t = pageText("BT (x) Tj /F9 10 Tf (y) Tj ET");
    expect(text(t)).toBe("");
    expect(t.chars).toHaveLength(2);
    expect(t.problems).toEqual(["text shown before any font is set", "font F9 is not in the resources"]);
  });

  it("stops forms that multiply without end", () => {
    const forms: Record<number, [string, string]> = {};
    for (let n = 11; n <= 20; n++) forms[n] = [`/Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /XObject << /N ${n + 1} 0 R >> /Font << /F1 10 0 R >> >>`, `${"/N Do ".repeat(10)} BT /F1 1 Tf (a) Tj ET`];
    forms[21] = ["/Type /XObject /Subtype /Form /BBox [0 0 1 1]", ""];
    // 10 段 × 10 回で 10^10 個のフォーム。上限（ここでは小さくして時間を短く）で止まる
    const t = pageText("/X Do", forms, "<< /XObject << /X 11 0 R >> >>", { maxOperations: 100_000 });
    expect(t.problems).toContain("more than 100000 operations; the rest is not read");
    const b = basicObjects(new PdfBuilder());
    b.xrefTable("<< /Size 5 /Root 1 0 R >>");
    expect(new TextExtractor(PdfDocument.load(b.bytes())).maxOperations).toBe(5_000_000);
  });
});

describe("shapes", () => {
  const lines = (t: PageText, i = 0) => {
    const l = t.shapes[i]!.lines.map(round);
    return Array.from({ length: l.length / 4 }, (_, k) => l.slice(4 * k, 4 * k + 4));
  };

  it("reads painted paths in the user space of the page", () => {
    const t = pageText("q 2 0 0 2 10 20 cm 3 w 0 0 m 50 0 l S Q 1 0 0 RG [2 1] 0 d 0 0 m 0 5 l 5 5 l s 0.5 g 10 10 20 30 re f");
    expect(t.shapes.map((s) => [s.op, !!s.fill, !!s.stroke])).toEqual([[5, false, true], [12, false, true], [15, true, false]]);
    expect(lines(t, 0)).toEqual([[10, 20, 110, 20]]);
    // 線の太さは、線を引いた時点の座標系で
    expect(t.shapes[0]!.stroke).toMatchObject({ width: 6, dashed: false, alpha: 1 });
    expect(t.shapes[0]!.box).toEqual([10, 20, 110, 20]);
    // s は閉じてから線を引く
    expect(lines(t, 1)).toEqual([[0, 0, 0, 5], [0, 5, 5, 5], [5, 5, 0, 0]]);
    expect(t.shapes[1]!.stroke).toMatchObject({ width: 1, dashed: true });
    expect(t.shapes[1]!.stroke!.color.values).toEqual([1, 0, 0]);
    expect(lines(t, 2)).toEqual([[10, 10, 30, 10], [30, 10, 30, 40], [30, 40, 10, 40], [10, 40, 10, 10]]);
    expect(t.shapes[2]!.fill).toMatchObject({ alpha: 1, evenOdd: false });
    expect(t.shapes[2]!.fill!.color.values).toEqual([0.5]);
  });

  it("closes open subpaths when filling, not when stroking", () => {
    const fill = pageText("0 0 m 10 0 l 10 10 l 20 0 m 30 0 l 30 10 l h 40 0 m 50 0 l 50 10 l f*");
    expect(lines(fill)).toEqual([[0, 0, 10, 0], [10, 0, 10, 10], [20, 0, 30, 0], [30, 0, 30, 10], [30, 10, 20, 0], [40, 0, 50, 0], [50, 0, 50, 10], [10, 10, 0, 0], [50, 10, 40, 0]]);
    expect(fill.shapes[0]!.fill!.evenOdd).toBe(true);
    const stroke = pageText("0 0 m 10 0 l 10 10 l S");
    expect(lines(stroke)).toEqual([[0, 0, 10, 0], [10, 0, 10, 10]]);
    const both = pageText("0 0 m 10 0 l 10 10 l B 0 0 m 10 0 l 10 10 l b");
    expect(both.shapes.map((s) => [!!s.fill, !!s.stroke, s.lines.length / 4])).toEqual([[true, true, 3], [true, true, 3]]);
  });

  it("counts curves, and keeps their control points in the box", () => {
    const t = pageText("0 0 m 10 0 l 20 0 30 10 30 20 c 30 30 20 40 v 0 50 0 0 y f");
    expect(t.shapes[0]!.curves).toBe(3);
    expect(lines(t)).toEqual([[0, 0, 10, 0]]);
    expect(t.shapes[0]!.box).toEqual([0, 0, 30, 50]);
  });

  it("keeps the clip, which starts after the path that sets it", () => {
    const t = pageText("0 0 m 5 0 l S q 10 10 100 100 re W n 0 0 m 5 0 l S 50 50 100 100 re W* f 0 0 m 5 0 l S Q 0 0 m 5 0 l S");
    expect(t.shapes.map((s) => s.clip)).toEqual([null, [10, 10, 110, 110], [10, 10, 110, 110], [50, 50, 110, 110], null]);
  });

  it("marks shapes painted through a clip made of glyphs", () => {
    // 描画モード 4〜7 の字は、テキストオブジェクトの終わりで切り抜きに加わる（Q で戻る）。0〜3 の字は切り抜かない
    const box = "0 0 5 5 re f";
    const t = pageText(`${box} q BT /F1 10 Tf 7 Tr 100 700 Td (Clip) Tj ET ${box} q ${box} Q Q ${box} q BT /F1 10 Tf 3 Tr (x) Tj ET ${box} Q q BT /F1 10 Tf 4 Tr ET ${box} Q`);
    expect(t.shapes.map((s) => s.throughText)).toEqual([false, true, true, false, false, false]);
    // フォームの中の図形も、呼んだ側の切り抜きの中
    const form = pageText("q BT /F1 10 Tf 5 Tr 100 700 Td (Clip) Tj ET /X Do Q /X Do", { 11: ["/Type /XObject /Subtype /Form /BBox [0 0 50 10]", box] }, "<< /Font << /F1 10 0 R >> /XObject << /X 11 0 R >> >>");
    expect(form.shapes.map((s) => s.throughText)).toEqual([true, false]);
  });

  it("tells which shapes are painted with a blend mode that mixes colours", () => {
    // /BM（§11.3.5）：名前か、名前の配列。Normal・Compatible は、混ぜない。q・Q で戻り、フォームの中にも掛かる
    const states = "<< /ExtGState << /Mix << /BM /Multiply >> /List << /BM [/Screen /Normal] >> /Plain << /BM /Normal >> /Old << /BM /Compatible >> >> /XObject << /X 11 0 R >> >>";
    const t = pageText(
      "0 0 10 10 re f q /Mix gs 0 0 10 10 re f /X Do /Plain gs 0 0 10 10 re f Q 0 0 10 10 re f /List gs 0 0 10 10 re f /Old gs 0 0 10 10 re f",
      { 11: ["/Type /XObject /Subtype /Form /BBox [0 0 50 10]", "0 0 10 10 re f"] },
      states,
    );
    expect(t.shapes.map((s) => s.blended)).toEqual([false, true, true, false, false, true, false]);
  });

  it("reads inside forms, clipped by their /BBox, and inside annotations", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /XObject << /X 11 0 R >> /ExtGState << /G << /LW 4 /D [[3] 0] /ca 0.5 /CA 0.25 >> >> >> /Annots [20 0 R] >>");
    b.stream(4, "", enc("q 1 0 0 1 100 200 cm /G gs /X Do Q"));
    b.stream(11, "/Type /XObject /Subtype /Form /BBox [0 0 50 10] /Matrix [2 0 0 2 0 0]", enc("0 0 m 50 0 l B"));
    b.obj(20, "<< /Type /Annot /Subtype /Widget /Rect [300 300 400 320] /AP << /N 30 0 R >> >>");
    b.stream(30, "/Type /XObject /Subtype /Form /BBox [0 0 50 10]", enc("0.5 0.5 49 9 re S"));
    b.xrefTable("<< /Size 31 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    const t = new TextExtractor(doc).page(doc.getPages()[0]!.dict);
    expect(t.shapes.map((s) => [t.executions[s.execution]!.form?.num, t.executions[s.execution]!.fromAnnotation, s.clip])).toEqual([
      [11, false, [100, 200, 200, 220]],
      [30, true, [300, 300, 400, 320]],
    ]);
    expect(lines(t, 0)).toEqual([[100, 200, 200, 200], [200, 200, 100, 200]]);
    expect(t.shapes[0]!.stroke).toMatchObject({ width: 8, dashed: true, alpha: 0.25 });
    expect(t.shapes[0]!.fill).toMatchObject({ alpha: 0.5 });
    expect(lines(t, 1)[0]).toEqual([301, 301, 399, 301]);
  });

  it("marks shapes in hidden optional content, and tells what was drawn before which glyph", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [11 0 R] /D << /OFF [11 0 R] >> >> >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> /Properties << /Off 11 0 R >> >> >>");
    b.stream(4, "", enc("BT /F1 10 Tf (a) Tj ET /OC /Off BDC 0 0 10 10 re f EMC BT (b) Tj ET 0 0 10 10 re f"));
    b.obj(10, HELVETICA);
    b.obj(11, "<< /Type /OCG /Name (off) >>");
    b.xrefTable("<< /Size 12 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    const t = new TextExtractor(doc).page(doc.getPages()[0]!.dict);
    expect(t.shapes.map((s) => [s.hidden, s.before])).toEqual([[true, 1], [false, 2]]);
  });

  it("reads through broken paths", () => {
    // 始まりのない l、数でない被演算子、塗らずに終わる経路
    const t = pageText("10 10 l (x) 5 m 0 0 m 10 0 l n h S 0 0 m /N 0 l 20 0 l S 0 0 m 10 0 l");
    expect(t.shapes.map((s) => s.lines)).toEqual([[0, 0, 20, 0]]);
    expect(t.problems).toEqual([]);
  });
});

describe("images", () => {
  const IMAGE: [string, string] = ["/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", "x"];
  const SHADING = "<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 1 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 1 >> >>";
  const resources = (more = "") => `<< /Font << /F1 10 0 R >> /XObject << /Im 11 0 R /X 12 0 R >> /Shading << /Sh ${SHADING} >> ${more} >>`;

  it("reads image XObjects, inline images and shadings, where they are painted", () => {
    const t = pageText("q 100 0 0 50 200 300 cm /Im Do Q q 0 20 -10 0 400 500 cm BI /W 1 /H 1 /BPC 8 /CS /G ID x EI Q q 10 10 100 100 re W n /Sh sh Q /Sh sh", { 11: IMAGE }, resources());
    // 画像は、単位の正方形を CTM で移した所。シェーディングは、切り抜きの範囲の全体
    expect(t.images.map((i) => [i.kind, i.op, i.box])).toEqual([
      ["image", 2, [200, 300, 300, 350]],
      ["inline", 6, [390, 500, 400, 520]],
      ["shading", 12, [10, 10, 110, 110]],
      ["shading", 14, null],
    ]);
    expect(t.images.map((i) => i.clip)).toEqual([null, null, [10, 10, 110, 110], null]);
    expect(t.shapes).toEqual([]);
    expect(t.problems).toEqual([]);
  });

  it("keeps the opacity and the clip, tells what was drawn before which glyph, and reads inside forms", () => {
    const t = pageText(
      "BT /F1 10 Tf (a) Tj ET q /G gs 0 0 300 300 re W n 10 0 0 10 0 0 cm /Im Do Q q 1 0 0 1 100 200 cm /X Do Q q BT /F1 10 Tf 7 Tr (b) Tj ET 5 0 0 5 0 0 cm /Im Do Q",
      { 11: IMAGE, 12: ["/Type /XObject /Subtype /Form /BBox [0 0 50 50] /Matrix [2 0 0 2 0 0] /Resources << /XObject << /Im 11 0 R >> >>", "q 10 0 0 10 5 5 cm /Im Do Q"] },
      resources("/ExtGState << /G << /ca 0.5 >> >>"),
    );
    expect(t.images.map((i) => [i.box, i.alpha, i.clip, i.before, i.throughText, t.executions[i.execution]!.form?.num ?? null])).toEqual([
      [[0, 0, 10, 10], 0.5, [0, 0, 300, 300], 1, false, null],
      // フォームの中：/Matrix と呼んだ側の座標系を掛けた所。/BBox で切り抜かれる
      [[110, 210, 130, 230], 1, [100, 200, 200, 300], 1, false, 12],
      [[0, 0, 5, 5], 1, null, 2, true, null],
    ]);
  });

  it("marks images in hidden optional content, and images that are themselves optional", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [11 0 R] /D << /OFF [11 0 R] >> >> >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /XObject << /Im 12 0 R /Opt 13 0 R >> /Properties << /Off 11 0 R >> >> >>");
    b.stream(4, "", enc("/Im Do /OC /Off BDC /Im Do BI /W 1 /H 1 /BPC 8 /CS /G ID x EI EMC /Opt Do"));
    b.obj(11, "<< /Type /OCG /Name (off) >>");
    b.stream(12, IMAGE[0], enc(IMAGE[1]));
    b.stream(13, `${IMAGE[0]} /OC 11 0 R`, enc(IMAGE[1]));
    b.xrefTable("<< /Size 14 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    const t = new TextExtractor(doc).page(doc.getPages()[0]!.dict);
    expect(t.images.map((i) => [i.kind, i.hidden])).toEqual([["image", false], ["image", true], ["inline", true], ["image", true]]);
  });
});

describe("annotations", () => {
  it("read the normal appearance, placed by /Rect, /BBox and /Matrix", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /AcroForm << /DR << /Font << /F1 10 0 R >> >> >> >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> /Annots [20 0 R 21 0 R 22 0 R 23 0 R << /Rect [0 0 1 1] /AP << /N 33 0 R >> >>] >>");
    b.stream(4, "", enc("BT /F1 10 Tf (p) Tj ET"));
    b.obj(10, HELVETICA);
    // 外観の BBox [0 0 50 10] を Rect の 100×20 に合わせる：2 倍。リソースがなければ AcroForm の /DR
    b.obj(20, "<< /Type /Annot /Subtype /Widget /Rect [100 100 200 120] /AP << /N 30 0 R >> >>");
    b.obj(21, "<< /Type /Annot /Subtype /Widget /F 2 /Rect [0 0 10 10] /AP << /N 30 0 R >> >>"); // 隠す印
    b.obj(22, "<< /Type /Annot /Subtype /Widget /AS /On /Rect [0 0 10 10] /AP << /N << /On 31 0 R /Off 32 0 R >> >> >>");
    // 回す /Matrix：BBox を回した [-20 0 0 10] を Rect [300 300 320 310] に合わせる
    b.obj(23, "<< /Type /Annot /Subtype /FreeText /F 4 /Rect [300 300 320 310] /AP << /N 34 0 R >> >>");
    b.stream(30, "/Type /XObject /Subtype /Form /BBox [0 0 50 10]", enc("BT /F1 10 Tf 2 2 Td (W) Tj ET"));
    b.stream(31, "/BBox [0 0 10 10]", enc("BT /F1 10 Tf (on) Tj ET"));
    b.stream(32, "/BBox [0 0 10 10]", enc("BT /F1 10 Tf (off) Tj ET"));
    b.stream(33, "/BBox [0 0 1 1] /Resources << >>", enc("BT /F1 10 Tf (x) Tj ET"));
    b.stream(34, "/BBox [0 0 10 20] /Matrix [0 1 -1 0 0 0]", enc("BT /F1 10 Tf (r) Tj ET"));
    b.xrefTable("<< /Size 35 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    const t = new TextExtractor(doc).page(doc.getPages()[0]!.dict);
    expect(at(t)).toEqual([["p", 0, 0], ["W", 104, 104], ["o", 0, 0], ["n", 5.56, 0], ["r", 320, 300], ["", 0, 0]]);
    expect(t.chars[1]!.matrix).toEqual([20, 0, 0, 20, 104, 104]);
    expect(t.chars[4]!.matrix.map(round)).toEqual([0, 10, -10, 0, 320, 300]);
    expect(t.chars.map((c) => [c.source.fromAnnotation, c.source.annotation?.num ?? null, c.source.form?.num ?? null])).toEqual([
      [false, null, null], [true, 20, 30], [true, 22, 31], [true, 22, 31], [true, 23, 34], [true, null, 33],
    ]);
    // 直接置かれた注釈の外観で、自分の空のリソースにフォントがない
    expect(t.problems).toEqual(["font F1 is not in the resources"]);
  });
});

describe("TextExtractor", () => {
  it("reads each form once", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /X 5 0 R >> >> >>");
    b.stream(4, "", enc("/X Do /X Do"));
    b.stream(5, "/Type /XObject /Subtype /Form", enc("q Q"));
    b.xrefTable("<< /Size 6 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    const x = new TextExtractor(doc);
    const stream = doc.getObject(5, 0);
    expect(x.formOps(stream as never)).toBe(x.formOps(stream as never));
  });
});
