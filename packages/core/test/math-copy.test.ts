import { describe, expect, it } from "vitest";
import { copyMath, DocumentEditor, PdfDocument, type Box } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { rect } from "./helpers/cff";
import { type1Font } from "./helpers/type1";

const draw = (s: string, x: number, y: number, em = 10, attrs = "") =>
  "BT /F1 " + em + " Tf " + attrs + " " + x + " " + y + " Td (" + s + ") Tj ET";
const line = (x: number, y: number, width: number) => x + " " + y + " " + width + " 0.4 re f";

function setup(stream: string, font = "Helvetica") {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>")
    .stream(4, "", enc(stream))
    .obj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /" + font + " /Encoding /WinAnsiEncoding >>");
  b.xrefTable("<< /Root 1 0 R /Size 6 >>");
  return new DocumentEditor(PdfDocument.load(b.bytes()));
}

const box: Box = [10, 10, 290, 190];
function read(parts: string[], rect = box) {
  const editor = setup(parts.join("\n"));
  const before = editor.doc.rewrite({ randomBytes: (n: number) => new Uint8Array(n) });
  const value = copyMath(editor, 0, { kind: "box", box: rect });
  expect(editor.doc.rewrite({ randomBytes: (n: number) => new Uint8Array(n) })).toEqual(before);
  expect(editor.canUndo).toBe(false);
  return value;
}

const fraction = [draw("x", 30, 75), draw("2", 35, 79, 7), draw("2", 32, 61), line(30, 71, 9)];

describe("数式は紙面で選んだ字だけから読み取る", () => {
  it("命令順でなく、罫線と添字の位置から読む。脇の本文は拾わない", () => {
    expect(read([draw("Outside", 40, 75), ...fraction.slice().reverse()], [27, 57, 39.5, 89])).toMatchObject({ status: "ready", latex: "\\frac{x^2}{2}" });
  });
  it("原点・倍率と命令の順を変えても、同じ数式になる", () => {
    for (const scale of [0.625, 1, 1.55]) {
      const seen = new Set<string>();
      const visit = (rest: string[], seq: string[]) => {
        if (rest.length) {
          for (const [i, s] of rest.entries()) visit(rest.filter((_, j) => i !== j), [...seq, s]);
          return;
        }
        const value = read(["q " + scale + " 0 0 " + scale + " 15 10 cm", ...seq, "Q"]);
        if (value.status === "unavailable") throw new Error(value.reason);
        seen.add(value.latex);
      };
      visit(fraction, []);
      expect([...seen]).toEqual(["\\frac{x^2}{2}"]);
    }
  });
  it("複雑すぎる選択を、先頭の字だけの式として返さない", () => {
    expect(read([draw("x".repeat(540), 16, 58, 0.5)])).toEqual({ status: "unavailable", reason: "complex" });
  });
  it("同じ Type 1 の字でも置いた場所を分け、別の書体の同じ文字コードで輪郭を取り違えない", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
      .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
      .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 8 0 R >> >> >>")
      .stream(4, "", enc(draw("x+x", 30, 60) + "\nBT /F2 10 Tf 70 60 Td (x) Tj ET"));
    for (const [i, name, start] of [[5, "LeftGlyph", 0], [8, "RightGlyph", 1800]] as const) {
      const binary = type1Font({ name, glyphs: [
        { name: "x", width: 500, path: rect(start, 0, start + 450, 450) },
        { name: "plus", width: 500, path: rect(150, 180, 350, 310) },
      ] });
      b.obj(i, "<< /Type /Font /Subtype /Type1 /BaseFont /" + name + " /FontDescriptor " + (i + 1) + " 0 R /Encoding /WinAnsiEncoding /FirstChar 43 /Widths [500] >>")
        .obj(i + 1, "<< /Type /FontDescriptor /FontFile " + (i + 2) + " 0 R /MissingWidth 500 >>").stream(i + 2, "", binary);
    }
    b.xrefTable("<< /Root 1 0 R /Size 11 >>");
    const editor = new DocumentEditor(PdfDocument.load(b.bytes()));
    expect(editor.page(0).text.chars.filter((c) => c.font.type1)).toHaveLength(4);
    const section = (box: Box) => copyMath(editor, 0, { kind: "box", box });
    expect(section([26, 56, 82, 69])).toMatchObject({ latex: "x+x" });
    expect(section([86, 56, 96, 69])).toMatchObject({ latex: "x" });
    expect(section([39, 56, 49, 69])).toMatchObject({ latex: "x" });
    expect(editor.canUndo).toBe(false);
  });
  it("分数線の中の、4pt に届かない分数線も読む", () => {
    const parts = [line(30, 70, 14), draw("1", 34, 74), draw("1+", 30, 60), line(41, 63, 3.8), draw("1", 41, 65, 6), draw("x", 41, 57, 6)];
    expect(read(parts)).toMatchObject({ latex: "\\frac{1}{1+\\frac{1}{x}}" });
  });
  it("別々の位置の下付き・上付きと、負の指数を混ぜない", () => {
    expect(read([draw("x", 30, 62), draw("i", 35, 59, 7), draw("-12", 35, 66, 7), draw("=1", 50, 62)]))
      .toMatchObject({ latex: "x_i^{-12}=1" });
  });
  it("添字の中の指数が本文の高さに戻っても、親の外に出さない", () => {
    const base = [draw("a", 30, 60), draw("x", 35.6, 58, 7)];
    expect(read([...base, draw("m-1", 39.1, 60.1, 5)])).toMatchObject({ latex: "a_{x^{m-1}}" });
    expect(read([...base, draw("i", 39.1, 55.8, 5), draw("2", 39.1, 60.2, 5)])).toMatchObject({ latex: "a_{x_i^2}" });
    expect(read([...base, draw("2", 35.6, 64, 7)])).toMatchObject({ latex: "a_x^2" });
  });
  it("分数線に近い添字だけでなく、同じ親の反対側もその項に含める", () => {
    const top = [draw("x", 30, 75), draw("i", 35, 72.3, 7), draw("2", 35, 78.6, 7)];
    const bottom = [draw("y", 30, 60), draw("k", 35, 57.2, 7), draw("3", 35, 63.4, 7)];
    expect(read([...top, line(30, 70, 9), ...bottom])).toMatchObject({ latex: "\\frac{x_i^2}{y_k^3}" });
  });
  it("関係記号が並ぶ複数行を保ち、境界を確認してもらう", () => {
    expect(read([draw("x+y=2", 30, 90), draw("x-y=1", 30, 73)])).toMatchObject({
      status: "review", latex: "\\begin{aligned}x+y&=2 \\\\ x-y&=1\\end{aligned}", cautions: ["columns"],
    });
  });
  it("一部を通常選択したとき、読みやすさを理由に前後を勝手に足さない。右からでも同じ", () => {
    const editor = setup(draw("3=x+1=5", 30, 60));
    const p = editor.page(0);
    const a = { line: 0, index: 2 }, b = { line: 0, index: 5 };
    const original = p.textBetween(a, b);
    expect(original).toBe("x+1");
    for (const [anchor, focus] of [[a, b], [b, a]] as const) {
      expect(copyMath(editor, 0, { kind: "text", anchor, focus })).toMatchObject({ latex: "x+1" });
    }
    expect(p.textBetween(a, b)).toBe(original);
    expect(editor.canUndo).toBe(false);
  });
  it("分子だけを囲めば、分母を取りに行かない", () => {
    expect(read(fraction, [29, 72, 40, 88])).toMatchObject({ latex: "x^2" });
  });
  it("分数線と分母だけが枠にあるとき、上線付きの式にすり替えない", () => {
    expect(read(fraction, [29, 58, 40, 72])).toEqual({ status: "unavailable", reason: "incomplete" });
  });
  it("端の文字が切れたときに完全な数式として扱わない", () => {
    const answer = read([draw("x+1", 30, 60)], [29, 55, 43, 70]);
    expect(answer).toMatchObject({ status: "review", cautions: ["edge"] });
    if (answer.status !== "review") throw new Error();
    expect(answer.spots).toHaveLength(1);
    expect(answer.spots[0]!.concern).toBe("edge");
    expect(answer.spots[0]!.box[2]).toBe(43);
  });
  it("機密の字は透明・切り抜き・黒塗りのいずれでも漏らさない", () => {
    const invisible = read([draw("x=1", 30, 60), draw("K", 40, 60, 9, "3 Tr")]);
    expect(invisible).toMatchObject({ status: "review", latex: "x=1", cautions: ["hidden"] });
    expect(read(["q 0 0 10 10 re W n", draw("K", 40, 60), "Q", draw("x=1", 30, 60)])).toMatchObject({ latex: "x=1" });
    expect(read([draw("x=1", 30, 60), "0 g 40 57 30 18 re f"])).toEqual({ status: "unavailable", reason: "overlap" });
  });
  it("記号が独立の図形なら、左右の字を連結して別の式にしない", () => {
    expect(read([draw("x", 30, 60), "1 w 37 63 m 43 63 l 40 60 m 40 66 l S", draw("1=2", 46, 60)]))
      .toEqual({ status: "unavailable", reason: "unreadable" });
    expect(read([draw("x+1", 30, 60), "1 w 70 60 m 78 67 l S"])).toMatchObject({
      status: "review", latex: "x+1", cautions: ["graphics"],
    });
  });
  it("斜体の文章を変数の積にしない", () => {
    const editor = setup(draw("Sample title", 30, 60), "Times-Italic");
    expect(copyMath(editor, 0, { kind: "box", box })).toEqual({ status: "unavailable", reason: "prose" });
  });
  it("標準書体で描かれた f(x) は候補を出すが、関数と断定しない", () => {
    expect(read([draw("f(x)", 30, 60)])).toMatchObject({ status: "review", latex: "f(x)", cautions: ["notation"] });
  });
  it("別の式を見せる読み上げ用の文字列・ソースは使わない", () => {
    const value = read(["/Formula << /ActualText (SECRET) /Alt (BAD) >> BDC", draw("x+1", 30, 50), "EMC"]);
    expect(value).toMatchObject({ latex: "x+1" });
  });
  it.each([
    ["普通の文", draw("Read only", 30, 60)],
    ["ページ番号", draw("Page 7", 30, 60)],
    ["表の中の字", [draw("A", 30, 60), draw("B", 50, 60), draw("C", 30, 40), draw("D", 50, 40)].join("\n")],
    ["項の幅を超えて伸びる表の罫線", draw("x", 60, 66) + "\n" + draw("y", 60, 51) + "\n" + line(30, 62, 70)],
    ["黒背景に黒文字", "0 g 25 54 25 18 re f\n" + draw("x=9", 30, 60)],
    ["太い線での塗りつぶし", draw("x=9", 30, 60) + "\n16 w 25 64 m 58 64 l S"],
    ["白い文字", draw("x=9", 30, 60, 10, "1 g")],
    ["重なった記号", draw("A", 30, 60) + "\n" + draw("B", 30, 60)],
    ["TeX 命令のような本文", draw("\\\\input{a}", 30, 60)],
    ["空の枠", draw("x", 292, 170)],
    ["罫線の上の字", draw("x+1", 30, 60) + "\n" + line(30, 58, 16)],
  ])("%s は勝手に数式にしない", (_, content) => {
    expect(read([content]).status).toBe("unavailable");
  });
  it("壊れた範囲を別のページや全文のコピーに置き換えない", () => {
    const editor = setup(draw("x=1", 20, 20));
    for (const box of [[23, 14, 12, 34], [0, 0, Infinity, 200], [0, 0, 0, 0]] as const) {
      expect(copyMath(editor, 0, { kind: "box", box })).toMatchObject({ status: "unavailable" });
    }
    expect(copyMath(editor, 3, { kind: "box", box })).toMatchObject({ status: "unavailable" });
    expect(copyMath(editor, 0, { kind: "text", anchor: { line: 0, index: 0 }, focus: { line: 1, index: 2 } })).toMatchObject({ status: "unavailable" });
  });
});
