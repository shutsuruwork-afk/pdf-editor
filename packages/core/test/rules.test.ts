// 罫線（src/text/rules.ts）：描いた図形から、見えている線と面の境目を求める。
import { describe, expect, it } from "vitest";
import { PdfDocument, TextExtractor, pageRules, toneOf, type Rule, type RuleOptions } from "../src";
import { PdfBuilder, enc } from "./helpers/build";

/** 600×800 のページに content を描いたときの罫線（"h 位置 from-to 太さ 種類" の並び。位置・範囲は小数1桁） */
function rules(content: string, options: RuleOptions = {}, resources = "<< >>"): string[] {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources ${resources} >>`);
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R >>");
  b.stream(4, "", enc(content));
  b.xrefTable("<< /Size 5 /Root 1 0 R >>");
  const doc = PdfDocument.load(b.bytes());
  const shapes = new TextExtractor(doc).page(doc.getPages()[0]!.dict).shapes;
  return pageRules(shapes, options).map(show).sort();
}

const n = (x: number) => String(Math.round(x * 10) / 10 + 0);
const show = (r: Rule) => `${r.horizontal ? "h" : "v"} ${n(r.at)} ${n(r.from)}-${n(r.to)} ${n(r.width)} ${r.kind}`;

describe("rules", () => {
  it("reads stroked lines and thin fills as lines", () => {
    expect(rules("2 w 100 700 m 300 700 l S 0.5 w 100 600 m 100 700 l S 100 500 200 1 re f 400 400 1.5 100 re f")).toEqual([
      "h 500.5 100-300 1 line",
      "h 700 100-300 2 line",
      "v 100 600-700 0.5 line",
      "v 400.8 400-500 1.5 line",
    ]);
  });

  it("reads a stroked rectangle as four lines, and a thick fill as the edges where the colour changes", () => {
    expect(rules("1 w 100 100 200 50 re S")).toEqual(["h 100 100-300 1 line", "h 150 100-300 1 line", "v 100 100-150 1 line", "v 300 100-150 1 line"]);
    expect(rules("0.9 g 100 100 200 50 re f")).toEqual(["h 100 100-300 0 edge", "h 150 100-300 0 edge", "v 100 100-150 0 edge", "v 300 100-150 0 edge"]);
  });

  it("does not see white on white, a border between cells of one colour, or what was painted over", () => {
    // 白い紙に白い塗りと白い線
    expect(rules("1 g 100 100 200 50 re f 1 G 100 300 m 300 300 l S")).toEqual([]);
    // 同じ色の2つのマスが隣り合う：間に境目はなく、外側だけ
    expect(rules("0.8 g 100 100 100 50 re f 200 100 100 50 re f")).toEqual(["h 100 100-300 0 edge", "h 150 100-300 0 edge", "v 100 100-150 0 edge", "v 300 100-150 0 edge"]);
    // 色の違うマスが隣り合えば、間も境目
    expect(rules("0.8 g 100 100 100 50 re f 0.6 g 200 100 100 50 re f")).toContain("v 200 100-150 0 edge");
    // 線を引いてから、その上を白く塗りつぶした（左半分だけ）
    expect(rules("100 300 m 300 300 l S 1 g 50 250 150 100 re f")).toEqual(["h 300 200-300 1 line"]);
    // 灰色の面の上の、同じ灰色の線は見えない。黒い線は見える
    expect(rules("0.5 g 0.5 G 50 250 300 100 re f 100 300 m 300 300 l S 0 G 100 320 m 300 320 l S").filter((r) => r.endsWith("line"))).toEqual(["h 320 100-300 1 line"]);
  });

  it("sees a line only where it differs from what is beside it", () => {
    // 白い線は、灰色の面を通る所だけ見える
    expect(rules("0.5 g 200 250 100 100 re f 1 G 100 300 m 400 300 l S").filter((r) => r.endsWith("line"))).toEqual(["h 300 200-300 1 line"]);
  });

  it("reads a frame filled as a ring, and a rounded rectangle", () => {
    // 外の矩形と、逆向きの内の矩形（巻き数の規則で、間の帯だけが塗られる）
    expect(rules("100 100 m 300 100 l 300 200 l 100 200 l h 101 101 m 101 199 l 299 199 l 299 101 l h f")).toEqual([
      "h 100.5 100-300 1 line",
      "h 199.5 100-300 1 line",
      "v 100.5 101-199 1 line",
      "v 299.5 101-199 1 line",
    ]);
    // 偶奇の規則なら、向きによらない
    expect(rules("100 100 200 100 re 101 101 198 98 re f*")).toHaveLength(4);
    // 同じ向きの2つの矩形を巻き数の規則で塗れば、全体が面
    expect(rules("0.5 g 100 100 200 100 re 110 110 180 80 re f")).toEqual(["h 100 100-300 0 edge", "h 200 100-300 0 edge", "v 100 100-200 0 edge", "v 300 100-200 0 edge"]);
    // 角を丸めた矩形：囲む矩形の面
    const round = "110 100 m 290 100 l 300 100 300 110 v 300 190 l 300 200 290 200 v 110 200 l 100 200 100 190 v 100 110 l 100 100 110 100 v";
    expect(rules(`0.9 g ${round} f`)).toEqual(["h 100 100-300 0 edge", "h 200 100-300 0 edge", "v 100 100-200 0 edge", "v 300 100-200 0 edge"]);
    // 線だけなら、まっすぐな辺が線
    expect(rules(`${round} S`)).toEqual(["h 100 110-290 1 line", "h 200 110-290 1 line", "v 100 110-190 1 line", "v 300 110-190 1 line"]);
  });

  it("joins the pieces of one line: dots, dashes drawn one by one, and borders drawn cell by cell", () => {
    const dots = Array.from({ length: 50 }, (_, k) => `${100 + 3 * k} 300 1 1 re f`).join(" ");
    expect(rules(dots)).toEqual(["h 300.5 100-248 1 line"]);
    // 縦に並ぶ点は、縦の線
    expect(rules(Array.from({ length: 20 }, (_, k) => `100 ${300 + 3 * k} 1 1 re f`).join(" "))).toEqual(["v 100.5 300-358 1 line"]);
    // 点が1つだけ・短い印は、罫線ではない
    expect(rules("100 300 1 1 re f 200 300 m 203 300 l S")).toEqual([]);
    // マスごとの線（間は離れていない）
    expect(rules("100 300 m 200 300 l S 200 300 m 300 300 l S 300.5 300 m 400 300 l S")).toEqual(["h 300 100-400 1 line"]);
    // 離れた2本は、別の線
    expect(rules("100 300 m 200 300 l S 210 300 m 300 300 l S")).toEqual(["h 300 100-200 1 line", "h 300 210-300 1 line"]);
    // 破線の指定（d）は、1本の線
    expect(rules("[3 3] 0 d 100 300 m 200 300 l S")).toEqual(["h 300 100-200 1 line"]);
  });

  it("leaves the edge of an area to the line drawn on it", () => {
    // 塗って線も引いた枠：面の境目は、線と重なる所では返さない
    expect(rules("0.9 g 100 100 200 50 re B")).toEqual(["h 100 100-300 1 line", "h 150 100-300 1 line", "v 100 100-150 1 line", "v 300 100-150 1 line"]);
  });

  it("clips to the clip path and the page, and ignores hidden and transparent shapes", () => {
    expect(rules("q 150 0 100 800 re W n 100 300 m 400 300 l S Q")).toEqual(["h 300 150-250 1 line"]);
    expect(rules("-50 300 m 700 300 l S", { bounds: [0, 0, 600, 800] })).toEqual(["h 300 0-600 1 line"]);
    // ページ全体の地の色の端は、罫線ではない
    expect(rules("0.9 g 0 0 600 800 re f", { bounds: [0, 0, 600, 800] })).toEqual([]);
    expect(rules("/G gs 100 300 m 400 300 l S 100 100 200 50 re f", {}, "<< /ExtGState << /G << /CA 0 /ca 0 >> >> >>")).toEqual([]);
  });

  it("does not take what is painted through a clip made of glyphs for a rule", () => {
    // 字を切り抜きにして、色の帯を塗る（字の模様）。帯は字の中にしか見えない
    const stripes = Array.from({ length: 10 }, (_, k) => `${100 + 6 * k} 690 3 30 re f`).join(" ");
    const font = "<< /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>";
    expect(rules(`q BT /F1 22 Tf 4 Tr 100 700 Td (Striped) Tj ET ${stripes} Q`, {}, font)).toEqual([]);
    expect(rules(`q BT /F1 22 Tf 0 Tr 100 700 Td (Plain) Tj ET ${stripes} Q`, {}, font)).toHaveLength(10);
  });

  it("ignores slanted lines and curves, which are pictures", () => {
    expect(rules("100 100 m 300 200 l S 100 100 m 200 100 300 200 300 300 c S 0.5 g 100 100 m 300 100 l 200 300 l f")).toEqual([]);
  });

  it("reads along the axis it is given", () => {
    // 30° 回した表の線：軸を合わせれば、横の線
    const [c, s] = [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)];
    const turned = `${c} ${s} ${-s} ${c} 300 300 cm 0 0 m 200 0 l S 0 0 m 0 50 l S`;
    expect(rules(turned)).toEqual([]);
    const at = (x: number, y: number) => [x * c + y * s, -x * s + y * c];
    const [u, v] = at(300, 300);
    expect(rules(turned, { axis: [c, s] })).toEqual([`h ${n(v!)} ${n(u!)}-${n(u! + 200)} 1 line`, `v ${n(u!)} ${n(v!)}-${n(v! + 50)} 1 line`].sort());
    // 縦書き（行の向きが下）：軸 [0, -1] では、ページの縦の線が横の罫線
    expect(rules("100 300 m 100 500 l S", { axis: [0, -1] })).toEqual(["h 100 -500--300 1 line"]);
  });

  it("estimates how light a colour is", () => {
    const tone = (space: string, values: number[]) => toneOf({ space, resource: null, values }).map((x) => Math.round(x * 100) / 100);
    expect(tone("DeviceGray", [0.5])).toEqual([0.5, 0.5, 0.5]);
    expect(tone("DeviceRGB", [1, 0, 0.5])).toEqual([1, 0, 0.5]);
    expect(tone("DeviceCMYK", [0, 0, 0, 1])).toEqual([0, 0, 0]);
    expect(tone("DeviceCMYK", [1, 0, 0, 0])).toEqual([0, 1, 1]);
    expect(tone("ICCBased", [0.2])).toEqual([0.2, 0.2, 0.2]);
    expect(tone("ICCBased", [0, 0, 0, 0])).toEqual([1, 1, 1]);
    expect(tone("Separation", [1])).toEqual([0, 0, 0]);
    expect(tone("Separation", [0])).toEqual([1, 1, 1]);
    expect(tone("Lab", [100, 0, 0])).toEqual([1, 1, 1]);
    expect(tone("Pattern", [])).toEqual([0.5, 0.5, 0.5]);
  });
});
