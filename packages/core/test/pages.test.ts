// ページをまたぐ流れ（src/edit/pages.ts）：ページ分け（どこで分けるか）、本文の範囲、ページ木の中の場所。
// 編集器を通した確かめ（続きのページが足される・戻る）は、test/spread.test.ts と test/flow.test.ts。
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfRef, type PageImage, type PageShape, type PageText, type PdfObject } from "../src";
import { bodyPage, bodyRange, lineCore, pageGround, pageSpot, paginate, relistPages, sheetAt, sheetOffsets, type AuthoredLine, type BodyPage, type PageUnit } from "../src/edit/pages";
import { PdfBuilder } from "./helpers/build";

describe("where a page is divided", () => {
  // 本文は 0〜100。行は、高さ 10（切れ目がまたげないのは、ベースラインのまわり：5〜8）
  const body = { top: 0, bottom: 100 };
  const line = (t0: number, rides = true): PageUnit => ({ t0, t1: t0 + 10, core: lineCore(t0, t0 + 10), rides });
  const block = (t0: number, t1: number, rides = true): PageUnit => ({ t0, t1, rides });
  const stack = (from: number, count: number, pitch = 12) => Array.from({ length: count }, (_, i) => line(from + i * pitch));

  it("divides nothing when everything is within the body", () => {
    expect(paginate(stack(0, 8), body, 1e-3)).toEqual({ cuts: [], marks: [], sheets: [0, 0, 0, 0, 0, 0, 0, 0] });
    // 下の端ちょうどは、収まっている
    expect(paginate([line(90)], body, 1e-3)?.cuts).toEqual([]);
    // 送れないものは、本文の外にあってもよい（柱・ページ番号）
    expect(paginate([line(0), line(120, false)], body, 1e-3)?.cuts).toEqual([]);
  });

  it("sends what passes the bottom of the body, and all that follows, to the next page", () => {
    // 行は 0・12・…・96：最後の行（96〜106）が、下の端を越える。切れ目は、その行の上の端
    const pages = paginate(stack(0, 9), body, 1e-3)!;
    expect(pages.cuts).toEqual([96]);
    expect(pages.sheets).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1]);
    // 続きのページの最初のものが、本文の上の端に来る
    expect(sheetOffsets(pages.cuts, { top: 20, bottom: 120 })).toEqual([0, 76]);
    // 単位にならないもの（見えない字の行・空の行）は、位置で決める
    expect([sheetAt(pages.marks, 90, 1e-3), sheetAt(pages.marks, 101, 1e-3), sheetAt(pages.marks, 500, 1e-3)]).toEqual([0, 1, 1]);
  });

  it("goes on over as many pages as it takes", () => {
    // 行は 0・12・…・288（25行）。1ページに 8行（0〜94）、次のページは、切れ目から 100
    const pages = paginate(stack(0, 25), body, 1e-3)!;
    expect(pages.cuts).toEqual([96, 192, 288]);
    expect(pages.sheets).toEqual([...Array(8).fill(0), ...Array(8).fill(1), ...Array(8).fill(2), 3]);
  });

  it("does not depend on the order of the units", () => {
    const units = [...stack(0, 25), block(100, 130)];
    const forward = paginate(units, body, 1e-3)!;
    const order = units.map((_, i) => i).sort((a, b) => ((a * 7) % 26) - ((b * 7) % 26));
    const shuffled = paginate(order.map((i) => units[i]!), body, 1e-3)!;
    expect(shuffled.cuts).toEqual(forward.cuts);
    expect(order.map((_, k) => shuffled.sheets[k])).toEqual(order.map((i) => forward.sheets[i]));
  });

  it("keeps things that stand at the same height, or overlap, on one page", () => {
    // 図（80〜120）は、下の端を越える。横に並ぶ行（84・96）も、図と一緒に次のページへ（84 の行だけなら、収まっている）
    const pages = paginate([line(0), line(72), block(80, 120), line(84), line(96)], body, 1e-3)!;
    expect(pages.cuts).toEqual([80]);
    expect(pages.sheets).toEqual([0, 0, 1, 1, 1]);
    // 行送りの詰まった行（上の端・下の端が重なる）は、行ごとに分けられる：比べるのは、ベースラインのまわり
    const tight = paginate([line(84), line(92), line(100)], body, 1e-3)!;
    expect(tight.sheets).toEqual([0, 1, 1]);
    // 切れ目は、残る行のベースラインより上へは上げない
    expect(tight.cuts[0]).toBeGreaterThanOrEqual(lineCore(84, 94)[1]);
    expect(tight.cuts[0]).toBeLessThanOrEqual(92 + 5);
  });

  it("does not divide when something that cannot be sent is below the cut", () => {
    // 流れの外の行（50）が、切れ目（96）より上：分けられる
    expect(paginate([...stack(0, 9), line(50, false)], body, 1e-3)?.cuts).toEqual([96]);
    // 切れ目と同じ高さ・切れ目より下（本文の中）：元のページに残るものの横から、行だけが消える。分けない
    expect(paginate([...stack(0, 9), line(96, false)], body, 1e-3)).toBeNull();
    expect(paginate([...stack(0, 12), block(60, 130, false)], body, 1e-3)).toBeNull();
    // 切れ目より上で終わるものは、元のページに残る
    expect(paginate([...stack(0, 12), block(60, 99, false)], body, 1e-3)?.cuts).toEqual([96]);
  });

  it("does not divide what does not fit on a page by itself", () => {
    expect(paginate([line(0), block(50, 250)], body, 1e-3)).toBeNull();
    expect(paginate([line(0)], { top: 0, bottom: 0 }, 1e-3)).toBeNull();
  });

  it("makes no cut for what stands where the author put it, though it passes the bottom of the body", () => {
    // 最後の行（84〜94）の下の罫線（97〜103）：本文の下の端（行から読む）を越えているが、元の位置にある。分けない
    const rule: PageUnit = { ...block(97, 103), home: true };
    expect(paginate([...stack(0, 8), rule], body, 1e-3)).toEqual({ cuts: [], marks: [], sheets: Array(9).fill(0) });
    // 動いていれば（元の位置にない）、次のページへ
    expect(paginate([...stack(0, 8), block(97, 103)], body, 1e-3)?.sheets).toEqual([...Array(8).fill(0), 1]);
    // ほかのものが切れ目を作れば、切れ目より下のものは、元の位置にあっても、一緒に次のページへ
    expect(paginate([...stack(0, 8), line(96), rule], body, 1e-3)?.sheets).toEqual([...Array(8).fill(0), 1, 1]);
    // 続きのページでは、収まらなければ、その次のページへ（元の位置にあるのは、元のページでのこと）
    const far: PageUnit = { ...block(200, 206), home: true };
    expect(paginate([...stack(0, 9), far], body, 1e-3)?.sheets).toEqual([...Array(8).fill(0), 1, 2]);
  });

  it("does not cut through what lies over the lines, and lets the lines say where the cut goes", () => {
    // 2つの行（84・96）に掛かるリンク（82〜108）：後ろの行が下の端を越えると、前の行も一緒に次のページへ。切れ目は、
    // 行の上の端（84）：リンクの範囲（行より少し高い）では決めない
    const link: PageUnit = { ...block(82, 108), over: true };
    const pages = paginate([...stack(0, 9), link], body, 1e-3)!;
    expect(pages.sheets).toEqual([...Array(7).fill(0), 1, 1, 1]);
    expect(pages.cuts).toEqual([84]);
    // 重ねてあるものでなければ（図形）、その上の端
    expect(paginate([...stack(0, 9), block(82, 108)], body, 1e-3)?.cuts).toEqual([82]);
    // 重ねてあるものだけが次のページへ行くなら、その上の端
    expect(paginate([line(0), { ...block(95, 105), over: true }], body, 1e-3)?.cuts).toEqual([95]);
  });
});

describe("the body of a page", () => {
  // ページは 600 × 800（行送りの向きの位置：上の端 −800、下の端 0）。行は、左 100 から、幅 400
  const authored = (y: number, text: string, start = 100, end = 500): AuthoredLine => ({ text, size: 10, direction: [1, 0], normal: [0, -1], baseline: -y, start, end, ascent: 8, descent: 2 });
  const page = (lines: readonly AuthoredLine[]): BodyPage => bodyPage(lines, [0, 0, 600, 800], [0, -1]);
  /** ベースライン from から to まで、行送り 12 の行（文は、ページ tag ごと・行ごとに違う） */
  const column = (tag: string, from: number, to: number) => Array.from({ length: Math.floor((from - to) / 12) + 1 }, (_, i) => authored(from - 12 * i, `${tag} ${i}`));
  const range = (own: BodyPage, others: readonly BodyPage[] = []) => {
    const r = bodyRange(own, others);
    return r && { top: -r.top, bottom: -r.bottom };
  };

  it("reads the lines of a page along the direction of the lines", () => {
    const p = page([authored(700, "a"), authored(100, "b")]);
    expect([p.top, p.bottom, p.left, p.right]).toEqual([-800, 0, 0, 600]);
    expect(p.marks.map((m) => [m.top, m.bottom, m.start, m.end])).toEqual([[-708, -698, 100, 500], [-108, -98, 100, 500]]);
    // 行送りの向きの違う行（縦に書いた注記…）は、本文を決めない
    expect(page([authored(700, "a"), { ...authored(400, "b"), normal: [1, 0], direction: [0, 1] }]).marks).toHaveLength(1);
  });

  it("goes down to where the author went, on this page or on the pages around it", () => {
    // 埋まったページ（720〜60）：本文は、作者の使った範囲（上の端 728、下の端 58）
    const full = (tag: string) => page(column(tag, 720, 60));
    expect(range(full("a"), [full("b")])).toEqual({ top: 728, bottom: 58 });
    // 章の終わりの、浅いページ（720〜600）：前後のページの深さまで
    expect(range(page(column("a", 720, 600)), [full("b"), full("c")])).toEqual({ top: 728, bottom: 58 });
    // 上も、前後のページの、いちばん上まで（章の始まりの、下げて始まるページ）
    expect(range(page(column("a", 600, 60)), [full("b")])).toEqual({ top: 728, bottom: 58 });
    // このページの本文の、いちばん下（depth）は、このページのもの
    expect(-bodyRange(page(column("a", 720, 600)), [full("b")])!.depth).toBe(598);
  });

  it("goes down to the narrowest margin when no page shows that the body ends higher", () => {
    // 1ページだけの文書・短いページばかりの文書：作者の使った深さ（598）は、「そこまでは使った」という限りで、
    // 「そこで終わり」の証拠ではない。いちばん狭い余白（上 72・左 100・右 100）を、下に映す
    const short = page(column("a", 720, 600));
    expect(range(short)).toEqual({ top: 728, bottom: 72 });
    expect(range(short, [page(column("b", 720, 500))])).toEqual({ top: 728, bottom: 72 });
    // 左右の余白のほうが狭ければ、それを
    expect(range(page([authored(720, "a wide line", 40, 560), authored(708, "another", 40, 560)]))).toEqual({ top: 728, bottom: 40 });
    // 作者の下の余白（82）が、映した余白（72）より広いページも、映した余白まで：場所があるのに、ページを増やさない
    expect(range(page(column("a", 720, 84)), [page(column("b", 720, 84))])).toEqual({ top: 728, bottom: 72 });
  });

  it("does not pass what stands at the same place on every page", () => {
    // 柱（760）とページ番号（40）は、どのページにも同じ所：本文に数えず、本文は、そこを越えない
    const head = () => authored(760, "Report of the year");
    const foot = () => authored(40, "Page 0", 280, 320);
    // 短いページばかり：映した余白（上 72 → 下 72）は、ページ番号（上の端 48）より上
    const first = page([head(), ...column("a", 720, 600), foot()]);
    const second = page([head(), ...column("b", 720, 500), foot()]);
    expect(range(first, [second])).toEqual({ top: 728, bottom: 72 });
    // 映した余白（左右 30）が、ページ番号より下なら、ページ番号の上の端まで。上は、柱の下の端まで
    const wide = (tag: string) => page([head(), authored(748, `${tag} wide line of the body`, 30, 570), authored(736, `${tag} another wide line`, 30, 570), foot()]);
    expect(range(wide("a"), [wide("b")])).toEqual({ top: 756, bottom: 48 });
    // どのページにも同じ所にある行でも、前後のページに、それより下まで本文があれば、柱・ページ番号ではない（書式の
    // 見出し・同じ文の行）：本文の端にしない
    const form = (tag: string, to: number) => page([...column(tag, 720, 696), authored(680, "Name of the applicant"), ...column(`${tag} lower`, 660, to)]);
    expect(range(page([...column("a", 720, 696), authored(680, "Name of the applicant")]), [form("b", 60)])).toEqual({ top: 728, bottom: 58 });
    // 同じ所の、同じ文の行は、本文の行でも、どのページにも同じ所にあるもの（見分けられない）
    expect(range(page([...column("a", 720, 600), authored(300, "the same words")]), [page([...column("b", 720, 600), authored(300, "the same words")])])).toEqual({ top: 728, bottom: 308 });
  });

  it("has no body on a page without lines of its own", () => {
    expect(bodyRange(page([]), [])).toBeNull();
    // どの行も、どのページにも同じ所にある（柱だけのページ）
    expect(bodyRange(page([authored(760, "Report of the year")]), [page([authored(760, "Report of the year")])])).toBeNull();
  });
});

describe("the ground of a page", () => {
  // 上から下へ読むページ（normal は [0, −1]）：本文は 100〜700（y は 700〜100）。本文の行は、x が 100〜400
  const normal = [0, -1] as const;
  const body = { top: -700, bottom: -100 };
  const row = (y: number, x0 = 100, x1 = 400): AuthoredLine => ({ text: "x", size: 10, direction: [1, 0], normal, baseline: -y, start: x0, end: x1, ascent: 8, descent: 2 });
  const lines = [row(692), row(400, 120, 380), row(102), row(40, 50, 550)];
  const paint = { color: { space: "DeviceGray", resource: null, values: [0] }, alpha: 1 };
  const rect = (x0: number, y0: number, x1: number, y1: number) => [x0, y0, x1, y0, x1, y0, x1, y1, x1, y1, x0, y1, x0, y1, x0, y0];
  const shape = (edges: number[], more: Partial<PageShape> = {}): PageShape =>
    ({ execution: 0, op: 0, annotation: null, fromAnnotation: false, widget: false, lines: edges, curves: 0, box: [0, 0, 0, 0], fill: { ...paint, evenOdd: false }, stroke: null, clip: null, clipExact: true, throughText: false, mask: null, blended: false, hidden: false, before: 0, ...more }) as PageShape;
  const image = (box: PageImage["box"], more: Partial<PageImage> = {}): PageImage =>
    ({ execution: 0, op: 0, kind: "image", annotation: null, fromAnnotation: false, widget: false, box, alpha: 1, clip: null, clipExact: true, upright: true, throughText: false, mask: null, hidden: false, before: 0, ...more }) as PageImage;
  const ground = (shapes: PageShape[], images: PageImage[] = [], sent: (i: number) => boolean = () => false) => {
    const found = pageGround({ shapes, images } as unknown as PageText, body, normal, lines, { shape: sent, image: sent });
    return [[...found.shapes], [...found.images]];
  };

  it("is what covers or frames the whole of the body", () => {
    expect(
      ground([
        shape(rect(0, 0, 600, 800)), // ページの地の色
        shape(rect(90, 90, 410, 710), { fill: null, stroke: { ...paint, width: 1, dashed: false } }), // 本文を囲む枠
        shape([...rect(0, 0, 600, 800), ...rect(95, 95, 405, 705)], { fill: { ...paint, evenOdd: true } }), // 枠の形の面
        shape([95, 0, 95, 800, 405, 0, 405, 800], { fill: null, stroke: { ...paint, width: 1, dashed: false } }), // 本文の両脇の罫線（1つの経路）
        shape(rect(100, 100, 400, 700)), // 本文ちょうど
      ])[0],
    ).toEqual([0, 1, 2, 3, 4]);
    // 本文の外の行（柱：50〜550）は、本文の幅に数えない
    expect(ground([shape(rect(60, 0, 540, 800))])[0]).toEqual([0]);
  });

  it("is not what only reaches a part of the body, or passes through it", () => {
    const stroke = { fill: null, stroke: { ...paint, width: 1, dashed: false } };
    expect(
      ground([
        shape(rect(0, 300, 600, 800)), // 本文の上のほうだけ
        shape(rect(150, 0, 600, 800)), // 本文の右のほうだけ
        shape([80, 0, 80, 800], stroke), // 本文の脇の罫線
        shape([...rect(90, 90, 410, 710), 90, 500, 410, 500], stroke), // 枠と、本文を横切る罫線（1つの経路）
        shape([...rect(0, 0, 600, 800), ...rect(200, 200, 300, 300)]), // 本文の中に、別の矩形のある経路
        shape(rect(0, 0, 600, 800), { curves: 1 }), // 曲線のある経路：どこを通るか分からない
        shape([0, 0, 600, 800], stroke), // 本文を横切る斜めの線（箱は、本文を含む）
        shape([250, 400, 250, 400], stroke), // 本文の中の点
      ])[0],
    ).toEqual([]);
  });

  it("is not what cannot be seen over the whole of the body", () => {
    expect(
      ground([
        shape(rect(0, 0, 600, 800), { hidden: true }),
        shape(rect(0, 0, 600, 800), { throughText: true }),
        shape(rect(0, 0, 600, 800), { fromAnnotation: true }),
        shape(rect(0, 0, 600, 800), { fill: { ...paint, alpha: 0, evenOdd: false } }),
        shape(rect(0, 0, 600, 800), { clip: [0, 0, 600, 400] }), // 切り抜きが、本文の一部だけ
        shape(rect(0, 0, 600, 800), { clip: [0, 0, 600, 800], clipExact: false }), // 切り抜きが、矩形でない
        shape(rect(0, 0, 600, 800), { clip: [50, 50, 550, 750] }), // 切り抜きが、本文を含む矩形
      ])[0],
    ).toEqual([6]);
    // 続きのページへ送ったものは、地でない
    expect(ground([shape(rect(0, 0, 600, 800)), shape(rect(0, 0, 600, 800))], [], (i) => i === 1)[0]).toEqual([0]);
  });

  it("takes the images and the shadings that hold the body", () => {
    expect(
      ground([], [
        image([0, 0, 600, 800]),
        image([0, 0, 600, 800], { upright: false }), // 回した画像：箱は、描く範囲より広い
        image([100, 300, 400, 700]),
        image(null, { kind: "shading" }), // 切り抜いていないシェーディング：どこまでも塗る
        image([0, 0, 600, 800], { kind: "shading", clip: [0, 0, 600, 800] }),
        image([0, 0, 600, 800], { kind: "shading", clip: [0, 0, 600, 800], clipExact: false }),
        image([0, 0, 600, 800], { alpha: 0 }),
        image(null),
      ])[1],
    ).toEqual([0, 3, 4]);
  });

  it("has no ground where the page has no lines of its own in the body", () => {
    expect(pageGround({ shapes: [shape(rect(0, 0, 600, 800))], images: [] } as unknown as PageText, body, normal, [row(40)], { shape: () => false, image: () => false }).shapes.size).toBe(0);
    // 行送りの向きの違う行は、本文を決めない
    expect(pageGround({ shapes: [shape(rect(0, 0, 600, 800))], images: [] } as unknown as PageText, body, [1, 0], lines, { shape: () => false, image: () => false }).shapes.size).toBe(0);
  });
});

describe("the place of a page in the page tree", () => {
  // 根（2）の下に、節（3：ページ 5・6）と、ページ 7
  const tree = (options: { parent?: boolean; twice?: boolean; count?: string; kids?: boolean } = {}) => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 3 >>");
    b.obj(3, `<< /Type /Pages /Parent 2 0 R /Kids ${options.kids ? "4 0 R" : options.twice ? "[5 0 R 6 0 R 5 0 R]" : "[5 0 R 6 0 R]"} /Count ${options.count ?? "2"} >>`);
    b.obj(4, "[5 0 R 6 0 R]");
    b.obj(5, `<< /Type /Page ${options.parent === false ? "" : "/Parent 3 0 R "}/MediaBox [0 0 600 800] >>`);
    b.obj(6, "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 600 800] >>");
    b.obj(7, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>");
    b.xrefTable("<< /Size 8 /Root 1 0 R >>");
    return PdfDocument.load(b.bytes());
  };
  const refs = (o: PdfObject | undefined) => (o as PdfObject[]).map((k) => (k as PdfRef).num);
  const shown = (changes: { ref: PdfRef; value: PdfObject }[]) =>
    changes.map((c) => (c.value instanceof PdfDict ? { num: c.ref.num, count: c.value.get("Count"), ...(Array.isArray(c.value.get("Kids")) ? { kids: refs(c.value.get("Kids")) } : {}) } : { num: c.ref.num, kids: refs(c.value) }));

  it("finds the node that lists the page, and the nodes above it", () => {
    const spot = pageSpot(tree(), new PdfRef(5, 0))!;
    expect([spot.parent.num, refs(spot.kids as PdfObject[]), spot.kidsRef, spot.chain.map((n) => [n.ref.num, n.count])]).toEqual([3, [5, 6], null, [[3, 2], [2, 3]]]);
    expect(pageSpot(tree(), new PdfRef(7, 0))!.chain.map((n) => n.ref.num)).toEqual([2]);
    expect(pageSpot(tree({ kids: true }), new PdfRef(5, 0))!.kidsRef?.num).toBe(4);
  });

  it("lists the pages added after the page, and counts them in every node above", () => {
    const spot = pageSpot(tree(), new PdfRef(5, 0))!;
    const [a, b] = [new PdfRef(20, 0), new PdfRef(21, 0)];
    // 続きのページ a・b を、ページ 5 のすぐ後ろに
    expect(shown(relistPages(spot, [], [a, b]))).toEqual([{ num: 3, count: 4, kids: [5, 20, 21, 6] }, { num: 2, count: 5, kids: [3, 7] }]);
    // 変わらなければ、何も書き換えない
    expect(relistPages(spot, [], [])).toEqual([]);
    // /Kids が間接オブジェクトなら、その配列を書き換える
    const indirect = pageSpot(tree({ kids: true }), new PdfRef(5, 0))!;
    expect(shown(relistPages(indirect, [], [a]))).toEqual([{ num: 4, kids: [5, 20, 6] }, { num: 3, count: 3 }, { num: 2, count: 4, kids: [3, 7] }]);
  });

  it("takes the added pages out again", () => {
    const doc = tree();
    const [a, b] = [new PdfRef(20, 0), new PdfRef(21, 0)];
    for (const c of relistPages(pageSpot(doc, new PdfRef(5, 0))!, [], [a, b])) doc.setObject(c.ref, c.value);
    const spot = pageSpot(doc, new PdfRef(5, 0))!;
    expect(spot.chain.map((n) => n.count)).toEqual([4, 5]);
    // 1つ減らす（数だけ変わる：並びは、前から）・入れ替える（数は変わらない）・すべて外す
    expect(shown(relistPages(spot, [a, b], [a]))).toEqual([{ num: 3, count: 3, kids: [5, 20, 6] }, { num: 2, count: 4, kids: [3, 7] }]);
    expect(shown(relistPages(spot, [a, b], [b, a]))).toEqual([{ num: 3, count: 4, kids: [5, 21, 20, 6] }]);
    expect(shown(relistPages(spot, [a, b], []))).toEqual([{ num: 3, count: 2, kids: [5, 6] }, { num: 2, count: 3, kids: [3, 7] }]);
  });

  it("finds no place where a page cannot be added safely", () => {
    // 親が書いていない・親の並びに2度ある・数が数でない
    expect(pageSpot(tree({ parent: false }), new PdfRef(5, 0))).toBeNull();
    expect(pageSpot(tree({ twice: true }), new PdfRef(5, 0))).toBeNull();
    expect(pageSpot(tree({ count: "(two)" }), new PdfRef(5, 0))).toBeNull();
    expect(pageSpot(tree({ count: "0" }), new PdfRef(5, 0))).toBeNull();
    // ページでないもの
    expect(pageSpot(tree(), new PdfRef(4, 0))).toBeNull();
  });
});
