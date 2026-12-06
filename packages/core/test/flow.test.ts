// 後ろに続くものを送る（src/edit/flow.ts と、段落の編集 PageEditor.edit）。等幅の Courier（10pt で1字 6pt、行送り 12）で
// 組んだページで、段落の行が増えた・減ったときに、何が一緒に動き、何が動かず、どこで止まるかを確かめる。
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, PdfStream, lineText, type EditResult, type PageEditor, type PdfObject } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { COURIER, HELVETICA, contentOf, open, type Objects } from "./helpers/edit";

/** 行を、行送り 12 で積む（1つのテキストオブジェクト。行ごとに Td） */
const stack = (x: number, y: number, lines: readonly string[], font = "F2", size = 10) =>
  `BT /${font} ${size} Tf ${x} ${y} Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l.replace(/[()\\]/g, "\\$&")}) Tj`).join(" ")} ET`;
const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
/** 語 word の最初の字の位置 */
const where = (editor: DocumentEditor, word: string, page = 0): [number, number] => {
  const chars = editor.page(page).text.chars;
  const text = chars.map((c) => c.text).join("");
  const i = text.indexOf(word);
  expect(i, word).toBeGreaterThanOrEqual(0);
  return [round(chars[i]!.matrix[4]), round(chars[i]!.matrix[5])];
};
const find = (page: PageEditor, text: string, offset = 0) => {
  const line = page.lines.findIndex((l) => lineText(l).includes(text));
  expect(line, text).toBeGreaterThanOrEqual(0);
  return { line, index: lineText(page.lines[line]!).indexOf(text) + offset };
};
/** find の前（offset で後ろへ）に text を入れる */
const insert = (editor: DocumentEditor, before: string, text: string, offset = 0, page = 0): EditResult => {
  const p = editor.page(page);
  const at = find(p, before, offset);
  return p.edit(at, at, text);
};
/** from の始まりから to の終わりまでを消す */
const remove = (editor: DocumentEditor, from: string, to: string): EditResult => {
  const page = editor.page(0);
  return page.edit(find(page, from), find(page, to, to.length), "");
};
/** 1字ずつ打つ */
const type = (editor: DocumentEditor, before: string, text: string, offset = 0): EditResult[] => {
  let at = find(editor.page(0), before, offset);
  const out: EditResult[] = [];
  for (const ch of text) {
    const r = editor.page(0).edit(at, at, ch);
    expect(r.position, ch).toBeTruthy();
    at = r.position!;
    out.push(r);
  }
  return out;
};
/** 字（空白でないもの）と位置 */
const ink = (editor: DocumentEditor, page = 0) =>
  editor.page(page).text.chars.filter((c) => c.text.trim() !== "").map((c) => [c.text, Math.round(c.matrix[4] * 1e6) / 1e6, Math.round(c.matrix[5] * 1e6) / 1e6]);
/** 段落ごとの行の文字列 */
const read = (editor: DocumentEditor) => {
  const page = editor.page(0);
  return page.paragraphs.map((p) => p.map((i) => lineText(page.lines[i]!)));
};

// 幅 24 字（144pt。100〜244）の、右をそろえない段落。どの行も、次の行の最初の語は入らない。行は 700・688・676・664
const BODY = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];
const body = stack(100, 700, BODY);
/** 1行ぶん増やす（"tttt uuuu" が 652 の行になる）・2行ぶん・3行ぶん */
const ONE = " rrrr ssss tttt uuuu";
const TWO = `${ONE} vvvv wwww xxxx yyyy zzzz`;
const THREE = `${TWO} AAAA BBBB CCCC DDDD EEEE`;
// 1行空けて続く段落（640・628）と、見出し（600）
const NEXT = ["Second paragraph goes", "on here."];
const next = `${stack(100, 640, NEXT)} BT /F2 10 Tf 100 600 Td (Heading) Tj ET`;

describe("sending what follows a paragraph", () => {
  it("moves what follows down by the lines the paragraph grows, keeping the spacing", () => {
    const editor = open(`${body} ${next}`);
    const content = contentOf(editor);
    const before = ink(editor);
    const r = insert(editor, "qqqq.", ONE, 5);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(r.held).toBeUndefined();
    // 送ったかたまり：見えるものを囲む矩形（送る前の位置）と、送った向きと長さ。画面は、ページの画のこの矩形を移す
    const blocks = (r.moved ?? []).map((m) => ({ quad: m.quad.map((p) => p.map(round)), by: m.by.map(round) }));
    expect(blocks).toEqual([
      { quad: [[100, 648], [226, 648], [226, 626], [100, 626]], by: [0, -12] },
      { quad: [[100, 608], [142, 608], [142, 598], [100, 598]], by: [0, -12] },
    ]);
    expect(where(editor, "tttt")).toEqual([100, 652]);
    expect(where(editor, "Second")).toEqual([100, 628]);
    expect(where(editor, "on here")).toEqual([100, 616]);
    expect(where(editor, "Heading")).toEqual([100, 588]);
    // 送った行の字は、行の向きには1つも動かない。行と段落は、元のまま読める
    const moved = new Map(before.map(([t, x, y]) => [`${t}/${x}/${y}`, true]));
    for (const [t, x, y] of ink(editor).filter(([, , y]) => (y as number) < 640)) expect(moved.has(`${t}/${x}/${(y as number) + 12}`), `${t} at ${x}, ${y}`).toBe(true);
    expect(read(editor)).toEqual([[...BODY.slice(0, 3), "pppppp qqqq. rrrr ssss ", "tttt uuuu"], NEXT, ["Heading"]]);
    // 足した行は、落ち着いた行：次の編集でも、知らせない。送ったものは、もう動かない
    expect(insert(editor, "bbbb", "b")).toMatchObject({ changed: true, added: 0, overlap: false, sent: 0 });
    expect(where(editor, "Second")).toEqual([100, 628]);
    // 送った段落も、そのまま編集できる
    expect(insert(editor, "on here", "X")).toMatchObject({ changed: true, sent: 0 });
    expect(where(editor, "Xon")).toEqual([100, 616]);
    // 取り消すと、元のバイト列
    expect(editor.undo() && editor.undo() && editor.undo()).toBe(true);
    expect(contentOf(editor)).toBe(content);
  });

  it("moves what follows up again when the paragraph loses lines", () => {
    const editor = open(`${body} ${next}`);
    const before = ink(editor);
    insert(editor, "qqqq.", TWO, 5);
    expect(where(editor, "Second")).toEqual([100, 616]);
    // 1行ぶん消す：1行ぶん戻る
    expect(remove(editor, " vvvv", "zzzz")).toMatchObject({ changed: true, sent: -12, overlap: false });
    expect(where(editor, "Second")).toEqual([100, 628]);
    // すべて消す：元の位置
    expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
    expect(ink(editor)).toEqual(before);
    // 元の行が減っても、同じだけ上がる
    expect(remove(editor, "kkkk", "nnnn oo")).toMatchObject({ changed: true, sent: -12 });
    expect(where(editor, "pppppp")).toEqual([100, 676]);
    expect(where(editor, "Second")).toEqual([100, 652]);
    expect(where(editor, "Heading")).toEqual([100, 612]);
  });

  it("sends the same whether the text is typed character by character or inserted at once", () => {
    const once = open(`${body} ${next}`);
    insert(once, "qqqq.", TWO, 5);
    const typed = open(`${body} ${next}`);
    const steps = type(typed, "qqqq.", TWO, 5);
    expect(ink(typed)).toEqual(ink(once));
    expect(steps.reduce((sum, r) => sum + (r.sent ?? 0), 0)).toBe(24);
    expect(steps.every((r) => !r.overlap && r.held === undefined)).toBe(true);
    // 1字ずつ消しても、同じだけ戻る
    const start = ink(open(`${body} ${next}`));
    let at = find(typed.page(0), "zzzz", 4);
    for (let k = 0; k < TWO.length; k++) at = typed.page(0).erase(at, -1).position!;
    expect(ink(typed)).toEqual(start);
  });

  it("leaves the column beside the paragraph where it is", () => {
    const beside = stack(300, 700, ["Right column, first line", "second line of it, and", "the third line, and so", "on to the fourth, and", "the fifth line, and", "the sixth line of it,", "and the seventh line."]);
    const editor = open(`${body} ${next} ${beside}`);
    const right = ink(editor).filter(([, x]) => (x as number) >= 300);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(where(editor, "Second")).toEqual([100, 628]);
    expect(ink(editor).filter(([, x]) => (x as number) >= 300)).toEqual(right);
  });

  it("moves the items of a row together, and holds a row that also belongs to the column beside", () => {
    // 見出しと値の行（線のない表）：値は、段落の列の外にある
    const rows = "BT /F2 10 Tf 100 640 Td (Name:) Tj 180 0 Td (Alice) Tj -180 -12 Td (Age:) Tj 180 0 Td (30) Tj ET";
    const editor = open(`${body} ${rows}`);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "Name:"), where(editor, "Alice"), where(editor, "Age:"), where(editor, "30")]).toEqual([[100, 628], [280, 628], [100, 616], [280, 616]]);
    // 値の上に、段落の横から続く別の段がある：行は、その段のものでもある。送らない
    const column = stack(280, 700, ["Right", "column", "going", "down", "to"]);
    const held = open(`${body} ${rows} ${column}`);
    const r = insert(held, "qqqq.", TWO, 5);
    expect(r).toMatchObject({ changed: true, added: 2, overlap: true, sent: 0, held: "held" });
    expect([where(held, "Name:"), where(held, "Alice"), where(held, "Age:"), where(held, "30"), where(held, "to")]).toEqual([[100, 640], [280, 640], [100, 628], [280, 628], [280, 652]]);
  });

  it("sends nothing while the paragraph grows beside a taller item of its own row", () => {
    // 見出し（4行）と、その横の段落（2行）：段落が見出しの下の端を越えるまで、後ろは動かない
    const label = stack(40, 700, ["Notes", "(see", "the", "list)"]);
    const value = stack(100, 700, ["aaaa bbbb cccc dddd eeee", "ffff gggg."]);
    const after = "BT /F2 10 Tf 40 640 Td (Following line of text) Tj ET";
    const editor = open(`${label} ${value} ${after}`);
    // 3行目・4行目は、見出しの横に収まる
    expect(insert(editor, "gggg.", " hhhh iiii jjjj kkkk llll", 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect(insert(editor, "llll", " mmmm nnnn oooo pppp qqqq", 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect(where(editor, "Following")).toEqual([40, 640]);
    // 5行目は、見出しの下の端より1行ぶん下：その分だけ送る
    expect(insert(editor, "qqqq", " rrrr ssss tttt uuuu vvvv", 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(where(editor, "tttt")).toEqual([100, 652]);
    expect(where(editor, "Following")).toEqual([40, 628]);
  });

  it("moves what spans two columns only as far as the lower of the columns above it pushes", () => {
    // 左の段（段落。下の端 662.43）と、右の段（2行ぶん長い。下の端 638.43）。その下に、両方の段にまたがる見出し（604）
    const right = stack(300, 700, ["Right column, first line", "second line of it, and", "the third line, and so", "on to the fourth, and", "the fifth line, and", "the sixth line of it."]);
    const heading = "BT /F2 10 Tf 100 604 Td (A heading across both of the columns above it) Tj ET";
    const page = `${body} ${right} ${heading}`;
    // 見出しは、右の段に支えられている：左の段が右の段の下の端まで伸びる間（2行ぶん）は、動かない
    const editor = open(page);
    expect(insert(editor, "qqqq.", TWO, 5)).toMatchObject({ changed: true, added: 2, overlap: false, sent: 0 });
    expect(where(editor, "A heading")).toEqual([100, 604]);
    // そこから先は、左の段に支えられる：伸びた分だけ動く
    expect(insert(editor, "zzzz", " AAAA BBBB CCCC DDDD EEEE", 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(where(editor, "A heading")).toEqual([100, 592]);
    // まとめて入れても、1字ずつ打っても、同じ
    const once = open(page);
    expect(insert(once, "qqqq.", THREE, 5)).toMatchObject({ changed: true, added: 3, overlap: false, sent: 12 });
    expect(ink(once)).toEqual(ink(editor));
    const typed = open(page);
    type(typed, "qqqq.", THREE, 5);
    expect(ink(typed)).toEqual(ink(editor));
    // 縮むときも同じ：右の段の下の端より上へは、上がらない
    expect(remove(once, "kkkk", "EEEE")).toMatchObject({ changed: true, sent: -12 });
    expect(read(once)[0]!.map((l) => l.trimEnd())).toEqual(BODY.slice(0, 2));
    expect(where(once, "A heading")).toEqual([100, 604]);
    expect(ink(once).filter(([, x]) => (x as number) >= 300)).toEqual(ink(open(page)).filter(([, x]) => (x as number) >= 300));
  });

  it("moves the columns below a block that spans them as one, with the heading at the top of one of them", () => {
    // 段落（200〜344）の下に、同じ高さから始まる2つの段：左（60〜）は見出しから、右（330〜）は本文から。
    // 見出しは、段落の列（200〜344）に掛からないが、2つの段は、間を横に切れない1つのまとまり：一緒に動く
    const title = stack(200, 700, BODY);
    const left = `BT /F2 10 Tf 60 640 Td (Abstract) Tj ET ${stack(60, 622, ["Left column, first line.", "second line of the left", "and the third one here."])}`;
    const right = stack(330, 640, ["Right column begins", "level with the head", "of the left column,", "and goes on below."]);
    const editor = open(`${title} ${left} ${right}`);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "Abstract"), where(editor, "Left column"), where(editor, "and the third"), where(editor, "Right column"), where(editor, "and goes on")]).toEqual([[60, 628], [60, 610], [60, 586], [330, 628], [330, 592]]);
    // 縮むときも、一緒に上がる
    expect(remove(editor, "kkkk", "uuuu")).toMatchObject({ changed: true, sent: -36 });
    expect([where(editor, "Abstract"), where(editor, "Left column"), where(editor, "Right column")]).toEqual([[60, 664], [60, 646], [330, 664]]);
  });

  it("moves an item beside a later line of what it sends along with it", () => {
    // 次の段落の2行目（628）の横、列（100〜244）の外に、項目（Note）。同じ行のもの：段落と一緒に動く
    const editor = open(`${body} ${stack(100, 640, NEXT)} BT /F2 10 Tf 40 628 Td (Note) Tj ET`);
    expect(read(editor).slice(1)).toEqual([NEXT, ["Note"]]);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "Second"), where(editor, "on here"), where(editor, "Note")]).toEqual([[100, 628], [100, 616], [40, 616]]);
  });

  it("sends a line together with the copy of it that is drawn again later", () => {
    // 見出し（640）を、文をひととおり描いた後で、もう一度重ねて描く（別の色の重ね・太字に見せる重ね）。
    // 後の字は、どの行にも入らない：先の字と一緒に送らないと、元の場所に残る
    const heading = "BT /F2 10 Tf 100 640 Td (Heading) Tj ET";
    const editor = open(`${body} ${heading} BT /F2 10 Tf 100 600 Td (Last line.) Tj ET 0.2 g ${heading}`);
    const copies = () => editor.page(0).text.chars.filter((c) => c.text === "H").map((c) => [round(c.matrix[4]), round(c.matrix[5])]);
    expect(copies()).toEqual([[100, 640], [100, 640]]);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(copies()).toEqual([[100, 628], [100, 628]]);
    expect(where(editor, "Last line")).toEqual([100, 588]);
    expect(read(editor).slice(1)).toEqual([["Heading"], ["Last line."]]);
    expect(editor.undo()).toBe(true);
    expect(copies()).toEqual([[100, 640], [100, 640]]);
    // その行を直すときも、2つとも直る
    expect(insert(editor, "Heading", "X", 7)).toMatchObject({ changed: true });
    expect(editor.page(0).text.chars.filter((c) => c.text === "X").map((c) => [round(c.matrix[4]), round(c.matrix[5])])).toEqual([[142, 640], [142, 640]]);
    expect(read(editor).slice(1)).toEqual([["HeadingX"], ["Last line."]]);
  });

  it("sends the blank lines among what it sends", () => {
    // 次の段落（640）と見出し（600）の間に、空白だけの行（620）。何も描かないので、行としては読まれないが、流れの中にある
    const blank = "BT /F2 10 Tf 100 620 Td (   ) Tj ET";
    const editor = open(`${body} ${stack(100, 640, NEXT)} ${blank} BT /F2 10 Tf 100 600 Td (Heading) Tj ET`);
    const blanks = () => editor.page(0).text.chars.filter((c) => c.text === " " && round(c.matrix[4]) === 100).map((c) => round(c.matrix[5]));
    expect(blanks()).toEqual([620]);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "Second"), where(editor, "Heading")]).toEqual([[100, 628], [100, 588]]);
    expect(blanks()).toEqual([608]);
    expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
    expect(blanks()).toEqual([620]);
  });

  it("holds a row when the column beside the paragraph runs through it", () => {
    // 右の段（360〜）は、段落の横（700）から下（640）まで続く。その最後の行と同じ高さに、段落の下の項目（Label）と、
    // 段の向こうの値（value）：1つの行で、間に右の段の行がある。右の段は流れのものではないので、行も動かさない
    const title = stack(200, 700, BODY);
    const right = stack(360, 700, ["Right column begins", "beside the paragraph", "and goes on beside", "it and below it, on", "and on, line by line,", "down to this line."]);
    const row = (y: number) => `BT /F2 10 Tf 200 ${y} Td (Label) Tj 300 0 Td (value) Tj ET`;
    const editor = open(`${title} ${right} ${row(640)}`);
    expect(insert(editor, "qqqq.", THREE, 5)).toMatchObject({ changed: true, added: 3, sent: 0, held: "held" });
    expect([where(editor, "Label"), where(editor, "value"), where(editor, "Right column"), where(editor, "down to")]).toEqual([[200, 640], [500, 640], [360, 700], [360, 640]]);
    // 行が、右の段の下の端（638.43）より下にあれば、別のもの：段の下の端に支えられた行として、足りない分だけ送る
    // （段落の下の端は 662.43 → 626.43。段の下の端を 12 越える）
    const apart = open(`${title} ${right} ${row(628)}`);
    expect(insert(apart, "qqqq.", THREE, 5)).toMatchObject({ changed: true, added: 3, overlap: false, sent: 12 });
    expect([where(apart, "Label"), where(apart, "value"), where(apart, "down to")]).toEqual([[200, 616], [500, 616], [360, 640]]);
  });

  it("does not lift what follows above the text beside the last line of the paragraph", () => {
    // 段落の最後の行（676）の横に、別の欄の字（121.7）。行が減っても、下の行（664）は、その下の端より上へ上げない
    const table = `${stack(100, 700, ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll."])} BT /F2 10 Tf 214 676 Td (121.7) Tj ET BT /F2 10 Tf 106 664 Td (13.0x) Tj 90 0 Td (13.5x) Tj ET`;
    const editor = open(table);
    expect(read(editor).slice(0, 2)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll."], ["121.7"]]);
    const page = editor.page(0);
    const r = page.edit(find(page, "iiiiiii", 7), find(page, "llll.", 5), "");
    expect(r).toMatchObject({ changed: true, sent: 0 });
    expect(read(editor)[0]).toEqual(["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii"]);
    expect([where(editor, "121.7"), where(editor, "13.0x"), where(editor, "13.5x")]).toEqual([[214, 676], [106, 664], [196, 664]]);
  });

  it("stops at what cannot be moved, sends as many lines as fit before it, and tells what stopped it", () => {
    // 動かせない罫線（610。パターンで引いた線：パターンは、線を動かしても動かない）の上に、1行（640）。行の下の端
    // （638.43）から罫線まで 28.43：2行ぶんは送れる
    const rule = "/Pattern CS /P1 SCN 0 w 100 610 m 244 610 l S";
    const line = "BT /F2 10 Tf 100 640 Td (Caption) Tj ET";
    const editor = open(`${body} ${line} ${rule}`);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(where(editor, "Caption")).toEqual([100, 628]);
    expect(editor.undo()).toBe(true);
    // 3行ぶん：2行ぶんだけ送り、3行目は足したまま（送った行の上の空きに入るので、重ならない）
    const r = insert(editor, "qqqq.", THREE, 5);
    expect(r).toMatchObject({ changed: true, added: 3, overlap: false, sent: 24, held: "fixed" });
    expect(where(editor, "Caption")).toEqual([100, 616]);
    expect(where(editor, "DDDD")).toEqual([100, 628]);
    // 1字ずつ打っても、同じ
    const typed = open(`${body} ${line} ${rule}`);
    const steps = type(typed, "qqqq.", THREE, 5);
    expect(ink(typed)).toEqual(ink(editor));
    expect(steps[steps.length - 1]).toMatchObject({ held: "fixed" });
    // 足したままの行がある間は、知らせ続ける。なくなれば、知らせない
    expect(insert(editor, "bbbb", "b")).toMatchObject({ changed: true, held: "fixed" });
    const back = remove(editor, " AAAA", "EEEE");
    expect(back).toMatchObject({ changed: true, sent: 0 });
    expect(back.held).toBeUndefined();
    expect(where(editor, "Caption")).toEqual([100, 616]);
  });

  it("does not send past the bottom of the page", () => {
    const low = stack(100, 60, BODY.slice(0, 3));
    const editor = open(`${low} BT /F2 10 Tf 100 12 Td (Last line) Tj ET`);
    // 最後の行（12）は、1行ぶん下がるとページの外
    const r = insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0, held: "page" });
    expect(r.outside).toBeUndefined();
    expect(r.moved).toBeUndefined();
    expect(where(editor, "Last")).toEqual([100, 12]);
  });

  it("tells when the lines it adds leave the page", () => {
    // ページの下の端の近くの段落（36・24）。下に続くものはない
    const editor = open(stack(100, 36, BODY.slice(0, 2)));
    // 1行ぶん（12）は、ページの中
    const one = insert(editor, "iiiiiii", " kkkk llll mmmm nnnn oo", 7);
    expect(one).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect(one.outside).toBeUndefined();
    // 次の行（0）は、下の端から出る：重なるものはないが、描いても切れる
    const two = insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(two).toMatchObject({ changed: true, added: 1, overlap: false, outside: true, sent: 0, held: "page" });
    expect(where(editor, "pppp")).toEqual([100, 0]);
    // ほかの所を直しても、出ている間は知らせ続ける。行が戻れば、知らせない
    expect(insert(editor, "oo", "X", 2)).toMatchObject({ changed: true, added: 0, outside: true });
    const back = remove(editor, "pppp", "ssss");
    expect(back).toMatchObject({ changed: true, overlap: false });
    expect(back.outside).toBeUndefined();
    expect(read(editor).map((p) => p.map((l) => l.trimEnd()))).toEqual([["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn ooX"]]);
  });

  it("keeps a paragraph within the frame drawn around it", () => {
    // 枠（650〜720）の中の段落。枠の下の文は、別のもの
    const frame = "90 650 170 70 re S";
    const outside = "BT /F2 10 Tf 100 636 Td (Outside the frame) Tj ET";
    const editor = open(`${frame} ${body} ${outside}`);
    // 1行ぶん（652。下の端 650.43）は、枠の中に収まる
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    // 次の行は、枠の外へ出る：枠の下の文は送らない
    const r = insert(editor, "uuuu", " vvvv wwww xxxx yyyy zzzz", 4);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: true, sent: 0, held: "container" });
    expect(where(editor, "Outside")).toEqual([100, 636]);
  });

  it("leaves what is at the same place on every page where it is", () => {
    const pages = (count: number) => {
      const b = new PdfBuilder();
      b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
      b.obj(2, `<< /Type /Pages /Kids [${Array.from({ length: count }, (_, p) => `${20 + 2 * p} 0 R`).join(" ")}] /Count ${count} >>`);
      b.obj(10, HELVETICA);
      b.obj(11, COURIER);
      for (let p = 0; p < count; p++) {
        b.obj(20 + 2 * p, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${21 + 2 * p} 0 R /Resources << /Font << /F1 10 0 R /F2 11 0 R >> >> >>`);
        const text = p === 0 ? stack(100, 132, BODY) : stack(100, 700, ["Another page", "of the document."]);
        // 柱の上の罫線（80.5）も、どのページにも同じ所に
        b.stream(21 + 2 * p, "", enc(`${text} 0 w 100 80.5 m 500 80.5 l S BT /F2 10 Tf 100 72 Td (Report of the year) Tj 300 0 Td (Page ${p + 1}) Tj ET`));
      }
      b.xrefTable(`<< /Size ${22 + 2 * count} /Root 1 0 R >>`);
      return new DocumentEditor(PdfDocument.load(b.bytes()));
    };
    const rule = (editor: DocumentEditor) => editor.page(0).text.shapes.map((x) => x.box.map(round));
    // 1ページだけの文書：下の罫線（80.5）と行（72）は、後ろに続くもの
    const single = pages(1);
    expect(insert(single, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(single, "Report"), where(single, "Page 1")]).toEqual([[100, 60], [400, 60]]);
    expect(rule(single)).toEqual([[100, 68.5, 500, 68.5]]);
    // 次のページにも同じ所にある：柱とページ番号と、その罫線。動かさない
    const editor = pages(2);
    expect(editor.page(0).pinned().size).toBe(2);
    expect(editor.page(0).pinnedGraphics(0).size).toBe(1);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    const r = insert(editor, "uuuu", " vvvv wwww xxxx yyyy zzzz", 4);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: true, sent: 0, held: "pinned" });
    expect([where(editor, "Report"), where(editor, "Page 1")]).toEqual([[100, 72], [400, 72]]);
    expect(rule(editor)).toEqual([[100, 80.5, 500, 80.5]]);
  });

  it("reads what follows where it was before it was sent, whatever it comes to stand beside", () => {
    // 下の行（640）は、送った先（628）で、隣の段の行（628）と同じ高さに並ぶ：送った後の配置から読み直すと、2つは
    // 横に並ぶ項目に見える。流れは、送る前の配置で読んだまま覚える：消せば、送ったものだけが、元の位置に戻る
    for (const x of [262, 300]) {
      const editor = open(`${body} BT /F2 10 Tf 100 640 Td (Left note is quite long) Tj ET BT /F2 10 Tf ${x} 628 Td (Right) Tj 0 -12 Td (column) Tj ET`);
      const before = ink(editor);
      expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect([where(editor, "Left"), where(editor, "Right"), where(editor, "column")]).toEqual([[100, 628], [x, 628], [x, 616]]);
      // もう1行ぶん：同じものを、同じだけ
      expect(insert(editor, "uuuu", TWO.slice(ONE.length), 4)).toMatchObject({ changed: true, added: 1, sent: 12 });
      expect([where(editor, "Left"), where(editor, "Right"), where(editor, "column")]).toEqual([[100, 616], [x, 628], [x, 616]]);
      // 1行ぶん消し、残りも消す
      expect(remove(editor, " vvvv", "zzzz")).toMatchObject({ changed: true, sent: -12 });
      expect([where(editor, "Left"), where(editor, "Right")]).toEqual([[100, 628], [x, 628]]);
      expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
      expect(ink(editor)).toEqual(before);
      // 取り消しても、覚えは一緒に戻る：やり直して消しても、元の位置
      expect(editor.undo() && editor.undo()).toBe(true);
      expect(where(editor, "Left")).toEqual([100, 616]);
      expect(remove(editor, " rrrr", "zzzz")).toMatchObject({ changed: true, sent: -24 });
      expect(ink(editor)).toEqual(before);
    }
  });

  it("sends what follows when the paragraph is broken in two, and takes it back when the parts are joined again", () => {
    const editor = open(`${body} ${next}`);
    const before = ink(editor);
    const places = () => [where(editor, "Second"), where(editor, "Heading")];
    // 行の途中で改行：行が1つ増え、後ろが1行ぶん下がる。すぐにつなげば、元の位置
    expect(insert(editor, "hhhh", "\n")).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(read(editor).slice(0, 2).map((p) => p.length)).toEqual([2, 3]);
    expect(places()).toEqual([[100, 628], [100, 588]]);
    expect(editor.page(0).erase(find(editor.page(0), "hhhh"), -1)).toMatchObject({ changed: true, sent: -12 });
    expect(ink(editor)).toEqual(before);
    // 分けた前の段落に打って行を増やす（後ろの段落ごと、もう1行ぶん下がる）。つなぐと、1行ぶんが残り、消せば元の位置
    insert(editor, "hhhh", "\n");
    expect(insert(editor, "gggg", ONE, 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "hhhh"), ...places()]).toEqual([[100, 664], [100, 616], [100, 576]]);
    expect(editor.page(0).erase(find(editor.page(0), "hhhh"), -1)).toMatchObject({ changed: true, sent: -12 });
    expect(places()).toEqual([[100, 628], [100, 588]]);
    expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
    expect(ink(editor)).toEqual(before);
  });

  it("reads from where things are now once another paragraph has been edited among what it sent", () => {
    // 左の段（段落と、その下の段落）と、右の段（下の端 614.43：左の段より1行ぶん低い）。その下に、両方にまたがる見出し
    const right = stack(300, 700, ["Right column, first line", "second line of it, and", "the third line, and so", "on to the fourth, and", "the fifth line, and", "the sixth line, and", "the seventh, and then", "the eighth line of it."]);
    const page = `${body} ${stack(100, 640, NEXT)} ${right} BT /F2 10 Tf 100 580 Td (A heading across both of the columns above it) Tj ET`;
    const places = (editor: DocumentEditor) => [where(editor, "Second")[1], where(editor, "A heading")[1]];
    {
      // 段落を1行ぶん伸ばす（下の段落が下がり、右の段の下の端に並ぶ：見出しは動かない）。下の段落に行を足す（見出しが
      // 1行ぶん下がる）。段落を、もう1行ぶん伸ばす：見出しは、下の段落に支えられている。1行ぶんだけ下がる
      const editor = open(page);
      const before = ink(editor);
      expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(places(editor)).toEqual([628, 580]);
      expect(insert(editor, "here.", " More words that wrap", 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(places(editor)).toEqual([628, 568]);
      expect(insert(editor, "uuuu", TWO.slice(ONE.length), 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect([...places(editor), where(editor, "wrap")[1]]).toEqual([616, 556, 592]);
      // 段落を元に戻す：下の段落は、足した行ごと戻り、右の段の下の端に並ぶ（見出しは、元の位置）。足した行を消せば、すべて元
      expect(remove(editor, " rrrr", "zzzz")).toMatchObject({ changed: true, sent: -24 });
      expect([...places(editor), where(editor, "wrap")[1]]).toEqual([640, 580, 616]);
      expect(remove(editor, " More", "wrap")).toMatchObject({ changed: true });
      expect(ink(editor)).toEqual(before);
    }
    {
      // 段落を3行ぶん伸ばす（見出しは、右の段の下の端を越えた2行ぶん下がる）。右の段に行を足す（左の段のほうが低い：
      // 見出しは動かない）。段落を元に戻す：見出しは、伸びた右の段に支えられる（元の位置より、1行ぶん下）
      const editor = open(page);
      const before = ink(editor);
      expect(insert(editor, "qqqq.", THREE, 5)).toMatchObject({ changed: true, added: 3, overlap: false, sent: 36 });
      expect(places(editor)).toEqual([604, 556]);
      expect(insert(editor, "of it.", " Final added bit", 6)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
      expect(places(editor)).toEqual([604, 556]);
      expect(remove(editor, " rrrr", "EEEE")).toMatchObject({ changed: true, sent: -36 });
      expect(places(editor)).toEqual([640, 568]);
      expect(remove(editor, "Final", "bit")).toMatchObject({ changed: true, sent: -12 });
      expect(ink(editor)).toEqual(before);
    }
  });

  it("does not send a line to where it would be read as one line with what stays, and sends the rows before it, pasted or typed", () => {
    // 段落の下の行（640。列の幅いっぱい）と、列のすぐ右の、ずっと下の語（580）。5行ぶん送ると、行は語のすぐ左に
    // 並び、1つの行に読まれる（次の編集で、送った行だけを戻せない）：その手前の4行ぶんまでを送る
    const ROW = " vvvv wwww xxxx yyyy zzzz";
    const page = `${body} BT /F2 10 Tf 100 640 Td (Left note is quite long.) Tj ET BT /F2 10 Tf 250 580 Td (Right) Tj ET`;
    const pasted = open(page);
    const before = ink(pasted);
    expect(insert(pasted, "qqqq.", ONE + ROW.repeat(4), 5)).toMatchObject({ changed: true, added: 5, sent: 48, held: "held", overlap: false });
    expect([where(pasted, "Left"), where(pasted, "Right")]).toEqual([[100, 592], [250, 580]]);
    // 1行ずつ足しても、同じ所で止まる
    const typed = open(page);
    const results = [insert(typed, "qqqq.", ONE, 5)];
    for (let k = 0; k < 4; k++) {
      const last = typed.page(0).paragraphs[0]!.at(-1)!;
      const end = { line: last, index: typed.page(0).lines[last]!.elements.length };
      results.push(typed.page(0).edit(end, end, ROW));
    }
    expect(results.map((r) => [r.sent, r.held ?? null])).toEqual([[12, null], [12, null], [12, null], [12, null], [0, "held"]]);
    expect(ink(typed)).toEqual(ink(pasted));
    // もう1行ぶん足すと、語の下へ抜ける（並ばない）。消せば、元の位置
    const last = pasted.page(0).paragraphs[0]!.at(-1)!;
    const end = { line: last, index: pasted.page(0).lines[last]!.elements.length };
    expect(pasted.page(0).edit(end, end, ROW)).toMatchObject({ changed: true, added: 1, sent: 24, overlap: false });
    expect([where(pasted, "Left"), where(pasted, "Right")]).toEqual([[100, 568], [250, 580]]);
    const tail = pasted.page(0).paragraphs[0]!.at(-1)!;
    expect(pasted.page(0).edit(find(pasted.page(0), " rrrr"), { line: tail, index: pasted.page(0).lines[tail]!.elements.length }, "")).toMatchObject({ changed: true, sent: -72 });
    expect(ink(pasted)).toEqual(before);
  });

  it("reads the lines it has sent as what follows, even where the next page has the same line", () => {
    // 段落の下の注記（72）と、その上の罫線（80.5）。次のページには、同じ注記と罫線が、1行ぶん下（60・68.5）にある：
    // 1行ぶん送ると、次のページと同じ所に来る。送ったものは、元の位置で比べる：柱とは読まない
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [20 0 R 22 0 R] /Count 2 >>");
    b.obj(10, HELVETICA);
    b.obj(11, COURIER);
    for (let p = 0; p < 2; p++) {
      b.obj(20 + 2 * p, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${21 + 2 * p} 0 R /Resources << /Font << /F1 10 0 R /F2 11 0 R >> >> >>`);
      const text = p === 0 ? stack(100, 132, BODY) : stack(100, 700, ["Another page", "of the document."]);
      b.stream(21 + 2 * p, "", enc(`${text} 0 w 100 ${80.5 - 12 * p} m 500 ${80.5 - 12 * p} l S BT /F2 10 Tf 100 ${72 - 12 * p} Td (A note under the text) Tj ET`));
    }
    b.xrefTable("<< /Size 24 /Root 1 0 R >>");
    const editor = new DocumentEditor(PdfDocument.load(b.bytes()));
    const rule = () => editor.page(0).text.shapes.map((x) => x.box.map(round));
    expect(editor.page(0).pinned().size + editor.page(0).pinnedGraphics(0).size).toBe(0);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "A note"), rule()]).toEqual([[100, 60], [[100, 68.5, 500, 68.5]]]);
    expect(editor.page(0).pinned().size + editor.page(0).pinnedGraphics(0).size).toBe(0);
    // もう1行ぶん送れて、消せば、元の位置に戻る
    expect(insert(editor, "uuuu", TWO.slice(ONE.length), 4)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect(remove(editor, " rrrr", "zzzz")).toMatchObject({ changed: true, sent: -24 });
    expect([where(editor, "A note"), rule()]).toEqual([[100, 72], [[100, 80.5, 500, 80.5]]]);
  });

  it("stops at text drawn by another content stream that it cannot send whole, and carries text that is not shown along", () => {
    // フォームの描いた字（Drawn by）に、ページの内容の字（a form）が、同じ行で続く：フォームだけを動かすと、行が割れる
    const form: Objects = { 20: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F2 11 0 R >> >>", "BT /F2 10 Tf 100 616 Td (Drawn by) Tj ET"] };
    const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Fm 20 0 R >> >>";
    // 見えない字（描画モード 3）の行が、送る行に重なっている（読み取りの層）
    const hidden = "BT /F2 10 Tf 3 Tr 100 640 Td (Caption) Tj 0 Tr ET";
    const editor = open(`${body} BT /F2 10 Tf 100 640 Td (Caption) Tj ET ${hidden} /Fm Do BT /F2 10 Tf 154 616 Td (a form) Tj ET`, form, resources);
    expect(read(editor).flat().some((l) => l.startsWith("Drawn by") && l.endsWith("a form"))).toBe(true);
    const r = insert(editor, "qqqq.", TWO, 5);
    // フォームの字（上の端 622.29）まで：行の下の端（638.43）から 16.14。1行ぶんだけ送れる
    expect(r).toMatchObject({ changed: true, added: 2, sent: 12, held: "fixed" });
    expect(where(editor, "Drawn")).toEqual([100, 616]);
    const captions = editor.page(0).text.chars.filter((c) => c.text === "C").map((c) => [round(c.matrix[4]), round(c.matrix[5])]);
    expect(captions).toEqual([[100, 628], [100, 628]]);
  });

  describe("shapes and images", () => {
    const IMAGE: [string, string] = ["/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", "x"];
    const FIGURE: [string, string] = ["/Type /XObject /Subtype /Form /BBox [90 560 260 625] /Resources << /Font << /F2 11 0 R >> >>", "0.9 g 100 570 144 50 re f BT /F2 10 Tf 110 600 Td (Inside the figure) Tj ET"];
    const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Im 20 0 R /Fig 21 0 R >> /ExtGState << /Soft << /SMask << /Type /Mask /S /Alpha /G 21 0 R >> >> >> >>";
    const caption = "BT /F2 10 Tf 100 640 Td (Caption) Tj ET";
    const page = (rest: string) => open(`${body} ${caption} ${rest}`, { 20: IMAGE, 21: FIGURE }, resources);
    /** 内容のうち、見出しの行より後ろ */
    const tail = (editor: DocumentEditor) => contentOf(editor).split("ET ").pop();
    const boxes = (editor: DocumentEditor) => [...editor.page(0).text.shapes.map((x) => x.box.map(round)), ...editor.page(0).text.images.map((x) => (x.box ?? []).map(round))];
    /** 1行ぶん増やし、もう1行ぶん増やし、2行ぶんとも消す */
    const grow = (editor: DocumentEditor) => insert(editor, "qqqq.", ONE, 5);
    const more = (editor: DocumentEditor) => insert(editor, "uuuu", TWO.slice(ONE.length), 4);
    const shrink = (editor: DocumentEditor, to = "zzzz") => remove(editor, " rrrr", to);

    it("sends a rule along with the lines, wrapping the path in a translation, and unwraps it on the way back", () => {
      const editor = page("0.5 w 100 610 m 244 610 l S");
      const r = grow(editor);
      expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(r.held).toBeUndefined();
      expect(where(editor, "Caption")).toEqual([100, 628]);
      expect(boxes(editor)).toEqual([[100, 598, 244, 598]]);
      // 経路の命令は元のバイトのまま：前で座標系を移し、後ろで戻す
      expect(tail(editor)).toBe("0.5 w q 1 0 0 1 0 -12 cm 100 610 m 244 610 l S Q");
      // 送ったかたまり：行と、罫線（線の太さを含む）
      expect((r.moved ?? []).map((m) => ({ quad: m.quad.map((p) => p.map(round)), by: m.by.map(round) }))).toEqual([
        { quad: [[100, 648], [142, 648], [142, 638], [100, 638]], by: [0, -12] },
        { quad: [[99.75, 610.25], [244.25, 610.25], [244.25, 609.75], [99.75, 609.75]], by: [0, -12] },
      ]);
      // もう1行ぶん：包む命令は重ねない（移す長さを書き直す）
      expect(more(editor)).toMatchObject({ changed: true, added: 1, sent: 12 });
      expect(tail(editor)).toBe("0.5 w q 1 0 0 1 0 -24 cm 100 610 m 244 610 l S Q");
      // 消せば、元のバイト列に戻る
      expect(shrink(editor)).toMatchObject({ changed: true, sent: -24 });
      expect(tail(editor)).toBe("0.5 w 100 610 m 244 610 l S");
      expect(boxes(editor)).toEqual([[100, 610, 244, 610]]);
      // 取り消しでも
      grow(editor);
      expect(editor.undo()).toBe(true);
      expect(tail(editor)).toBe("0.5 w 100 610 m 244 610 l S");
    });

    it("sends an image by moving the coordinate system of its q…Q group", () => {
      const editor = page("q 40 0 0 40 120 560 cm /Im Do Q");
      expect(grow(editor)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(boxes(editor)).toEqual([[120, 548, 160, 588]]);
      // 平行移動は、まとまりの外の座標系で（画像の空間の小さな数にしない）
      expect(tail(editor)).toBe("q 1 0 0 1 0 -12 cm 40 0 0 40 120 560 cm /Im Do Q");
      more(editor);
      expect(tail(editor)).toBe("q 1 0 0 1 0 -24 cm 40 0 0 40 120 560 cm /Im Do Q");
      shrink(editor);
      expect(tail(editor)).toBe("q 40 0 0 40 120 560 cm /Im Do Q");
    });

    it("adds to a translation the group already has", () => {
      const editor = page("q 1 0 0 1 100 610 cm 0 0 m 144 0 l S Q");
      expect(grow(editor)).toMatchObject({ changed: true, sent: 12 });
      expect(tail(editor)).toBe("q 1 0 0 1 100 598 cm 0 0 m 144 0 l S Q");
      shrink(editor, "uuuu");
      expect(tail(editor)).toBe("q 1 0 0 1 100 610 cm 0 0 m 144 0 l S Q");
    });

    it("moves in the coordinate system the shape is drawn in", () => {
      // 2倍の座標系で引いた線：その座標系で、半分の長さだけ移す
      const editor = page("2 0 0 2 0 0 cm 50 305 m 122 305 l S");
      expect(grow(editor)).toMatchObject({ changed: true, sent: 12 });
      expect(tail(editor)).toBe("2 0 0 2 0 0 cm q 1 0 0 1 0 -6 cm 50 305 m 122 305 l S Q");
      expect(boxes(editor)).toEqual([[100, 598, 244, 598]]);
      // 上下を返した座標系
      const flipped = page("1 0 0 -1 0 800 cm 100 190 m 244 190 l S");
      expect(grow(flipped)).toMatchObject({ changed: true, sent: 12 });
      expect(tail(flipped)).toBe("1 0 0 -1 0 800 cm q 1 0 0 1 0 12 cm 100 190 m 244 190 l S Q");
      expect(boxes(flipped)).toEqual([[100, 598, 244, 598]]);
    });

    it("sends what a clip cuts together with the clip", () => {
      // 窓（100〜200 × 560〜620）より大きい面：窓ごと動かす
      const editor = page("q 100 560 100 60 re W n 0.5 g 80 480 200 200 re f Q");
      expect(grow(editor)).toMatchObject({ changed: true, added: 1, sent: 12 });
      expect(tail(editor)).toBe("q 1 0 0 1 0 -12 cm 100 560 100 60 re W n 0.5 g 80 480 200 200 re f Q");
      const shape = editor.page(0).text.shapes[0]!;
      expect([shape.box.map(round), shape.clip?.map(round)]).toEqual([[80, 468, 280, 668], [100, 548, 200, 608]]);
      shrink(editor, "uuuu");
      expect(tail(editor)).toBe("q 100 560 100 60 re W n 0.5 g 80 480 200 200 re f Q");
    });

    it("does not send what a window outside cuts, and keeps what it sends inside the window", () => {
      // ページに付いた窓（外で設定した切り抜き。560〜620）に切られている面は、動かせない：見出しの行（下の端
      // 638.43）は、面の見える上の端（620）まで 18.43。1行ぶんだけ送れる
      const cut = page("90 560 200 60 re W n 0.5 g 80 480 200 200 re f");
      expect(insert(cut, "qqqq.", TWO, 5)).toMatchObject({ changed: true, added: 2, sent: 12, held: "fixed" });
      expect(where(cut, "Caption")).toEqual([100, 628]);
      expect(tail(cut)).toBe("90 560 200 60 re W n 0.5 g 80 480 200 200 re f");
      // 窓（560〜650）の中に収まっている線（610）は、窓の中でだけ動かせる：窓の下の端まで 49.75。4行ぶんは送れ、
      // 5行ぶんは送れない
      const FOUR = `${THREE} FFFF GGGG HHHH IIII JJJJ`;
      const rule = "90 560 200 90 re W n 0.5 w 100 610 m 244 610 l S";
      const inside = page(rule);
      const four = insert(inside, "qqqq.", FOUR, 5);
      expect(four).toMatchObject({ changed: true, added: 4, sent: 48 });
      expect(four.held).toBeUndefined();
      expect(tail(inside)).toBe("90 560 200 90 re W n 0.5 w q 1 0 0 1 0 -48 cm 100 610 m 244 610 l S Q");
      const outside = page(rule);
      expect(insert(outside, "qqqq.", `${FOUR} KKKK LLLL MMMM NNNN OOOO`, 5)).toMatchObject({ changed: true, added: 5, sent: 48, held: "container" });
    });

    it("sends a form with everything it draws, the text inside it too", () => {
      const editor = page("/Fig Do");
      const r = grow(editor);
      expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(tail(editor)).toBe("q 1 0 0 1 0 -12 cm /Fig Do Q");
      expect(where(editor, "Inside")).toEqual([110, 588]);
      expect(boxes(editor)).toEqual([[100, 558, 244, 608]]);
      expect(read(editor).flat()).toContain("Inside the figure");
      shrink(editor, "uuuu");
      expect(tail(editor)).toBe("/Fig Do");
      expect(where(editor, "Inside")).toEqual([110, 600]);
    });

    it("sends the shapes of the form the paragraph is in, and stops at shapes of the page that draws the form", () => {
      // ページは、フォームを描くだけ。段落・見出し・罫線は、フォームの中
      const inner = `${body} ${caption} 0.5 w 100 610 m 244 610 l S`;
      const form = (below: string): [DocumentEditor, () => string] => {
        const editor = open(`/Fm Do ${below}`, { 30: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F2 11 0 R >> >>", inner] }, "<< /Font << /F2 11 0 R >> /XObject << /Fm 30 0 R >> >>");
        // 書き換えたフォームは、複製：ページの資源から辿る
        const drawn = () => {
          const page = editor.doc.getPages()[0]!.dict;
          const xobjects = editor.doc.resolve((editor.doc.resolve(page.get("Resources")) as PdfDict).get("XObject")) as PdfDict;
          const stream = editor.doc.resolve(xobjects.get("Fm")) as PdfStream;
          return Buffer.from(editor.doc.decodeStream(stream)).toString("latin1").split("ET ").pop()!;
        };
        return [editor, drawn];
      };
      const [editor, drawn] = form("");
      expect(grow(editor)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(drawn()).toBe("0.5 w q 1 0 0 1 0 -12 cm 100 610 m 244 610 l S Q");
      expect(boxes(editor)).toEqual([[100, 598, 244, 598]]);
      expect(contentOf(editor)).toBe("/Fm Do ");
      // ページの内容の罫線（フォームの外。580）は、動かせない：フォームの中の罫線（610）は、そこまで（2行ぶん）
      const [outer, inside] = form("100 580 m 244 580 l S");
      expect(insert(outer, "qqqq.", THREE, 5)).toMatchObject({ changed: true, added: 3, sent: 24, held: "fixed" });
      expect(inside()).toBe("0.5 w q 1 0 0 1 0 -24 cm 100 610 m 244 610 l S Q");
      expect(contentOf(outer)).toBe("/Fm Do 100 580 m 244 580 l S");
    });

    it("stops at shapes whose look is fixed outside what is moved", () => {
      // ソフトマスクを通した図形（マスクは、設定した時点の座標系に付く）・パターンで塗った図形・字と同じ q…Q の中で
      // 切り抜かれた図形
      for (const fixed of ["q /Soft gs q 100 600 144 10 re f Q Q", "/Pattern cs /P1 scn 100 600 144 10 re f", "q 90 590 200 30 re W n 80 600 300 10 re f BT /F2 10 Tf 300 595 Td (x) Tj ET Q"]) {
        const editor = page(fixed);
        // 図形の上の端（610）まで：見出しの行の下の端（638.43）から 28.43。2行ぶんまで
        expect(insert(editor, "qqqq.", THREE, 5), fixed).toMatchObject({ changed: true, added: 3, sent: 24, held: "fixed" });
        expect(tail(editor), fixed).toBe(fixed.split("ET ").pop());
      }
      // マスクを設定した命令ごと動かせるなら、動かす
      const editor = page("q /Soft gs 100 600 144 10 re f Q");
      expect(insert(editor, "qqqq.", THREE, 5)).toMatchObject({ changed: true, added: 3, sent: 36 });
      expect(tail(editor)).toBe("q 1 0 0 1 0 -36 cm /Soft gs 100 600 144 10 re f Q");
    });

    it("sends a table drawn with thin rectangles whole: the borders outside the column and the text in its cells", () => {
      // 表（90〜260 × 600〜640）：罫線は、太さ 0.5 の塗った矩形。左右の縁は、段落の列（100〜244）の外にある
      const table = "90 639.5 170 0.5 re f 90 620 170 0.5 re f 90 600 170 0.5 re f 90 600 0.5 40 re f 175 600 0.5 40 re f 259.5 600 0.5 40 re f";
      const cells = "BT /F2 10 Tf 96 626 Td (A1) Tj 85 0 Td (B1) Tj -85 -20 Td (A2) Tj 85 0 Td (B2) Tj ET";
      const editor = open(`${body} ${table} ${cells}`);
      const [before, inked] = [boxes(editor), ink(editor)];
      const r = grow(editor);
      expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(r.held).toBeUndefined();
      expect(boxes(editor)).toEqual(before.map(([x0, y0, x1, y1]) => [x0, round(y0! - 12), x1, round(y1! - 12)]));
      expect([where(editor, "A1"), where(editor, "B1"), where(editor, "A2"), where(editor, "B2")]).toEqual([[96, 614], [181, 614], [96, 594], [181, 594]]);
      expect(shrink(editor, "uuuu")).toMatchObject({ changed: true, sent: -12 });
      expect(boxes(editor)).toEqual(before);
      expect(ink(editor)).toEqual(inked);
    });

    it("does not tear a table: stops at borders that run from beside the paragraph to below it", () => {
      // 段落を囲む欄（646〜712）と、その下の欄（590〜646）。左右の縁（590〜712.5）は、段落の脇から下へ続く。
      // 罫線を塗った矩形で引いた表と、1つの経路で引いた表（枠と、中の罫線）
      for (const table of ["90 712 170 0.5 re f 90 646 170 0.5 re f 90 590 170 0.5 re f 90 590 0.5 122.5 re f 259.5 590 0.5 122.5 re f", "0.5 w 90 590 170 122 re 90 646 m 260 646 l S"]) {
        const editor = open(`${body} ${table} BT /F2 10 Tf 100 630 Td (Next cell) Tj ET`);
        const before = boxes(editor);
        // 1行ぶん（652）は、欄の中に収まる。送らない
        expect(grow(editor), table).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
        // 次の行（640。上の端 646.29）は、下の罫線（646）に重なる：罫線の一部だけを送ると、表がちぎれる。何も送らない
        const r = more(editor);
        expect(r, table).toMatchObject({ changed: true, added: 1, overlap: true, sent: 0, held: "fixed" });
        expect(r.moved).toBeUndefined();
        expect(boxes(editor)).toEqual(before);
        expect(where(editor, "Next")).toEqual([100, 630]);
      }
    });

    it("leaves the underline of the last line with the line, and sends a rule that is wider than the line", () => {
      // 最後の行（664）の語 "qqqq."（142〜172）の下線（662.5）：行のもの。下のものとして送ると、字から離れる
      const underlined = page("0.5 w 142 662.5 m 172 662.5 l S");
      expect(grow(underlined)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(where(underlined, "Caption")).toEqual([100, 628]);
      expect(boxes(underlined)).toEqual([[142, 662.5, 172, 662.5]]);
      // 行より広い罫線（100〜244。段落の下の線）は、下のもの
      const ruled = page("0.5 w 100 660 m 244 660 l S");
      expect(grow(ruled)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(boxes(ruled)).toEqual([[100, 648, 244, 648]]);
    });
  });

  it("keeps the lines it sends inside the window they are clipped to", () => {
    // 窓（600〜650）の中の行（640）：下の端（638.43）から窓の下まで 38.43
    const clipped = "q 90 600 200 50 re W n BT /F2 10 Tf 100 640 Td (Caption) Tj ET Q";
    const editor = open(`${body} ${clipped}`);
    const r = insert(editor, "qqqq.", `${THREE} FFFF GGGG HHHH IIII JJJJ`, 5);
    expect(r).toMatchObject({ changed: true, added: 4, sent: 36, held: "container" });
    expect(where(editor, "Caption")).toEqual([100, 604]);
  });

  it("sends along the line feed of rotated text", () => {
    // 90 度回した文（行は上へ進み、行送りは右へ）
    const turned = (x: number, lines: readonly string[]) => `BT /F2 10 Tf 0 1 -1 0 ${x} 100 Tm ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET`;
    const editor = open(`${turned(100, BODY)} ${turned(160, NEXT)}`);
    expect(where(editor, "Second")).toEqual([160, 100]);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(where(editor, "tttt")).toEqual([148, 100]);
    expect(where(editor, "Second")).toEqual([172, 100]);
    expect(where(editor, "on here")).toEqual([184, 100]);
  });
  describe("annotations", () => {
    /** 注釈のあるページ：annots は /Annots の中身、objects は、そのほかのオブジェクト */
    const withAnnotations = (content: string, annots: string, objects: Objects = {}) => {
      const b = new PdfBuilder();
      b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
      b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
      b.obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R /F2 11 0 R >> >> /Annots [${annots}] >>`);
      b.stream(4, "", enc(content));
      const all: Objects = { 10: HELVETICA, 11: COURIER, ...objects };
      for (const [n, o] of Object.entries(all)) {
        if (typeof o === "string") b.obj(Number(n), o);
        else b.stream(Number(n), o[0], enc(o[1]));
      }
      b.xrefTable(`<< /Size ${Math.max(4, ...Object.keys(all).map(Number)) + 1} /Root 1 0 R >>`);
      return new DocumentEditor(PdfDocument.load(b.bytes()));
    };
    const boxes = (editor: DocumentEditor) => editor.page(0).annotations().map((a) => a.box.map(round));
    const numbers = (editor: DocumentEditor, num: number, key: string) => {
      const o = editor.doc.resolve((editor.doc.getObject(num, 0) as PdfDict).get(key)) as PdfObject[];
      return o.flat(2).map((v) => round(editor.doc.resolve(v) as number));
    };

    it("sends the annotations over the lines it sends along with them", () => {
      // 段落の最後の行のリンク（字の周りに余白）・次の段落の行のリンク（範囲と、四辺形）・見出しの上の書き込み（線）
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Link /Rect [98 661 174 674] /Border [0 0 1] >>",
        31: "<< /Type /Annot /Subtype /Link /Rect [98 637 228 650] /QuadPoints [100 648 226 648 100 638 226 638] >>",
        32: "<< /Type /Annot /Subtype /Ink /Rect [98 596 146 610] /InkList [[100 598 144 598] [100 608 144 608]] >>",
        33: "<< /Type /Annot /Subtype /Popup /Rect [300 500 400 640] >>",
      };
      const editor = withAnnotations(`${body} ${next}`, "30 0 R 31 0 R 32 0 R 33 0 R", objects);
      const before = boxes(editor);
      expect(before).toEqual([[98, 661, 174, 674], [98, 637, 228, 650], [98, 596, 146, 610]]);
      expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect([where(editor, "Second"), where(editor, "Heading")]).toEqual([[100, 628], [100, 588]]);
      // 段落の行のリンクは、そのまま。送った行のリンクと書き込みは、行と同じだけ下へ
      expect(boxes(editor)).toEqual([[98, 661, 174, 674], [98, 625, 228, 638], [98, 584, 146, 598]]);
      expect(numbers(editor, 31, "QuadPoints")).toEqual([100, 636, 226, 636, 100, 626, 226, 626]);
      expect(numbers(editor, 32, "InkList")).toEqual([100, 586, 144, 586, 100, 596, 144, 596]);
      expect(numbers(editor, 33, "Rect")).toEqual([300, 500, 400, 640]);
      // 行が減れば、一緒に戻る。取り消しても、元の場所
      expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
      expect(boxes(editor)).toEqual(before);
      expect(editor.undo() && editor.undo()).toBe(true);
      expect(boxes(editor)).toEqual(before);
      expect(numbers(editor, 31, "QuadPoints")).toEqual([100, 648, 226, 648, 100, 638, 226, 638]);
      expect(editor.redo()).toBe(true);
      expect(boxes(editor)).toEqual([[98, 661, 174, 674], [98, 625, 228, 638], [98, 584, 146, 598]]);
    });

    it("sends an annotation with the appearance it draws", () => {
      // 外観（/AP）は /Rect に合わせて描かれる：注釈を送れば、外観の字も、送った先に描かれる
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /FreeText /Rect [100 610 220 630] /AP << /N 31 0 R >> >>",
        31: ["/Type /XObject /Subtype /Form /BBox [0 0 120 20] /Resources << /Font << /F2 11 0 R >> >>", "BT /F2 10 Tf 2 6 Td (A note) Tj ET"],
      };
      const editor = withAnnotations(`${body} BT /F2 10 Tf 100 640 Td (Caption) Tj ET`, "30 0 R", objects);
      expect(where(editor, "A note")).toEqual([102, 616]);
      expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect([where(editor, "Caption"), where(editor, "A note")]).toEqual([[100, 628], [102, 604]]);
      expect(boxes(editor)).toEqual([[100, 598, 220, 618]]);
      expect(editor.undo()).toBe(true);
      expect([where(editor, "Caption"), where(editor, "A note")]).toEqual([[100, 640], [102, 616]]);
    });

    it("sends an annotation that follows the paragraph on its own, and one that is not shown with the line under it", () => {
      // 段落の下の書き込み（線。外観なし）と、見出しの上の、画面に出ない付箋（Hidden。範囲は行より大きい）
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Line /Rect [100 630 200 650] /L [100 640 200 640] >>",
        31: "<< /Type /Annot /Subtype /Text /Rect [96 590 120 614] /F 2 >>",
      };
      const alone = withAnnotations(body, "30 0 R", objects);
      expect(insert(alone, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(boxes(alone)).toEqual([[100, 618, 200, 638]]);
      expect(numbers(alone, 30, "L")).toEqual([100, 628, 200, 628]);
      expect(alone.undo()).toBe(true);
      expect(boxes(alone)).toEqual([[100, 630, 200, 650]]);

      const hidden = withAnnotations(`${body} BT /F2 10 Tf 100 600 Td (Heading) Tj ET`, "31 0 R", objects);
      expect(insert(hidden, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(where(hidden, "Heading")).toEqual([100, 588]);
      expect(boxes(hidden)).toEqual([[96, 578, 120, 602]]);
    });

    it("does not send an annotation that lies over the paragraph and over what follows", () => {
      // 段落の最後の行（664）と次の段落の行（640）の両方に掛かる蛍光ペン：下のものとして送ると、段落の行から外れる。
      // 分けられないので、送らない（足した行は、空いている1行ぶんに収まる）
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Highlight /Rect [98 637 228 674] /QuadPoints [100 672 172 672 100 662 172 662 100 648 226 648 100 638 226 638] >>",
      };
      const editor = withAnnotations(`${body} ${next}`, "30 0 R", objects);
      const r = insert(editor, "qqqq.", ONE, 5);
      expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0, held: "annotation" });
      expect(r.moved).toBeUndefined();
      expect([where(editor, "Second"), where(editor, "Heading")]).toEqual([[100, 640], [100, 600]]);
      expect(boxes(editor)).toEqual([[98, 637, 228, 674]]);
      // もう1行足すと、次の段落に重なる
      expect(insert(editor, "uuuu", ` vvvv wwww xxxx yyyy zzzz`, 4)).toMatchObject({ changed: true, overlap: true, sent: 0, held: "annotation" });
      expect(boxes(editor)).toEqual([[98, 637, 228, 674]]);
    });

    it("stops at an annotation it cannot send", () => {
      // /Annots に直接置かれた辞書は、置き換えられない。知らない種類の注釈は、場所を表す項目が分からない
      for (const annots of ["<< /Type /Annot /Subtype /Link /Rect [98 597 150 610] >>", "30 0 R"]) {
        const editor = withAnnotations(`${body} ${next}`, annots, { 30: "<< /Type /Annot /Subtype /Watermark /Rect [98 597 150 610] >>" });
        // 見出し（600）の注釈の上の端（610）まで：次の段落の下の端（626.43）から 16.43。1行ぶんだけ送れる
        const r = insert(editor, "qqqq.", TWO, 5);
        expect(r, annots).toMatchObject({ changed: true, added: 2, sent: 12, held: "annotation" });
        expect([where(editor, "Second"), where(editor, "Heading")]).toEqual([[100, 628], [100, 600]]);
        expect(boxes(editor)).toEqual([[98, 597, 150, 610]]);
      }
    });
  });
});
