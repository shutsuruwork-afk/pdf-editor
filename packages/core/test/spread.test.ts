// ページをまたぐ流れ（設計は docs/decisions.md の「ページをまたぐ流れの設計」）：本文の下の端を越えた分は、すぐ後ろに
// 足した続きのページに載る。編集器は、元のページと続きのページを、縦に続く1枚として見せる。ここでは、文書に書かれた
// もの（ページ木・ページごとの内容）と、分けたページの上での編集を確かめる。ページ分けそのものは test/pages.test.ts、
// 後ろを送る流れとの組み合わせは test/flow.test.ts。
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, PdfRef, lineText, locateLine, neighbourLine, pageContent, pageView, type EditResult, type PageEditor } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { COURIER, HELVETICA, drawn, edit, open, saved } from "./helpers/edit";

const stack = (x: number, y: number, lines: readonly string[]) => `BT /F2 10 Tf ${x} ${y} Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET`;
const find = (page: PageEditor, text: string, offset = 0) => {
  const line = page.lines.findIndex((l) => lineText(l).includes(text));
  expect(line, text).toBeGreaterThanOrEqual(0);
  return { line, index: lineText(page.lines[line]!).indexOf(text) + offset };
};
const insert = (editor: DocumentEditor, before: string, text: string, offset = 0, page = 0): EditResult => {
  const p = editor.page(page);
  const at = find(p, before, offset);
  return p.edit(at, at, text);
};
const remove = (editor: DocumentEditor, from: string, to: string): EditResult => {
  const page = editor.page(0);
  return page.edit(find(page, from), find(page, to, to.length), "");
};
const round = (x: number) => Math.round(x * 1000) / 1000 + 0;

// 幅 24 字（144pt。100〜244）の段落（60・48・36）と、その下の行（12）。本文は、作者の使った深さ（下の端 10）まで
const BODY = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo"];
const CONTENT = `${stack(100, 60, BODY)} BT /F2 10 Tf 100 12 Td (Last line) Tj ET`;
const TOP = ["60:aaaa bbbb cccc dddd eeee", "48:ffff gggg hhhh iiiiiii", "36:kkkk llll mmmm nnnn oo"];
/** 段落に1行足して、最後の行を、続きのページへ送った文書 */
const divided = () => {
  const editor = open(CONTENT);
  expect(insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, added: 1, sheets: { before: 1, after: 2 } });
  return editor;
};

describe("a page continued on a page added after it", () => {
  it("writes each page with only what stands on it, and lists the added page after its page", () => {
    const editor = divided();
    expect(saved(editor)).toEqual([[...TOP, "24:pppp qqqq rrrr ssss"], ["60:Last line"]]);
    // 保存した文書：ページ木に、元のページと続きのページ。続きのページは、元のページと同じ親・同じ大きさ・同じ資源
    const doc = PdfDocument.load(editor.doc.rewrite());
    const pages = doc.getPages();
    expect(pages).toHaveLength(2);
    const tree = doc.resolve(doc.catalog!.get("Pages")) as PdfDict;
    expect([tree.get("Count"), (tree.get("Kids") as PdfRef[]).map((k) => k.num)]).toEqual([2, pages.map((p) => p.ref!.num)]);
    expect(pages.map((p) => [(p.dict.get("Parent") as PdfRef).num, doc.resolve(p.dict.get("MediaBox"))])).toEqual([[2, [0, 0, 600, 800]], [2, [0, 0, 600, 800]]]);
    // どちらのページの内容にも、載らない字は、ない（隠してあるのではない：命令から、字を除いてある）
    const [first, second] = pages.map((p) => Buffer.from(pageContent(doc, p.dict).data).toString("latin1"));
    expect([first!.includes("Last line"), first!.includes("aaaa bbbb"), second!.includes("Last line"), second!.includes("aaaa")]).toEqual([false, true, true, false]);
    // 原本（内容のすべてを持つページ）は、保存した文書にない：ページ木から辿れるのは、2つのページだけ
    const all = [...doc.reachableObjects().keys()].map((num) => doc.getObject(num, 0));
    expect(all.filter((o) => o instanceof PdfDict && o.get("MediaBox") !== undefined)).toHaveLength(2);
    // 増分保存は、作ったオブジェクトをすべて書く（頼まれたとおり）。live なら、今の版で辿れるものだけ
    const [whole, live] = [editor.doc.save(), editor.doc.save({ live: true })];
    expect(live.length).toBeLessThan(whole.length);
    for (const bytes of [whole, live]) expect(saved(new DocumentEditor(PdfDocument.load(bytes)))).toEqual([[...TOP, "24:pppp qqqq rrrr ssss"], ["60:Last line"]]);
  });

  it("shows the page and the added page as one tall page", () => {
    const editor = divided();
    const page = editor.page(0);
    // 元のページの数は、変わらない。行は、続きのページのものも、このページの行
    expect([editor.pageCount, page.sheetCount, editor.sheetCount(0), editor.documentPages()]).toEqual([1, 2, 2, [{ page: 0, sheet: 0 }, { page: 0, sheet: 1 }]]);
    expect(page.lines.map((l, i) => [lineText(l).trimEnd(), page.sheetOf(i)])).toEqual([...BODY.map((t) => [t, 0]), ["pppp qqqq rrrr ssss", 0], ["Last line", 1]]);
    // 縦に続く1枚の上では、続きのページのものは、そのページのずれ（sheetVector）だけ先にある：最後の行は、
    // ページがなければ来ていた所（12 − 12 = 0）
    expect(page.sheetVector(0).map(round)).toEqual([0, 0]);
    expect(page.sheetVector(1).map(round)).toEqual([0, -60]);
    const last = page.lines[4]!;
    expect([round(-last.baseline), round(-last.baseline - page.sheetVector(1)[1])]).toEqual([0, 60]);
    // 段落は、元のまま（ページの境で、段落を分けない）
    expect(page.paragraphs.map((p) => p.length)).toEqual([4, 1]);
  });

  it("tells the screen what it can show at once: an edit that moved nothing but lines of text, and a page of text alone", () => {
    // 続きのページへ行ったのは、字の行だけ：画面は、元のページの行を消して描き、続きのページを、行の字形から描ける
    // （描き直しを待たない）。かたまり（moved）では、言い表さない
    const editor = open(CONTENT);
    const r = insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(r).toMatchObject({ changed: true, sheets: { before: 1, after: 2 } });
    expect([r.scattered, r.moved]).toEqual([undefined, undefined]);
    expect(editor.page(0).sheets()).toMatchObject({ lines: [0, 0, 0, 0, 1], plain: [false, true] });
    // 分けたページの上で打つ・消す編集も、同じ。消してページが戻る編集も
    const typed = insert(editor, "Last line", "x", 9);
    expect([typed.changed, typed.scattered]).toEqual([true, undefined]);
    const now = editor.page(0);
    const back = now.edit(find(now, "nnnn oo", 7), find(now, "ssss", 4), "");
    expect(back).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
    expect(back.scattered).toBeUndefined();
    expect(editor.page(0).sheets()).toBeNull();
    // 残る行と、出ていく行：元のページに残って動く分だけを、かたまりで返す（下の端は、残る行のいちばん下。出ていく
    // 行は、かたまりに入れない：画面は、その字を消して、続きのページに描く）
    const two = open(`${stack(100, 84, BODY)} BT /F2 10 Tf 100 36 Td (Next line) Tj 0 -24 Td (Last line) Tj ET`);
    const sent = insert(two, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(sent).toMatchObject({ changed: true, added: 1, sent: 12, sheets: { before: 1, after: 2 } });
    expect(sent.scattered).toBeUndefined();
    expect(saved(two)).toEqual([["84:aaaa bbbb cccc dddd eeee", "72:ffff gggg hhhh iiiiiii", "60:kkkk llll mmmm nnnn oo", "48:pppp qqqq rrrr ssss", "24:Next line"], ["84:Last line"]]);
    // かたまりは「Next line」の行（44〜34）だけ：その下の「Last line」（20〜10）は、続きのページへ行く
    expect(sent.moved?.map((m) => [m.quad.map((p) => p.map(round)), m.by.map(round)])).toEqual([[[[100, 44], [154, 44], [154, 34], [100, 34]], [0, -12]]]);
    // 罫線も一緒に続きのページへ行く：字の行のほかに、見えるものが動いた。描き直すまで、その後の画は作れない
    const ruled = open(`${CONTENT} 0.5 w 100 7 m 244 7 l S`);
    expect(insert(ruled, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, scattered: true, sheets: { before: 1, after: 2 } });
    expect(ruled.page(0).sheets()?.plain).toEqual([false, false]);
    // ページの地のあるページ：続きのページにも、地が載る（字だけではない）
    const grounded = open(`0.9 0.9 1 rg 0 0 600 800 re f ${CONTENT}`);
    expect(insert(grounded, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, sheets: { before: 1, after: 2 } });
    expect(grounded.page(0).sheets()?.plain).toEqual([false, false]);
  });

  it("finds a line on the page it stands on, and steps between the pages along the rows that continue", () => {
    // 2ページ：どちらにも、同じ所に柱とページ番号（272）。1ページ目の段落（332 から）を、柱の上まで伸ばし、次の行を
    // 続きのページへ送る
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [20 0 R 22 0 R] /Count 2 >>");
    b.obj(10, HELVETICA);
    b.obj(11, COURIER);
    [stack(100, 332, BODY), stack(100, 700, ["Another page", "of the document."])].forEach((text, p) => {
      b.obj(20 + 2 * p, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${21 + 2 * p} 0 R /Resources << /Font << /F1 10 0 R /F2 11 0 R >> >> >>`);
      b.stream(21 + 2 * p, "", enc(`${text} BT /F2 10 Tf 100 272 Td (Report of the year) Tj 300 0 Td (Page ${p + 1}) Tj ET`));
    });
    b.xrefTable("<< /Size 24 /Root 1 0 R >>");
    const editor = new DocumentEditor(PdfDocument.load(b.bytes()));
    // 分けていないページ：行の載るページの覚えは、ない
    expect(editor.page(0).sheets()).toBeNull();
    expect(insert(editor, "nnnn oo", " pppp qqqq rrrr ssss tttt uuuu vvvv wwww xxxx yyyy zzzz", 7)).toMatchObject({ changed: true, added: 3, sheets: { before: 1, after: 2 } });
    expect(saved(editor).slice(0, 2)).toEqual([
      ["332:aaaa bbbb cccc dddd eeee", "320:ffff gggg hhhh iiiiiii", "308:kkkk llll mmmm nnnn oo", "296:pppp qqqq rrrr ssss tttt", "284:uuuu vvvv wwww xxxx yyyy", "272:Report of the yearPage 1"],
      ["700:zzzz"],
    ]);
    const page = editor.page(0);
    const at = (text: string) => find(page, text).line;
    const sheets = page.sheets()!;
    // 行の載るページと、続く並びの中にあるか：柱・ページ番号は、元のページの、分けた所より下に残る（並びの外）
    expect(page.lines.map((l, i) => [lineText(l).trimEnd(), sheets.lines[i], sheets.flowing[i]])).toEqual([
      ["aaaa bbbb cccc dddd eeee", 0, true],
      ["ffff gggg hhhh iiiiiii", 0, true],
      ["kkkk llll mmmm nnnn oo", 0, true],
      ["pppp qqqq rrrr ssss tttt", 0, true],
      ["uuuu vvvv wwww xxxx yyyy", 0, true],
      ["zzzz", 1, true],
      ["Report of the year", 0, false],
      ["Page 1", 0, false],
    ]);
    expect(sheets.vectors.map((v) => v.map(round))).toEqual([[0, 0], page.sheetVector(1).map(round)]);
    // 縦に続く1枚の上では、柱と、続きのページの行が、同じ高さ（272）にある
    expect([page.lines[at("zzzz")]!, page.lines[at("Report")]!].map((l) => round(-l.baseline))).toEqual([272, 272]);
    // 点から行を探す：ページを言えば、そのページに載る行だけから
    expect([page.locate([110, 274], 1, 0)?.line, page.locate([110, 274], 1, 1)?.line]).toEqual([at("Report"), at("zzzz")]);
    expect(page.locate([110, 300], 1, 1)).toBeNull();
    // 隣の行：本文の最後の行から下は、続きのページの行（同じ高さの柱ではなく）。そこから上は、本文の最後の行。
    // 続きのページの行の下には、何もない（柱は、別のページ）。柱から上は、本文の最後の行。下には、何もない
    expect(page.neighbour(at("uuuu"), 1, 110)?.line).toBe(at("zzzz"));
    expect(page.neighbour(at("zzzz"), -1, 110)?.line).toBe(at("uuuu"));
    expect(page.neighbour(at("zzzz"), 1, 110)).toBeNull();
    expect(page.neighbour(at("Report"), -1, 110)?.line).toBe(at("uuuu"));
    expect(page.neighbour(at("Report"), 1, 110)).toBeNull();
    // 画面の写しも、同じ答え（同じ関数）
    const view = pageView(page);
    expect(view.sheets).toEqual(sheets);
    expect(pageView(editor.page(1)).sheets).toBeUndefined();
    expect(neighbourLine(view.lines, at("uuuu"), 1, 110, view.sheets)?.line).toBe(at("zzzz"));
    expect(locateLine(view.lines, [110, 274], 1, (i) => view.sheets!.lines[i] === 1)?.line).toBe(at("zzzz"));
  });

  it("edits a line that stands on the added page", () => {
    const editor = divided();
    // 段落の編集：続きのページの行に、語を入れる・消す
    expect(insert(editor, "line", "of all ", 0)).toMatchObject({ changed: true, added: 0, sheets: { before: 2, after: 2 } });
    expect(saved(editor)).toEqual([[...TOP, "24:pppp qqqq rrrr ssss"], ["60:Last of all line"]]);
    expect(remove(editor, "of all ", "of all ")).toMatchObject({ changed: true });
    expect(saved(editor)[1]).toEqual(["60:Last line"]);
    // 行の中の編集（replace）：続きのページの行も、元のページの行も
    expect(edit(editor, "Last line", "Last", "Final")).toMatchObject({ changed: true });
    expect(edit(editor, "pppp qqqq rrrr ssss", "qqqq", "QQQQ")).toMatchObject({ changed: true });
    expect(saved(editor)).toEqual([[...TOP, "24:pppp QQQQ rrrr ssss"], ["60:Final line"]]);
    expect(editor.page(0).sheetCount).toBe(2);
    // 取り消しは、編集1つずつ
    expect([editor.undo(), editor.undo()]).toEqual([true, true]);
    expect(saved(editor)).toEqual([[...TOP, "24:pppp qqqq rrrr ssss"], ["60:Last line"]]);
  });

  it("grows a paragraph on the added page, and sends what follows it there", () => {
    const e = divided();
    // 続きのページの行（1行の段落）を伸ばして、折り返す：足した行も、続きのページに
    const r = insert(e, "line", "of the page that was added after this one ", 0);
    expect(r).toMatchObject({ changed: true, sheets: { before: 2, after: 2 } });
    expect(r.added).toBeGreaterThanOrEqual(1);
    const second = saved(e)[1]!;
    expect(second.map((row) => row.split(":")[1]).join(" ")).toBe("Last of the page that was added after this one line");
    expect(second.map((row) => Number(row.split(":")[0]))).toEqual(second.map((_, k) => 60 - 12 * k));
    expect(saved(e)[0]).toEqual([...TOP, "24:pppp qqqq rrrr ssss"]);
  });

  it("moves words across the pages as a paragraph that stands on both is edited", () => {
    // ページの下の端の近くの段落（36・24）に、行を足していく：段落は、2つのページにまたがる
    const editor = open(stack(100, 36, BODY.slice(0, 2)));
    insert(editor, "iiiiiii", " kkkk llll mmmm nnnn oo pppp qqqq", 7);
    expect(saved(editor)).toEqual([["36:aaaa bbbb cccc dddd eeee", "24:ffff gggg hhhh iiiiiii kkkk"], ["36:llll mmmm nnnn oo pppp qqqq"]]);
    expect(editor.page(0).paragraphs.map((p) => p.length)).toEqual([3]);
    // 元のページの行に語を入れる：行の終わりの語が、続きのページの行へ移る
    expect(insert(editor, "ffff", "XXXX ")).toMatchObject({ changed: true, sheets: { before: 2, after: 2 } });
    expect(saved(editor)).toEqual([["36:aaaa bbbb cccc dddd eeee", "24:XXXX ffff gggg hhhh iiiiiii"], ["36:kkkk llll mmmm nnnn oo pppp", "24:qqqq"]]);
    // 消すと、戻る
    expect(remove(editor, "XXXX ", "XXXX ")).toMatchObject({ changed: true });
    expect(saved(editor)).toEqual([["36:aaaa bbbb cccc dddd eeee", "24:ffff gggg hhhh iiiiiii kkkk"], ["36:llll mmmm nnnn oo pppp qqqq"]]);
    // 続きのページの行から、元のページの行までを消す：続きのページは、なくなる
    const page = editor.page(0);
    expect(page.edit(find(page, "cccc"), find(page, "pppp"), "")).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
    expect(saved(editor)).toEqual([["36:aaaa bbbb pppp qqqq"]]);
  });

  it("keeps the other pages of the document, and their numbers, as they were", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [20 0 R 22 0 R 24 0 R] /Count 3 >>");
    b.obj(10, HELVETICA);
    b.obj(11, COURIER);
    const texts = [stack(100, 700, ["First page", "of three."]), `${stack(100, 60, BODY)} BT /F2 10 Tf 100 12 Td (Last line) Tj ET`, stack(100, 700, ["Third page", "in the document."])];
    texts.forEach((text, p) => {
      b.obj(20 + 2 * p, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${21 + 2 * p} 0 R /Resources << /Font << /F1 10 0 R /F2 11 0 R >> >> >>`);
      b.stream(21 + 2 * p, "", enc(text));
    });
    b.xrefTable("<< /Size 26 /Root 1 0 R >>");
    const editor = new DocumentEditor(PdfDocument.load(b.bytes()));
    const bytes = editor.doc.save();
    // 2ページ目の段落を伸ばす。本文は、前後のページの上の端（708）から、作者の使った深さまで
    const r = insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7, 1);
    expect(r).toMatchObject({ changed: true, sheets: { before: 1, after: 2 } });
    expect(saved(editor)).toEqual([["700:First page", "688:of three."], [...TOP, "24:pppp qqqq rrrr ssss"], ["700:Last line"], ["700:Third page", "688:in the document."]]);
    // 元のページの番号は、変わらない：3ページ目は、3ページ目のまま
    expect([editor.pageCount, editor.documentPages()]).toEqual([3, [{ page: 0, sheet: 0 }, { page: 1, sheet: 0 }, { page: 1, sheet: 1 }, { page: 2, sheet: 0 }]]);
    expect(editor.page(2).lines.map((l) => lineText(l))).toEqual(["Third page", "in the document."]);
    // 後ろのページも、前のページも、直せる。分けたページは、そのまま
    expect(edit(editor, "Third page", "Third", "Final", 2)).toMatchObject({ changed: true });
    expect(edit(editor, "First page", "First", "Front", 0)).toMatchObject({ changed: true });
    expect(saved(editor)).toEqual([["700:Front page", "688:of three."], [...TOP, "24:pppp qqqq rrrr ssss"], ["700:Last line"], ["700:Final page", "688:in the document."]]);
    // すべて取り消すと、元のバイト列
    while (editor.undo());
    expect(editor.doc.save()).toEqual(bytes);
    expect(editor.doc.getPages()).toHaveLength(3);
  });

  it("is the same whether the words are typed one by one or put in at once, and goes back as they are taken out", () => {
    const text = " pppp qqqq rrrr ssss tttt uuuu vvvv wwww xxxx yyyy zzzz";
    const pasted = open(CONTENT);
    insert(pasted, "nnnn oo", text, 7);
    const typed = open(CONTENT);
    const bytes = typed.doc.save();
    let at = find(typed.page(0), "nnnn oo", 7);
    const counts: number[] = [];
    for (const ch of text) {
      const r = typed.page(0).edit(at, at, ch);
      expect(r, ch).toMatchObject({ changed: true });
      at = r.position!;
      counts.push(typed.doc.getPages().length);
    }
    expect(drawn(typed)).toEqual(drawn(pasted));
    // ページは、行が増えた所で1つ増え、そのまま
    expect([counts[0], counts[counts.length - 1], counts.every((c, k) => k === 0 || c >= counts[k - 1]!)]).toEqual([1, 2, true]);
    // 1字ずつ消していく：ページも、文書も、元に戻る
    for (let k = 0; k < text.length; k++) {
      const r = typed.page(0).erase(at, -1);
      expect(r, String(k)).toMatchObject({ changed: true });
      at = r.position!;
    }
    expect(typed.doc.getPages()).toHaveLength(1);
    expect(typed.doc.save()).toEqual(bytes);
  });

  it("brings back to the page what the author had put below the depth of the lines, when the row that sent it on is erased", () => {
    // 最後の行（12）の下に、罫線（7）：本文の下の端（行から読む：10）より下に、作者が置いたもの。最後の行と一緒に送られる
    const editor = open(`${CONTENT} 0.5 w 100 7 m 244 7 l S`);
    const bytes = editor.doc.save();
    const rules = () => {
      const doc = PdfDocument.load(editor.doc.rewrite());
      return doc.getPages().map((p) => new DocumentEditor(doc).extractor.page(p.dict).shapes.map((x) => x.box.map(round)));
    };
    expect(rules()).toEqual([[[100, 7, 244, 7]]]);
    expect(insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, added: 1, sent: 12, sheets: { before: 1, after: 2 } });
    expect(saved(editor)).toEqual([[...TOP, "24:pppp qqqq rrrr ssss"], ["60:Last line"]]);
    expect(rules()).toEqual([[], [[100, 55, 244, 55]]]);
    // 足した行を消す：どれも、元の位置へ戻る。元の位置にあるものは、本文の下の端を越えていても、切れ目を作らない
    // （罫線だけが、続きのページに残らない）：ページの数も、文書も、元のまま
    const page = editor.page(0);
    expect(page.edit(find(page, "nnnn oo", 7), find(page, "ssss", 4), "")).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
    expect(rules()).toEqual([[[100, 7, 244, 7]]]);
    expect(editor.doc.save()).toEqual(bytes);
  });

  it("leaves a line that reaches below the body where the author put it, and comes back to one page", () => {
    // 段落の最後の行（ベースライン 1）は、字の下の端がページの下の端を越えている：作者が、そう置いた。本文の下の端は、
    // ページの下の端
    const rows = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo"];
    const editor = open(stack(100, 25, rows));
    const bytes = editor.doc.save();
    // 行を足す：越えるのは、足した行。元の位置にある最後の行は、それだけでは切れ目を作らない（元のページに残る）
    expect(insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, added: 1, sheets: { before: 1, after: 2 } });
    expect(saved(editor).map((page) => page.map((l) => l.slice(l.indexOf(":") + 1)))).toEqual([rows, ["pppp qqqq rrrr ssss"]]);
    const page = editor.page(0);
    expect(page.lines.map((_, i) => page.sheetOf(i))).toEqual([0, 0, 0, 1]);
    // 足した字を消すと、ページの数も、文書も、元のまま
    expect(page.edit(find(page, "nnnn oo", 7), find(page, "ssss", 4), "")).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
    expect(editor.sheetCount(0)).toBe(1);
    expect(editor.doc.save()).toEqual(bytes);
  });

  it("adds no page for a paragraph that stands outside the body", () => {
    // どのページにも同じ所にある2行（柱）と、ページごとの本文。柱は、本文の下：本文の下の端は、柱の上
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [20 0 R 22 0 R 24 0 R] /Count 3 >>");
    b.obj(10, HELVETICA);
    b.obj(11, COURIER);
    const bodies = [["First page", "of three."], ["Second page with", "its own words."], ["Third page", "in the document."]];
    bodies.forEach((body, p) => {
      b.obj(20 + 2 * p, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${21 + 2 * p} 0 R /Resources << /Font << /F1 10 0 R /F2 11 0 R >> >> >>`);
      b.stream(21 + 2 * p, "", enc(`${stack(100, 700, body)} ${stack(100, 40, ["Printed for the reader of", `this report, page ${p + 1}`])}`));
    });
    b.xrefTable("<< /Size 26 /Root 1 0 R >>");
    const editor = new DocumentEditor(PdfDocument.load(b.bytes()));
    const bytes = editor.doc.save();
    // 本文は、上の余白（92）と同じ深さの、下の余白まで。柱（47.5 から下）は、その外
    expect(editor.page(1).paging()?.body([0, -1])).toEqual({ top: -708, bottom: -92 });
    // 柱の段落を伸ばす：行は、ページの下の余白に足される。本文でないものを伸ばしても、ページは増えない
    const r = insert(editor, "reader of", " every single one", 9, 1);
    expect(r).toMatchObject({ changed: true, added: 1 });
    expect(r.sheets).toBeUndefined();
    expect([editor.sheetCount(1), editor.documentPages().length]).toEqual([1, 3]);
    expect(saved(editor)[1]).toEqual(["700:Second page with", "688:its own words.", "40:Printed for the reader of", "28:every single one this report,", "16:page 2"]);
    // ページの外へ出る行は、これまでどおり、断る（続きのページへは行かない）
    const full = insert(editor, "page 2", " and more words that go on and on until the page ends here", 6, 1);
    expect(full).toMatchObject({ changed: false, refused: "room" });
    expect(editor.sheetCount(1)).toBe(1);
    while (editor.undo());
    expect(editor.doc.save()).toEqual(bytes);
  });

  it("lays the ground of the page under what is sent on to the added page", () => {
    // ページの地の色（ページの全体）と、下地の画像（本文を含む）。本文の脇の罫線・上の隅の図・隅の小さな画像は、地でない
    const ground = "0.9 0.9 1 rg 0 0 600 800 re f q 400 0 0 780 90 0 cm /Im1 Do Q";
    const beside = "0.5 w 80 0 m 80 800 l S 0 0 1 rg 500 700 50 50 re f q 30 0 0 30 20 740 cm /Im1 Do Q";
    const image = "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8";
    const editor = open(`${ground} ${beside} ${CONTENT}`, { 12: [image, "x"] }, "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Im1 12 0 R >> >>");
    const bytes = editor.doc.save();
    const drawings = () => {
      const doc = PdfDocument.load(editor.doc.rewrite());
      return doc.getPages().map((p) => {
        const text = new DocumentEditor(doc).extractor.page(p.dict);
        return [text.shapes.map((x) => x.box.map(round)), text.images.map((x) => x.box!.map(round))];
      });
    };
    const all = [[[0, 0, 600, 800], [80, 0, 80, 800], [500, 700, 550, 750]], [[90, 0, 490, 780], [20, 740, 50, 770]]];
    expect(drawings()).toEqual([all]);
    expect(insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, added: 1, sent: 12, sheets: { before: 1, after: 2 } });
    expect(saved(editor)).toEqual([[...TOP, "24:pppp qqqq rrrr ssss"], ["60:Last line"]]);
    // 続きのページにも、地の色と下地の画像（元のページと同じ所に、同じ命令で）。ほかのものは、元のページにだけ
    expect(drawings()).toEqual([all, [[[0, 0, 600, 800]], [[90, 0, 490, 780]]]]);
    // 編集器の見る1枚の上では、地は1つ（元のページのもの）：続きのページの分を、ものとして数えない
    expect(editor.page(0).text.shapes).toHaveLength(3);
    expect(editor.page(0).text.images).toHaveLength(2);
    // 続きのページの行を直しても、地は、そのまま
    expect(insert(editor, "Last line", "The ")).toMatchObject({ changed: true });
    expect(saved(editor)).toEqual([[...TOP, "24:pppp qqqq rrrr ssss"], ["60:The Last line"]]);
    expect(drawings()).toEqual([all, [[[0, 0, 600, 800]], [[90, 0, 490, 780]]]]);
    // 足したものを消す：ページも、文書も、元に戻る
    let page = editor.page(0);
    expect(page.edit(find(page, "The Last"), find(page, "The Last", 4), "")).toMatchObject({ changed: true });
    page = editor.page(0);
    expect(page.edit(find(page, "nnnn oo", 7), find(page, "ssss", 4), "")).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
    expect(drawings()).toEqual([all]);
    expect(editor.doc.save()).toEqual(bytes);
  });

  it("does not divide a page from a column that is followed by another", () => {
    // 2つの欄（左 100〜、右 300〜。どちらも 60〜12）。左の欄の続きを次のページへ送ると、読む順が、左の欄 → 次の
    // ページ → 右の欄、になる：分けずに、ページの下で止まる（足す行が収まらなければ、断る）
    const RIGHT = ["Right column one", "Right column two", "Right column three", "Right column four", "Right column five"];
    const content = `${CONTENT} ${stack(300, 60, RIGHT)}`;
    const editor = open(content);
    expect(editor.page(0).paragraphs.map((p) => p.map((i) => lineText(editor.page(0).lines[i]!)))).toEqual([BODY, ["Last line"], RIGHT]);
    const r = insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(r).toMatchObject({ changed: true, added: 1, sent: 0, held: "page" });
    expect([r.sheets, editor.doc.getPages().length]).toEqual([undefined, 1]);
    expect(insert(editor, "ssss", " tttt uuuu vvvv wwww xxxx", 4)).toMatchObject({ changed: false, refused: "room", held: "page" });
    // 最後の欄（右）からは、分ける：左の欄は、元のページに残る
    const right = open(content);
    expect(insert(right, "five", " and six and seven and eight", 4)).toMatchObject({ changed: true, sheets: { before: 1, after: 2 } });
    const pages = saved(right);
    expect(pages).toHaveLength(2);
    expect(pages[0]!.join(" ")).toContain("Last line");
    expect(pages[1]!.join(" ")).not.toContain("Last line");
    expect(pages.flat().join(" ")).toContain("eight");
    // 右の欄を分けた後でも、左の欄は、同じに直せる（左の欄のものは、元のページに残る）：直す順によらない
    expect(insert(right, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, added: 1, sent: 0, held: "page", sheets: { before: 2, after: 2 } });
    const left = open(content);
    insert(left, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(insert(left, "five", " and six and seven and eight", 4)).toMatchObject({ changed: true, sheets: { before: 1, after: 2 } });
    expect(drawn(left)).toEqual(drawn(right));
    expect(saved(left)[0]).toEqual(expect.arrayContaining(["24:pppp qqqq rrrr ssssRight column four", "12:Last lineRight column five and"]));
  });

  it("sends the things of a column that is followed by another down its own page, while the last column goes on to the added page", () => {
    // 左の欄の段落の下に、ページの下まで場所がある：左の欄の行は、元のページの上で送られ、右の欄（最後の欄）の続きは、
    // 続きのページへ。どちらを先に直しても、同じ
    const RIGHT = ["Right column one", "Right column two", "Right column three", "Right column four", "Right column five"];
    const content = `${stack(100, 60, BODY.slice(0, 2))} BT /F2 10 Tf 100 24 Td (Left end) Tj ET ${stack(300, 60, RIGHT)}`;
    const growLeft = (e: DocumentEditor) => insert(e, "iiiiiii", " kkkk llll mmmm nnnn", 7);
    const growRight = (e: DocumentEditor) => insert(e, "five", " and six and seven and eight", 4);
    const [lr, rl] = [open(content), open(content)];
    // 左：「Left end」は、本文の下の端（10）を越えて、ページの下の端までの間へ（次のページへは行かない）
    expect(growLeft(lr)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect([lr.page(0).sheetCount, saved(lr)[0]!.includes("12:Left endRight column five")]).toEqual([1, true]);
    expect(growRight(lr)).toMatchObject({ changed: true, sheets: { before: 1, after: 2 } });
    expect(growRight(rl)).toMatchObject({ changed: true, sheets: { before: 1, after: 2 } });
    expect(growLeft(rl)).toMatchObject({ changed: true, added: 1, sent: 12, sheets: { before: 2, after: 2 } });
    expect(drawn(rl)).toEqual(drawn(lr));
    const pages = saved(lr);
    expect(pages).toHaveLength(2);
    expect(pages[0]!.join(" ")).toContain("Left end");
    expect(pages[1]!.join(" ")).not.toContain("Left end");
    // 戻すと、元の文書
    const bytes = open(content).doc.save();
    while (rl.undo());
    expect(rl.doc.save()).toEqual(bytes);
  });

  it("leaves the lines waiting when what follows cannot be divided onto the added page", () => {
    // 段落の下に、背の高い図（100〜200、40〜100）と、最後の行。図の横（左の余白）に、流れの外の行（Note：30）。
    // 1行目・2行目は送れる（最後の行は続きのページへ、図は元のページの上で）。3行目で、図が本文の下の端を越える：
    // 図を続きのページへ送ると、切れ目が、流れの外の行（Note）より上に来る。分けられない：行は、足したまま待つ
    const content = `${stack(100, 160, BODY)} 100 40 100 60 re f BT /F2 10 Tf 100 12 Td (Last line) Tj ET BT /F2 10 Tf 20 30 Td (Note) Tj ET`;
    const editor = open(content);
    const figure = () => editor.page(0).text.shapes[0]!.box.map(round);
    expect(insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, added: 1, sent: 12, sheets: { before: 1, after: 2 } });
    expect(insert(editor, "ssss", " tttt uuuu vvvv wwww", 4)).toMatchObject({ changed: true, added: 1, sent: 12, sheets: { before: 2, after: 2 } });
    expect(figure()).toEqual([100, 16, 200, 76]);
    const before = drawn(editor);
    const r = insert(editor, "wwww", " xxxx yyyy zzzz", 4);
    expect(r).toMatchObject({ changed: true, added: 1, sent: 0, held: "split", overlap: false, sheets: { before: 2, after: 2 } });
    expect(figure()).toEqual([100, 16, 200, 76]);
    expect(saved(editor)).toEqual([["160:aaaa bbbb cccc dddd eeee", "148:ffff gggg hhhh iiiiiii", "136:kkkk llll mmmm nnnn oo", "124:pppp qqqq rrrr ssss tttt", "112:uuuu vvvv wwww xxxx yyyy", "100:zzzz", "30:Note"], ["160:Last line"]]);
    // 足す行が、図に重なるところまで来たら、断る（理由は、分けられないこと）
    expect(insert(editor, "zzzz", " 1111 2222 3333 4444 5555", 4)).toMatchObject({ changed: true, added: 1, sent: 0, held: "split" });
    expect(insert(editor, "5555", " 6666 7777 8888 9999 0000", 4)).toMatchObject({ changed: false, refused: "room", overlap: true, held: "split" });
    // 足した行を消すと、送ってあった所に戻る
    expect(remove(editor, " xxxx", "5555")).toMatchObject({ changed: true });
    expect(drawn(editor)).toEqual(before);
  });

  it("falls back to an edit within the page when the pages cannot be written", () => {
    // 最後の行は、大きな字の形（描画モード 7）で切り抜いた中に描いてある：切り抜く字は元のページに残り、行だけを
    // 続きのページへは写せない（sheets.ts）。ページを分けずに、やり直す：流れは、ページの下で止まる
    const clipped = `${stack(100, 60, BODY)} q BT /F2 300 Tf 7 Tr 50 100 Td (O) Tj ET BT /F2 10 Tf 0 Tr 100 12 Td (Last line) Tj ET Q`;
    const editor = open(clipped);
    const r = insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(r).toMatchObject({ changed: true, added: 1, sent: 0, held: "page" });
    expect([r.sheets, editor.revision, editor.doc.getPages().length]).toEqual([undefined, 1, 1]);
    // 取り消しの単位も、1つ
    expect([editor.undo(), editor.canUndo]).toEqual([true, false]);
  });
});
