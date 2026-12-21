// 書き戻し（src/edit/patch.ts）の広げた部分：字を、別の行・別の書体の命令の場所に、元と同じ状態で描く。
// 状態（書体・大きさ・横の倍率・立ち上がり・描画モード・色・行の行列）は、その場で設定して、範囲の終わりまでに戻す。
// 行の中の書き換え（字を描く命令が1つのまま）は edit.test.ts。
import { describe, expect, it } from "vitest";
import {
  PdfDict, PdfDocument, PdfRef, PdfStream, TextExtractor, contentStream, hostProblem, originalGlyphs, pageContent, parseContent, patchContent, verifyWritten,
  type PageText, type PlacedGlyph, type TextRun,
} from "../src";
import { build, type Objects } from "./helpers/edit";

interface Page {
  readonly doc: PdfDocument;
  readonly extractor: TextExtractor;
  readonly text: PageText;
  readonly data: Uint8Array;
}

function read(content: string, objects: Objects = {}, resources?: string): Page {
  const doc = PdfDocument.load(build(content, objects, resources));
  const extractor = new TextExtractor(doc);
  const page = doc.getPages()[0]!;
  return { doc, extractor, text: extractor.page(page.dict), data: pageContent(doc, page.dict).data };
}

/** ページの内容を content に替えて、同じ文書・同じ書体のまま読み直す */
function reread(p: Page, content: Uint8Array | string): PageText {
  const data = typeof content === "string" ? Uint8Array.from(content, (c) => c.charCodeAt(0)) : content;
  p.doc.setObject(new PdfRef(4, 0), new PdfStream(new PdfDict(), data, 0));
  return p.extractor.page(p.doc.getPages()[0]!.dict);
}

/** 字 text を描いた実行 */
const runOf = (p: Page, text: string): TextRun => p.text.chars.find((c) => c.text === text)!.run;
/** 実行の元の字（そのままの位置） */
const own = (p: Page, run: TextRun): PlacedGlyph[] => originalGlyphs(run, p.text.chars);
/** 字 text を、実行 host の場所の、ペンの位置 pen に置く（元の実行の状態で） */
function moved(p: Page, text: string, host: TextRun, pen: readonly [number, number]): PlacedGlyph {
  const c = p.text.chars.find((x) => x.text === text)!;
  const g = originalGlyphs(c.run, p.text.chars)[p.text.chars.indexOf(c) - c.run.first]!;
  return { ...g, pen, edited: true, ...(c.run === host ? {} : { style: c.run }) };
}

/** 書き戻して読み直す。決めたとおりでなければ失敗 */
function write(p: Page, patches: Map<TextRun, PlacedGlyph[]>): { content: string; after: PageText } {
  const patched = patchContent(p.data, parseContent(p.data), p.text.runs.filter((r) => r.execution === 0), p.text.chars, patches);
  const content = Buffer.from(patched).toString("latin1");
  const after = reread(p, patched);
  expect(verifyWritten(p.text, after, patches, new Map())).toBeNull();
  return { content, after };
}

const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
const at = (t: PageText) => t.chars.map((c) => [c.text, round(c.matrix[4]), round(c.matrix[5])]);
const state = (t: PageText) => t.chars.map((c) => [c.text, c.font.name, c.fontSize, c.fill.values.join(" ")]);

describe("moving glyphs between text-showing operators", () => {
  it("moves a glyph to the operator of another line that has the same state, with no other operator", () => {
    const p = read("BT /F1 10 Tf 100 700 Td (ab) Tj 0 -12 Td (cd) Tj ET");
    const [first, second] = p.text.runs as [TextRun, TextRun];
    // b を、次の行の頭へ。c・d は b の幅（5.56）だけ後ろへ
    const patches = new Map([
      [first, own(p, first).slice(0, 1)],
      [second, [moved(p, "b", second, [0, 0]), ...own(p, second).map((g) => ({ ...g, pen: [g.pen[0] + 5.56, 0] as const, edited: true }))]],
    ]);
    const { content, after } = write(p, patches);
    expect(content).toBe("BT /F1 10 Tf 100 700 Td (a) Tj 0 -12 Td (bcd) Tj ET");
    expect(at(after)).toEqual([["a", 100, 700], ["b", 100, 688], ["c", 105.56, 688], ["d", 110.56, 688]]);
  });

  it("sets the font and the color of a glyph from another operator, and restores them", () => {
    const p = read("BT /F1 10 Tf 100 700 Td (ab) Tj /F2 8 Tf 1 0 0 rg 0 -12 Td (cd) Tj (e) Tj ET 0 0 5 5 re f");
    const second = runOf(p, "c");
    const patches = new Map([
      [runOf(p, "a"), own(p, runOf(p, "a")).slice(0, 1)],
      [second, [moved(p, "b", second, [0, 0]), ...own(p, second).map((g) => ({ ...g, pen: [g.pen[0] + 5.56, 0] as const, edited: true }))]],
    ]);
    const { content, after } = write(p, patches);
    // b は Helvetica 10・黒のまま。c・d と、後ろの命令の e（元の位置のまま）と、その後の図形は、元の Courier 8・赤
    expect(content).toBe("BT /F1 10 Tf 100 700 Td (a) Tj /F2 8 Tf 1 0 0 rg 0 -12 Td /F1 10 Tf 0 g (b) Tj /F2 8 Tf 1 0 0 rg (cd) Tj [695(e)] TJ ET 0 0 5 5 re f");
    expect(state(after)).toEqual([
      ["a", "Helvetica", 10, "0"],
      ["b", "Helvetica", 10, "0"],
      ["c", "Courier", 8, "1 0 0"],
      ["d", "Courier", 8, "1 0 0"],
      ["e", "Courier", 8, "1 0 0"],
    ]);
    expect(at(after)).toEqual([["a", 100, 700], ["b", 100, 688], ["c", 105.56, 688], ["d", 110.36, 688], ["e", 109.6, 688]]);
    expect(after.shapes[0]!.fill!.color.values).toEqual([1, 0, 0]);
  });

  it("sets and restores the horizontal scaling, the rise, the rendering mode and colors of named color spaces", () => {
    const resources = "<< /Font << /F1 10 0 R >> /ColorSpace << /Cs1 [/Separation /Gold /DeviceCMYK 12 0 R] >> /Pattern << /P1 13 0 R >> >>";
    const objects: Objects = { 12: "<< /FunctionType 2 /Domain [0 1] /C0 [0 0 0 0] /C1 [0 0.2 1 0] /N 1 >>", 13: "<< /PatternType 2 /Shading << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 1 1] /Function 12 0 R >> >>" };
    const p = read("BT /F1 10 Tf 100 700 Td 80 Tz 3 Ts 1 Tr /Cs1 cs 0.5 scn /Pattern CS /P1 SCN (a) Tj 100 Tz 0 Ts 0 Tr 0 g 0 G 0 -12 Td (b) Tj ET", objects, resources);
    const host = runOf(p, "b");
    const { content, after } = write(p, new Map([[runOf(p, "a"), []], [host, [...own(p, host), moved(p, "a", host, [20, 0])]]]));
    expect(content).toBe(
      "BT /F1 10 Tf 100 700 Td 80 Tz 3 Ts 1 Tr /Cs1 cs 0.5 scn /Pattern CS /P1 SCN 100 Tz 0 Ts 0 Tr 0 g 0 G 0 -12 Td (b) Tj 3 Ts 80 Tz 1 Tr /Cs1 cs 0.5 scn /Pattern CS /P1 SCN [-1805(a)] TJ 100 Tz 0 Tr 0 g 0 G 0 Ts ET",
    );
    const a = after.chars.find((c) => c.text === "a")!;
    expect([a.run.scaling, a.run.rise, a.renderMode, a.fill, a.stroke]).toEqual([80, 3, 1, { space: "Separation", resource: "Cs1", values: [0.5] }, { space: "Pattern", resource: null, values: [], pattern: "P1" }]);
    // 原点は (120, 688)。字の行列の位置は、立ち上がりの分だけ上
    expect([round(a.matrix[4]), round(a.matrix[5]), round(a.matrix[0])]).toEqual([120, 691, 8]);
  });

  it("draws a glyph on another baseline by setting the line matrix, and puts it back", () => {
    const p = read("BT /F1 10 Tf 1 0 0 1 100 700 Tm (ab) Tj (cd) Tj 0 -30 Td (e) Tj ET");
    const first = runOf(p, "a");
    // b を、1行下（12 下）の行の頭へ：足した行
    const { content, after } = write(p, new Map([[first, [own(p, first)[0]!, moved(p, "b", first, [0, -12])]]]));
    // 行の行列を戻すと、ペンは行の始まり：同じ区間の後ろの命令（cd）は、数で元の位置へ。次の Td は元の行から数える
    expect(content).toBe("BT /F1 10 Tf 1 0 0 1 100 700 Tm (a) Tj 1 0 0 1 100 688 Tm (b) Tj 1 0 0 1 100 700 Tm [-1112(cd)] TJ 0 -30 Td (e) Tj ET");
    expect(at(after)).toEqual([["a", 100, 700], ["b", 100, 688], ["c", 111.12, 700], ["d", 116.12, 700], ["e", 100, 670]]);
    // 変えなかった字は、元の位置のまま
    for (const text of ["c", "d", "e"]) {
      const before = p.text.chars.find((c) => c.text === text)!;
      expect(after.chars.find((c) => c.text === text)!.matrix).toEqual(before.matrix);
    }
  });

  it("keeps several glyphs of a new line in one operator, positioned by numbers", () => {
    const p = read("BT /F1 10 Tf 1 0 0 1 100 700 Tm (abc) Tj ET");
    const run = p.text.runs[0]!;
    const { content, after } = write(p, new Map([[run, [own(p, run)[0]!, moved(p, "b", run, [0, -12]), moved(p, "c", run, [8, -12])]]]));
    expect(content).toBe("BT /F1 10 Tf 1 0 0 1 100 700 Tm (a) Tj 1 0 0 1 100 688 Tm [(b)-244(c)] TJ ET");
    expect(at(after)).toEqual([["a", 100, 700], ["b", 100, 688], ["c", 108, 688]]);
  });

  it("leaves the line matrix alone where it comes from relative moves: another baseline is reached by the text rise", () => {
    // 行の位置を Td で積み重ねた文書。行の行列を数に書いて戻すと、表示するソフトが自分で積み重ねた値と最後の桁が
    // 違いうる（後ろの行が、すべてその分ずれる）。立ち上がりは、元の数を書けば戻る
    const p = read("BT /F1 10 Tf 100 700 Td (ab) Tj (cd) Tj 0 -30 Td (e) Tj ET");
    const first = runOf(p, "a");
    const { content, after } = write(p, new Map([[first, [own(p, first)[0]!, moved(p, "b", first, [0, -12])]]]));
    expect(content).toBe("BT /F1 10 Tf 100 700 Td (a) Tj -12 Ts [556(b)] TJ 0 Ts [-556(cd)] TJ 0 -30 Td (e) Tj ET");
    expect(at(after)).toEqual([["a", 100, 700], ["b", 100, 688], ["c", 111.12, 700], ["d", 116.12, 700], ["e", 100, 670]]);
    for (const text of ["c", "d", "e"]) {
      const before = p.text.chars.find((c) => c.text === text)!;
      expect(after.chars.find((c) => c.text === text)!.matrix).toEqual(before.matrix);
    }
    // 動かした字は、立ち上がりのある実行の字になる：ペンは元の行の上のまま
    const b = after.chars.find((c) => c.text === "b")!;
    expect([b.run.rise, b.pen]).toEqual([-12, [0, 0]]);
    // 字の高さがベースラインからずれる書き方（縦書きの書体）では、行の行列を置いて戻す（下の縦書きのテスト）
  });

  it("leaves no text rise that has no effect: moved again, moved back, and removed", () => {
    const p = read("BT /F1 10 Tf 100 700 Td (ab) Tj 0 -30 Td (e) Tj ET");
    const first = runOf(p, "a");
    const down = write(p, new Map([[first, [own(p, first)[0]!, moved(p, "b", first, [0, -12])]]]));
    expect(down.content).toBe("BT /F1 10 Tf 100 700 Td (a) Tj -12 Ts [556(b)] TJ 0 Ts 0 -30 Td (e) Tj ET");
    const again = (t: PageText, content: string): Page => ({ ...p, text: t, data: Uint8Array.from(content, (c) => c.charCodeAt(0)) });
    const lifted = (t: PageText) => t.chars.find((c) => c.text === "b")!.run;
    const shifted = (t: PageText, dy: number) => originalGlyphs(lifted(t), t.chars).map((g) => ({ ...g, pen: [g.pen[0], g.pen[1] + dy] as const, edited: true }));
    // もう1行下へ：立ち上がりの数が替わるだけ
    const further = write(again(down.after, down.content), new Map([[lifted(down.after), shifted(down.after, -12)]]));
    expect(further.content).toBe("BT /F1 10 Tf 100 700 Td (a) Tj -24 Ts [556(b)] TJ 0 Ts 0 -30 Td (e) Tj ET");
    expect(at(further.after)).toEqual([["a", 100, 700], ["b", 100, 676], ["e", 100, 670]]);
    // 元の行へ：立ち上がりを設定する命令は残らない
    const back = write(again(down.after, down.content), new Map([[lifted(down.after), shifted(down.after, 12)]]));
    expect(back.content).toBe("BT /F1 10 Tf 100 700 Td (a) Tj [556(b)] TJ 0 -30 Td (e) Tj ET");
    expect(at(back.after)).toEqual([["a", 100, 700], ["b", 100, 700], ["e", 100, 670]]);
    // 消す：命令ごと消える
    const gone = write(again(down.after, down.content), new Map([[lifted(down.after), []]]));
    expect(gone.content).toBe("BT /F1 10 Tf 100 700 Td (a) Tj 0 -30 Td (e) Tj ET");
    // 文書が元から持つ立ち上がり（上つきの字）は、その値から数える
    const q = read("BT /F1 10 Tf 100 700 Td (ab) Tj 4 Ts (c) Tj 0 Ts (d) Tj ET");
    const sup = runOf(q, "c");
    const moved2 = write(q, new Map([[sup, own(q, sup).map((g) => ({ ...g, pen: [g.pen[0], g.pen[1] - 12] as const, edited: true }))]]));
    expect(moved2.content).toBe("BT /F1 10 Tf 100 700 Td (ab) Tj -8 Ts (c) Tj 0 Ts (d) Tj ET");
  });

  it("sets the text rise again when the operator that is emptied before it took its own rise away", () => {
    // a を消すと、効かなくなった 12 Ts も一緒に消える。b の頭の Ts は、立ち上がりがまだ 12 だと見て省いてはいけない
    const p = read("BT /F1 10 Tf 100 700 Td 12 Ts (a) Tj 0 Ts (b) Tj ET");
    const [a, b] = [runOf(p, "a"), runOf(p, "b")];
    const { after } = write(p, new Map([[a, []], [b, own(p, b).map((g) => ({ ...g, pen: [g.pen[0], g.pen[1] + 12] as const, edited: true }))]]));
    expect(at(after)).toEqual([["b", 105.56, 712]]);
  });

  it("leaves no line matrix that has no effect: one overwritten at once, one restored before the next", () => {
    // 行ごとに Tm で置いた文書：行を下へ動かすと、直前の Tm が替わるだけ（戻す Tm は、次の Tm・ET の前には書かない）
    const p = read("BT /F1 10 Tf 1 0 0 1 100 700 Tm (ab) Tj 1 0 0 1 100 688 Tm (cd) Tj ET");
    const [first, second] = p.text.runs as [TextRun, TextRun];
    const down = (run: TextRun) => own(p, run).map((g) => ({ ...g, pen: [g.pen[0], g.pen[1] - 12] as const, edited: true }));
    const { content, after } = write(p, new Map([[first, down(first)], [second, down(second)]]));
    expect(content).toBe("BT /F1 10 Tf 1 0 0 1 100 688 Tm (ab) Tj 1 0 0 1 100 676 Tm (cd) Tj ET");
    expect(at(after)).toEqual([["a", 100, 688], ["b", 105.56, 688], ["c", 100, 676], ["d", 105, 676]]);
    // 動かした行を、もう一度動かしても、命令は増えない
    const again = { ...p, text: after, data: Uint8Array.from(content, (c) => c.charCodeAt(0)) };
    const up = (run: TextRun) => originalGlyphs(run, after.chars).map((g) => ({ ...g, pen: [g.pen[0], g.pen[1] + 12] as const, edited: true }));
    const back = write(again, new Map(after.runs.map((r) => [r, up(r)])));
    expect(back.content).toBe("BT /F1 10 Tf 1 0 0 1 100 700 Tm (ab) Tj 1 0 0 1 100 688 Tm (cd) Tj ET");
    // 絶対の位置（Tm）で置いた行の後ろに、相対の位置決め（Td）が続く：行の行列を戻す（元の Tm と同じ数。同じ値になる）
    const q = read("BT /F1 10 Tf 1 0 0 1 100 700 Tm (ab) Tj 0 -12 Td (cd) Tj ET");
    const run = q.text.runs[0]!;
    const moved = write(q, new Map([[run, originalGlyphs(run, q.text.chars).map((g) => ({ ...g, pen: [g.pen[0], g.pen[1] + 5] as const, edited: true }))]]));
    expect(moved.content).toBe("BT /F1 10 Tf 1 0 0 1 100 705 Tm (ab) Tj 1 0 0 1 100 700 Tm 0 -12 Td (cd) Tj ET");
    // 相対の位置決め（Td）で置いた行は、行の行列に触らない（立ち上がりで動かす）
    const r = read("BT /F1 10 Tf 100 700 Td (ab) Tj 0 -12 Td (cd) Tj ET");
    const head = r.text.runs[0]!;
    const lifted = write(r, new Map([[head, originalGlyphs(head, r.text.chars).map((g) => ({ ...g, pen: [g.pen[0], g.pen[1] + 5] as const, edited: true }))]]));
    expect(lifted.content).toBe("BT /F1 10 Tf 100 700 Td 5 Ts (ab) Tj 0 Ts 0 -12 Td (cd) Tj ET");
  });

  it("draws a glyph of a line with another text matrix in its own size", () => {
    // 1行目は行の行列で 10 倍、2行目は書体の大きさで 10：見た目は同じ大きさ
    const p = read("BT 10 0 0 10 100 700 Tm /F1 1 Tf (ab) Tj 1 0 0 1 100 688 Tm /F1 10 Tf (cd) Tj ET");
    const host = runOf(p, "c");
    const { content, after } = write(p, new Map([[runOf(p, "a"), own(p, runOf(p, "a")).slice(0, 1)], [host, [...own(p, host), moved(p, "b", host, [10.56, 0])]]]));
    expect(content).toBe("BT 10 0 0 10 100 700 Tm /F1 1 Tf (a) Tj 1 0 0 1 100 688 Tm /F1 10 Tf (cd) Tj 10 0 0 10 110.56 688 Tm /F1 1 Tf (b) Tj /F1 10 Tf ET");
    const b = after.chars.find((c) => c.text === "b")!;
    expect(b.matrix.map(round)).toEqual([10, 0, 0, 10, 110.56, 688]);
  });

  it("draws a glyph from under another transformation at the same place and size", () => {
    // 行ごとに q … cm … Q で囲む文書：2行目の座標系は 2 倍
    const p = read("q 1 0 0 1 100 700 cm BT /F1 10 Tf (ab) Tj ET Q q 2 0 0 2 100 680 cm BT /F1 5 Tf (cd) Tj ET Q");
    const host = runOf(p, "c");
    // ユーザー空間で (111.12, 680)：2行目の空間では x = 5.56
    const { after } = write(p, new Map([[runOf(p, "a"), own(p, runOf(p, "a")).slice(0, 1)], [host, [...own(p, host), moved(p, "b", host, [5.56, 0])]]]));
    const b = after.chars.find((c) => c.text === "b")!;
    expect(b.matrix.map(round)).toEqual([10, 0, 0, 10, 111.12, 680]);
    expect(b.fontSize).toBe(10);
  });

  it("moves glyphs of a vertical font along the vertical axis", () => {
    const objects: Objects = {
      12: "<< /Type /Font /Subtype /Type0 /BaseFont /V /Encoding /Identity-V /DescendantFonts [13 0 R] >>",
      13: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /V /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>",
    };
    const p = read("BT /V 10 Tf 300 700 Td <00010002> Tj -14 0 Td <0003> Tj ET", objects, "<< /Font << /V 12 0 R >> >>");
    const [first, second] = p.text.runs as [TextRun, TextRun];
    const g = own(p, first);
    // 2字目を、次の行（左へ 14）の頭へ：次の行の字は、1字分（10）下へ
    const patches = new Map([
      [first, [g[0]!]],
      [second, [{ ...g[1]!, pen: [0, 0] as const, edited: true, style: first }, ...own(p, second).map((x) => ({ ...x, pen: [0, -10] as const, edited: true }))]],
    ]);
    const { content, after } = write(p, patches);
    expect(content).toBe("BT /V 10 Tf 300 700 Td <0001> Tj -14 0 Td <00020003> Tj ET");
    expect(after.chars.map((c) => [round(c.matrix[4]), round(c.matrix[5])])).toEqual([[300, 700], [286, 700], [286, 690]]);
  });
});

describe("where a glyph cannot be drawn", () => {
  it("is an operator under another clip, graphics state parameters or opacity", () => {
    const p = read("BT /F1 10 Tf (a) Tj ET q 0 0 50 50 re W n BT (b) Tj ET Q 2 w BT (c) Tj ET /G1 gs BT (d) Tj ET BT /F2 9 Tf 1 0 0 rg (e) Tj ET", { 12: "<< /Type /ExtGState /ca 0.5 >>" }, "<< /Font << /F1 10 0 R /F2 11 0 R >> /ExtGState << /G1 12 0 R >> >>");
    const run = (t: string) => runOf(p, t);
    expect(hostProblem(run("a"), run("b"))).toMatch(/clipping/);
    expect(hostProblem(run("a"), run("c"))).toMatch(/graphics state/);
    expect(hostProblem(run("c"), run("d"))).toMatch(/graphics state/);
    // 書体・大きさ・色だけが違う命令には、描ける
    expect(hostProblem(run("d"), run("e"))).toBeNull();
    expect(hostProblem(run("e"), run("d"))).toBeNull();
  });

  it("is an operator of another content stream, or one whose state cannot be set again", () => {
    const form = ["/Type /XObject /Subtype /Form /BBox [0 0 600 800]", "BT 10 700 Td (a) Tj /F2 9 Tf 0 -12 Td (b) Tj 0 -12 Td 7 Tr (c) Tj ET"] as [string, string];
    const p = read("BT /F1 10 Tf ET /X Do BT (d) Tj ET", { 12: form }, "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /X 12 0 R >> >>");
    const run = (t: string) => runOf(p, t);
    // フォームが受け継いだ書体は、フォームの命令では設定し直せない
    expect(hostProblem(run("b"), run("a"))).toMatch(/font/);
    expect(hostProblem(run("a"), run("b"))).toMatch(/font/);
    // 切り抜きに加わる字（描画モード 7）
    expect(hostProblem(run("b"), run("c"))).toMatch(/clipping path/);
    expect(hostProblem(run("a"), run("d"))).toMatch(/different content/);
  });

  it("refuses to write a glyph whose state cannot be set", () => {
    const form = ["/Type /XObject /Subtype /Form /BBox [0 0 600 800]", "BT 10 700 Td (a) Tj /F2 9 Tf 0 -12 Td (b) Tj ET"] as [string, string];
    const p = read("BT /F1 10 Tf ET /X Do", { 12: form }, "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /X 12 0 R >> >>");
    const data = Uint8Array.from(form[1], (c) => c.charCodeAt(0));
    const host = runOf(p, "b");
    const patches = new Map([[runOf(p, "a"), []], [host, [...own(p, host), moved(p, "a", host, [10, 0])]]]);
    expect(() => patchContent(data, parseContent(data), p.text.runs, p.text.chars, patches)).toThrow(/cannot be set again/);
  });

  it("does not move a glyph that is not edited off its line", () => {
    const p = read("BT /F1 10 Tf 100 700 Td (ab) Tj ET");
    const run = p.text.runs[0]!;
    const g = own(p, run);
    expect(() => patchContent(p.data, parseContent(p.data), p.text.runs, p.text.chars, new Map([[run, [g[0]!, { ...g[1]!, pen: [5.56, -12] as const }]]]))).toThrow(/off its baseline/);
  });
});

describe("checking what was written", () => {
  it("finds a glyph in another state or at another place, and a state that was not restored", () => {
    const p = read("BT /F1 10 Tf 100 700 Td (ab) Tj /F2 8 Tf 0 -12 Td (cd) Tj ET 0 0 5 5 re f");
    const host = runOf(p, "c");
    const patches = new Map([[runOf(p, "a"), own(p, runOf(p, "a")).slice(0, 1)], [host, [moved(p, "b", host, [0, 0]), ...own(p, host).map((g) => ({ ...g, pen: [g.pen[0] + 5.56, 0] as const, edited: true }))]]]);
    const check = (content: string) => verifyWritten(p.text, reread(p, content), patches, new Map());
    const good = "BT /F1 10 Tf 100 700 Td (a) Tj /F2 8 Tf 0 -12 Td /F1 10 Tf (b) Tj /F2 8 Tf (cd) Tj ET 0 0 5 5 re f";
    expect(check(good)).toBeNull();
    // b を Courier のまま描いた
    expect(check(good.replace("/F1 10 Tf (b) Tj /F2 8 Tf (cd) Tj", "[(b)-95(cd)] TJ"))).toMatch(/operation 1, glyph 0: the text state changed/);
    // 書体を戻さなかった
    expect(check(good.replace("(b) Tj /F2 8 Tf (cd)", "(b) Tj (cd)"))).toMatch(/operation 1, glyph 1: the text state changed/);
    // 位置が違う
    expect(check(good.replace("(b) Tj", "[10(b)] TJ"))).toMatch(/operation 1, glyph 0: matrix 10 0 0 10 99.9 688, expected 10 0 0 10 100 688/);
    // 色を変えたまま：後ろの図形で分かる
    expect(check(good.replace("(cd) Tj ET", "(cd) Tj 1 0 0 rg ET"))).toMatch(/shape 0 changed/);
    // 字が足りない・多い
    expect(check(good.replace("(cd)", "(c)"))).toMatch(/missing/);
    expect(check(good.replace("(cd)", "(cdd)"))).toMatch(/6 glyphs on the page, expected 4|glyphs on the page/);
  });
});

describe("remembering what a rewritten content stream holds", () => {
  it("reads back the newest rewritten streams without inflating them, and forgets the older ones", () => {
    const doc = PdfDocument.load(build("BT /F1 12 Tf 72 700 Td (Hello) Tj ET"));
    const made = Array.from({ length: 20 }, (_, k) => {
      const data = new TextEncoder().encode(`BT /F1 12 Tf 72 700 Td (Version ${k}) Tj ET`);
      return { data, stream: contentStream(doc, new PdfDict(), data) };
    });
    // 新しいもの：覚えたデータ（同じバイト列の写し）。古いもの：展開し直して、同じバイト列
    for (const { data, stream } of made) expect(doc.decodeStream(stream)).toEqual(data);
    const remembered = (doc as unknown as { decoded: WeakMap<PdfStream, Uint8Array> }).decoded;
    expect(made.map(({ stream }) => remembered.has(stream))).toEqual(made.map((_, k) => k >= 4));
  });
});
