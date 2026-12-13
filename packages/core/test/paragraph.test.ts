// 段落の編集と組み直し（src/edit/paragraph.ts・PageEditor.edit）。等幅の Courier（10pt で1字 6pt）で組んだ段落を
// 編集して、行の切れ目と字の位置を確かめる。行の中だけの編集（折り返さない）は edit.test.ts。
import { describe, expect, it } from "vitest";
import { lineText, type DocumentEditor, type EditResult, type PageEditor } from "../src";
import { contentOf, open, saved, type Objects } from "./helpers/edit";

/** 行を、行送り 12 で積む（1つのテキストオブジェクト。行ごとに Td） */
const stack = (x: number, y: number, lines: readonly string[], font = "F2", size = 10) =>
  `BT /${font} ${size} Tf ${x} ${y} Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l.replace(/[()\\]/g, "\\$&")}) Tj`).join(" ")} ET`;
const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
/** 段落ごとの行の文字列 */
const read = (editor: DocumentEditor) => {
  const page = editor.page(0);
  return page.paragraphs.map((p) => p.map((i) => lineText(page.lines[i]!)));
};
/** 行ごとの、最初の字の位置（x, y）。横書きの行のベースラインは、行送りの向き（下）の座標 */
const starts = (editor: DocumentEditor) => editor.page(0).lines.map((l) => [round(l.stops[0]!), round(-l.baseline)]);
/** 語 word の最初の字の位置 */
const where = (editor: DocumentEditor, word: string): [number, number] => {
  const chars = editor.page(0).text.chars;
  const text = chars.map((c) => c.text).join("");
  const i = text.indexOf(word);
  expect(i, word).toBeGreaterThanOrEqual(0);
  return [round(chars[i]!.matrix[4]), round(chars[i]!.matrix[5])];
};
/** 文字列 text を含む行と、その中の find の始まりの境目 */
const find = (page: PageEditor, find: string, offset = 0) => {
  const line = page.lines.findIndex((l) => lineText(l).includes(find));
  expect(line, find).toBeGreaterThanOrEqual(0);
  return { line, index: lineText(page.lines[line]!).indexOf(find) + offset };
};
/** find の前（offset で後ろへ）に text を入れる */
const insert = (editor: DocumentEditor, before: string, text: string, offset = 0): EditResult => {
  const page = editor.page(0);
  const at = find(page, before, offset);
  return page.edit(at, at, text);
};
/** 文字列 target を replacement に置き換える（1行の中） */
const replace = (editor: DocumentEditor, target: string, replacement: string): EditResult => {
  const page = editor.page(0);
  const from = find(page, target);
  return page.edit(from, { line: from.line, index: from.index + target.length }, replacement);
};

/** find の前（offset で後ろへ）に、1字ずつ打つ（打つたびに、編集器の返した位置から続ける） */
const type = (editor: DocumentEditor, before: string, text: string, offset = 0): { line: number; index: number } => {
  let at = find(editor.page(0), before, offset);
  for (const ch of text) {
    const r = editor.page(0).edit(at, at, ch);
    expect(r.position, ch).toBeTruthy();
    at = r.position!;
  }
  return at;
};
/** 字（空白でないもの）と位置 */
const ink = (editor: DocumentEditor) => editor.page(0).text.chars.filter((c) => c.text.trim() !== "").map((c) => [c.text, Math.round(c.matrix[4] * 1e6) / 1e6, Math.round(c.matrix[5] * 1e6) / 1e6]);

/**
 * 足した行が収まらない編集は、文書を変えずに断る（refused "room"。docs/decisions.md の「収まらない編集は断る」）：
 * 収まらない様子（why）を返し、内容・版は、元のまま
 */
const refuses = (editor: DocumentEditor, edit: () => EditResult, why: Partial<EditResult>, message?: string): void => {
  const state = () => [contentOf(editor), editor.revision, editor.canUndo];
  const before = state();
  expect(edit(), message).toMatchObject({ changed: false, refused: "room", ...why });
  expect(state(), message).toEqual(before);
};

// 幅 24 字（144pt。100〜244）の、右をそろえない段落。どの行も、次の行の最初の語は入らない
const RAGGED = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];

describe("editing a paragraph: rewrapping", () => {
  it("sends the words that no longer fit to the next lines", () => {
    const editor = open(stack(100, 700, RAGGED));
    expect(read(editor)).toEqual([RAGGED]);
    // 行の幅の限りは、元の行の切れ目と食い違わない、いちばん広い幅（2行目の後ろに次の語「kkkk」が入らない 162 の手前）
    const r = insert(editor, "gggg", "XXXXXXXX ");
    expect(r).toMatchObject({ changed: true, rejected: [], added: 0, overlap: false, open: 0 });
    // 2行目からあふれた語が3行目の頭へ、3行目からあふれた語が4行目の頭へ。行の終わりの空白は、上の行に残る
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX gggg hhhh ", "iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq."]]);
    expect(starts(editor)).toEqual([[100, 700], [100, 688], [100, 676], [100, 664]]);
    expect(where(editor, "gggg")).toEqual([184, 688]);
    expect(where(editor, "iiiiiii")).toEqual([100, 676]);
    expect(where(editor, "kkkk")).toEqual([148, 676]);
    expect(where(editor, "nnnn")).toEqual([100, 664]);
    expect(where(editor, "pppppp")).toEqual([148, 664]);
    // キャレットは、入れた字の後ろ
    expect(r.caret.map(round)).toEqual([184, 688]);
    expect(r.position).toEqual({ line: 1, index: 14 });
    // 1行目の命令は、元のバイトのまま。動いた字は、元の命令の場所で、立ち上がり（Ts）とペンの送りで次の行に描く
    // （行の位置を Td で積み重ねた文書：行の行列には触らない）
    expect(contentOf(editor)).toBe(
      "BT /F2 10 Tf 100 700 Td (aaaa bbbb cccc dddd eeee) Tj 0 -12 Td (ffff XXXXXXXX gggg hhhh ) Tj -12 Ts [14400(iiiiiii )] TJ 0 Ts " +
        "0 -12 Td [-4800(kkkk llll mmmm )] TJ -12 Ts [13800(nnnn oo )] TJ 0 Ts 0 -12 Td [-4800(pppppp qqqq.)] TJ ET",
    );
  });

  it("lets the longest line of a ragged paragraph take a few more letters before it wraps", () => {
    // 行の幅の限りは、いちばん長い行（1行目、24 字）ではなく、元の行の切れ目と食い違わない、いちばん広い幅（2行目の後ろに
    // 次の語「kkkk」が入らない 162＝27 字の手前）。1行目に字を足しても、27 字に届くまでは折り返さず、後ろも送らない（#15）
    const editor = open(stack(100, 700, RAGGED));
    expect(insert(editor, "eeee", "XX", 4)).toMatchObject({ changed: true, added: 0, sent: 0 });
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeeeXX", ...RAGGED.slice(1)]]);
    expect(where(editor, "ffff")).toEqual([100, 688]);
    // 27 字目で、語を次の行へ
    insert(editor, "eeeeXX", "Y", 6);
    expect(read(editor)[0]!.slice(0, 2)).toEqual(["aaaa bbbb cccc dddd ", "eeeeXXY ffff gggg hhhh "]);
  });

  it("pulls a word up only within the longest line, judged by the line it was on first, whatever the order of the edits", () => {
    // "dddd eeee" を "xx yy" に置き換える：次の行の "ffff" は、上げると 25 字（いちばん長い行の 24 字を超える）：上げない。
    // 1字ずつ打っても（途中で行が短くなり、"ffff" を上げた後に、行が伸びる）、同じ組み（#15）
    const pasted = open(stack(100, 700, RAGGED));
    const at = (editor: DocumentEditor) => [find(editor.page(0), "dddd"), find(editor.page(0), "eeee", 4)] as const;
    pasted.page(0).edit(...at(pasted), "xx yy");
    expect(read(pasted)).toEqual([["aaaa bbbb cccc xx yy", ...RAGGED.slice(1)]]);
    const typed = open(stack(100, 700, RAGGED));
    let pos = typed.page(0).edit(...at(typed), "x").position!;
    expect(read(typed)[0]![0]).toBe("aaaa bbbb cccc x ffff ");
    for (const ch of "x yy") pos = typed.page(0).edit(pos, pos, ch).position!;
    // 字と位置は同じ（1字ずつ打つと、上げた "ffff" の前の行の切れ目が空白の字になり、"ffff" が戻った後も、行の終わりの
    // 見えない空白として残る）
    const trimmed = (editor: DocumentEditor) => read(editor).map((p) => p.map((l) => l.trimEnd()));
    expect(trimmed(typed)).toEqual(trimmed(pasted));
    expect(ink(typed)).toEqual(ink(pasted));
  });

  it("moves a whole line that the growing paragraph pushes down as it is, with the spacing it was drawn with", () => {
    // 1行目は、次の語が入るのに折った行（作者の切れ目）。2・3行目の語の間は字の位置で空け、3行目は広い（9）。1行目に
    // 語を足すと、2・3行目は1行ずつ下へ送られる：組み直さず、字の並びは元のまま（監査役の pdf-editor#26：段落の
    // ふつうの語の間（3）で組み直すと、送った行の語の位置が変わる）
    const rows = ["(aaaa bbbb) Tj", "[(cccc) -300 (dddd) -300 (eeee) -300 (ffff)] TJ", "[(gggg) -900 (hhhh)] TJ"];
    const editor = open(`BT /F2 10 Tf 100 700 Td ${rows.join(" 0 -12 Td ")} ET`);
    expect(read(editor)).toEqual([["aaaa bbbb", "cccc dddd eeee ffff", "gggg hhhh"]]);
    expect(insert(editor, "bbbb", " XXXX YYYY ZZZZ WWWW VVVV", 4)).toMatchObject({ changed: true, added: 1 });
    expect(read(editor)).toEqual([["aaaa bbbb XXXX YYYY ", "ZZZZ WWWW VVVV", "cccc dddd eeee ffff", "gggg hhhh"]]);
    expect(["cccc", "dddd", "ffff", "gggg", "hhhh"].map((w) => where(editor, w))).toEqual([[100, 676], [127, 676], [181, 676], [100, 664], [133, 664]]);
  });

  it("pulls words up from the next lines when a line gets room", () => {
    const editor = open(stack(100, 700, RAGGED));
    replace(editor, "gggg ", "");
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff hhhh iiiiiii kkkk ", "llll mmmm nnnn oo pppppp ", "qqqq."]]);
    expect(where(editor, "kkkk")).toEqual([208, 688]);
    expect(where(editor, "llll")).toEqual([100, 676]);
    expect(where(editor, "pppppp")).toEqual([208, 676]);
    expect(where(editor, "qqqq")).toEqual([100, 664]);
  });

  it("pulls the first word of a line up to the line before, once it fits there", () => {
    const editor = open(stack(100, 700, RAGGED));
    // 3行目の最初の語を短くする：2行目の後ろ（22 字の後ろに、空白と1字）に入る
    replace(editor, "kkkk", "k");
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii k ", "llll mmmm nnnn oo pppppp ", "qqqq."]]);
    expect(where(editor, "k ")).toEqual([238, 688]);
  });

  it("rewrites nothing but the lines that change", () => {
    const content = stack(100, 700, RAGGED);
    const editor = open(content);
    // 同じ幅の字に替える：その行の命令だけが変わる
    replace(editor, "mmmm", "MMMM");
    expect(contentOf(editor)).toBe(content.replace("mmmm", "MMMM"));
    // 最後の行に足す：前の行は1バイトも変わらない
    const r = insert(editor, "qqqq.", " rrr", 5);
    expect(contentOf(editor)).toBe(content.replace("mmmm", "MMMM").replace("qqqq.", "qqqq. rrr"));
    expect(r.position).toEqual({ line: 3, index: 16 });
    // 何も変えない編集は、文書を変えない
    const same = replace(editor, "aaaa", "aaaa");
    expect(same.changed).toBe(false);
    expect(editor.canUndo && editor.undo() && editor.undo()).toBe(true);
    expect(contentOf(editor)).toBe(content);
    expect(editor.canUndo).toBe(false);
  });

  it("adds lines below the paragraph when it grows, and refuses when they would run into what cannot be sent on", () => {
    // 下に続くものを送る・送らない（test/flow.test.ts）は別に確かめる。ここでは、動かせないもの（パターンで引いた
    // 罫線：パターンは、線を動かしても動かない）に当たる行
    const below = "/Pattern CS /P1 SCN 100 654 m 244 654 l S";
    const editor = open(stack(100, 700, RAGGED));
    const r = insert(editor, "qqqq.", " rrrr ssss tttt uuuu", 5);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 0 });
    expect(r.held).toBeUndefined();
    expect(read(editor)[0]).toEqual([...RAGGED.slice(0, 3), "pppppp qqqq. rrrr ssss ", "tttt uuuu"]);
    // 足した行は、最後の行の下に、同じ行送りで
    expect(where(editor, "tttt")).toEqual([100, 652]);
    expect(replace(editor, "aaaa", "aaa")).toMatchObject({ changed: true, added: 0, overlap: false });
    expect(type(editor, "bbbb", "b")).toEqual({ line: 0, index: 5 });
    const page = editor.page(0);
    expect(page.edit(find(page, " rrrr"), find(page, "uuuu", 4), "")).toMatchObject({ changed: true, added: 0, overlap: false });
    expect(read(editor)[0]).toEqual(["aaa bbbbb cccc dddd eeee", ...RAGGED.slice(1)]);
    // 足す行が、動かせない罫線に重なる：何も変えずに断る。行が増えない編集は、できる
    const held = open(`${stack(100, 700, RAGGED)} ${below}`);
    refuses(held, () => insert(held, "qqqq.", " rrrr ssss tttt uuuu", 5), { overlap: true, held: "fixed" });
    expect(insert(held, "qqqq.", " rrrr ssss", 5)).toMatchObject({ changed: true, added: 0, overlap: false });
    // 1字ずつ打つと、収まる字までは入り（行を足すと重なるなら、段の内の限りまで行を広げる：下の検査）、行が
    // 増える字で断る
    const at = type(held, "ssss", " ttt", 4);
    refuses(held, () => held.page(0).edit(at, at, "t"), { overlap: true, held: "fixed" });
    expect(read(held)[0]).toEqual([...RAGGED.slice(0, 3), "pppppp qqqq. rrrr ssss ttt"]);
  });

  it("refuses when an added line would run into an image, but not when the image lies under the whole line", () => {
    const IMAGE: [string, string] = ["/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", "x"];
    const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Im 20 0 R >> >>";
    // 足す行（ベースライン 652、100〜154）に掛かる、動かせない画像（外で設定したソフトマスクを通して描いたもの）・
    // 行の全体の下に敷いた画像（読み取った紙）・離れた画像・動かせないインライン画像・見えない画像・
    // 動かせる画像（後ろへ送られて、重ならない）
    const cases = [
      ["q /Soft gs q 40 0 0 40 120 620 cm /Im Do Q Q", true, 0],
      ["q 600 0 0 800 0 0 cm /Im Do Q", false, 0],
      ["q 40 0 0 40 120 560 cm /Im Do Q", false, 12],
      ["q /Soft gs q 40 0 0 40 120 620 cm BI /W 1 /H 1 /BPC 8 /CS /G ID x EI Q Q", true, 0],
      ["q /G gs 40 0 0 40 120 620 cm /Im Do Q", false, 0],
      ["q 40 0 0 40 120 620 cm /Im Do Q", false, 12],
    ] as const;
    for (const [image, overlap, sent] of cases) {
      const editor = open(`${image} ${stack(100, 700, RAGGED)}`, { 20: IMAGE }, `${resources.slice(0, -2)} /ExtGState << /G << /ca 0 >> /Soft << /SMask << /Type /Mask /S /Alpha /G 20 0 R >> >> >> >>`);
      if (overlap) refuses(editor, () => insert(editor, "qqqq.", " rrrr ssss tttt uuuu", 5), { overlap: true, held: "fixed" }, image);
      else {
        expect(insert(editor, "qqqq.", " rrrr ssss tttt uuuu", 5), image).toMatchObject({ changed: true, added: 1, overlap: false, sent });
        expect(where(editor, "tttt")).toEqual([100, 652]);
      }
      expect(editor.page(0).text.images).toHaveLength(1);
    }
  });

  it("does not take the width of the lines from a line that runs off the page", () => {
    // 4行目（字の数で折った、幅の広い行）がページの外（600 の先）まで出ている：行の幅の限りは、ほかの行の幅（24 字）。
    // 合わせると、直した行が段の外へ出る（監査役の pdf-editor#17）
    const long = Array.from({ length: 18 }, (_, i) => String.fromCharCode(97 + i).repeat(4)).join(" ");
    const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh", "kkkk llll mmmm nnnn oo", long];
    const editor = open(stack(100, 700, lines));
    insert(editor, "bbbb", "XX ");
    // 1行目からあふれた語は、2行目の頭へ（2行目は、次の語が入るのに作者が折った行：その後ろは送らない）
    expect(read(editor)).toEqual([["aaaa XX bbbb cccc dddd ", "eeee ffff gggg hhhh", ...lines.slice(2)]]);
  });

  it("uses the room before the column beside it, rather than refuse a line over what cannot be sent on", () => {
    // 段落の下に動かせない罫線。右に段がある（行の終わり 244 の先、300 から）：足す行が罫線に重なるなら、右の段の
    // 1em 手前まで、限り（2行目の後ろに次の語の入らない 162 の手前）の 1 割まで（178.2pt：29 字）を使って組む
    // （監査役の pdf-editor#17）
    const below = "/Pattern CS /P1 SCN 100 654 m 244 654 l S";
    const right = (x: number) => stack(x, 700, ["Right one", "Right two", "Right three", "Right four"]);
    const editor = open(`${stack(100, 700, RAGGED)} ${right(300)} ${below}`);
    expect(insert(editor, "qqqq.", " rrrr ssss ttttt", 5)).toMatchObject({ changed: true, added: 0, overlap: false });
    expect(read(editor)[0]).toEqual([...RAGGED.slice(0, 3), "pppppp qqqq. rrrr ssss ttttt"]);
    // 1 割に入らなければ、行が要る（足す行は、罫線に重なる：断る）
    const more = open(`${stack(100, 700, RAGGED)} ${right(300)} ${below}`);
    refuses(more, () => insert(more, "qqqq.", " rrrr ssss tttttttt", 5), { overlap: true });
    // 右に段がなければ、広げない（段の幅が分からない）
    const alone = open(`${stack(100, 700, RAGGED)} ${below}`);
    refuses(alone, () => insert(alone, "qqqq.", " rrrr ssss ttttt", 5), { overlap: true });
  });

  it("goes back to the document as it was when the typed words are deleted again", () => {
    // 段落が伸びて行を足し、後ろを送った編集でも、打った語を消せば、打つ前の文書そのもの（作者の組み。監査役の
    // pdf-editor#18）。取り消すと、打った後に戻る
    const editor = open(`${stack(100, 700, RAGGED)} ${stack(100, 640, ["Next paragraph here."])}`);
    const content = contentOf(editor);
    const typed = insert(editor, "qqqq.", " rrrr ssss tttt uuuu", 5);
    expect(typed).toMatchObject({ changed: true, added: 1 });
    const after = contentOf(editor);
    const page = editor.page(0);
    const r = page.edit(find(page, " rrrr"), typed.position!, "");
    expect(r).toMatchObject({ changed: true, added: 0, overlap: false, position: { line: 3, index: 12 } });
    expect(contentOf(editor)).toBe(content);
    expect(editor.page(0).composition(0)).toBeNull();
    expect(editor.undo()).toBe(true);
    expect(contentOf(editor)).toBe(after);
    // ほかの段落を直した後でも、その段落に打った語を消せば、打つ前に戻る（ほかの段落の直しは残る）
    expect(editor.redo()).toBe(true);
    replace(editor, "Next", "First");
    const edited = contentOf(editor);
    const again = insert(editor, "qqqq.", " rrrr ssss tttt uuuu", 5);
    const p2 = editor.page(0);
    p2.edit(find(p2, " rrrr"), again.position!, "");
    expect(contentOf(editor)).toBe(edited);
  });

  it("goes back to the document as it was when what was typed one by one, with spaces at the end of a line, is erased one by one", () => {
    // 行の終わりに打った空白は、文書に書かずに覚える（次の字で書く）：覚えた直しも、ユーザーが直したとおりの文に数える。
    // 数えないと、消していく途中で、空白を打つ前の文書に戻ってしまい、残りの後退が元の字を消す
    const editor = open(stack(100, 700, RAGGED));
    const content = contentOf(editor);
    let at = type(editor, "qqqq.", " r. s.", 5);
    for (let k = 0; k < " r. s.".length; k++) at = editor.page(0).erase(at, -1).position!;
    expect(read(editor)).toEqual([RAGGED]);
    expect(contentOf(editor)).toBe(content);
    expect(at).toEqual({ line: 3, index: 12 });
  });

  it("sets letters put into a word with the spacing of that word, not of the letter-spaced figures on the line", () => {
    // 語「Toggle」の字は詰めて、数（1〜9）は字間 7 で並べた行：行のふつうの字間（中央値）は、数の字間になる。語の中で
    // 2字を入れ替えても、語の字間（0）で並び、後ろの字は動かない（監査役の pdf-editor#20）
    const figures = Array.from({ length: 9 }, (_, i) => `(${i + 1})`).join(" -700 ");
    const editor = open(`BT /F2 10 Tf 100 700 Td [(Toggle:) -700 ${figures}] TJ ET`);
    const before = ink(editor);
    replace(editor, "le", "el");
    expect(where(editor, "el:")).toEqual([124, 700]);
    expect(ink(editor).filter(([c]) => /[:\d]/.test(c as string))).toEqual(before.filter(([c]) => /[:\d]/.test(c as string)));
  });

  it("keeps the width of a word space that stays in its line, when a letter next to it changes", () => {
    // 語の間を字の位置で空けた段落（空白の字なし）。いちばん長い1行目の語の間は 4、2行目は 7（段落のふつうの語の間は
    // 7）。右に段があり、1行目は行の幅の限り（段の 2em 手前）いっぱい。1行目の語の頭の2字を入れ替えても、その前の
    // 隙間は 4 のまま：行は伸びず、後ろの語は折り返されない（監査役の検査で見つけた：issue6132 の題の行）
    const lines = ["[(abcd) -400 (efgh) -400 (ijkl) -400 (mnop)] TJ", "[(qr) -700 (st) -700 (uv) -700 (wx) -700 (yz)] TJ", "[(ab) -700 (cd)] TJ"];
    const editor = open(`BT /F2 10 Tf 100 700 Td ${lines.join(" 0 -12 Td ")} ET ${stack(229, 712, ["Other column", "with more", "lines of text", "below", "and more"], "F2", 7)}`);
    const before = read(editor);
    expect(before[0]).toEqual(["abcd efgh ijkl mnop", "qr st uv wx yz", "ab cd"]);
    const r = replace(editor, "ij", "ji");
    expect(r).toMatchObject({ changed: true, added: 0, sent: 0 });
    expect(read(editor)).toEqual([["abcd efgh jikl mnop", "qr st uv wx yz", "ab cd"], ...before.slice(1)]);
    expect(where(editor, "mnop")).toEqual([184, 700]);
  });

  it("keeps a line break the author chose, where the next word would have fit", () => {
    // 2行目は短い（次の語が入るのに折ってある）：前の行を直しても、この切れ目は残る
    const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];
    const editor = open(stack(100, 700, lines));
    expect(read(editor)).toEqual([lines]);
    insert(editor, "gggg", "XX ");
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XX gggg", "kkkk llll mmmm nnnn oo", "pppppp qqqq."]]);
    // 次の行の頭で後退：選んだ切れ目が、ふつうの行の切れ目になり、後ろの行が流れ込む
    const r = editor.page(0).erase({ line: 2, index: 0 }, -1);
    expect(r).toMatchObject({ changed: true, position: { line: 1, index: 13 } });
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XX gggg kkkk llll ", "mmmm nnnn oo pppppp ", "qqqq."]]);
    // もう一度後退すると、語の間の空白が消える
    editor.page(0).erase(r.position!, -1);
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XX ggggkkkk llll ", "mmmm nnnn oo pppppp ", "qqqq."]]);
  });

  it("wraps a single line where the page gives it room, with the line pitch of the page", () => {
    // 右に別の段がある見出し：その手前（2em）までが行の幅。行送りは、同じ大きさの段落から
    const editor = open(`${stack(100, 700, ["Heading of the page"])} ${stack(300, 700, ["Other column"])} ${stack(100, 600, RAGGED)}`);
    const r = insert(editor, "page", " grows longer and longer", 4);
    expect(r).toMatchObject({ changed: true, added: 1, overlap: false });
    expect(read(editor).slice(0, 2)).toEqual([["Heading of the page grows ", "longer and longer"], ["Other column"]]);
    expect(where(editor, "longer and")).toEqual([100, 688]);
    // 次の編集でも、同じ段落として組む
    insert(editor, "grows", "now ");
    expect(read(editor)[0]).toEqual(["Heading of the page now grows ", "longer and longer"]);
    // 行をまたいで消すと、元の1行に戻る
    const page = editor.page(0);
    page.edit(find(page, " now grows"), { line: 1, index: page.lines[1]!.elements.length }, "");
    expect(read(editor)[0]).toEqual(["Heading of the page"]);
    expect(contentOf(editor)).toContain("(Heading of the page) Tj ET");
  });

  it("hangs the wrapped lines of a list item under its text", () => {
    const editor = open(`${stack(100, 700, ["- item one"])} ${stack(100, 600, RAGGED)}`);
    insert(editor, "one", " and a long tail that will not fit in the line any more, so it wraps around", 3);
    expect(read(editor)[0]).toEqual(["- item one and a long tail that will not fit in the line any more, ", "so it wraps around"]);
    expect(where(editor, "so it")).toEqual([112, 688]);
  });
});

describe("editing a paragraph: alignment", () => {
  it("stretches the word spaces of a justified paragraph again", () => {
    // 語の間を Tw で広げて、どの行も 244 まで届かせた段落（最後の行は広げない）
    const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiii", "kkkkkk llll mmmm nnnn", "pppp qqqq."];
    const content = `BT /F2 10 Tf 100 700 Td (${lines[0]}) Tj 0 -12 Td 6 Tw (${lines[1]}) Tj 0 -12 Td (${lines[2]}) Tj 0 -12 Td 0 Tw (${lines[3]}) Tj ET`;
    const editor = open(content);
    expect(read(editor)).toEqual([lines]);
    expect(where(editor, "iiiiii")).toEqual([208, 688]);
    // ちょうど入る：語の間は、広げない幅になる。後ろの行は1バイトも変わらない
    insert(editor, "gggg", "XX ");
    expect(read(editor)).toEqual([[lines[0], "ffff XX gggg hhhh iiiiii", lines[2], lines[3]]]);
    expect(["XX", "gggg", "hhhh", "iiiiii"].map((w) => where(editor, w)[0])).toEqual([130, 148, 178, 208]);
    expect(contentOf(editor)).toContain(`0 -12 Td (${lines[2]}) Tj 0 -12 Td 0 Tw (${lines[3]}) Tj ET`);
    // あふれる：送った先の行も、端まで広げ直す。最後の行は広げない
    insert(editor, "gggg", "Y", -1);
    expect(read(editor)).toEqual([[lines[0], "ffff XXY gggg hhhh ", "iiiiii kkkkkk llll mmmm ", "nnnn pppp qqqq."]]);
    // 2行目：18 字（108pt）と 3 つの語の間で 144pt → 語の間は 18pt
    expect(["ffff", "XXY", "gggg", "hhhh"].map((w) => where(editor, w))).toEqual([[100, 688], [142, 688], [178, 688], [220, 688]]);
    // 3行目：20 字と 3 つの語の間 → 語の間は 8pt
    expect(["iiiiii", "kkkkkk", "llll", "mmmm"].map((w) => where(editor, w))).toEqual([[100, 676], [144, 676], [188, 676], [220, 676]]);
    expect(["nnnn", "pppp", "qqqq"].map((w) => where(editor, w))).toEqual([[100, 664], [130, 664], [160, 664]]);
    expect(editor.undo() && editor.undo()).toBe(true);
    expect(contentOf(editor)).toBe(content);
  });

  it("keeps the lines of a centered paragraph centered", () => {
    const at = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x} ${y} Td (${s}) Tj ET`;
    // 中央が 294 の2行（幅 108 と 84）
    const editor = open(`${at(240, 700, "A title set in two")} ${at(252, 688, "centered lines")} ${stack(100, 600, RAGGED)}`);
    expect(read(editor)[0]).toEqual(["A title set in two", "centered lines"]);
    replace(editor, "lines", "rows");
    expect(where(editor, "centered")).toEqual([255, 688]);
    // 幅の限り（1行目に次の語 centered まで入れた幅 162 の手前）を超えると、中央にそろえたまま折り返す
    insert(editor, "set", "now and again ");
    expect(read(editor)[0]).toEqual(["A title now and again set ", "in two centered rows"]);
    // 1行目は 25 字（150）、2行目は 20 字（120）：どちらも中央が 294
    expect([where(editor, "A title"), where(editor, "in two")]).toEqual([[219, 700], [234, 688]]);
  });

  it("does not wrap a centered line that only grows a little: a title alone, or the longest line of a centered block (pdf-editor#12)", () => {
    const at = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x} ${y} Td (${s}) Tj ET`;
    // ページにこの1行だけ：余白を自分の行から測ると、限りが今の行の幅そのものになり、1字で折り返していた
    const alone = open(at(240, 700, "A title set in two"));
    insert(alone, "title", "s", 5);
    expect(read(alone)).toEqual([["A titles set in two"]]);
    // 2行のうち長い行（108）：限りは、1行目に次の語 centered まで入れた幅（162）の手前
    const block = open(`${at(240, 700, "A title set in two")} ${at(252, 688, "centered lines")} ${stack(100, 600, RAGGED)}`);
    insert(block, "title", "s", 5);
    expect(read(block)[0]).toEqual(["A titles set in two", "centered lines"]);
    expect([where(block, "A titles"), where(block, "centered")]).toEqual([[237, 700], [252, 688]]);
  });

  it("does not pull the next word up into a centered line that only shrinks a little (1-3)", () => {
    const at = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x} ${y} Td (${s}) Tj ET`;
    const editor = open(`${at(240, 700, "A title set in two")} ${at(252, 688, "centered lines")} ${stack(100, 600, RAGGED)}`);
    // 1字消すと、centered は広げた限り（162）には入るが、いちばん長い行の幅（108）には入らない：上げない
    replace(editor, "set", "st");
    expect(read(editor)[0]).toEqual(["A title st in two", "centered lines"]);
    expect(where(editor, "centered")).toEqual([252, 688]);
    // いちばん長い行の幅の内に入るなら、上げる
    replace(editor, " st in two", "");
    expect(read(editor)[0]).toEqual(["A title centered ", "lines"]);
  });

  it("reads a lone line in the right half that ends at the right edge of the text as right-aligned (pdf-editor#2)", () => {
    const at = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x} ${y} Td (${s}) Tj ET`;
    // 本文は 100 から（ページの幅は 600。右の端の見立ては、右の端から同じだけ離れた 500）。日付は 500 で終わる
    const editor = open(`${at(410, 740, "7 December 2026")} ${stack(100, 700, RAGGED)}`);
    insert(editor, "7 December", "1");
    expect(read(editor)[0]).toEqual(["17 December 2026"]);
    expect(where(editor, "17 December")).toEqual([404, 740]);
  });

  it("keeps the lines of a right-aligned paragraph at their right edge", () => {
    const at = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x} ${y} Td (${s}) Tj ET`;
    // 右端が 500 の3行
    const editor = open(`${at(380, 700, "Total of the invoice")} ${at(404, 688, "including taxes,")} ${at(446, 676, "in euros.")} ${stack(100, 600, RAGGED)}`);
    expect(read(editor)[0]).toEqual(["Total of the invoice", "including taxes,", "in euros."]);
    replace(editor, "taxes", "all taxes");
    expect(where(editor, "including")).toEqual([380, 688]);
    // 2行目の後ろの切れ目は、作者が選んだもの（"in" は入るのに折ってある）：あふれた語は、自分の行に折り返す。
    // 幅の限りは、1行目に次の語 including まで入れた幅（30 字）の手前
    const r = insert(editor, "taxes", "the applicable ");
    expect(r).toMatchObject({ changed: true, added: 1 });
    expect(read(editor)[0]).toEqual(["Total of the invoice", "including all the applicable ", "taxes,", "in euros."]);
    expect(["including", "taxes", "in euros"].map((w) => where(editor, w))).toEqual([[332, 688], [464, 676], [446, 664]]);
  });
});

describe("editing a paragraph: the shape it was composed with", () => {
  const justified = (() => {
    const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiii", "kkkkkk llll mmmm nnnn", "pppp qqqq."];
    return `BT /F2 10 Tf 100 700 Td (${lines[0]}) Tj 0 -12 Td 6 Tw (${lines[1]}) Tj 0 -12 Td (${lines[2]}) Tj 0 -12 Td 0 Tw (${lines[3]}) Tj ET`;
  })();

  it("composes the same paragraph whether the text is typed character by character or inserted at once", () => {
    const typed = "XX and some more words, typed one by one";
    for (const content of [stack(100, 700, RAGGED), justified, `${stack(100, 700, ["Heading of the page"])} ${stack(300, 700, ["Other column"])} ${stack(100, 600, RAGGED)}`]) {
      for (const [word, offset] of [["gggg", 0], ["bbbb", 2], ["qqqq", 5], ["page", 4]] as const) {
        const once = open(content);
        if (!once.page(0).lines.some((l) => lineText(l).includes(word))) continue;
        insert(once, word, typed, offset);
        const stepwise = open(content);
        let at: { line: number; index: number } | null = find(stepwise.page(0), word, offset);
        for (const ch of typed) {
          const r = stepwise.page(0).edit(at!, at!, ch);
          expect(r.changed).toBe(true);
          at = r.position!;
        }
        expect(read(stepwise).map((p) => p.map((l) => l.trimEnd()))).toEqual(read(once).map((p) => p.map((l) => l.trimEnd())));
        expect(ink(stepwise)).toEqual(ink(once));
        // 打った字を1つずつ消すと、元の行に戻る
        for (let k = 0; k < [...typed].length; k++) {
          const r = stepwise.page(0).erase(at!, -1);
          expect(r.changed).toBe(true);
          at = r.position!;
        }
        expect(ink(stepwise)).toEqual(ink(open(content)));
      }
    }
  }, 30_000);

  it("keeps the baseline a row was set on, whichever glyphs stay on it", () => {
    // 行の終わりの語は、1pt 下げて描いてある（原点が低い）。先にその語だけが次の行へ行き、後から、ふつうの高さの語が
    // 同じ行へ行く。行のベースラインを、行にある字の原点から読み直すと、後から来た語が 1pt 下に置かれる
    const content = `BT /F2 10 Tf 100 700 Td (Heading of the page ) Tj -1 Ts (low) Tj 0 Ts ET ${stack(300, 700, ["Other column"])} ${stack(100, 600, RAGGED)}`;
    const text = " growing and more";
    const once = open(content);
    insert(once, "page", text, 4);
    expect(read(once)[0]).toEqual(["Heading of the page growing ", "and more low"]);
    expect([where(once, "and"), where(once, "low")]).toEqual([[100, 688], [154, 687]]);
    const stepwise = open(content);
    type(stepwise, "page", text, 4);
    expect(ink(stepwise)).toEqual(ink(once));
    // 取り消すと、行のベースラインの覚えも戻る
    for (let k = 0; k < text.length; k++) expect(stepwise.undo()).toBe(true);
    expect(ink(stepwise)).toEqual(ink(open(content)));
    expect(round(stepwise.page(0).lines[0]!.baseline)).toBe(-700);
  });

  it("stretches a row again as it was set, where its word spaces are not all alike", () => {
    // 3行目は、語の間の1つが空白2つ。行の語の間（中央値）から広げ方を読み直すと、行にどの語があるかで変わる
    const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiii", "kkkkkkkk  llll mmmmm", "pppp qqqq."];
    const content = `BT /F2 10 Tf 100 700 Td (${lines[0]}) Tj 0 -12 Td 6 Tw (${lines[1]}) Tj 0 -12 Td 8 Tw (${lines[2]}) Tj 0 -12 Td 0 Tw (${lines[3]}) Tj ET`;
    for (const [word, offset, text] of [["llll", 0, "XX and some more words, typed one by one"], ["mmmmm", 5, " X"], ["gggg", 0, "XX and so"], ["llll", 4, "ZZ"]] as const) {
      const once = open(content);
      insert(once, word, text, offset);
      expect(once.page(0).composition(0)?.shape.align).toBe("justify");
      const stepwise = open(content);
      type(stepwise, word, text, offset);
      expect(ink(stepwise), `${text} at ${word}`).toEqual(ink(once));
    }
  });

  it("reads the gaps of a composed row as they were composed", () => {
    // 「:」と「1」の間は、広めの字間（4pt）。空白の字のある行では語の間に読まれないが、この語だけの行では、隙間に
    // 読まれる。組んだ行は、組んだとおりに読む：語は1つのまま（途中で折り返さない）
    const content = `BT /F2 10 Tf 100 700 Td [(Date of Birth:) -400 (11/17/1963)] TJ ET ${stack(300, 700, ["Other column"])} ${stack(100, 600, RAGGED)}`;
    const text = " of of of";
    const once = open(content);
    expect(read(once)[0]).toEqual(["Date of Birth:11/17/1963"]);
    insert(once, "of", text, 2);
    expect(read(once)[0]).toEqual(["Date of of of of ", "Birth:11/17/1963"]);
    expect(once.page(0).lines[1]!.elements.every((e) => e.kind === "cell")).toBe(true);
    const stepwise = open(content);
    type(stepwise, "of", text, 2);
    expect(read(stepwise)[0]).toEqual(read(once)[0]);
    expect(ink(stepwise)).toEqual(ink(once));
  });

  it("does not take two lines in different fonts for a justified paragraph", () => {
    // 1行目は等幅（空白 6pt）、2行目は Helvetica（空白 2.78pt）。1行目の語の間は、その行の空白の字の幅のまま
    const editor = open("BT /F2 10 Tf 100 700 Td (AAAA BBBB CCCC DDDD EEEE) Tj /F1 10 Tf 0 -12 Td (ffff gggg hhhh iiii) Tj ET");
    expect(read(editor)).toEqual([["AAAA BBBB CCCC DDDD EEEE", "ffff gggg hhhh iiii"]]);
    insert(editor, "CCCC", "XX ");
    expect(read(editor)).toEqual([["AAAA BBBB XX CCCC DDDD ", "EEEE ffff gggg hhhh iiii"]]);
    expect(editor.page(0).composition(0)?.shape).toMatchObject({ align: "start", space: 6 });
    // 語の間は、空白の字の送りのまま（広げない）
    expect(["BBBB", "XX", "CCCC", "DDDD"].map((w) => where(editor, w)[0])).toEqual([130, 160, 178, 208]);
  });

  it("leaves a line next to the paragraph where it is, however close the end of a row comes to it", () => {
    // 見出しの行の終わりの空白が、同じ高さの隣の行の近く（1.5em 以内）まで届く。推定は2つを1行に読むが、
    // 組んだ行を覚えているので、隣の行は別の行のまま（組み直す段落に入らない）
    const neighbour = stack(300, 700, ["Other column"]);
    const editor = open(`${stack(100, 700, ["Heading of the page"])} ${neighbour} ${stack(100, 600, RAGGED)}`);
    let at = find(editor.page(0), "page", 4);
    for (const ch of "XX and some more words") at = editor.page(0).edit(at, at, ch).position!;
    expect(read(editor).slice(0, 2)).toEqual([["Heading of the pageXX and some ", "more words"], ["Other column"]]);
    expect(contentOf(editor)).toContain(neighbour);
    expect(where(editor, "Other")).toEqual([300, 700]);
  });

  it("forgets the shape of a paragraph when one of its lines is edited as a single line", () => {
    const editor = open(stack(100, 700, RAGGED));
    insert(editor, "aaaa", "XXXXX ");
    expect(editor.page(0).composition(0)).not.toBeNull();
    // 1行だけを伸ばす（組み直さない）：行は、組んだときの長さではなくなる
    const line = editor.page(0).lines[3]!;
    expect(editor.page(0).replace(3, { from: line.elements.length, to: line.elements.length, text: " And more, beyond the measure." }).changed).toBe(true);
    expect(editor.page(0).composition(0)).toBeNull();
    expect(read(editor)[0]![3]).toBe("nnnn oo pppppp qqqq. And more, beyond the measure.");
    // 取り消すと、覚えた形も戻る
    expect(editor.undo()).toBe(true);
    expect(editor.page(0).composition(0)).not.toBeNull();
  });

  it("keeps the measure when the longest line is rewrapped", () => {
    const editor = open(stack(100, 700, RAGGED));
    // 行の幅の限りは、元の行の切れ目から読んだもの（2行目の後ろに次の語「kkkk」が入らない 162 の手前。いちばん長い
    // 1行目は 24 字）。組み直した行から読み直さず、覚えた限りで組み続ける
    insert(editor, "aaaa", "XXXXX ");
    expect(read(editor)).toEqual([["XXXXX aaaa bbbb cccc dddd ", "eeee ffff gggg hhhh ", "iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq."]]);
    const measure = editor.page(0).composition(0)!.shape.measure!;
    expect(measure).toBeCloseTo(162, 3);
    expect(measure).toBeLessThan(162);
    insert(editor, "mmmm", "ZZZZ", 4);
    expect(read(editor)).toEqual([["XXXXX aaaa bbbb cccc dddd ", "eeee ffff gggg hhhh ", "iiiiiii kkkk llll mmmmZZZZ ", "nnnn oo pppppp qqqq."]]);
    expect(editor.page(0).composition(0)!.shape.measure).toBe(measure);
    // 取り消すと、覚えた形も戻る（元の行から読み直す）
    expect(editor.undo() && editor.undo()).toBe(true);
    expect(read(editor)).toEqual([RAGGED]);
  });

  it("keeps the alignment, the measure and the indent of a paragraph that shrinks to one line", () => {
    // 両端ぞろえ：1行まで消してから、打ち直す
    const editor = open(justified);
    let page = editor.page(0);
    page.edit(find(page, " cccc"), { line: 3, index: page.lines[3]!.elements.length }, "");
    expect(read(editor)).toEqual([["aaaa bbbb"]]);
    insert(editor, "bbbb", " cccc dddd eee ffff gggg", 4);
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eee ", "ffff gggg"]]);
    // 1行目は端（244）まで広げる：19 字と、4 つの語の間（7.5pt ずつ）
    expect(["aaaa", "bbbb", "cccc", "dddd", "eee", "ffff", "gggg"].map((w) => where(editor, w))).toEqual([[100, 700], [131.5, 700], [163, 700], [194.5, 700], [226, 700], [100, 688], [130, 688]]);

    // 字下げ：最初の行は 124 から、2行目からは 100 から。どの行も 238 まで
    const body = ["ffff gggg hhhh iiiiiiii", "kkkk llll mmmm nnnn ooo", "pppppp qqqq."];
    const indented = open(`BT /F2 10 Tf 124 700 Td (Aaaa bbbb cccc dddd) Tj -24 -12 Td (${body[0]}) Tj 0 -12 Td (${body[1]}) Tj 0 -12 Td (${body[2]}) Tj ET`);
    expect(read(indented)).toEqual([["Aaaa bbbb cccc dddd", ...body]]);
    page = indented.page(0);
    page.edit(find(page, " cccc"), { line: 3, index: page.lines[3]!.elements.length }, "");
    expect(read(indented)).toEqual([["Aaaa bbbb"]]);
    insert(indented, "bbbb", " cccc dddd eeee ffff", 4);
    expect(read(indented)).toEqual([["Aaaa bbbb cccc dddd ", "eeee ffff"]]);
    expect([where(indented, "Aaaa"), where(indented, "eeee")]).toEqual([[124, 700], [100, 688]]);
  });

  // 語の間を詰めたり広げたりして組んだ、両端ぞろえの段落（どの行も 244 まで）。1行目は詰めてある（0.75 倍）。
  // 2〜3行目の終わりは、次の語（kk・pp）が、同じだけ詰めれば入るのに折ってある：組みが、行の見た目で選んだ切れ目
  const SET = ["aaaa bbbb cccc dddd eeeee", "fffff ggggg hhhh iiii", "kk llll mmmm nnnn oooo", "pp qqqq rrrr ssss tttt", "uuuu. vvvv"];
  const set = `BT /F2 10 Tf 100 700 Td -1.5 Tw (${SET[0]}) Tj 0 -12 Td 6 Tw (${SET[1]}) Tj 0 -12 Td 3 Tw (${SET[2]}) Tj 0 -12 Td (${SET[3]}) Tj 0 -12 Td 0 Tw (${SET[4]}) Tj ET`;
  const trimmed = (editor: DocumentEditor) => read(editor).map((p) => p.map((l) => l.trimEnd()));

  it("keeps the breaks a justified composition chose while the rows they end stay within its spacing", () => {
    const editor = open(set);
    expect(read(editor)).toEqual([SET]);
    // 行が詰まる・少し広がる（段落でいちばん広げた行＝2行目の 2 倍までに収まる）：切れ目は、どれもそのまま
    replace(editor, "ggggg", "gggggg");
    expect(editor.page(0).composition(0)?.shape).toMatchObject({ align: "justify", shrink: 0.75, loose: 2 });
    replace(editor, "llll", "lll");
    expect(trimmed(editor)).toEqual([[SET[0], "fffff gggggg hhhh iiii", "kk lll mmmm nnnn oooo", SET[3], SET[4]]]);
    expect(contentOf(editor)).toContain(`(${SET[3]}) Tj 0 -12 Td 0 Tw (${SET[4]}) Tj ET`);
    expect(editor.page(0).composition(0)?.prefer).toEqual([]);
  });

  it("fills on past a break the composition chose, where the row it would end is set too loose", () => {
    // 2行目があふれて、iiii が3行目へ行く。3行目も入り切らず、oooo が残る：元の切れ目（oooo の後ろ）で折ると、
    // 1語だけの行になる。そこでは折らずに、後ろの語を引き上げる
    const once = open(set);
    insert(once, "hhhh", "XXXX ");
    const pushed = [SET[0], "fffff ggggg XXXX hhhh", "iiii kk llll mmmm nnnn", "oooo pp qqqq rrrr ssss", "tttt uuuu. vvvv"];
    expect(trimmed(once)).toEqual([pushed]);
    // 4行目：18 字と 4 つの語の間で 144pt → 語の間は 9pt
    expect(["oooo", "pp", "qqqq", "rrrr", "ssss"].map((w) => where(once, w))).toEqual([[100, 664], [133, 664], [154, 664], [187, 664], [220, 664]]);
    // 行の中に溶けた切れ目（iiii・oooo の後ろ）は、すぐ前の字（置いた空白）で覚えている
    const page = once.page(0);
    const marks = page.composition(0)!.prefer.map((i) => page.text.chars[i]!);
    expect(marks.map((c) => c.text)).toEqual([" ", " "]);
    expect(marks.map((c) => round(c.matrix[4]))).toEqual([where(once, "iiii")[0] + 24, where(once, "oooo")[0] + 24]);
    // 1字ずつ打っても、同じ組み
    const stepwise = open(set);
    const at = type(stepwise, "hhhh", "XXXX ");
    expect(ink(stepwise)).toEqual(ink(once));
    // 打った字を消すと、覚えていた切れ目で折り直して、元の行に戻る（1つずつ消しても、まとめて消しても）
    let caret = at;
    for (let k = 0; k < 5; k++) caret = stepwise.page(0).erase(caret, -1).position!;
    expect(trimmed(stepwise)).toEqual([SET]);
    expect(ink(stepwise)).toEqual(ink(open(set)));
    replace(once, "XXXX ", "");
    expect(trimmed(once)).toEqual([SET]);
    expect(ink(once)).toEqual(ink(open(set)));
    // 打った語を消すと、打つ前の文書に戻る：覚えた組みもない（監査役の pdf-editor#18）
    expect(once.page(0).composition(0)).toBeNull();
    // 取り消すと、覚えも戻る
    expect(once.undo()).toBe(true);
    expect(trimmed(once)).toEqual([pushed]);
    expect(once.page(0).composition(0)?.prefer.length).toBe(2);
  });

  it("pulls words up past a break the composition chose, once the row is set looser than any row was", () => {
    // 2行目の語を消す：語の間が、段落でいちばん広げた行より広くなる。次の語が入るなら、引き上げる
    const editor = open(set);
    replace(editor, "ggggg ", "");
    expect(trimmed(editor)).toEqual([[SET[0], "fffff hhhh iiii kk llll", "mmmm nnnn oooo pp qqqq", "rrrr ssss tttt uuuu. vvvv"]]);
    // 最後の行は、ちょうど入るまで詰める（21 字と 4 つの語の間で 144pt → 語の間は 4.5pt）
    expect(["rrrr", "ssss", "vvvv"].map((w) => where(editor, w))).toEqual([[100, 664], [128.5, 664], [220, 664]]);
    // 組みが選んだ切れ目は、文の中では、ふつうの行の切れ目：行の頭で後退すると、語の間の空白が消える
    const fresh = open(set);
    const r = fresh.page(0).erase({ line: 2, index: 0 }, -1);
    expect(r).toMatchObject({ changed: true, position: { line: 1, index: 21 } });
    expect(trimmed(fresh)).toEqual([[SET[0], "fffff ggggg hhhh iiiikk", "llll mmmm nnnn oooo pp", "qqqq rrrr ssss tttt uuuu.", "vvvv"]]);
  });

  it("keeps a chosen line break through a line that fills up", () => {
    const lines = ["aaaa bbbb cccc dddd eeee", "ffff gggg", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];
    const editor = open(stack(100, 700, lines));
    // 2行目が端まで届く：切れ目は、幅で決まったものと見分けられなくなるが、選んだ切れ目のまま
    insert(editor, "gggg", " hhhh iiii jjjj", 4);
    expect(read(editor)).toEqual([[lines[0], "ffff gggg hhhh iiii jjjj", lines[2], lines[3]]]);
    replace(editor, " hhhh iiii jjjj", "");
    expect(read(editor)).toEqual([lines]);
    // 読み手が切れ目を読み替えたら、その段落の形は行から読み直す
    expect(editor.page(0).setBreak(1, 2, true)).toBe(true);
    expect(read(editor)).toEqual([lines.slice(0, 2), lines.slice(2)]);
  });
});

describe("editing a paragraph: breaks", () => {
  it("starts a new paragraph on the next line at a line feed, and joins paragraphs when the break is deleted", () => {
    const content = stack(100, 700, RAGGED);
    const editor = open(content);
    const r = insert(editor, "gggg", "\n");
    expect(r).toMatchObject({ changed: true, added: 1 });
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff "], ["gggg hhhh iiiiiii kkkk ", "llll mmmm nnnn oo pppppp ", "qqqq."]]);
    expect(starts(editor)).toEqual([[100, 700], [100, 688], [100, 676], [100, 664], [100, 652]]);
    // キャレットは、新しい段落の頭
    expect(r.position).toEqual({ line: 2, index: 0 });
    // 分けた段落は、続けて編集しても別の段落（前の段落に入る余地があっても、流れ込まない）
    replace(editor, "ffff ", "f");
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "f"], ["gggg hhhh iiiiiii kkkk ", "llll mmmm nnnn oo pppppp ", "qqqq."]]);
    // 段落の頭で後退：前の段落とつながる（語の間には空白が入る）
    const page = editor.page(0);
    const joined = page.edit({ line: 1, index: page.lines[1]!.elements.length }, { line: 2, index: 0 }, "");
    expect(joined.changed).toBe(true);
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "f gggg hhhh iiiiiii kkkk ", "llll mmmm nnnn oo pppppp ", "qqqq."]]);
    expect(joined.position).toEqual({ line: 1, index: 2 });
    // もう一度後退すると、その空白が消える
    const again = editor.page(0);
    again.edit({ line: 1, index: 1 }, { line: 1, index: 2 }, "");
    expect(read(editor)[0]![1]).toBe("fgggg hhhh iiiiiii kkkk ");
    while (editor.undo());
    expect(contentOf(editor)).toBe(content);
    expect(read(editor)).toEqual([RAGGED]);
    // やり直しても、段落の読み方ごと戻る
    expect(editor.redo() && editor.redo()).toBe(true);
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "f"], ["gggg hhhh iiiiiii kkkk ", "llll mmmm nnnn oo pppppp ", "qqqq."]]);
  });

  it("advances the revision of the document by one for each edit, undo and redo", () => {
    const editor = open(stack(100, 700, RAGGED));
    const steps: number[] = [];
    const step = (run: () => unknown) => {
      const before = editor.revision;
      run();
      steps.push(editor.revision - before);
    };
    // 組み直して書き戻す編集・読み方だけが変わる編集（行の頭での改行）・何も変わらない編集（段落の終わりでの改行）
    step(() => insert(editor, "gggg", "XX "));
    step(() => insert(editor, "iiiiiii", "\n"));
    step(() => editor.page(0).edit({ line: 3, index: 20 }, { line: 3, index: 20 }, "\n"));
    step(() => editor.undo());
    step(() => editor.redo());
    step(() => editor.page(0).setBreak(0, 1, true));
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee"], ["ffff XX gggg hhhh "], ["iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq."]]);
    expect(steps).toEqual([1, 1, 0, 1, 1, 1]);
  });

  it("remembers a break that moves no glyph", () => {
    // 行の頭で改行：字は動かないが、そこから別の段落として読む。取り消せる
    const content = stack(100, 700, RAGGED);
    const editor = open(content);
    const page = editor.page(0);
    const r = page.edit({ line: 2, index: 0 }, { line: 2, index: 0 }, "\n");
    expect(r.changed).toBe(true);
    expect(contentOf(editor)).toBe(content);
    expect(read(editor)).toEqual([RAGGED.slice(0, 2), RAGGED.slice(2)]);
    // 分けた後の段落の最初の語を短くしても、前の段落には上がらない
    replace(editor, "kkkk", "k");
    expect(read(editor)).toEqual([RAGGED.slice(0, 2), ["k llll mmmm nnnn oo", "pppppp qqqq."]]);
    expect(editor.undo() && editor.undo()).toBe(true);
    expect(read(editor)).toEqual([RAGGED]);
  });

  it("makes no row and no paragraph of spaces alone", () => {
    const editor = open(stack(100, 700, RAGGED));
    insert(editor, "gggg", "XXXXXXXX ");
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX gggg hhhh ", "iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq."]]);
    // 行の終わりの空白の前で改行：空白は、次の段落の頭の語の前に付く（空白だけの行にはならない）
    let page = editor.page(0);
    const r = page.edit(find(page, "hhhh", 4), find(page, "hhhh", 4), "\n");
    expect(r).toMatchObject({ changed: true, position: { line: 2, index: 0 }, open: 0 });
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX gggg hhhh"], [" iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq."]]);
    // 段落の終わりの空白の前で改行：後ろは空白だけ。空白は消して、空の段落として返す
    const last = open(stack(100, 700, RAGGED));
    insert(last, "qqqq.", " ", 5);
    expect(read(last)[0]![3]).toBe("pppppp qqqq. ");
    page = last.page(0);
    const s = page.edit(find(page, "qqqq.", 5), find(page, "qqqq.", 5), "\n");
    expect(s).toMatchObject({ changed: true, position: null, open: 1, anchor: { line: 3, index: 12 } });
    expect(read(last)).toEqual([RAGGED]);
  });

  it("keeps the space before a word that is erased from the next line", () => {
    const editor = open(stack(100, 700, ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk"]));
    let at = find(editor.page(0), "kkkk", 4);
    const seen: string[] = [];
    for (let k = 0; k < 6; k++) {
      at = editor.page(0).erase(at, -1).position!;
      seen.push(read(editor)[0]!.slice(1).join("|"));
    }
    // 最後の語が短くなって前の行に入り、その語を消しても、語の前の空白（行の切れ目だった所）は残る。次の後退で消える
    expect(seen).toEqual(["ffff gggg hhhh iiiiiii|kkk", "ffff gggg hhhh iiiiiii|kk", "ffff gggg hhhh iiiiiii k", "ffff gggg hhhh iiiiiii ", "ffff gggg hhhh iiiiiii", "ffff gggg hhhh iiiiii"]);
    expect(at).toEqual({ line: 1, index: 21 });
  });

  it("changes nothing for an edit that inserts nothing", () => {
    const content = stack(100, 700, RAGGED);
    const editor = open(content);
    const r = insert(editor, "gggg", "");
    expect(r).toMatchObject({ changed: false, position: { line: 1, index: 5 }, added: 0, open: 0 });
    expect(r.caret.map(round)).toEqual([130, 688]);
    expect(editor.canUndo).toBe(false);
    expect(contentOf(editor)).toBe(content);
    expect(editor.page(0).composition(0)).toBeNull();
  });

  it("holds a line feed at the end of a paragraph until text follows", () => {
    const content = stack(100, 700, RAGGED);
    const editor = open(content);
    const page = editor.page(0);
    const end = { line: 3, index: page.lines[3]!.elements.length };
    // 段落の終わりで改行：字のない行は文書に書けない。キャレットの位置と、続きを入れる場所を返す
    const r = page.edit(end, end, "\n");
    expect(r).toMatchObject({ changed: false, open: 1, position: null, anchor: end });
    expect(r.caret.map(round)).toEqual([100, 652]);
    expect(contentOf(editor)).toBe(content);
    // 続けて入れる文字列の前に、改行を付けて入れる
    const typed = editor.page(0).edit(r.anchor!, r.anchor!, "\nNew");
    expect(typed).toMatchObject({ changed: true, open: 0, position: { line: 4, index: 3 } });
    expect(read(editor)).toEqual([RAGGED, ["New"]]);
    expect(where(editor, "New")).toEqual([100, 652]);
    // 空の行をはさんで
    const more = editor.page(0).edit({ line: 4, index: 3 }, { line: 4, index: 3 }, "\n\nLast");
    expect(more.changed).toBe(true);
    expect(read(editor)).toEqual([RAGGED, ["New"], ["Last"]]);
    expect(where(editor, "Last")).toEqual([100, 628]);
  });

  it("tells that the caret is on no line when nothing is left of the paragraph", () => {
    const content = `${stack(100, 700, RAGGED)} ${stack(100, 600, ["Other text."])}`;
    const editor = open(content);
    const page = editor.page(0);
    const [from, to] = [{ line: 0, index: 0 }, { line: 3, index: page.lines[3]!.elements.length }];
    // 段落の字をすべて消す：キャレットは、段落の始まりだった所。ページのほかの行には置かない
    const r = page.edit(from, to, "");
    expect(r).toMatchObject({ changed: true, position: null, emptied: true, open: 0, anchor: null });
    expect(r.caret.map(round)).toEqual([100, 700]);
    expect(read(editor)).toEqual([["Other text."]]);
    // 消したのを取り消して、同じ範囲を置き換えれば、消した所に打てる
    expect(editor.undo()).toBe(true);
    expect(editor.page(0).edit(from, to, "New")).toMatchObject({ changed: true, position: { line: 0, index: 3 }, emptied: false });
    expect(read(editor)).toEqual([["New"], ["Other text."]]);
    expect(where(editor, "New")).toEqual([100, 700]);
    // 1字ずつ消して最後の字を消したときも同じ
    const last = editor.page(0).erase({ line: 0, index: 1 }, -1);
    expect(last.position).toEqual({ line: 0, index: 0 });
    expect(editor.page(0).erase({ line: 0, index: 2 }, -1).position).toEqual({ line: 0, index: 1 });
    expect(editor.page(0).erase({ line: 0, index: 1 }, -1)).toMatchObject({ changed: true, position: null, emptied: true, open: 0 });
    expect(read(editor)).toEqual([["Other text."]]);
  });

  it("gives the text between two places as the sentence reads", () => {
    // 2行目の終わりには空白の字がある。4行目は別の段落（字下げ）
    const editor = open(`${stack(100, 700, ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiii ", "kkkk llll."])} ${stack(112, 664, ["Next one."])}`);
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiii ", "kkkk llll."], ["Next one."]]);
    const page = editor.page(0);
    // 行の切れ目は、語の間なら空白1つ。空白の字のすぐ後ろで折り返しただけなら、何も足さない。段落の切れ目は改行
    expect(page.textBetween(find(page, "dddd"), find(page, "gggg"))).toBe("dddd eeee ffff ");
    expect(page.textBetween(find(page, "iiii"), find(page, "llll"))).toBe("iiii kkkk ");
    expect(page.textBetween(find(page, "one"), find(page, "llll"))).toBe("llll.\nNext ");
    expect(page.textBetween({ line: 0, index: 0 }, { line: 3, index: 9 })).toBe("aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii kkkk llll.\nNext one.");
    // 行の終わり（切れ目の前）と、次の行の始まり（切れ目の後ろ）は、別の位置
    expect(page.textBetween({ line: 0, index: 24 }, { line: 1, index: 0 })).toBe(" ");
    expect(page.textBetween({ line: 1, index: 3 }, { line: 1, index: 3 })).toBe("");
  });

  it("replaces a selection that spans paragraphs", () => {
    const first = ["aaaa bbbb cccc dddd eeee", "ffff gggg."];
    const second = ["hhhh iiii jjjj kkkk llll", "mmmm nnnn."];
    const editor = open(`${stack(100, 700, first)} ${stack(100, 664, second)}`);
    expect(read(editor)).toEqual([first, second]);
    const page = editor.page(0);
    const r = page.edit(find(page, "gggg"), find(page, "jjjj"), "X ");
    expect(r.changed).toBe(true);
    // 後ろの段落の残りは、前の段落の続きとして、前の段落の行送りで組む
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff X jjjj kkkk llll", "mmmm nnnn."]]);
    expect(starts(editor)).toEqual([[100, 700], [100, 688], [100, 676]]);
  });

  it("lets the reader's choice of a break be set and undone", () => {
    const editor = open(stack(100, 700, RAGGED));
    const page = editor.page(0);
    expect(page.setBreak(1, 2, true)).toBe(true);
    expect(read(editor)).toEqual([RAGGED.slice(0, 2), RAGGED.slice(2)]);
    // 同じ読み方をもう一度選んでも、変わらない
    expect(editor.page(0).setBreak(1, 2, true)).toBe(false);
    expect(editor.page(0).setBreak(1, 2, false)).toBe(true);
    expect(read(editor)).toEqual([RAGGED]);
    expect(editor.undo()).toBe(true);
    expect(read(editor)).toEqual([RAGGED.slice(0, 2), RAGGED.slice(2)]);
  });
});

describe("editing a paragraph: words across lines", () => {
  it("joins a word hyphenated at a line end when the whole word is found on the page", () => {
    const lines = ["aaaa bbbb cccc dddd exam-", "ple ffff gggg hhhh iiii", "kkkk llll."];
    for (const [other, joined] of [["An example of it", "example"], ["Nothing of it", "exam-ple"]] as const) {
      const editor = open(`${stack(100, 700, lines)} ${stack(100, 600, [other])}`);
      expect(read(editor)[0]).toEqual(lines);
      // 1行目を短くすると、分けた語の後ろ半分が上がってくる
      replace(editor, "bbbb ", "");
      expect(read(editor)[0]).toEqual([`aaaa cccc dddd ${joined} `, "ffff gggg hhhh iiii kkkk ", "llll."]);
    }
  });

  it("breaks between characters of text written without spaces, but not before a closing mark", () => {
    // 小文字を漢字（一 から順に）に、"." を句点に読ませる Courier（字の幅は 6pt のまま）
    const cjk: Objects = {
      20: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier /ToUnicode 21 0 R >>",
      21: ["", "1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfrange <61> <7A> <4E00> <2E> <2E> <3002> endbfrange"],
    };
    const lines = ["abcdefghijklmnopqrstuvwx", "abcdefghijklmnopqrstuvw.", "abcdefgh."];
    const kanji = (t: string) => [...t].map((c) => (c === "." ? "。" : String.fromCodePoint(0x4e00 + c.charCodeAt(0) - 0x61))).join("");
    const editor = open(stack(100, 700, lines, "F3"), cjk, "<< /Font << /F1 10 0 R /F2 11 0 R /F3 20 0 R >> >>");
    const page = editor.page(0);
    expect(page.paragraphs.map((p) => p.map((i) => lineText(page.lines[i]!)))).toEqual([lines.map(kanji)]);
    // 1行目の頭に1字足す：1字ずつ次の行へ送られる。句点は行の頭に来ない（前の字ごと送る）
    const r = page.edit({ line: 0, index: 0 }, { line: 0, index: 0 }, kanji("z"));
    expect(r.changed).toBe(true);
    expect(read(editor)).toEqual([["zabcdefghijklmnopqrstuvw", "xabcdefghijklmnopqrstuv", "w.abcdefgh."].map(kanji)]);
    expect(where(editor, kanji("w.a"))).toEqual([100, 676]);
  });
});

describe("editing a paragraph: what cannot be rewrapped", () => {
  it("does not move glyphs out of the clip they are drawn under", () => {
    // 行ごとに切り抜いて描いた文書：字を別の行へ動かすと、切り抜かれて見えなくなる
    const line = (y: number, s: string) => `q 90 ${y - 3} 300 12 re W n BT /F2 10 Tf 100 ${y} Td (${s}) Tj ET Q`;
    const content = RAGGED.map((s, i) => line(700 - 12 * i, s)).join(" ");
    const editor = open(content);
    expect(read(editor)).toEqual([RAGGED]);
    // 改行・行をまたぐ編集は断る
    const page = editor.page(0);
    const refused = page.edit(find(page, "gggg"), find(page, "gggg"), "\n");
    expect(refused).toMatchObject({ changed: false, refused: "clip" });
    expect(contentOf(editor)).toBe(content);
    // 行の中の編集は、行を伸ばして直す（折り返さない）
    const r = insert(editor, "gggg", "XX ");
    expect(r.changed).toBe(true);
    expect(read(editor)[0]).toEqual([RAGGED[0], "ffff XX gggg hhhh iiiiiii", RAGGED[2], RAGGED[3]]);
    // 切り抜きの中に収まる動きは、できる
    const fits = replace(editor, "XX gggg ", "");
    expect(fits.changed).toBe(true);
    // キャレットは、書き戻して読み直した行の上。行の字をすべて消したら、行はもうない
    expect(fits).toMatchObject({ position: find(editor.page(0), "hhhh"), emptied: false });
    const now = editor.page(0);
    expect(now.edit({ line: 2, index: 0 }, { line: 2, index: now.lines[2]!.elements.length }, "")).toMatchObject({ changed: true, position: null, emptied: true });
    expect(editor.page(0).lines.map((l) => lineText(l))).toEqual([RAGGED[0], "ffff hhhh iiiiiii", RAGGED[3]]);
  });

  it("edits line by line where the lines of a paragraph are not parallel", () => {
    // 2行目からは 0.5° 傾いている（推定は、ほぼ平行な行も1つの段落に読む）。動かした字は元の行列のまま描くので、
    // 向きの違う行へは動かせない
    const [c, s] = [Math.cos(Math.PI / 360), Math.sin(Math.PI / 360)];
    const tilted = `${c} ${s} ${-s} ${c} 100 688 Tm (ffff gggg hhhh iiiiiii) Tj ${c} ${s} ${-s} ${c} 100.1 676 Tm (kkkk llll mmmm) Tj ET`;
    const editor = open(`BT /F2 10 Tf 1 0 0 1 100 700 Tm (aaaa bbbb cccc dddd eeee) Tj ${tilted}`);
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm"]]);
    // 改行・行をまたぐ編集は断る
    const page = editor.page(0);
    expect(page.edit(find(page, "hhhh"), find(page, "hhhh"), "\n")).toMatchObject({ changed: false, refused: "direction" });
    expect(page.edit(find(page, "eeee"), find(page, "gggg"), "")).toMatchObject({ changed: false, refused: "direction" });
    // 行の中の編集は、その行が伸びるだけ
    expect(insert(editor, "gggg", "XX ")).toMatchObject({ changed: true, position: { line: 1, index: 8 } });
    expect(editor.page(0).lines.map((l) => lineText(l))).toEqual(["aaaa bbbb cccc dddd eeee", "ffff XX gggg hhhh iiiiiii", "kkkk llll mmmm"]);
    expect(contentOf(editor)).toContain("100.1 676 Tm (kkkk llll mmmm) Tj ET");
  });

  it("edits line by line where the lines of a paragraph are not all in one content, or not all editable", () => {
    const form: Objects = { 20: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F2 11 0 R >> >>", stack(100, 676, RAGGED.slice(2))] };
    const cases = [
      // 後ろの2行は、フォームの中
      ["container", open(`${stack(100, 700, RAGGED.slice(0, 2))} /Fm1 Do`, form, "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Fm1 20 0 R >> >>")],
      // 3行目は、見えない字（描画モード 3）
      ["locked", open(`BT /F2 10 Tf 100 700 Td (${RAGGED[0]}) Tj 0 -12 Td (${RAGGED[1]}) Tj 0 -12 Td 3 Tr (${RAGGED[2]}) Tj 0 -12 Td 0 Tr (${RAGGED[3]}) Tj ET`)],
    ] as const;
    for (const [problem, editor] of cases) {
      expect(read(editor), problem).toEqual([RAGGED]);
      const page = editor.page(0);
      expect(page.edit(find(page, "gggg"), find(page, "gggg"), "\n"), problem).toMatchObject({ changed: false, refused: problem });
      expect(page.edit(find(page, "gggg"), find(page, "llll"), ""), problem).toMatchObject({ changed: false, refused: problem });
      const r = insert(editor, "gggg", "XX ");
      expect(r, problem).toMatchObject({ changed: true, position: { line: 1, index: 8 } });
      expect(read(editor), problem).toEqual([[RAGGED[0], "ffff XX gggg hhhh iiiiiii", RAGGED[2], RAGGED[3]]]);
    }
  });

  it("rewraps in the direction of the lines, whatever the matrix they are drawn under", () => {
    // 2倍に拡大して左に 90° 回した段落：行は下から上へ進み、次の行は右。字の位置は (1700 − 2y, 2x)
    const content = `q 0 2 -2 0 1700 0 cm ${stack(100, 700, RAGGED)} Q`;
    const editor = open(content);
    expect(read(editor)).toEqual([RAGGED]);
    const r = insert(editor, "gggg", "XXXXXXXX ");
    expect(r).toMatchObject({ changed: true, added: 0 });
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX gggg hhhh ", "iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq."]]);
    expect(["gggg", "iiiiiii", "kkkk", "nnnn", "pppppp"].map((w) => where(editor, w))).toEqual([[324, 368], [348, 200], [348, 296], [372, 200], [372, 296]]);
    expect(r.caret.map(round)).toEqual([324, 368]);
    // 立ち上がりは、字の空間（cm の内側）の値
    expect(contentOf(editor)).toContain("(ffff XXXXXXXX gggg hhhh ) Tj -12 Ts [14400(iiiiiii )] TJ 0 Ts 0 -12 Td [-4800(kkkk llll mmmm )] TJ");
    expect(editor.undo()).toBe(true);
    expect(contentOf(editor)).toBe(content);
  });

  it("moves glyphs in the state of their own operator: font, size and color stay with the word", () => {
    // 2行目の最後の語は、別の書体（太字）・色
    const content =
      "BT /F2 10 Tf 100 700 Td (aaaa bbbb cccc dddd eeee) Tj 0 -12 Td (ffff gggg hhhh ) Tj 1 0 0 rg /F3 10 Tf (iiiiiii) Tj 0 g /F2 10 Tf 0 -12 Td (kkkk llll mmmm nnnn oo) Tj 0 -12 Td (pppppp qqqq.) Tj ET";
    const bold: Objects = { 20: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>" };
    const editor = open(content, bold, "<< /Font << /F1 10 0 R /F2 11 0 R /F3 20 0 R >> >>");
    expect(read(editor)).toEqual([RAGGED]);
    insert(editor, "gggg", "XXXXXXXX ");
    const page = editor.page(0);
    expect(read(editor)[0]!.slice(0, 3).map((s) => s.trim())).toEqual(["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX gggg hhhh", "iiiiiii kkkk llll mmmm"]);
    const moved = page.text.chars.filter((c) => c.text === "i");
    expect(moved.map((c) => [c.font.name, c.fill.values.join(" "), round(c.matrix[5])])).toEqual(Array.from({ length: 7 }, () => ["Courier-Bold", "1 0 0", 676]));
    expect(page.text.chars.find((c) => c.text === "k")).toMatchObject({ font: { name: "Courier" }, fill: { values: [0] } });
  });

  it("rewraps a paragraph drawn by a form XObject, in a copy of the form", () => {
    const form: Objects = { 20: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F2 11 0 R >> >>", stack(100, 700, RAGGED)] };
    const editor = open("/Fm1 Do", form, "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Fm1 20 0 R >> >>");
    expect(read(editor)).toEqual([RAGGED]);
    insert(editor, "gggg", "XXXXXXXX ");
    expect(read(editor)).toEqual([["aaaa bbbb cccc dddd eeee", "ffff XXXXXXXX gggg hhhh ", "iiiiiii kkkk llll mmmm ", "nnnn oo pppppp qqqq."]]);
    expect(editor.undo()).toBe(true);
    expect(read(editor)).toEqual([RAGGED]);
  });
});

describe("editing a paragraph: the edge of the page", () => {
  // ページは 600 × 800。1行だけの段落：左の余白 100、右の余白 26（100〜574。4字の語が 16）。左の余白を右に映した
  // 限り（500）より先まで書いてあるので、その手がかりは当てにならない（監査役の pdf-editor#30）
  const WORDS = Array.from({ length: 16 }, (_, i) => String.fromCharCode(97 + i).repeat(4));
  const LONG = WORDS.join(" ");
  const outside = (editor: DocumentEditor) => ink(editor).filter(([, x, y]) => (x as number) < 0 || (x as number) > 600 || (y as number) < 0 || (y as number) > 800);

  it("lets a line that is alone at the edge of its page grow to the edge of the page, and wraps it there", () => {
    // ページに、この1行だけ：行の終わり（574）は、作者の余白の手がかりにならない（ほかに、同じだけ端に寄った行が
    // ない）。1字足すだけでは折り返さない：ページの端（600）まで伸び、そこで折り返す
    const pasted = open(stack(100, 700, [LONG]));
    expect(insert(pasted, "pppp", " zz", 4)).toMatchObject({ changed: true, added: 0 });
    expect(read(pasted)).toEqual([[`${LONG} zz`]]);
    expect(insert(pasted, "zz", " yyyy", 2)).toMatchObject({ changed: true, added: 1, overlap: false });
    // 行の切れ目の空白は、行の終わりの見えない字として残る
    expect(read(pasted)).toEqual([[`${LONG} zz `, "yyyy"]]);
    expect([where(pasted, "yyyy"), outside(pasted)]).toEqual([[100, 688], []]);
    // 1字ずつ打っても、同じ組み（幅の限りは、読んだときに決めて覚える：伸びた後の行から決め直さない）
    const typed = open(stack(100, 700, [LONG]));
    type(typed, "pppp", " zz yyyy", 4);
    expect(ink(typed)).toEqual(ink(pasted));
    // 消せば、元の1行
    expect(pasted.page(0).edit(find(pasted.page(0), "pppp", 4), find(pasted.page(0), "yyyy", 4), "")).toMatchObject({ changed: true });
    expect(read(pasted)).toEqual([[LONG]]);
  });

  it("wraps a single line at once when another line of the page ends at the same margin", () => {
    // ほかの行（100〜574）も、同じ所まで来ている：そこが、作者の余白（右の 26）。1行だけの段落は、そこで折り返す
    const content = `${stack(100, 700, [LONG])} ${stack(100, 400, [LONG.toUpperCase()])}`;
    const pasted = open(content);
    expect(insert(pasted, "pppp", " zz", 4)).toMatchObject({ changed: true, added: 1, overlap: false });
    expect(read(pasted)[0]).toEqual([`${LONG} `, "zz"]);
    expect([where(pasted, "zz"), outside(pasted)]).toEqual([[100, 688], []]);
    const typed = open(content);
    type(typed, "pppp", " zz", 4);
    expect(ink(typed)).toEqual(ink(pasted));
  });

  it("wraps a single line at the same width whether or not another line was edited first", () => {
    // 上の1語（416〜560：ページでいちばん右の端に寄った行。右の余白 40）は、折り返せないので、字を足すと、余白の
    // 内へ伸びる（572 まで）。下の1行（300〜534）は、作者の余白（40）の内で折り返す：上の行を先に伸ばしていても、
    // 同じ所（560）で折る（直した後の行から余白を読むと、572 になり、"zzzz" が1行目に残る）
    const SINGLE = ["QQQQ", "RRRR", "SSSS", "TTTT", "UUUU", "VVVV", "WWWW", "MMMM"].join(" ");
    const content = `${stack(416, 700, ["a".repeat(24)])} ${stack(300, 500, [SINGLE])}`;
    const alone = open(content);
    expect(insert(alone, "MMMM", " zzzz yyyy", 4)).toMatchObject({ changed: true, added: 1 });
    expect(where(alone, "zzzz")).toEqual([300, 488]);
    const after = open(content);
    expect(insert(after, "aaaa", "XX")).toMatchObject({ changed: true, added: 0 });
    expect(where(after, "a".repeat(24))[0] + 6 * 24).toBe(572);
    expect(insert(after, "MMMM", " zzzz yyyy", 4)).toMatchObject({ changed: true, added: 1 });
    expect(where(after, "zzzz")).toEqual([300, 488]);
    // 取り消してからでも、同じ
    const undone = open(content);
    insert(undone, "aaaa", "XX");
    expect(undone.undo()).toBe(true);
    insert(undone, "MMMM", " zzzz yyyy", 4);
    expect(ink(undone)).toEqual(ink(alone));
  });

  it("does not widen a paragraph past the margins that the lines of the page keep", () => {
    // 中央にそろえた2行（題。90〜564 と 285〜369）：ページのほかの行（200〜350）から読む幅は、今の行より狭い
    // （当てにならない）。次の語（14 字）が入らなかった幅（中央にそろえて 45〜609）までは広げない：その幅は、
    // ページ（600）の外まで届く。作者の余白（右の 36）の内で折り返し、直した行は、ページの外へ出ない
    const title = `BT /F2 10 Tf 1 0 0 1 90 700 Tm (${LONG}) Tj 1 0 0 1 285 688 Tm (${"h".repeat(14)}) Tj ET`;
    const editor = open(`${title} ${stack(200, 500, ["Another line of the page."])}`);
    expect(read(editor)[0]).toEqual([LONG, "h".repeat(14)]);
    expect(insert(editor, "pppp", " zzzz yyyy xxxx", 4)).toMatchObject({ changed: true });
    expect(outside(editor)).toEqual([]);
    expect(Math.max(...ink(editor).map(([, x]) => (x as number) + 6))).toBeLessThanOrEqual(564);
  });

  it("keeps every line within the margins when paragraphs that start at different places are joined", () => {
    // 題（90〜510 の1行。幅の限りは 420）と、下げて始まる段落（190〜424 の3行）をつなぐ：つないだ段落は、題の形で
    // 組む。幅 420 を、下げた行の始まり（190）から取ると、610 まで届く（ページは 600）。どの行も、作者の余白
    // （左右 90：下の行も、同じ所まで来ている）の内（510 まで）で折り返す
    const words = (from: number, count: number) => Array.from({ length: count }, (_, i) => String.fromCharCode(65 + ((from + i) % 26)).repeat(4)).join(" ");
    const TITLE = `${words(0, 13)} ${"t".repeat(5)}`;
    const BODY = [words(0, 8), words(8, 8), words(16, 8)];
    const editor = open(`${stack(90, 700, [TITLE])} ${stack(190, 660, BODY)} ${stack(90, 100, ["z".repeat(70)])}`);
    expect(read(editor)).toEqual([[TITLE], BODY, ["z".repeat(70)]]);
    const page = editor.page(0);
    expect(page.edit({ line: 0, index: page.lines[0]!.elements.length }, { line: 1, index: 0 }, " ")).toMatchObject({ changed: true });
    expect(read(editor).length).toBe(2);
    expect(outside(editor)).toEqual([]);
    expect(Math.max(...ink(editor).map(([, x]) => (x as number) + 6))).toBeLessThanOrEqual(510);
  });

  it("wraps a line at the bottom of its page onto a page added after it, and refuses when a word cannot be wrapped", () => {
    // ページの下の端の行：折り返した行は、ページの下へ出る。続きのページへ行く（本文の上の端：1ページだけの文書では、
    // この行の所）
    const low = open(stack(100, 8, [LONG]));
    expect(insert(low, "pppp", " zzzz", 4)).toMatchObject({ changed: true, added: 1, sheets: { before: 1, after: 2 } });
    expect(saved(low)).toEqual([[`8:${LONG}`], ["8:zzzz"]]);
    // 続きのページを足せないページ（ページ木の中の場所が読めない：/Parent がない）では、断る
    const alone = open(stack(100, 8, [LONG]), {}, undefined, false);
    refuses(alone, () => insert(alone, "pppp", " zzzz", 4), { outside: true });
    // 切れ目のない1語：折り返せずに、ページの右へ出る
    const word = open(stack(100, 700, ["a".repeat(79)]));
    expect(insert(word, "a", "bb")).toMatchObject({ changed: true, added: 0 });
    refuses(word, () => insert(word, "bb", "ccc"), { outside: true, grown: true });
    expect(outside(word)).toEqual([]);
  });

  it("refuses an edit within a line that would push the line past the page", () => {
    // 2行目は 0.5° 傾いている：段落として組み直せず、行の中の編集になる（折り返せない）
    const [c, s] = [Math.cos(Math.PI / 360), Math.sin(Math.PI / 360)];
    const content = `BT /F2 10 Tf 1 0 0 1 400 700 Tm (aaaa bbbb cccc dddd eeee ffff) Tj ${c} ${s} ${-s} ${c} 400 688 Tm (gggg hhhh) Tj ET`;
    const editor = open(content);
    expect(insert(editor, "bbbb", "XX ")).toMatchObject({ changed: true });
    expect(replace(editor, "XX ", "")).toMatchObject({ changed: true });
    refuses(editor, () => insert(editor, "bbbb", "XXXXX "), { outside: true, grown: true });
    expect(outside(editor)).toEqual([]);
  });

  it("still edits a line that the author wrote past the page", () => {
    const editor = open(`${stack(500, 700, ["aaaa bbbb cccc dddd eeee"])} ${stack(100, 600, ["Another line"])}`);
    expect(outside(editor).length).toBeGreaterThan(0);
    expect(insert(editor, "bbbb", "XX ")).toMatchObject({ changed: true });
    expect(read(editor)[0]).toEqual(["aaaa XX bbbb cccc dddd eeee"]);
  });
});

describe("editing a paragraph: word spaces without a space glyph", () => {
  // 字は A〜z だけ（どれも幅 500：10pt で 5pt）。空白の字はなく、語の間は位置で空ける
  const NO_SPACE = `<< /Type /Font /Subtype /Type1 /BaseFont /Words /FirstChar 65 /LastChar 122 /Widths [${Array(58).fill(500).join(" ")}] >>`;
  const start = (rows: readonly string[]) => open(`BT /F3 10 Tf 100 700 Td ${rows.map((l, i) => `${i ? "0 -12 Td " : ""}${l} TJ`).join(" ")} ET`, { 12: NO_SPACE }, "<< /Font << /F3 12 0 R >> >>");
  const shown = (editor: DocumentEditor, line: number) => editor.page(0).lines[line]!.elements.map((e) => (e.kind === "gap" ? `_${round(e.width)}` : e.text)).join("");

  it("holds a space typed at the end of a row, and wraps the word typed after it", () => {
    const rows = ["[(Some)-300(words)-300(here)-300(now)]", "[(more)-300(of)-300(them)-300(and)]", "[(the)-300(end)]"];
    // 段落の終わりで：空白は文書に書けない（編集器が覚える）。続けて打った字の前の隙間になる
    const editor = start(rows);
    let r = editor.page(0).edit(find(editor.page(0), "end", 3), find(editor.page(0), "end", 3), " ");
    expect(r).toMatchObject({ changed: false, position: { line: 2, index: 8 } });
    expect(read(editor)).toEqual([["Some words here now", "more of them and", "the end "]]);
    expect(editor.canUndo).toBe(false);
    r = editor.page(0).edit(r.position!, r.position!, "x");
    expect(r).toMatchObject({ changed: true, position: { line: 2, index: 9 } });
    expect(contentOf(editor)).toContain("[(the)-300(end)-300(x)] TJ ET");
    // 行の終わりで：行の切れ目（空白の代わり）と、打った空白。続けて打った語は、次の行の頭へ
    const mid = start(rows);
    const at = type(mid, "now", " so", 3);
    expect(read(mid)).toEqual([["Some words here now", "so more of them and", "the end"]]);
    expect(at).toEqual({ line: 1, index: 2 });
    expect(shown(mid, 1)).toBe("so_3more_3of_3them_3and");
    expect(contentOf(mid)).toContain("[(Some)-300(words)-300(here)-300(now)] TJ -12 Ts [8900(so)] TJ 0 Ts 0 -12 Td [-1300(more)-300(of)-300(them)-300(and)] TJ");
  });

  it("keeps the spaces typed before a break it chose, so that the next keystroke composes the same rows", () => {
    // 行の幅の限りは 97（2行目 79 に、次の行の頭の「the」が入らなかった）。2行目の終わりに、空白を3つ打って「xx」：
    // 空白が1つなら入る（92）が、3つでは入らない（98）ので、「xx」は次の行の頭へ。行の終わりに残った3つの隙間は、
    // 文書に書けない：覚えていなければ、次に打ったとき、空白が1つの文として組み直されて、「xx」が上の行に戻る
    // （1字ずつ打ったときだけ：まとめて入れたときと、組みが違ってしまう）
    const rows = ["[(Some)-300(words)-300(here)-300(now)]", "[(an)-300(apple)-300(is)-300(there)]", "[(the)-300(end)]"];
    const typed = start(rows);
    type(typed, "there", "   xx ", 5);
    const once = start(rows);
    insert(once, "there", "   xx ", 5);
    expect(read(typed)).toEqual([["Some words here now", "an apple is there   ", "xx  the end"]]);
    expect(read(once)).toEqual(read(typed));
    expect(ink(typed)).toEqual(ink(once));
    expect(shown(typed, 1)).toBe("an_3apple_3is_3there_3_3_3");
    expect(shown(once, 1)).toBe(shown(typed, 1));
    // 続けて打っても、同じ：上の行に戻らない
    for (const editor of [typed, once]) type(editor, "xx", "y", 2);
    expect(read(typed)).toEqual([["Some words here now", "an apple is there   ", "xxy  the end"]]);
    expect(ink(typed)).toEqual(ink(once));
    // 取り消しても、覚えは戻る：もう一度打てば、同じ
    typed.undo();
    expect(read(typed)).toEqual([["Some words here now", "an apple is there   ", "xx  the end"]]);
    type(typed, "xx", "y", 2);
    expect(ink(typed)).toEqual(ink(once));
    // 打った字を消せば、元の文書
    const at = find(typed.page(0), "xxy", 4);
    typed.page(0).edit(find(typed.page(0), "there", 5), at, "");
    expect(read(typed)).toEqual([["Some words here now", "an apple is there", "the end"]]);
    expect(ink(typed)).toEqual(ink(start(rows)));
  });

  it("keeps a space typed after a hyphen that ends a row, and reads the break as it was once the space is erased", () => {
    // 字は「-」〜「z」（どれも幅 500）。1行目は、ハイフンで分けた語の前半で終わる（loa- / ded）：読んだ切れ目は、
    // 空白の代わりではない（語の途中）
    const HYPHENS = `<< /Type /Font /Subtype /Type1 /BaseFont /Words /FirstChar 45 /LastChar 122 /Widths [${Array(78).fill(500).join(" ")}] >>`;
    const rows = ["[(Some)-300(words)-300(here)-300(loa-)]", "[(ded)-300(and)-300(the)-300(end)]"];
    const hyphened = () => open(`BT /F3 10 Tf 100 700 Td ${rows.map((l, i) => `${i ? "0 -12 Td " : ""}${l} TJ`).join(" ")} ET`, { 12: HYPHENS }, "<< /Font << /F3 12 0 R >> >>");
    const editor = hyphened();
    const content = contentOf(editor);
    expect(read(editor)).toEqual([["Some words here loa-", "ded and the end"]]);
    // ハイフンの後ろに、空白と語を打つ：語は次の行の頭へ。空白は、行の終わりに残る（文書には書けない）。捨てると、
    // 読み直した切れ目が「語の途中」になり、打った空白が、文から消える
    let at = type(editor, "loa-", " abcdefgh", 4);
    expect(read(editor)).toEqual([["Some words here loa- ", "abcdefghded and the ", "end"]]);
    expect(shown(editor, 0)).toBe("Some_3words_3here_3loa-_3");
    const once = hyphened();
    insert(once, "loa-", " abcdefgh", 4);
    expect(ink(editor)).toEqual(ink(once));
    expect(shown(once, 0)).toBe(shown(editor, 0));
    // 打った語を1字ずつ消す：空白は、まだ文にある。文書の行は、元のまま
    for (let k = 0; k < 8; k++) at = editor.page(0).erase(at, -1).position!;
    expect(read(editor)).toEqual([["Some words here loa- ", "ded and the end"]]);
    expect(ink(editor)).toEqual(ink(hyphened()));
    // もう1つ消す：消えるのは、打った空白（ハイフンではない）。切れ目は、また、ハイフンで分けた語の途中：元の文書
    const last = editor.page(0).erase(at, -1);
    // キャレットは、切れ目の所（前の行の終わりか、次の行の頭：文の中では、同じ所）
    expect([{ line: 0, index: 20 }, { line: 1, index: 0 }]).toContainEqual(last.position);
    expect(read(editor)).toEqual([["Some words here loa-", "ded and the end"]]);
    expect(shown(editor, 0)).toBe("Some_3words_3here_3loa-");
    expect(contentOf(editor)).toBe(content);
  });

  it("shares a stretched word space between the gaps in it", () => {
    // 両端ぞろえ（幅 92）：1〜3行目は端まで（語の間は 4・9・9）、最後の行の語の間は 3
    const rows = ["[(Some)-400(words)-400(here)-400(now)]", "[(more)-900(of)-900(them)-900(and)]", "[(then)-900(a)-900(few)-900(other)]", "[(the)-300(end)]"];
    const editor = start(rows);
    expect(read(editor)).toEqual([["Some words here now", "more of them and", "then a few other", "the end"]]);
    // 「of」の後ろに空白：隙間が2つ並ぶ。広げた語の間（27 を 4 つで）を、同じ幅ずつ分け合い、キャレットは1つ目の後ろ
    let at = find(editor.page(0), "of", 2);
    const r = editor.page(0).edit(at, at, " ");
    expect(r).toMatchObject({ changed: true, position: { line: 1, index: 8 } });
    expect(r.caret.map(round)).toEqual([143.5, 688]);
    expect(editor.page(0).composition(0)?.shape.align).toBe("justify");
    expect(shown(editor, 1)).toBe("more_6.75of_6.75_6.75them_6.75and");
    // 続けて打った字は、2つの隙間の間に入る
    at = r.position!;
    for (const ch of "xy") at = editor.page(0).edit(at, at, ch).position!;
    expect(shown(editor, 1)).toBe("more_4.25of_4.25xy_4.25them_4.25and");
    const once = start(rows);
    once.page(0).edit(find(once.page(0), "of", 2), find(once.page(0), "of", 2), " xy");
    expect(ink(editor)).toEqual(ink(once));
    // 1字ずつ消すと、元の行に戻る
    for (let k = 0; k < 3; k++) at = editor.page(0).erase(at, -1).position!;
    expect(at).toEqual({ line: 1, index: 7 });
    expect(ink(editor)).toEqual(ink(start(rows)));
  });
});
