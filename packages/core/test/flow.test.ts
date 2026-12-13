// 後ろに続くものを送る（src/edit/flow.ts と、段落の編集 PageEditor.edit）。等幅の Courier（10pt で1字 6pt、行送り 12）で
// 組んだページで、段落の行が増えた・減ったときに、何が一緒に動き、何が動かず、どこで止まるかを確かめる。
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, PdfStream, lineText, type EditResult, type PageEditor, type PdfObject } from "../src";
import { jointExceeds, jointShifts, type JointFlow, type JointTier } from "../src/edit/flow";
import { PdfBuilder, enc } from "./helpers/build";
import { COURIER, HELVETICA, contentOf, drawn, open, saved, type Objects } from "./helpers/edit";
import { font as trueTypeFont, simple, type P } from "./helpers/truetype";

/** 行を、行送り 12 で積む（1つのテキストオブジェクト。行ごとに Td） */
const stack = (x: number, y: number, lines: readonly string[], font = "F2", size = 10) =>
  `BT /${font} ${size} Tf ${x} ${y} Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l.replace(/[()\\]/g, "\\$&")}) Tj`).join(" ")} ET`;
const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
/** 送ったかたまり：四角・送る長さと、伸ばしたかたまりなら、動いた跡に続く画の元にする帯 */
const blocks = (r: EditResult) =>
  (r.moved ?? []).map((m) => ({ quad: m.quad.map((p) => p.map(round)), by: m.by.map(round), stretch: m.stretch ? { longer: m.stretch.longer, from: m.stretch.from?.map((q) => q.map((p) => p.map(round))) ?? null } : null }));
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
/**
 * 足した行が収まらない編集は、文書を変えずに断る（refused "room"。docs/decisions.md の「収まらない編集は断る」）：
 * 収まらない様子（why：重なる・ページの外へ出る・後ろを送れなかった理由）を返し、内容・字・版は、元のまま
 */
const refuses = (editor: DocumentEditor, edit: () => EditResult, why: Partial<EditResult>, page = 0): EditResult => {
  const state = () => [contentOf(editor, page), ink(editor, page), editor.revision, editor.canUndo];
  const before = state();
  const r = edit();
  expect(r).toMatchObject({ changed: false, refused: "room", ...why });
  expect(r.moved).toBeUndefined();
  expect(state()).toEqual(before);
  return r;
};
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
    // 値の上に、段落の横から続く別の段がある：行は、その段のものでもある。送らない。足す行は、その行に重なる：断る
    const column = stack(280, 700, ["Right", "column", "going", "down", "to"]);
    const held = open(`${body} ${rows} ${column}`);
    refuses(held, () => insert(held, "qqqq.", TWO, 5), { overlap: true, held: "held" });
    expect([where(held, "Name:"), where(held, "Alice"), where(held, "Age:"), where(held, "30"), where(held, "to")]).toEqual([[100, 640], [280, 640], [100, 628], [280, 628], [280, 652]]);
    // 1行ぶん（652）は、行（640）の上の空きに収まる：送らずに足す
    expect(insert(held, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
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
    expect(where(editor, "uuuu")).toEqual([100, 652]);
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

  it("sends the blank lines along inside a rectangle the whole page is clipped to", () => {
    // ページの全体を矩形で切り抜いた文書（コーパスの pr12564）：空白だけの行（620）も、行と同じに、窓の中で運ぶ。
    // 置いていくと、送った行（616）が、残った空白の所に来て1つの行に読まれ、送れない（行の増える編集が断られる）
    const blank = "BT /F2 10 Tf 100 620 Td (   ) Tj ET";
    const editor = open(`q 50 50 500 720 re W n ${body} ${stack(100, 640, NEXT)} ${blank} BT /F2 10 Tf 100 600 Td (Heading) Tj ET Q`);
    const blanks = () => editor.page(0).text.chars.filter((c) => c.text === " " && round(c.matrix[4]) === 100).map((c) => round(c.matrix[5]));
    const before = [contentOf(editor), ink(editor)];
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "Second"), where(editor, "on here."), where(editor, "Heading")]).toEqual([[100, 628], [100, 616], [100, 588]]);
    expect(blanks()).toEqual([608]);
    expect(read(editor).slice(1)).toEqual([NEXT, ["Heading"]]);
    expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
    expect(blanks()).toEqual([620]);
    expect([contentOf(editor), ink(editor)]).toEqual(before);
    // 1字ずつ打っても、同じ
    type(editor, "qqqq.", ONE, 5);
    expect([where(editor, "Second"), where(editor, "Heading"), blanks()]).toEqual([[100, 628], [100, 588], [608]]);
  });

  it("holds a row when the column beside the paragraph runs through it", () => {
    // 右の段（360〜）は、段落の横（700）から下（640）まで続く。その最後の行と同じ高さに、段落の下の項目（Label）と、
    // 段の向こうの値（value）：1つの行で、間に右の段の行がある。右の段は流れのものではないので、行も動かさない
    const title = stack(200, 700, BODY);
    const right = stack(360, 700, ["Right column begins", "beside the paragraph", "and goes on beside", "it and below it, on", "and on, line by line,", "down to this line."]);
    const row = (y: number) => `BT /F2 10 Tf 200 ${y} Td (Label) Tj 300 0 Td (value) Tj ET`;
    const editor = open(`${title} ${right} ${row(640)}`);
    // 足す行（652・640・628）は、送れない行（640）に重なる：断る
    refuses(editor, () => insert(editor, "qqqq.", THREE, 5), { overlap: true, held: "held" });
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

  it("carries what would pass the bottom of the body to a page added after the page", () => {
    const low = stack(100, 60, BODY.slice(0, 3));
    const editor = open(`${low} BT /F2 10 Tf 100 12 Td (Last line) Tj ET`);
    const bytes = editor.doc.save();
    // 最後の行（12）は、1行ぶん下がると、本文の下の端（作者が使った深さ：10）を越える：続きのページへ（本文の上の端から）
    const r = insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sheets: { before: 1, after: 2 } });
    expect([r.held, r.outside, r.refused]).toEqual([undefined, undefined, undefined]);
    // ページを分けた編集は、かたまり（moved）で言い表さない。動いた・ページの変わったものが字の行だけなら、画面は、
    // 行ごとに消して描ける（scattered は付かない：test/spread.test.ts の「tells the screen what it can show at once」）
    expect([r.moved, r.scattered]).toEqual([undefined, undefined]);
    const top = ["60:aaaa bbbb cccc dddd eeee", "48:ffff gggg hhhh iiiiiii", "36:kkkk llll mmmm nnnn oo"];
    expect(saved(editor)).toEqual([[...top, "24:pppp qqqq rrrr ssss"], ["60:Last line"]]);
    // 編集器は、元のページを、縦に続く1枚として見せる：元のページの数は、変わらない
    expect([editor.pageCount, editor.documentPages()]).toEqual([1, [{ page: 0, sheet: 0 }, { page: 0, sheet: 1 }]]);
    expect(read(editor)).toEqual([[...BODY.slice(0, 2), "kkkk llll mmmm nnnn oo ", "pppp qqqq rrrr ssss"], ["Last line"]]);
    // 次の行（12）は、最後の行が空けた所に入る：ページは、増えない
    expect(insert(editor, "ssss", " tttt uuuu vvvv wwww xxxx", 4)).toMatchObject({ changed: true, added: 1, overlap: false, sheets: { before: 2, after: 2 } });
    expect(saved(editor)).toEqual([[...top, "24:pppp qqqq rrrr ssss tttt", "12:uuuu vvvv wwww xxxx"], ["60:Last line"]]);
    // 行が増えない編集・行が減る編集。足した行がなくなれば、続きのページもなくなり、文書は、元のバイト列に戻る
    expect(insert(editor, "xxxx", " tt", 4)).toMatchObject({ changed: true, added: 0, overlap: false, sheets: { before: 2, after: 2 } });
    const page = editor.page(0);
    expect(page.edit(find(page, "oo", 2), find(page, "xxxx tt", 7), "")).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
    expect([editor.doc.getPages().length, editor.documentPages()]).toEqual([1, [{ page: 0, sheet: 0 }]]);
    expect(editor.doc.save()).toEqual(bytes);
  });

  it("continues a paragraph that grows past the body on pages added after its page", () => {
    // ページの下の端の近くの段落（36・24）。下に続くものはない。本文は、作者が使った深さ（下の端 22）まで：足す行は、
    // ページの下の余白へ入らずに、続きのページへ行く（本文の上の端から：1ページだけの文書では、このページの上の端）
    const content = stack(100, 36, BODY.slice(0, 2));
    const editor = open(content);
    const bytes = editor.doc.save();
    const one = insert(editor, "iiiiiii", " kkkk llll mmmm nnnn oo", 7);
    expect(one).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0, sheets: { before: 1, after: 2 } });
    expect(one.outside).toBeUndefined();
    const first = ["36:aaaa bbbb cccc dddd eeee", "24:ffff gggg hhhh iiiiiii kkkk"];
    expect(saved(editor)).toEqual([first, ["36:llll mmmm nnnn oo"]]);
    // 続きのページが埋まれば、もう1ページ
    expect(insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7)).toMatchObject({ changed: true, added: 1, sheets: { before: 2, after: 2 } });
    expect(insert(editor, "ssss", " tttt uuuu vvvv wwww xxxx", 4)).toMatchObject({ changed: true, added: 1, sheets: { before: 2, after: 3 } });
    expect(saved(editor)).toEqual([first, ["36:llll mmmm nnnn oo pppp qqqq", "24:rrrr ssss tttt uuuu vvvv"], ["36:wwww xxxx"]]);
    expect(editor.doc.getPages().map((p) => editor.doc.resolve(p.dict.get("MediaBox")))).toEqual([[0, 0, 600, 800], [0, 0, 600, 800], [0, 0, 600, 800]]);
    // 1字ずつ打っても、同じページに、同じ字が、同じ位置に
    const typed = open(content);
    const steps = type(typed, "iiiiiii", " kkkk llll mmmm nnnn oo pppp qqqq rrrr ssss tttt uuuu vvvv wwww xxxx", 7);
    expect(steps.every((s) => s.changed)).toBe(true);
    expect(drawn(typed)).toEqual(drawn(editor));
    // 取り消すと、ページの数も戻る（すべて取り消せば、元のバイト列）。やり直すと、また増える
    const after = drawn(editor);
    expect(editor.undo()).toBe(true);
    expect(saved(editor)).toEqual([first, ["36:llll mmmm nnnn oo pppp qqqq", "24:rrrr ssss"]]);
    expect([editor.undo(), editor.undo(), editor.undo()]).toEqual([true, true, false]);
    expect([editor.doc.getPages().length, editor.pageCount]).toEqual([1, 1]);
    expect(editor.doc.save()).toEqual(bytes);
    expect([editor.redo(), editor.redo(), editor.redo(), editor.redo()]).toEqual([true, true, true, false]);
    expect(drawn(editor)).toEqual(after);
    // 続きのページの行を直す：行が減れば、ページも減る
    const page = editor.page(0);
    expect(page.edit(find(page, "pppp"), find(page, "xxxx", 4), "")).toMatchObject({ changed: true, sheets: { before: 3, after: 2 } });
    expect(saved(editor)).toEqual([first, ["36:llll mmmm nnnn oo"]]);
  });

  it("refuses an edit whose added lines would leave the page, when no page can be added after the page", () => {
    // ページの下の端の近くの段落（36・24）。ページ木の中の場所が読めないページ（/Parent がない）：続きのページを
    // 足せないので、流れは、ページの下の端で止まる
    const editor = open(stack(100, 36, BODY.slice(0, 2)), {}, undefined, false);
    expect(editor.page(0).paging()).toBeNull();
    // 1行ぶん（12）は、ページの中
    const one = insert(editor, "iiiiiii", " kkkk llll mmmm nnnn oo", 7);
    expect(one).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect([one.outside, one.sheets]).toEqual([undefined, undefined]);
    // 次の行（0）は、下の端から出る：重なるものはないが、描いても切れる。断る
    refuses(editor, () => insert(editor, "nnnn oo", " pppp qqqq rrrr ssss", 7), { overlap: false, outside: true, held: "page" });
    // 1字ずつ打っても、行が増える字で断る（そこまでは入る）
    const typed = type(editor, "nnnn oo", " pppp", 7);
    expect(typed.every((r) => r.changed)).toBe(true);
    const at = typed[typed.length - 1]!.position!;
    refuses(editor, () => editor.page(0).edit(at, at, " qqqq rrrr ssss"), { outside: true });
    // 行が増えない編集は、できる。取り消しも、断った編集を数えない
    expect(insert(editor, "oo", "X", 2)).toMatchObject({ changed: true, added: 0, overlap: false });
    expect(read(editor).map((p) => p.map((l) => l.trimEnd()))).toEqual([["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii kkkk", "llll mmmm nnnn ooX pppp"]]);
    expect(editor.undo()).toBe(true);
    expect(read(editor).map((p) => p.map((l) => l.trimEnd()))).toEqual([["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii kkkk", "llll mmmm nnnn oo pppp"]]);
    // 後ろに続く行も、ページの下の端より先へは送らない：足す行が、送れない行に重なるなら、断る
    const low = stack(100, 60, BODY.slice(0, 3));
    const held = open(`${low} BT /F2 10 Tf 100 12 Td (Last line) Tj ET`, {}, undefined, false);
    const r = insert(held, "nnnn oo", " pppp qqqq rrrr ssss", 7);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0, held: "page" });
    expect([r.outside, r.moved]).toEqual([undefined, undefined]);
    expect(where(held, "Last")).toEqual([100, 12]);
    refuses(held, () => insert(held, "ssss", " tttt uuuu vvvv wwww xxxx", 4), { overlap: true, held: "page" });
    expect(where(held, "Last")).toEqual([100, 12]);
  });

  it("stretches the frame drawn around a paragraph: its lower edge goes down with what follows", () => {
    // 枠（650〜720）の中の段落。上の空き（上の辺 → 最初の行の上の端 708）と、下の空き（最後の行の下の端 662 → 下の辺）は
    // 同じ：行が増えれば、すぐに伸びる。枠の下の文は、枠の下の辺と一緒に下がる
    const frame = "90 650 170 70 re S";
    const outside = "BT /F2 10 Tf 100 636 Td (Outside the frame) Tj ET";
    const editor = open(`${frame} ${body} ${outside}`);
    const content = contentOf(editor);
    const box = () => editor.page(0).text.shapes.map((x) => x.box.map(round));
    const r = insert(editor, "qqqq.", ONE, 5);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(r.held).toBeUndefined();
    // 上の辺は動かず、下の辺だけが下がる（縦の辺が長くなる）
    expect(box()).toEqual([[90, 638, 260, 720]]);
    expect(where(editor, "Outside")).toEqual([100, 624]);
    // 経路の数だけを書き換える（矩形の下の端と高さ）。包む命令は足さない
    expect(contentOf(editor).split(" BT")[0]).toBe("90 638 170 82 re S");
    // 送ったかたまり：枠の下の辺（線の太さを含む。伸ばしたもの）と、枠の下の文
    // 伸ばしたかたまりが動いた跡に続く画の、元にする帯：かたまりのすぐ上の、枠の縦の辺のほかに何もない所（段落の
    // 最後の行の下の端 662 から、輪郭の分からない書体の字のぶん 2.5 だけ空けた所まで）
    expect(blocks(r)).toEqual([
      { quad: [[89.5, 650.5], [260.5, 650.5], [260.5, 649.5], [89.5, 649.5]], by: [0, -12], stretch: { longer: true, from: [[[89.5, 659.5], [260.5, 659.5], [260.5, 650.5], [89.5, 650.5]]] } },
      { quad: [[100, 644], [202, 644], [202, 634], [100, 634]], by: [0, -12], stretch: null },
    ]);
    // もう1行ぶん
    expect(insert(editor, "uuuu", TWO.slice(ONE.length), 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(box()).toEqual([[90, 626, 260, 720]]);
    expect(where(editor, "Outside")).toEqual([100, 612]);
    expect(contentOf(editor).split(" BT")[0]).toBe("90 626 170 94 re S");
    // ほかの所を直しても、伸ばした枠は動かない
    const word = find(editor.page(0), "cccc");
    expect(editor.page(0).edit(word, { ...word, index: word.index + 4 }, "CCCC")).toMatchObject({ changed: true, added: 0, sent: 0 });
    expect(box()).toEqual([[90, 626, 260, 720]]);
    // 行が減れば、縮む。すべて消せば、経路は元の数に戻る
    expect(remove(editor, " vvvv", "zzzz")).toMatchObject({ changed: true, sent: -12, overlap: false });
    expect(box()).toEqual([[90, 638, 260, 720]]);
    expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
    expect(contentOf(editor).split(" BT")[0]).toBe(frame);
    expect(where(editor, "Outside")).toEqual([100, 636]);
    // 取り消すと、元のバイト列。やり直すと、伸びた枠
    for (let i = 0; i < 5; i++) expect(editor.undo()).toBe(true);
    expect(contentOf(editor)).toBe(content);
    expect(editor.redo() && editor.redo()).toBe(true);
    expect(box()).toEqual([[90, 626, 260, 720]]);
    // 元の行を消せば、枠は元より縮む
    expect(editor.undo() && editor.undo()).toBe(true);
    expect(remove(editor, " oo", "qqqq.")).toMatchObject({ changed: true, sent: -12 });
    expect(box()).toEqual([[90, 662, 260, 720]]);
    expect(where(editor, "Outside")).toEqual([100, 648]);
  });

  it("stretches the frame by the same length whether the text is typed or pasted", () => {
    const page = `90 650 170 70 re S ${body} BT /F2 10 Tf 100 636 Td (Outside the frame) Tj ET`;
    const [typed, pasted] = [open(page), open(page)];
    type(typed, "qqqq.", TWO, 5);
    insert(pasted, "qqqq.", TWO, 5);
    expect(typed.page(0).text.shapes.map((x) => x.box.map(round))).toEqual([[90, 626, 260, 720]]);
    expect(ink(typed)).toEqual(ink(pasted));
    expect(contentOf(typed).split(" BT")[0]).toBe(contentOf(pasted).split(" BT")[0]);
    // 1字ずつ消しても、元に戻る
    const start = find(typed.page(0), "qqqq.", 5);
    for (let i = 0; i < TWO.length; i++) typed.page(0).erase({ line: start.line, index: start.index }, 1);
    expect(contentOf(typed).split(" BT")[0]).toBe("90 650 170 70 re S");
    expect(where(typed, "Outside")).toEqual([100, 636]);
  });

  it("absorbs a line in the room the frame has below the paragraph before it stretches the frame", () => {
    // 枠（638〜720）：下の空き（662 → 638）は、上の空き（720 → 708）より1行ぶん広い。1行ぶんは、枠の中に収まる
    const editor = open(`90 638 170 82 re S ${body} BT /F2 10 Tf 100 624 Td (Outside the frame) Tj ET`);
    const box = () => editor.page(0).text.shapes.map((x) => x.box.map(round));
    const one = insert(editor, "qqqq.", ONE, 5);
    expect(one).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect(one.held).toBeUndefined();
    expect(box()).toEqual([[90, 638, 260, 720]]);
    // 次の行からは、上の空きと同じだけを保って、伸びる
    expect(insert(editor, "uuuu", TWO.slice(ONE.length), 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(box()).toEqual([[90, 626, 260, 720]]);
    expect(where(editor, "Outside")).toEqual([100, 612]);
    // 行が減っても、元の下の端より上へは縮まない
    expect(remove(editor, " rrrr", "zzzz")).toMatchObject({ changed: true, sent: -12 });
    expect(box()).toEqual([[90, 638, 260, 720]]);
    expect(remove(editor, " oo", "qqqq.")).toMatchObject({ changed: true, sent: 0 });
    expect(box()).toEqual([[90, 638, 260, 720]]);
  });

  it("keeps a paragraph within a frame it cannot stretch", () => {
    // 曲線が切れ目をまたぐ枠（楕円。640〜730）：伸ばすと、形が変わる。入れ物：その下の端より先へは送らない
    const oval = "90 685 m 90 730 260 730 260 685 c 260 640 90 640 90 685 c S";
    const outside = "BT /F2 10 Tf 100 620 Td (Outside) Tj ET";
    const editor = open(`${oval} ${body} ${outside}`);
    const before = editor.page(0).text.shapes.map((x) => x.box.map(round));
    // 1行ぶん（652）は、枠の中に収まる
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    // 次の行は、枠の外へ出る：枠の下の文は送らない。足す行は、枠に重なる：断る
    refuses(editor, () => insert(editor, "uuuu", " vvvv wwww xxxx yyyy zzzz", 4), { overlap: true, held: "container" });
    expect(where(editor, "Outside")).toEqual([100, 620]);
    expect(editor.page(0).text.shapes.map((x) => x.box.map(round))).toEqual(before);
  });

  it("does not stretch a frame that is at the same place on every page", () => {
    // どのページにも同じ所にある枠（書式の枠）：伸ばさない。中の段落は、枠の下の辺より先へは送らない
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [20 0 R 22 0 R] /Count 2 >>");
    b.obj(10, HELVETICA);
    b.obj(11, COURIER);
    const frame = "90 638 170 82 re S";
    [body, stack(100, 700, ["Another page", "of the document."])].forEach((text, p) => {
      b.obj(20 + 2 * p, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${21 + 2 * p} 0 R /Resources << /Font << /F1 10 0 R /F2 11 0 R >> >> >>`);
      b.stream(21 + 2 * p, "", enc(`${frame} ${text} BT /F2 10 Tf 100 624 Td (Below the frame) Tj ET`));
    });
    b.xrefTable("<< /Size 24 /Root 1 0 R >>");
    const editor = new DocumentEditor(PdfDocument.load(b.bytes()));
    const box = () => editor.page(0).text.shapes.map((x) => x.box.map(round));
    // 2行ぶん（652・640。下の端 638.43）は、枠の中の空きに収まる。伸ばせる枠なら、2行目で伸びる（上の空きを保つ）
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect(insert(editor, "uuuu", TWO.slice(ONE.length), 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0, held: "pinned" });
    // 次の行は、枠の下の辺に重なる：枠も、その下の行も動かさない。断る
    refuses(editor, () => insert(editor, "zzzz", THREE.slice(TWO.length), 4), { overlap: true, held: "pinned" });
    expect(box()).toEqual([[90, 638, 260, 720]]);
    expect(where(editor, "Below")).toEqual([100, 624]);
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
        const text = p === 0 ? stack(100, 332, BODY) : stack(100, 700, ["Another page", "of the document."]);
        // 柱の上の罫線（280.5）も、どのページにも同じ所に
        b.stream(21 + 2 * p, "", enc(`${text} 0 w 100 280.5 m 500 280.5 l S BT /F2 10 Tf 100 272 Td (Report of the year) Tj 300 0 Td (Page ${p + 1}) Tj ET`));
      }
      b.xrefTable(`<< /Size ${22 + 2 * count} /Root 1 0 R >>`);
      return new DocumentEditor(PdfDocument.load(b.bytes()));
    };
    const rule = (editor: DocumentEditor) => editor.page(0).text.shapes.map((x) => x.box.map(round));
    // 1ページだけの文書：下の罫線（280.5）と行（272）は、後ろに続くもの
    const single = pages(1);
    expect(insert(single, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(single, "Report"), where(single, "Page 1")]).toEqual([[100, 260], [400, 260]]);
    expect(rule(single)).toEqual([[100, 268.5, 500, 268.5]]);
    // 次のページにも同じ所にある：柱とページ番号と、その罫線。動かさない
    const editor = pages(2);
    expect(editor.page(0).pinned().size).toBe(2);
    expect(editor.page(0).pinnedGraphics(0).size).toBe(1);
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect(saved(editor)[0]!.slice(3)).toEqual(["296:pppppp qqqq. rrrr ssss", "284:tttt uuuu", "272:Report of the yearPage 1"]);
    // 次の行は、柱の上の罫線に重なる：本文は、そこまで。続きのページへ行く（本文の上の端：前後のページの、いちばん上
    // から）。柱・ページ番号・罫線は、元のページに残り、続きのページにはない。後ろのページは、そのまま
    const next = ["700:Another page", "688:of the document.", "272:Report of the yearPage 2"];
    expect(insert(editor, "uuuu", " vvvv wwww xxxx yyyy zzzz", 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0, sheets: { before: 1, after: 2 } });
    expect(saved(editor)).toEqual([
      ["332:aaaa bbbb cccc dddd eeee", "320:ffff gggg hhhh iiiiiii", "308:kkkk llll mmmm nnnn oo", "296:pppppp qqqq. rrrr ssss", "284:tttt uuuu vvvv wwww xxxx", "272:Report of the yearPage 1"],
      ["700:yyyy zzzz"],
      next,
    ]);
    expect([where(editor, "Report"), where(editor, "Page 1")]).toEqual([[100, 272], [400, 272]]);
    expect(rule(editor)).toEqual([[100, 280.5, 500, 280.5]]);
    // 元のページの番号は、変わらない：2ページ目は、後ろのページ
    expect([editor.pageCount, editor.documentPages()]).toEqual([2, [{ page: 0, sheet: 0 }, { page: 0, sheet: 1 }, { page: 1, sheet: 0 }]]);
    expect(editor.page(1).lines.map((l) => lineText(l))).toEqual(["Another page", "of the document.", "Report of the year", "Page 2"]);
    // 後ろのページを直しても、分けたページは、そのまま
    expect(insert(editor, "Another", "Yet ", 0, 1)).toMatchObject({ changed: true });
    expect(saved(editor)[1]).toEqual(["700:yyyy zzzz"]);
    expect(saved(editor)[2]).toEqual(["700:Yet Another page", ...next.slice(1)]);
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
    expect(insert(editor, "gggg", "\n")).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(read(editor).slice(0, 2).map((p) => p.length)).toEqual([2, 3]);
    expect(places()).toEqual([[100, 628], [100, 588]]);
    expect(editor.page(0).erase(find(editor.page(0), "gggg"), -1)).toMatchObject({ changed: true, sent: -12 });
    expect(ink(editor)).toEqual(before);
    // 分けた前の段落に打って行を増やす（後ろの段落ごと、もう1行ぶん下がる）。つなぐと、1行ぶんが残り、消せば元の位置
    insert(editor, "gggg", "\n");
    expect(insert(editor, "ffff", " rrrr ssss tttt uuuu vvvv", 4)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect([where(editor, "gggg"), ...places()]).toEqual([[100, 664], [100, 616], [100, 576]]);
    expect(editor.page(0).erase(find(editor.page(0), "gggg"), -1)).toMatchObject({ changed: true, sent: -12 });
    expect(places()).toEqual([[100, 628], [100, 588]]);
    expect(remove(editor, " rrrr", "vvvv")).toMatchObject({ changed: true, sent: -12 });
    expect(ink(editor)).toEqual(before);
  });

  it("keeps the lengths right when another paragraph is edited among what it sent", () => {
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

    describe("cells and frames that stretch", () => {
      const cell = (y: number, text = "Next cell", x = 100) => `BT /F2 10 Tf ${x} ${y} Td (${text}) Tj ET`;
      /** 内容のうち、段落と、その後ろの最初の字の間（図形の命令） */
      const drawn = (editor: DocumentEditor) => contentOf(editor).split("ET ")[1]!.split(" BT")[0];

      it("stretches the cell of a table: the borders below go down, the borders beside get longer", () => {
        // 段落を囲む欄（658〜712）と、その下の欄（602〜658）。左右の縁（602〜712）は、段落の脇から下へ続く。欄の上の空き
        // （712 → 708）と下の空き（662 → 658）は同じ。罫線を、塗った細い矩形で引いた表・1つの経路（枠と、中の罫線）で
        // 引いた表・罫線ごとの線で引いた表
        const tables: [string, string, number[][]][] = [
          [
            "90 712 170 0.5 re f 90 657.5 170 0.5 re f 90 602 170 0.5 re f 90 602 0.5 110.5 re f 259.5 602 0.5 110.5 re f",
            // 横の罫線は、包んで移す。縦の罫線は、下の端と高さを書き換える
            "90 712 170 0.5 re f q 1 0 0 1 0 -24 cm 90 657.5 170 0.5 re f Q q 1 0 0 1 0 -24 cm 90 602 170 0.5 re f Q 90 578 0.5 134.5 re f 259.5 578 0.5 134.5 re f",
            [[90, 712, 260, 712.5], [90, 633.5, 260, 634], [90, 578, 260, 578.5], [90, 578, 90.5, 712.5], [259.5, 578, 260, 712.5]],
          ],
          // 枠は、下の端と高さ。中の罫線は、両端の点
          ["0.5 w 90 602 170 110 re 90 658 m 260 658 l S", "0.5 w 90 578 170 134 re 90 634 m 260 634 l S", [[90, 578, 260, 712]]],
          [
            "0.5 w 90 712 m 260 712 l S 90 658 m 260 658 l S 90 602 m 260 602 l S 90 602 m 90 712 l S 260 602 m 260 712 l S",
            "0.5 w 90 712 m 260 712 l S q 1 0 0 1 0 -24 cm 90 658 m 260 658 l S Q q 1 0 0 1 0 -24 cm 90 602 m 260 602 l S Q 90 578 m 90 712 l S 260 578 m 260 712 l S",
            [[90, 712, 260, 712], [90, 634, 260, 634], [90, 578, 260, 578], [90, 578, 90, 712], [260, 578, 260, 712]],
          ],
        ];
        for (const [table, stretched, after] of tables) {
          const editor = open(`${body} ${table} ${cell(642)}`);
          const before = boxes(editor);
          const one = grow(editor);
          expect(one, table).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
          expect(one.held).toBeUndefined();
          expect(where(editor, "Next")).toEqual([100, 630]);
          expect(more(editor), table).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
          expect(where(editor, "Next")).toEqual([100, 618]);
          expect(boxes(editor), table).toEqual(after);
          expect(drawn(editor), table).toBe(stretched);
          // 行が減れば、縮んで、元の命令に戻る
          expect(shrink(editor), table).toMatchObject({ changed: true, sent: -24, overlap: false });
          expect(boxes(editor), table).toEqual(before);
          expect(drawn(editor), table).toBe(table);
          expect(where(editor, "Next")).toEqual([100, 642]);
          // 元の行を消せば、欄は元より縮む。取り消すと、元の所
          expect(remove(editor, " oo", "qqqq."), table).toMatchObject({ changed: true, sent: -12 });
          expect(where(editor, "Next")).toEqual([100, 654]);
          expect(boxes(editor).map((b) => b[1]), table).toEqual(before.map((b) => (b[1]! < 700 ? b[1]! + 12 : b[1])));
          expect(editor.undo()).toBe(true);
          expect(boxes(editor), table).toEqual(before);
        }
      });

      it("uses the room a cell has below the paragraph first, and keeps the room it has above", () => {
        // 欄の下の罫線（646）まで、下の空き（662 → 646.25）は、上の空き（711.75 → 708）より1行ぶん広い
        const editor = open(`${body} 0.5 w 90 590 170 122 re 90 646 m 260 646 l S ${cell(630)}`);
        const one = grow(editor);
        expect(one).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
        expect(one.held).toBeUndefined();
        expect(boxes(editor)).toEqual([[90, 590, 260, 712]]);
        // 次の行で、下の罫線と、その下の欄が下がる
        expect(more(editor)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(boxes(editor)).toEqual([[90, 578, 260, 712]]);
        expect(drawn(editor)).toBe("0.5 w 90 578 170 134 re 90 634 m 260 634 l S");
        expect(where(editor, "Next")).toEqual([100, 618]);
        expect(shrink(editor)).toMatchObject({ changed: true, sent: -12 });
        expect(drawn(editor)).toBe("0.5 w 90 590 170 122 re 90 646 m 260 646 l S");
      });

      it("stretches the cells of the row together: grounds painted cell by cell, and a band down a column", () => {
        // 欄ごとに塗った地の色（上の行 656〜712、下の行 596〜652。間は白い罫線）。段落の欄と、横の欄は、同じ行
        const fills = "0.9 g 90 656 170 56 re f 270 656 100 56 re f 90 596 170 56 re f 270 596 100 56 re f 0 g";
        const filled = open(`${fills} ${body} ${cell(700, "Side", 280)} ${cell(640)} ${cell(640, "Next side", 280)}`);
        // 上の空き（712 → 708）と下の空き（662 → 656）の差（2）は、欄の中で吸収する
        expect(grow(filled)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 10 });
        expect(boxes(filled)).toEqual([[90, 646, 260, 712], [270, 646, 370, 712], [90, 586, 260, 642], [270, 586, 370, 642]]);
        expect([where(filled, "Side"), where(filled, "Next cell"), where(filled, "Next side")]).toEqual([[280, 700], [100, 630], [280, 630]]);
        expect(more(filled)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(boxes(filled)).toEqual([[90, 634, 260, 712], [270, 634, 370, 712], [90, 574, 260, 630], [270, 574, 370, 630]]);
        expect(contentOf(filled).split(" BT")[0]).toBe("0.9 g 90 634 170 78 re f 270 634 100 78 re f q 1 0 0 1 0 -22 cm 90 596 170 56 re f Q q 1 0 0 1 0 -22 cm 270 596 100 56 re f Q 0 g");
        expect(shrink(filled)).toMatchObject({ changed: true, sent: -22 });
        expect(contentOf(filled).split(" BT")[0]).toBe(fills);

        // 列の帯（270〜370 × 602〜712。行をまたぐ地の色）と、行の間の罫線（658・602）
        const band = "0.9 g 270 602 100 110 re f 0 g";
        const rules = "0.5 w 90 658 m 370 658 l S 90 602 m 370 602 l S";
        const banded = open(`${band} ${body} ${rules} ${cell(700, "1,234", 280)} ${cell(642)} ${cell(642, "5,678", 280)}`);
        expect(grow(banded)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(boxes(banded)).toEqual([[270, 590, 370, 712], [90, 646, 370, 646], [90, 590, 370, 590]]);
        expect([where(banded, "1,234"), where(banded, "Next cell"), where(banded, "5,678")]).toEqual([[280, 700], [100, 630], [280, 630]]);
        expect(contentOf(banded).split(" BT")[0]).toBe("0.9 g 270 590 100 122 re f 0 g");
        expect(shrink(banded, "uuuu")).toMatchObject({ changed: true, sent: -12 });
        expect(contentOf(banded).split(" BT")[0]).toBe(band);
      });

      it("does not stretch a row while the cell beside is taller than the paragraph", () => {
        // 横の欄は6行（700〜640）。行の下の罫線（634）は、横の欄にも支えられている：段落が6行になるまでは、動かない
        const side = stack(280, 700, ["Side one", "side two", "side three", "side four", "side five", "side six"]);
        const grid = "0.5 w 90 712 m 400 712 l S 90 634 m 400 634 l S 90 578 m 400 578 l S 90 578 m 90 712 l S 270 578 m 270 712 l S 400 578 m 400 712 l S";
        const editor = open(`${body} ${side} ${grid} ${cell(618)}`);
        const before = boxes(editor);
        expect(grow(editor)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
        expect(more(editor)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
        expect(boxes(editor)).toEqual(before);
        // 7行目で、行ごと伸びる
        const r = insert(editor, "zzzz", THREE.slice(TWO.length), 4);
        expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(boxes(editor)).toEqual([[90, 712, 400, 712], [90, 622, 400, 622], [90, 566, 400, 566], [90, 566, 90, 712], [270, 566, 270, 712], [400, 566, 400, 712]]);
        expect([where(editor, "side six"), where(editor, "Next")]).toEqual([[280, 640], [100, 606]]);
      });

      it("stretches a frame with rounded corners: the corners below go down as they are", () => {
        // 角の丸い枠（650〜720）。曲線（角）は、切れ目をまたがない。またぐのは、縦の辺だけ
        const frame = "90 660 m 90 710 l 90 715.5 94.5 720 100 720 c 250 720 l 255.5 720 260 715.5 260 710 c 260 660 l 260 654.5 255.5 650 250 650 c 100 650 l 94.5 650 90 654.5 90 660 c h S";
        const editor = open(`${frame} ${body} ${cell(636, "Outside the frame")}`);
        expect(grow(editor)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(boxes(editor)).toEqual([[90, 638, 260, 720]]);
        expect(contentOf(editor).split(" BT")[0]).toBe("90 648 m 90 710 l 90 715.5 94.5 720 100 720 c 250 720 l 255.5 720 260 715.5 260 710 c 260 648 l 260 642.5 255.5 638 250 638 c 100 638 l 94.5 638 90 642.5 90 648 c h S");
        expect(where(editor, "Outside")).toEqual([100, 624]);
        expect(shrink(editor, "uuuu")).toMatchObject({ changed: true, sent: -12 });
        expect(contentOf(editor).split(" BT")[0]).toBe(frame);
      });

      it("stretches in the coordinate system the frame is drawn in, and along the line feed of rotated text", () => {
        // 縮めて上下を返した座標系（1 → 0.24）で引いた枠（ページでは 90〜260 × 650〜720）：その座標系の数を書き換える
        const scaled = "q .24 0 0 -.24 0 800 cm 375 333.3333 708.3333 291.6667 re S Q";
        const editor = open(`${scaled} ${body} ${cell(636, "Outside the frame")}`);
        expect(boxes(editor)).toEqual([[90, 650, 260, 720]]);
        expect(grow(editor)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(boxes(editor)).toEqual([[90, 638, 260, 720]]);
        expect(contentOf(editor).split(" BT")[0]).toBe("q .24 0 0 -.24 0 800 cm 375 333.3333 708.3333 341.6667 re S Q");
        expect(where(editor, "Outside")).toEqual([100, 624]);
        expect(shrink(editor, "uuuu")).toMatchObject({ changed: true, sent: -12 });
        expect(contentOf(editor).split(" BT")[0]).toBe(scaled);

        // 90 度回した文（行は上へ進み、行送りは右へ）を囲む枠（80〜150 × 90〜254）：右の辺が、右へ動く
        const turned = (x: number, lines: readonly string[]) => `BT /F2 10 Tf 0 1 -1 0 ${x} 100 Tm ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET`;
        const sideways = open(`80 90 70 164 re S ${turned(100, BODY)} ${turned(164, ["Outside"])}`);
        expect(grow(sideways)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(boxes(sideways)).toEqual([[80, 90, 162, 254]]);
        expect(contentOf(sideways).split(" BT")[0]).toBe("80 90 82 164 re S");
        expect(where(sideways, "Outside")).toEqual([176, 100]);
        expect(shrink(sideways, "uuuu")).toMatchObject({ changed: true, sent: -12 });
        expect(contentOf(sideways).split(" BT")[0]).toBe("80 90 70 164 re S");
      });

      it("tells where the picture that follows a stretched block comes from: a band clear of ink, chosen column by column", () => {
        // 字形の分かる書体（埋め込み。x は 0〜500、b は 0〜700、p は -200〜500 の四角。幅 600）で組んだ、詰まった表：
        // 段落（行は 700・688・676・664）のすぐ下に罫線（661.5。最後の行の p の下の端 662 から、線の縁 661.75 まで 0.25）。
        // 隣の欄の字（668）は、段落の行と互い違い。かたまり（罫線から下）のすぐ上を横切る1行には、どこかで字が掛かる
        const square = (x0: number, y0: number, x1: number, y1: number): P[] => [[x0, y0, true], [x1, y0, true], [x1, y1, true], [x0, y1, true]];
        const program = trueTypeFont({
          glyphs: [[], [], simple([square(50, 0, 550, 500)]), simple([square(50, 0, 550, 700)]), simple([square(50, -200, 550, 500)])],
          advances: [600, 600, 600, 600, 600],
          cmap: [[3, 1, { 32: 1, 120: 2, 98: 3, 112: 4 }]],
          post: [".notdef", "space", "x", "b", "p"],
        });
        const objects: Objects = {
          12: `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Boxes /FirstChar 32 /LastChar 120 /Widths [${"600 ".repeat(89)}] /Encoding /WinAnsiEncoding /FontDescriptor 13 0 R >>`,
          13: "<< /Type /FontDescriptor /FontName /ABCDEF+Boxes /Flags 32 /FontBBox [0 -200 600 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
          14: ["", String.fromCharCode(...program)],
        };
        const text = stack(100, 700, ["xxxx bbbb xxxx bbbb xxxx", "bbbb xxxx bbbb xxxxxxx", "xxxx bbbb xxxx bbbb xx", "pppppp xxxx"], "F3");
        const table = "0.5 w 90 712 m 380 712 l S 90 661.5 m 380 661.5 l S 90 602 m 380 602 l S 90 602 m 90 712 l S 260 602 m 260 712 l S 380 602 m 380 712 l S";
        const editor = open(`${text} BT /F3 10 Tf 270 668 Td (bbbb) Tj ET ${table} BT /F3 10 Tf 100 640 Td (xxxx) Tj ET`, objects, "<< /Font << /F3 12 0 R >> >>");
        const r = insert(editor, "pppppp xxxx", " bbbb xxxx bbbb xxxx", 11);
        expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
        expect(where(editor, "xxxx", 0)).toEqual([100, 700]);
        const moved = blocks(r);
        expect(moved.map((m) => [m.quad[0], m.quad[2], m.by])).toEqual([[[89.75, 661.75], [380.25, 601.75], [0, -12]]]);
        // 帯（左から）：字のない幅では、かたまりのすぐ上（字の大きさ1つぶんまで）。段落の最後の行の幅では、その行と
        // 前の行のインクの間（669〜676）。隣の欄の字の幅では、その字のインクの下（668 まで）：続く幅と1つの帯
        expect(moved[0]!.stretch).toEqual({
          longer: true,
          from: [
            [[89.75, 671.75], [100, 671.75], [100, 661.75], [89.75, 661.75]],
            [[100, 676], [166, 676], [166, 669], [100, 669]],
            [[166, 668], [380.25, 668], [380.25, 661.75], [166, 661.75]],
          ],
        });
        // 段落の最後の行の語の下線（行の飾り：動かない）は、字と同じに避ける。帯は、下線と罫線の間に限らない
        const underlined = open(`${text} BT /F3 10 Tf 270 668 Td (bbbb) Tj ET ${table} 101 663.2 m 136 663.2 l S BT /F3 10 Tf 100 640 Td (xxxx) Tj ET`, objects, "<< /Font << /F3 12 0 R >> >>");
        expect(blocks(insert(underlined, "pppppp xxxx", " bbbb xxxx bbbb xxxx", 11))[0]!.stretch).toEqual(moved[0]!.stretch);
        // 縮めるときは、帯は要らない（跡には、かたまりの下にあった画が続く）
        const back = remove(editor, " bbbb xxxx bbbb xxxx", " bbbb xxxx bbbb xxxx");
        expect(back).toMatchObject({ changed: true, sent: -12 });
        expect(blocks(back).map((m) => m.stretch)).toEqual([{ longer: false, from: null }]);
      });

      it("does not stretch what would change its shape: stops at an edge that crosses the cut at a slant", () => {
        // 欄の下の罫線（658）と、段落の脇を斜めに上がる辺（1つの経路）。斜めの辺は、伸ばせない：罫線の一部だけを
        // 送ると、図がちぎれる。何も送らない。足す行は、罫線に重なる：断る
        const editor = open(`${body} 0.5 w 90 658 m 260 658 l S 260 658 m 300 720 l S ${cell(642)}`);
        const before = boxes(editor);
        refuses(editor, () => grow(editor), { overlap: true, held: "fixed" });
        expect(boxes(editor)).toEqual(before);
        expect(where(editor, "Next")).toEqual([100, 642]);
      });

      it("reads a frame it sent up past the old end of the paragraph as sent, not as a frame around the paragraph", () => {
        // 段落の下の枠（600〜658）。段落の最後の行を消すと、枠は1行ぶん上がり、上の辺（670）は、段落の元の下の端（662）より
        // 上に来る。次の編集でも、元の位置の配置で読む：枠は、送ってあるもの
        const editor = open(`${body} 0.5 w 90 600 170 58 re S ${cell(620, "In the frame")}`);
        expect(remove(editor, " oo", "qqqq.")).toMatchObject({ changed: true, sent: -12, overlap: false });
        expect(boxes(editor)).toEqual([[90, 612, 260, 670]]);
        expect(where(editor, "In the")).toEqual([100, 632]);
        // 行を足し直すと、元の所に戻る
        const r = insert(editor, "nnnn", " oo pppppp qqqq.", 4);
        expect(r).toMatchObject({ changed: true, sent: 12, overlap: false });
        expect(r.held).toBeUndefined();
        expect(boxes(editor)).toEqual([[90, 600, 260, 658]]);
        expect(drawn(editor)).toBe("0.5 w 90 600 170 58 re S");
      });
    });

    it("leaves the underline of the last line with the line, and sends a rule that is wider than the line", () => {
      // 最後の行（664）の語 "pppppp"（100〜136）の下線（662.5）：行のもの。下のものとして送ると、字から離れる
      // （後ろに足した字は、下線のない "qqqq." の続き：下線は、そのまま。下線の語に続けて打つ場合は decor.test.ts）
      const underlined = page("0.5 w 100 662.5 m 136 662.5 l S");
      expect(grow(underlined)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(where(underlined, "Caption")).toEqual([100, 628]);
      expect(boxes(underlined)).toEqual([[100, 662.5, 136, 662.5]]);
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
      // 段落の最後の行の語 "pppppp" のリンク（字の周りに余白）・次の段落の行のリンク（範囲と、四辺形）・見出しの上の
      // 書き込み（線）
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Link /Rect [98 661 138 674] /Border [0 0 1] >>",
        31: "<< /Type /Annot /Subtype /Link /Rect [98 637 228 650] /QuadPoints [100 648 226 648 100 638 226 638] >>",
        32: "<< /Type /Annot /Subtype /Ink /Rect [98 596 146 610] /InkList [[100 598 144 598] [100 608 144 608]] >>",
        33: "<< /Type /Annot /Subtype /Popup /Rect [300 500 400 640] >>",
      };
      const editor = withAnnotations(`${body} ${next}`, "30 0 R 31 0 R 32 0 R 33 0 R", objects);
      const before = boxes(editor);
      expect(before).toEqual([[98, 661, 138, 674], [98, 637, 228, 650], [98, 596, 146, 610]]);
      expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect([where(editor, "Second"), where(editor, "Heading")]).toEqual([[100, 628], [100, 588]]);
      // 段落の行のリンクは、そのまま。送った行のリンクと書き込みは、行と同じだけ下へ
      expect(boxes(editor)).toEqual([[98, 661, 138, 674], [98, 625, 228, 638], [98, 584, 146, 598]]);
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
      expect(boxes(editor)).toEqual([[98, 661, 138, 674], [98, 625, 228, 638], [98, 584, 146, 598]]);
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
      // もう1行足すと、次の段落に重なる：断る
      refuses(editor, () => insert(editor, "uuuu", ` vvvv wwww xxxx yyyy zzzz`, 4), { overlap: true, held: "annotation" });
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

// ページの流れの帳簿：伸び縮みしている段落の流れを、ページごとにすべて覚え、送る長さを、帳簿の全体から決める
// （docs/decisions.md「ページの流れの帳簿」）。どの段落を先に直したかに、よらない
describe("the flows of a page, decided together", () => {
  /** 層：床は、床を作るもの（props）と、上の層から持ち越した下の端（slack。段落と一緒に動く）の、いちばん下 */
  const tier = (t: Partial<JointTier> & { bottom: number }): JointTier => {
    const props = t.props ?? [];
    const slack = t.slack ?? -Infinity;
    return { floor: Math.max(slack, ...props.map((p) => p.bottom)), props, slack, up: Infinity, down: Infinity, lines: [], shapes: [], images: [], annotations: [], stretched: [], ...t };
  };
  const flowOf = (f: Partial<JointFlow> & { cut: number; bottom: number; tiers: JointTier[] }): JointFlow => ({ own: [], limit: Infinity, stop: "page", limitOf: null, ...f });
  const line = (index: number) => ({ kind: "line" as const, index });

  it("gives one flow the lengths of the tiers' formula", () => {
    // 層ごとに：押す高さは、上の層の下の端と床の低いほう。上へは、切り抜きの窓の中まで
    const reference = (f: JointFlow): number[] => {
      const out: number[] = [];
      let [before, after] = [f.cut, f.bottom];
      for (const t of f.tiers) {
        const press = Math.max(before, t.floor);
        let by = Math.max(after, t.floor) - press;
        if (by < 0 && t.lines.length > 0) by = Math.max(by, -t.up);
        out.push(by);
        before = Math.max(press, t.bottom);
        after = before + by;
      }
      return out;
    };
    const tiers = [tier({ bottom: 130, lines: [1], slack: 112 }), tier({ bottom: 150, lines: [2], props: [{ bottom: 140, ref: null }], up: 6 }), tier({ bottom: 180, lines: [3] })];
    for (const bottom of [100, 106, 112, 124, 160, 94, 70]) {
      const f = flowOf({ cut: 100, bottom, tiers });
      const shifts = jointShifts([f])!;
      expect(shifts.by, String(bottom)).toEqual([reference(f)]);
      expect(shifts.frames).toEqual([0]);
      reference(f).forEach((by, k) => expect(shifts.lines.get(k + 1) ?? 0, `${bottom} ${k}`).toBe(by));
    }
  });

  it("sends a paragraph with the flow it stands in, and what follows it by both", () => {
    // 段落 A（行 0）の下に、段落 B（行 1）、その下に行 2。A の流れは B と行 2 を、B の流れは行 2 を持つ
    const a = (bottom: number) => flowOf({ cut: 100, bottom, own: [0], tiers: [tier({ bottom: 160, lines: [1, 2] })] });
    const b = (bottom: number) => flowOf({ cut: 130, bottom, own: [1], tiers: [tier({ bottom: 160, lines: [2] })] });
    // どちらも1行ぶん伸びた：B は A に送られ、行 2 は、その上に、B の伸びた分
    const both = jointShifts([a(112), b(142)])!;
    expect([both.frames, [...both.lines].sort()]).toEqual([[0, 12], [[1, 12], [2, 24]]]);
    // 帳簿の並びには、よらない
    expect([...jointShifts([b(142), a(112)])!.lines].sort()).toEqual([[1, 12], [2, 24]]);
    // A が伸びても、B が同じだけ縮んでいれば、行 2 には伝わらない（いちばん近い段落の流れが決める）
    expect([...jointShifts([a(112), b(118)])!.lines]).toEqual([[1, 12]]);
    // A だけ・B だけ
    expect([...jointShifts([a(112), b(130)])!.lines].sort()).toEqual([[1, 12], [2, 12]]);
    expect([...jointShifts([a(100), b(142)])!.lines]).toEqual([[2, 12]]);
  });

  it("moves a floor with the paragraph that makes it", () => {
    // 並んだ2つの段（左は行 0・下の端 100、右は行 1・下の端 124）と、両方にまたがる見出し（行 2）。右の段の上の
    // 段落 C（行 3）。見出しは、低いほうの段に支えられる
    const left = (bottom: number) => flowOf({ cut: 100, bottom, own: [0], tiers: [tier({ bottom: 150, lines: [2], props: [{ bottom: 124, ref: line(1) }] })] });
    const right = (bottom: number) => flowOf({ cut: 124, bottom, own: [1], tiers: [tier({ bottom: 150, lines: [2], props: [{ bottom: 100, ref: line(0) }] })] });
    const top = (bottom: number) => flowOf({ cut: 60, bottom, own: [3], tiers: [tier({ bottom: 124, lines: [1] }), tier({ bottom: 150, lines: [2], props: [{ bottom: 100, ref: line(0) }] })] });
    const heading = (flows: JointFlow[]) => jointShifts(flows)!.lines.get(2) ?? 0;
    // 左の段が、右の段の下の端まで伸びる間は、動かない。越えた分だけ動く
    expect([heading([left(124), right(124)]), heading([left(136), right(124)])]).toEqual([0, 12]);
    // 右の段が伸びれば、その分。両方なら、低いほう
    expect([heading([left(100), right(148)]), heading([left(136), right(148)]), heading([right(148), left(136)])]).toEqual([24, 24, 24]);
    // 右の段の上の段落が伸びる：右の段ごと下がり、左の段の流れの床（右の段の下の端）も、一緒に下がる
    const pushed = jointShifts([left(130), right(124), top(72)])!;
    expect([pushed.frames, [...pushed.lines].sort()]).toEqual([[0, 12, 0], [[1, 12], [2, 12]]]);
    expect(pushed.by[0]).toEqual([12]);
  });

  it("tells when a limit is passed, and moves the limit with what makes it", () => {
    const a = (bottom: number, limitOf: JointFlow["limitOf"] = null) => flowOf({ cut: 100, bottom, own: [0], limit: 170, stop: "fixed", limitOf, tiers: [tier({ bottom: 160, lines: [1], down: 30 })] });
    const exceeds = (flows: JointFlow[]) => jointExceeds(flows, jointShifts(flows)!, 1e-6);
    expect([exceeds([a(110)]), exceeds([a(112)])]).toEqual([null, "fixed"]);
    // 限りを決めたものが、ほかの流れに送られていれば、限りも動く
    const other = flowOf({ cut: 150, bottom: 162, own: [5], tiers: [tier({ bottom: 170, lines: [9] })] });
    expect([exceeds([a(112, line(9)), other]), exceeds([a(124, line(9)), other])]).toEqual([null, "fixed"]);
    // 切り抜きの窓の中で動かせる長さ
    const wide = flowOf({ cut: 100, bottom: 140, own: [0], tiers: [tier({ bottom: 160, lines: [1], down: 30 })] });
    expect(exceeds([wide])).toBe("container");
  });

  /** ページの、覚えた流れ：段落と、落ち着いた下の端 */
  const ledger = (editor: DocumentEditor) => editor.page(0).flows().map((e) => [lineText(editor.page(0).lines[editor.page(0).paragraphs[e.paragraph]![0]!]!).slice(0, 4), round(-e.memory.settled)]);

  it("keeps what a paragraph has sent while another paragraph is edited", () => {
    // 下の行（640）は、送った先（628）で、隣の段の行と同じ高さに並ぶ。ほかの段落を直しても、流れの覚えは残る：
    // 消せば、送ったものだけが、元の位置に戻る（今の配置から読み直すと、隣の段の行まで引き上げる）。ほかの段落
    // （Elsewhere）は、1字入れても折り返さない長さ（ページの行が使っている幅の内）
    for (const x of [262, 300]) {
      const editor = open(`${body} BT /F2 10 Tf 100 640 Td (Left note is quite long) Tj ET BT /F2 10 Tf ${x} 628 Td (Right) Tj 0 -12 Td (column) Tj ET BT /F2 10 Tf 400 400 Td (Elsewhere here) Tj ET`);
      const before = ink(editor);
      expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, sent: 12 });
      expect(insert(editor, "Elsewhere", "X")).toMatchObject({ changed: true, sent: 0 });
      expect(ledger(editor)).toEqual([["aaaa", 652]]);
      expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
      expect([where(editor, "Left"), where(editor, "Right"), where(editor, "column")]).toEqual([[100, 640], [x, 628], [x, 616]]);
      expect(ledger(editor)).toEqual([]);
      expect(remove(editor, "X", "X")).toMatchObject({ changed: true });
      expect(ink(editor)).toEqual(before);
    }
  });

  // 左の段（段落 A と、その下の段落 B）と、右の段（下の端 614.43：左の段より1行ぶん低い）。その下に、両方にまたがる見出し
  const columns = `${body} ${stack(100, 640, NEXT)} ${stack(300, 700, ["Right column, first line", "second line of it, and", "the third line, and so", "on to the fourth, and", "the fifth line, and", "the sixth line, and", "the seventh, and then", "the eighth line of it."])} BT /F2 10 Tf 100 580 Td (A heading across both of the columns above it) Tj ET`;
  /** B に足す1行ぶん：新しい行（"wrap"）は、打った字だけ */
  const MORE = " More words that wrap";

  it("comes to the same page whichever paragraph was edited first", () => {
    const places = (editor: DocumentEditor) => [where(editor, "Second")[1], where(editor, "wrap")[1], where(editor, "A heading")[1]];
    // A を2行ぶん、B を1行ぶん伸ばす：A → B → A の順と、B → A の順
    const first = open(columns);
    insert(first, "qqqq.", ONE, 5);
    expect(insert(first, "here.", MORE, 5)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect(ledger(first)).toEqual([["aaaa", 652], ["Seco", 616]]);
    // B の流れを覚えたまま、A が伸びる：B は、足した行ごと下がり、見出しは、その下に
    const r = insert(first, "uuuu", TWO.slice(ONE.length), 4);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
    expect(places(first)).toEqual([616, 592, 556]);
    expect(ledger(first).sort()).toEqual([["Seco", 616], ["aaaa", 640]]);
    const second = open(columns);
    insert(second, "here.", MORE, 5);
    expect(insert(second, "qqqq.", TWO, 5)).toMatchObject({ changed: true, added: 2, overlap: false, sent: 24 });
    expect(ink(second)).toEqual(ink(first));
    // A を元に戻す：B だけを伸ばしたページと、字の位置も、帳簿も同じ
    const only = open(columns);
    insert(only, "here.", MORE, 5);
    for (const editor of [first, second]) {
      expect(remove(editor, " rrrr", "zzzz")).toMatchObject({ changed: true, sent: -24 });
      expect(ink(editor)).toEqual(ink(only));
      expect(ledger(editor)).toEqual(ledger(only));
    }
    // B を元に戻す：A だけを伸ばしたページと同じ
    const upper = open(columns);
    insert(upper, "qqqq.", TWO, 5);
    const third = open(columns);
    insert(third, "qqqq.", ONE, 5);
    insert(third, "here.", MORE, 5);
    insert(third, "uuuu", TWO.slice(ONE.length), 4);
    expect(remove(third, " More", "wrap")).toMatchObject({ changed: true });
    expect(ink(third)).toEqual(ink(upper));
    expect(ledger(third)).toEqual(ledger(upper));
  });

  it("tells what it sent as blocks while each block moves as one", () => {
    // B の流れを覚えたまま A が伸びる：B も見出しも、A の流れの層のまとまり。それぞれが、1行ぶん動く
    const editor = open(columns);
    insert(editor, "qqqq.", ONE, 5);
    insert(editor, "here.", MORE, 5);
    const r = insert(editor, "uuuu", TWO.slice(ONE.length), 4);
    expect(r).toMatchObject({ changed: true, sent: 12 });
    expect(r.scattered).toBeUndefined();
    expect(blocks(r).map((b) => b.by)).toEqual([[0, -12], [0, -12]]);
  });

  // 動かせない罫線（590）の上に、段落 A・段落 B・1行（604）。1行ぶんだけ、送る場所がある
  const tight = `${body} ${stack(100, 640, NEXT)} BT /F2 10 Tf 100 604 Td (Caption) Tj ET /Pattern CS /P1 SCN 0 w 100 590 m 244 590 l S`;

  it("settles the lines a paragraph below was left with once room is freed", () => {
    const editor = open(tight);
    // A が1行ぶん伸びて、場所を使う。B の足した行は、送る場所がない：足したまま
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect(insert(editor, "here.", MORE, 5)).toMatchObject({ changed: true, added: 1, sent: 0, held: "fixed" });
    expect([where(editor, "Second")[1], where(editor, "wrap")[1], where(editor, "Caption")[1]]).toEqual([628, 604, 592]);
    // B は、行を残したときに読んだ流れを持って待つ（落ち着いた行は元のまま：帳簿の流れは、A のものだけ）
    const waiting = () => editor.reading(0).composed.filter((c) => c.waits);
    expect(waiting().map((c) => [c.flow === undefined, c.stalled?.stop, c.stalled?.tiers.every((t) => t.by === 0)])).toEqual([[true, "fixed", true]]);
    expect(editor.page(0).flows()).toHaveLength(1);
    // A を元に戻す：空いた所へ、B の足した行が落ち着く（B だけを伸ばしたページと同じ）。1つの編集・1つの取り消し
    const revision = editor.revision;
    const r = remove(editor, " rrrr", "uuuu");
    expect(r).toMatchObject({ changed: true, sent: -12, scattered: true });
    expect(r.moved).toBeUndefined();
    expect(editor.revision).toBe(revision + 1);
    expect(waiting()).toEqual([]);
    expect([where(editor, "Second")[1], where(editor, "wrap")[1], where(editor, "Caption")[1]]).toEqual([640, 616, 592]);
    const only = open(tight);
    expect(insert(only, "here.", MORE, 5)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect(ink(editor)).toEqual(ink(only));
    expect(editor.undo()).toBe(true);
    expect([where(editor, "Second")[1], where(editor, "wrap")[1], where(editor, "Caption")[1]]).toEqual([628, 604, 592]);
    expect(editor.redo()).toBe(true);
    expect(ink(editor)).toEqual(ink(only));
    // B の足した行を消せば、元のページ
    expect(remove(editor, " More", "wrap")).toMatchObject({ changed: true, sent: -12 });
    expect(ink(editor)).toEqual(ink(open(tight)));
  });

  it("settles the lines a paragraph above was left with, moving the paragraph that was edited", () => {
    const editor = open(tight);
    // B が1行ぶん伸びて、場所を使う。A の足した行は、B を送れない：足したまま
    expect(insert(editor, "here.", MORE, 5)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect(insert(editor, "qqqq.", ONE, 5)).toMatchObject({ changed: true, added: 1, sent: 0, held: "fixed" });
    expect([where(editor, "tttt")[1], where(editor, "Second")[1], where(editor, "Caption")[1]]).toEqual([652, 640, 592]);
    // B を元に戻す：空いた所へ、A の足した行が落ち着き、直した B は、1行ぶん下がる。キャレットは、文の同じ所
    const r = remove(editor, " More", "wrap");
    expect(r).toMatchObject({ changed: true, sent: -12, scattered: true });
    expect([where(editor, "tttt")[1], where(editor, "Second")[1], where(editor, "Caption")[1]]).toEqual([652, 628, 592]);
    const page = editor.page(0);
    expect(lineText(page.lines[r.position!.line]!).trimEnd()).toBe("on here.");
    expect([r.position!.index, r.caret.map(round)]).toEqual([8, [148, 616]]);
    const only = open(tight);
    insert(only, "qqqq.", ONE, 5);
    expect(ink(editor)).toEqual(ink(only));
    // A の足した行を消せば、元のページ
    expect(remove(editor, " rrrr", "uuuu")).toMatchObject({ changed: true, sent: -12 });
    expect(ink(editor)).toEqual(ink(open(tight)));
  });

  it("leaves the lines waiting when the room that is freed is not enough", () => {
    // A が2行ぶん伸びる（1行ぶんは送れ、もう1行は足したまま）。B に1行足す（場所がない）。A を1行ぶん戻しても、
    // A の落ち着いた下の端は動かない：B の行は、足したまま
    const editor = open(tight);
    expect(insert(editor, "qqqq.", TWO, 5)).toMatchObject({ changed: true, added: 2, sent: 12, held: "fixed" });
    expect(insert(editor, "here.", MORE, 5)).toMatchObject({ changed: true, added: 1, sent: 0, held: "fixed" });
    const r = remove(editor, " vvvv", "zzzz");
    expect(r).toMatchObject({ changed: true, sent: 0 });
    expect(r.scattered).toBeUndefined();
    expect([where(editor, "Second")[1], where(editor, "wrap")[1], where(editor, "Caption")[1]]).toEqual([628, 604, 592]);
  });

  it("takes how far a paragraph over two columns is carried from the column it ends in", () => {
    // 2つの欄（左 100〜、右 300〜）。B は、左の欄の下から、右の欄の上へ続く段落。A（左の欄の上）が伸びると、B の
    // 左の欄の行は送られるが、B の終わり（右の欄）は動かない：B が伸びたとき、後ろに続く行は、B の伸びた分だけ動く
    // （B の行の多くが送られていても、流れの始まりは、段落の終わりの欄）
    const content = `${stack(100, 72, ["Alpha beta gamma delta", "epsilon zeta."])} ${stack(100, 36, ["The paragraph that runs", "over two columns and its"])} ${stack(300, 72, ["second part is over here", "in the next column."])} BT /F2 10 Tf 300 36 Td (After the paragraph.) Tj ET`;
    const growA = (e: DocumentEditor) => insert(e, "zeta.", " eta theta iota kappa", 5);
    const growB = (e: DocumentEditor) => insert(e, "column.", " and more words go here", 7);
    const [ab, ba, a, b] = [open(content), open(content), open(content), open(content)];
    expect(ab.page(0).paragraphs.map((p) => p.length)).toEqual([2, 4, 1]);
    expect(growA(ab)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect([where(ab, "runs")[1], where(ab, "its")[1], where(ab, "second")[1], where(ab, "After")[1]]).toEqual([24, 12, 72, 36]);
    expect(growB(ab)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect([where(ab, "runs")[1], where(ab, "second")[1], where(ab, "more")[1], where(ab, "After")[1]]).toEqual([24, 72, 48, 24]);
    // 直す順によらない。片方を戻せば、もう片方だけを直したページ
    growB(ba);
    growA(ba);
    expect(drawn(ba)).toEqual(drawn(ab));
    growA(a);
    growB(b);
    expect(remove(ab, " eta", "kappa")).toMatchObject({ changed: true });
    expect(drawn(ab)).toEqual(drawn(b));
    expect(ba.page(0).edit(find(ba.page(0), "column.", 7), find(ba.page(0), "go here", 7), "")).toMatchObject({ changed: true });
    expect(drawn(ba)).toEqual(drawn(a));
  });

  it("sends a frame that a paragraph above it carries and a paragraph in it stretches, whichever was edited first", () => {
    // A（枠の上）と、枠の中の B。A が伸びると、枠は丸ごと送られる。B が伸びると、枠は、B より下だけが伸びる。両方なら、
    // 枠の上の辺は A の分だけ、下の辺は A と B の分だけ動く（伸びた長さは、下の部分の動き − 枠ごとの動き）
    const content = `${stack(100, 700, ["aaaa bbbb cccc dddd eeee", "ffff gggg."])} 90 500 170 100 re S ${stack(100, 580, ["kkkk llll mmmm nnnn oooo", "pppp qqqq."])} BT /F2 10 Tf 100 520 Td (inside the frame) Tj ET BT /F2 10 Tf 100 480 Td (outside the frame) Tj ET`;
    const growA = (e: DocumentEditor) => insert(e, "gggg.", " hhhh iiii jjjj xxxx", 5);
    const growB = (e: DocumentEditor) => insert(e, "qqqq.", " rrrr ssss tttt uuuu", 5);
    const frame = (e: DocumentEditor) => e.page(0).text.shapes[0]!.box.map(round);
    const [ab, ba, a, b] = [open(content), open(content), open(content), open(content)];
    expect(growA(a)).toMatchObject({ changed: true, added: 1, sent: 12 });
    expect([frame(a), where(a, "inside")[1], where(a, "outside")[1]]).toEqual([[90, 488, 260, 588], 508, 468]);
    expect(growB(b)).toMatchObject({ changed: true, added: 1 });
    expect([frame(b), where(b, "inside")[1], where(b, "outside")[1]]).toEqual([[90, 494, 260, 600], 508, 474]);
    growA(ab);
    expect(growB(ab)).toMatchObject({ changed: true, added: 1 });
    expect([frame(ab), where(ab, "kkkk")[1], where(ab, "inside")[1], where(ab, "outside")[1]]).toEqual([[90, 482, 260, 588], 568, 496, 462]);
    growB(ba);
    expect(growA(ba)).toMatchObject({ changed: true, added: 1 });
    expect([frame(ba), drawn(ba)]).toEqual([frame(ab), drawn(ab)]);
    // 片方を戻せば、もう片方だけを直したページ
    expect(remove(ab, " hhhh", "xxxx")).toMatchObject({ changed: true });
    expect([frame(ab), drawn(ab)]).toEqual([frame(b), drawn(b)]);
    expect(remove(ba, " rrrr", "uuuu")).toMatchObject({ changed: true });
    expect([frame(ba), drawn(ba)]).toEqual([frame(a), drawn(a)]);
  });
});
