// 字に付いた飾り（下線・地の色・リンク・蛍光ペン）が、字と一緒に動くこと（src/edit/decor.ts）
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, PdfStream, caretRoom, lineText, type EditResult, type PageEditor, type PdfObject } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { COURIER, HELVETICA, contentOf, open, saved, type Objects } from "./helpers/edit";
import { empty, font as trueTypeFont, simple, square } from "./helpers/truetype";
import { findDecorations, type DecorCandidate } from "../src/edit/decor";

/** 行を、行送り 12 で積む（1つのテキストオブジェクト。行ごとに Td） */
const stack = (x: number, y: number, lines: readonly string[]) => `BT /F2 10 Tf ${x} ${y} Td ${lines.map((l, i) => `${i ? "0 -12 Td " : ""}(${l}) Tj`).join(" ")} ET`;
const round = (x: number) => Math.round(x * 1000) / 1000 + 0;
const find = (page: PageEditor, text: string, offset = 0) => {
  const line = page.lines.findIndex((l) => lineText(l).includes(text));
  expect(line, text).toBeGreaterThanOrEqual(0);
  return { line, index: lineText(page.lines[line]!).indexOf(text) + offset };
};
/** before の前（offset で後ろへ）に text を入れる */
const insert = (editor: DocumentEditor, before: string, text: string, offset = 0): EditResult => {
  const page = editor.page(0);
  const at = find(page, before, offset);
  return page.edit(at, at, text);
};
/** from の始まり（offset で後ろへ）から count 字を消す */
const erase = (editor: DocumentEditor, from: string, count: number, offset = 0): EditResult => {
  const page = editor.page(0);
  const at = find(page, from, offset);
  return page.edit(at, { line: at.line, index: at.index + count }, "");
};
/** 1字ずつ打つ */
const type = (editor: DocumentEditor, before: string, text: string, offset = 0): void => {
  let at = find(editor.page(0), before, offset);
  for (const ch of text) {
    const r = editor.page(0).edit(at, at, ch);
    expect(r.position, ch).toBeTruthy();
    at = r.position!;
  }
};
/** from の始まりから to の終わりまでを消す（行をまたいでよい） */
const remove = (editor: DocumentEditor, from: string, to: string): EditResult => {
  const page = editor.page(0);
  return page.edit(find(page, from), find(page, to, to.length), "");
};
/** 行の文字列（行の終わりの空白は除く：折り返した行は、切れ目の空白を持つ） */
const read = (editor: DocumentEditor) => editor.page(0).lines.map((l) => lineText(l).trimEnd());
/** 語 word の最初の字の位置 */
const where = (editor: DocumentEditor, word: string): [number, number] => {
  const chars = editor.page(0).text.chars;
  const i = chars.map((c) => c.text).join("").indexOf(word);
  expect(i, word).toBeGreaterThanOrEqual(0);
  return [round(chars[i]!.matrix[4]), round(chars[i]!.matrix[5])];
};
/** 内容のうち、最後のテキストオブジェクトより後ろ・最初のテキストオブジェクトより前 */
const tail = (editor: DocumentEditor) => contentOf(editor).split("ET ").pop();
const head = (editor: DocumentEditor) => contentOf(editor).split("BT")[0];
const quads = (q: NonNullable<EditResult["decorated"]>[number]["from"]) => q.map((p) => p.map((v) => v.map(round)));

// Courier 10pt（1字 6pt）。幅 24 字（100〜244）の、右をそろえない段落。行は 700・688・676・664
//   1行目："aaaa" 100、"bbbb" 130、"cccc" 160、"dddd" 190、"eeee" 220〜244
const BODY = ["aaaa bbbb cccc dddd eeee", "ffff gggg hhhh iiiiiii", "kkkk llll mmmm nnnn oo", "pppppp qqqq."];
const body = stack(100, 700, BODY);
// "bbbb" の前に3字入れると、"eeee" が2行目へ送られ、後ろの行も語を1つずつ送る（行の数は同じ）。行の幅の限りは、
// 元の行の切れ目と食い違わない、いちばん広い幅（2行目の後ろに次の語「kkkk」が入らない 162＝27 字の手前）
const PUSHED = ["aaaa xxxbbbb cccc dddd", "eeee ffff gggg hhhh", "iiiiiii kkkk llll mmmm", "nnnn oo pppppp qqqq."];
const push = (editor: DocumentEditor) => insert(editor, "bbbb", "xxx");
const pull = (editor: DocumentEditor) => erase(editor, "xxxbbbb", 3);
// 1行空けて続く段落（640）
const next = "BT /F2 10 Tf 100 640 Td (Caption) Tj ET";

describe("decorations attached to characters", () => {
  describe("shapes", () => {
    it("moves the underline of a word with the word, and writes the original numbers back", () => {
      // "cccc"（160〜184）の下線
      const editor = open(`${body} 0.5 w 160 698.5 m 184 698.5 l S`);
      const r = push(editor);
      expect(r).toMatchObject({ changed: true, added: 0, overlap: false });
      expect(read(editor)).toEqual(PUSHED);
      expect(tail(editor)).toBe("0.5 w 178 698.5 m 202 698.5 l S");
      // 画面に返すもの：前の所と後の所（線の太さを含む）・色・字の上に描かれるか
      expect(r.left).toBeUndefined();
      expect(r.decorated).toHaveLength(1);
      const shown = r.decorated![0]!;
      expect(quads(shown.from)).toEqual([[[160, 698.75], [184, 698.75], [184, 698.25], [160, 698.25]]]);
      expect(quads(shown.to)).toEqual([[[178, 698.75], [202, 698.75], [202, 698.25], [178, 698.25]]]);
      expect(shown).toMatchObject({ alpha: 1, dashed: false, over: true, line: true, annotation: false, plain: true });
      // 消せば、元の数に戻る。取り消しても
      expect(pull(editor)).toMatchObject({ changed: true });
      expect(read(editor)).toEqual(BODY);
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 184 698.5 l S");
      expect(editor.undo() && editor.undo()).toBe(true);
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 184 698.5 l S");
      expect(editor.redo()).toBe(true);
      expect(tail(editor)).toBe("0.5 w 178 698.5 m 202 698.5 l S");
    });

    it("tells the screen that a decoration moved every time a word is typed, erased and typed again", () => {
      // 消して文が元に戻ると、文書を前の編集の前に戻す。もう一度打っても、前に打った後の文に戻る（B82）
      const [home, away] = [[[160, 698.75], [184, 698.75], [184, 698.25], [160, 698.25]], [[178, 698.75], [202, 698.75], [202, 698.25], [178, 698.25]]];
      const editor = open(`${body} 0.5 w 160 698.5 m 184 698.5 l S`);
      for (let i = 0; i < 3; i++) {
        for (const [edit, from, to] of [[push, home, away], [pull, away, home]] as const) {
          const r = edit(editor);
          expect(r.scattered).toBeUndefined();
          expect(r.decorated?.map((x) => [quads(x.from), quads(x.to), x.plain, x.over])).toEqual([[[from], [to], true, true]]);
        }
      }
    });

    it("takes the underline to the next line with the word", () => {
      // "eeee"（220〜244）の下線。語は、2行目の始まり（100、686.5）へ
      const editor = open(`${body} 0.5 w 220 698.5 m 244 698.5 l S`);
      push(editor);
      expect(tail(editor)).toBe("0.5 w 100 686.5 m 124 686.5 l S");
      pull(editor);
      expect(tail(editor)).toBe("0.5 w 220 698.5 m 244 698.5 l S");
    });

    it("splits the underline of a phrase where the line breaks, and joins it again", () => {
      // "dddd eeee"（190〜244）の下線：行の切れ目で、2つの部分に。行の端の空白には掛けない
      const editor = open(`${body} 0.5 w 190 698.5 m 244 698.5 l S`);
      const r = push(editor);
      expect(tail(editor)).toBe("0.5 w 208 698.5 m 232 698.5 l 100 686.5 m 124 686.5 l S");
      expect(r.decorated![0]!.to).toHaveLength(2);
      expect(editor.page(0).text.shapes).toHaveLength(1);
      // 同じ行に戻れば、1つの部分に（間の空白にも掛かる）
      pull(editor);
      expect(tail(editor)).toBe("0.5 w 190 698.5 m 244 698.5 l S");
    });

    it("extends the underline over what is typed inside and at the end of the word, not over what is typed before it", () => {
      const editor = open(`${body} 0.5 w 160 698.5 m 184 698.5 l S`);
      insert(editor, "cccc", "y", 2);
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 190 698.5 l S");
      insert(editor, "ccycc", "z", 5);
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 196 698.5 l S");
      insert(editor, "ccyccz", "w");
      expect(read(editor)[0]).toBe("aaaa bbbb wccyccz dddd");
      expect(tail(editor)).toBe("0.5 w 166 698.5 m 202 698.5 l S");
    });

    it("goes on under what is typed after a space typed at the end of the word, inside a line and at its end", () => {
      // 行の中："cccc" の後ろに空白を打つと、空白にも掛かる。続けて打つ字も
      const inside = open(`${body} 0.5 w 160 698.5 m 184 698.5 l S`);
      type(inside, "cccc", " ", 4);
      expect(tail(inside)).toBe("0.5 w 160 698.5 m 190 698.5 l S");
      type(inside, "cccc ", "x", 5);
      expect(tail(inside)).toBe("0.5 w 160 698.5 m 196 698.5 l S");
      // 行の終わり："eeee"（220〜244）の後ろに打った空白は、行の端にある：飾りの終わりの空白には、行の端でも掛ける
      const content = `${body} 0.5 w 220 698.5 m 244 698.5 l S`;
      const typed = open(content);
      const spaced = insert(typed, "eeee", " ", 4);
      expect(tail(typed)).toBe("0.5 w 220 698.5 m 250 698.5 l S");
      // 続けて打った語は、次の行へ：飾りを受け継ぐ。間の空白は、行の端の空白になる（掛けない）
      expect(typed.page(0).edit(spaced.position!, spaced.position!, "xxx")).toMatchObject({ changed: true });
      expect(read(typed).slice(0, 2)).toEqual(["aaaa bbbb cccc dddd eeee", "xxx ffff gggg hhhh iiiiiii"]);
      expect(tail(typed)).toBe("0.5 w 220 698.5 m 244 698.5 l 100 686.5 m 118 686.5 l S");
      // まとめて入れても、同じ
      const pasted = open(content);
      insert(pasted, "eeee", " xxx", 4);
      expect(read(pasted)).toEqual(read(typed));
      expect(tail(pasted)).toBe(tail(typed));
    });

    it("does not take the underline of the word that ends the line before to what is typed at the start of a line", () => {
      // "eeee"（1行目の終わり）の下線。2行目の始まりに打つ：行の端の空白に下線が掛かっていたかは、分からない
      const editor = open(`${body} 0.5 w 220 698.5 m 244 698.5 l S`);
      const r = insert(editor, "ffff", "x");
      expect(r).toMatchObject({ changed: true });
      expect(r.decorated).toBeUndefined();
      expect(tail(editor)).toBe("0.5 w 220 698.5 m 244 698.5 l S");
      // 下線が、行の切れ目をまたいで続いているなら（"eeee ffff"）、受け継ぐ
      const through = open(`${body} 0.5 w 220 698.5 m 244 698.5 l 100 686.5 m 124 686.5 l S`);
      insert(through, "ffff", "x");
      expect(read(through)[1]).toBe("xffff gggg hhhh iiiiiii");
      expect(tail(through)).toBe("0.5 w 220 698.5 m 244 698.5 l 100 686.5 m 130 686.5 l S");
    });

    it("takes the underline of the whole paragraph to what is added after the blank that ends it, and gives it back when that is erased", () => {
      // 段落じゅうの下線（行ごとに1つの図形）が、最後の字「.」で止まり、段落の終わりの空白には掛からない（#54）
      const lines = [...BODY.slice(0, 3), "pppppp qqqq. "];
      const rules = "0.5 w 100 698.5 m 244 698.5 l S 0.5 w 100 686.5 m 232 686.5 l S 0.5 w 100 674.5 m 232 674.5 l S 0.5 w 100 662.5 m 172 662.5 l S";
      const content = `${stack(100, 700, lines)} ${rules}`;
      const end = (editor: DocumentEditor) => ({ line: 3, index: editor.page(0).lines[3]!.elements.length });
      const pasted = open(content);
      const at = end(pasted);
      const r = pasted.page(0).edit(at, at, " xx");
      expect(read(pasted)[3]).toBe("pppppp qqqq.  xx");
      // 間の空白（元の空白と、打った空白）にも掛けて、語まで続ける
      expect(r.decorated).toHaveLength(1);
      expect(tail(pasted)).toBe(rules.replace("172 662.5", "196 662.5"));
      // 1字ずつ打っても、同じ
      const typed = open(content);
      let caret = end(typed);
      for (const ch of " xx") caret = typed.page(0).edit(caret, caret, ch).position!;
      expect(contentOf(typed)).toBe(contentOf(pasted));
      // 足した語を消せば、下線も元の所（段落の終わりの空白には掛けない）
      expect(pasted.page(0).edit(at, r.position!, "")).toMatchObject({ changed: true });
      expect(tail(pasted)).toBe(rules);
      // 1行の段落は、行の始まりから続く下線だけ。語だけの下線は、段落の終わりの空白の後ろへ受け継がない
      const word = open(`${stack(100, 700, ["aaaa bbbb "])} 0.5 w 130 698.5 m 154 698.5 l S`);
      const w = word.page(0).edit({ line: 0, index: 10 }, { line: 0, index: 10 }, "x");
      expect(w.decorated).toBeUndefined();
      const whole = open(`${stack(100, 700, ["aaaa bbbb "])} 0.5 w 100 698.5 m 154 698.5 l S`);
      whole.page(0).edit({ line: 0, index: 10 }, { line: 0, index: 10 }, "x");
      expect(tail(whole)).toBe("0.5 w 100 698.5 m 166 698.5 l S");
    });

    it("takes an underline that ends where the next element starts inside the advance of a character for the underline of the character", () => {
      // 約物を詰めた行のように、空白が「.」の送りの途中（1pt 手前）から始まる。下線は、空白の始まりで止まる
      const content = "BT /F2 10 Tf 100 700 Td [(aaaa bbbb.) 100 ( )] TJ ET 0.5 w 100 698.5 m 159 698.5 l S";
      const editor = open(content);
      const r = insert(editor, "bbbb.", "c", 4);
      expect(read(editor)[0]).toBe("aaaa bbbbc.");
      expect(r.decorated).toHaveLength(1);
      expect(tail(editor)).toBe("0.5 w 100 698.5 m 165 698.5 l S");
    });

    it("underlines what replaces an underlined phrase, words and spaces, typed or pasted", () => {
      const content = `${body} 0.5 w 190 698.5 m 244 698.5 l S`;
      const select = (editor: DocumentEditor) => [find(editor.page(0), "dddd"), find(editor.page(0), "eeee", 4)] as const;
      const pasted = open(content);
      pasted.page(0).edit(...select(pasted), "xx yy");
      expect(read(pasted)[0]).toBe("aaaa bbbb cccc xx yy");
      expect(tail(pasted)).toBe("0.5 w 190 698.5 m 220 698.5 l S");
      const typed = open(content);
      let at = typed.page(0).edit(...select(typed), "x").position!;
      for (const ch of "x yy") at = typed.page(0).edit(at, at, ch).position!;
      expect(read(typed)).toEqual(read(pasted));
      expect(tail(typed)).toBe(tail(pasted));
    });

    it("draws the same whether the text is typed character by character or inserted at once", () => {
      const content = `${body} 0.5 w 190 698.5 m 244 698.5 l S`;
      const typed = open(content);
      type(typed, "dddd", "xy zzzzzz", 2);
      const pasted = open(content);
      insert(pasted, "dddd", "xy zzzzzz", 2);
      expect(read(typed)).toEqual(read(pasted));
      expect(tail(typed)).toBe(tail(pasted));
      // "ddxy" は1行目、"zzzzzzdd eeee" は2行目
      expect(tail(pasted)).toBe("0.5 w 190 698.5 m 214 698.5 l 100 686.5 m 178 686.5 l S");
    });

    it("shrinks the underline with the word, and removes it with its last character", () => {
      const editor = open(`${body} 0.5 w 160 698.5 m 184 698.5 l S`);
      erase(editor, "cccc", 2);
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 172 698.5 l S");
      const r = erase(editor, "cc dddd", 2);
      expect(r).toMatchObject({ changed: true });
      expect(editor.page(0).text.shapes).toHaveLength(0);
      expect(tail(editor)!.trim()).toBe("0.5 w");
      expect(r.decorated![0]!.to).toEqual([]);
      // 取り消せば、下線も戻る
      expect(editor.undo()).toBe(true);
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 172 698.5 l S");
      expect(editor.page(0).text.shapes).toHaveLength(1);
    });

    it("tells whether a decoration is one plain colour with nothing else around it", () => {
      // 画面の即時の映しは、plain な飾りだけを、自分で消して塗る
      const underline = "0.5 w 160 698.5 m 184 698.5 l S";
      const states = "<< /Font << /F1 10 0 R /F2 11 0 R >> /ExtGState << /Half << /ca 0.5 >> /Mix << /BM /Multiply >> /Plain << /BM /Normal >> >> >>";
      const plain = (content: string) => {
        const r = push(open(content, {}, states));
        expect(r.decorated, content).toHaveLength(1);
        return r.decorated![0]!.plain;
      };
      // 白いページの下線。ページの地（先に描いた、一色の矩形）の上の下線
      expect(plain(`${body} ${underline}`)).toBe(true);
      expect(plain(`0.9 1 0.9 rg 0 0 600 800 re f 0 g ${body} ${underline}`)).toBe(true);
      // 動いた先（178〜202）のすぐそば（203〜）に、ほかの図形。地の矩形の縁が、すぐそば
      expect(plain(`${body} ${underline} 1 0 0 rg 203 697 3 3 re f`)).toBe(false);
      expect(plain(`0.9 1 0.9 rg 0 0 203 800 re f 0 g ${body} ${underline}`)).toBe(false);
      // 後から描いた地（飾りを隠す）
      expect(plain(`${body} ${underline} 0.9 1 0.9 rg 0 0 600 800 re f`)).toBe(false);
      // 地の色：不透明な一色。半透明・色を混ぜる重ね方・塗りと線の両方は、塗っただけでは同じにならない
      expect(plain(`q 1 1 0 rg 220 673 12 11 re f Q ${body}`)).toBe(true);
      expect(plain(`q /Plain gs 1 1 0 rg 220 673 12 11 re f Q ${body}`)).toBe(true);
      expect(plain(`q /Half gs 1 1 0 rg 220 673 12 11 re f Q ${body}`)).toBe(false);
      expect(plain(`q /Mix gs 1 1 0 rg 220 673 12 11 re f Q ${body}`)).toBe(false);
      expect(plain(`q 1 1 0 rg 0 0 1 RG 220 673 12 11 re B Q ${body}`)).toBe(false);
      // 切り抜き：動く前も後も、周りごと中にあれば、切り抜かれない
      expect(plain(`${body} q 150 690 100 20 re W n ${underline} Q`)).toBe(true);
      expect(plain(`${body} q 150 690 53 20 re W n ${underline} Q`)).toBe(false);
      // 一緒に動く飾り：端の続いた下線（語ごとに描いた下線）は、それぞれ塗れる。重なる飾り（地の色の上の下線）は、
      // 前の範囲の周りの色が、紙の色ではない
      const both = (content: string) => push(open(content)).decorated!.map((x) => x.plain);
      expect(both(`${body} 0.5 w 160 698.5 m 190 698.5 l S 190 698.5 m 214 698.5 l S`)).toEqual([true, true]);
      expect(both(`1 1 0 rg 160 697 24 11 re f 0 g ${body} ${underline}`)).toEqual([false, false]);
    });

    it("tells where the colour around a decoration can be read: beside it, clear of the ink of the characters", () => {
      // 字形の分かる書体（a・b は、ベースラインの上の四角。g は、下へ 2 出る四角。幅 6.67、空白 3）。"ggab" は 116.34〜143.02、
      // その下線は、g の下の端に掛かる
      const glyphs = [empty, empty, simple([square(10, 0, 600, 700)]), simple([square(20, 0, 560, 700)]), simple([square(10, -200, 600, 500)])];
      const program = trueTypeFont({ revision: 0x00050000, glyphs, advances: [500, 300, 667, 667, 667], cmap: [[3, 1, { 32: 1, 97: 2, 98: 3, 103: 4 }]], post: [".notdef", "space", "a", "b", "g"] });
      const widths = Array.from({ length: 72 }, (_, k) => ([97, 98, 103].includes(k + 32) ? 667 : k === 0 ? 300 : 0)).join(" ");
      const objects: Objects = {
        20: `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Squares /FirstChar 32 /LastChar 103 /Widths [${widths}] /Encoding /WinAnsiEncoding /FontDescriptor 21 0 R >>`,
        21: "<< /Type /FontDescriptor /FontName /ABCDEF+Squares /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 22 0 R >>",
        22: ["", String.fromCharCode(...program)],
      };
      const resources = "<< /Font << /F1 10 0 R /F2 11 0 R /F3 20 0 R >> >>";
      const paper = (content: string, word = "ggab") => {
        const r = insert(open(content, objects, resources), word, "a");
        expect(r.decorated, content).toHaveLength(1);
        expect(r.decorated![0]!.plain, content).toBe(true);
        return r.decorated![0]!.paper.map((q) => q && [...q[0], ...q[2]].map(round));
      };
      const line = "BT /F3 10 Tf 100 700 Td (ab ggab ab) Tj";
      const underline = "0.5 w 116.34 698.5 m 143.02 698.5 l S";
      // 下線のすぐ下（幅 4）の、g（123.11〜129.01 まで）を避けた、いちばん長い所：a・b の下
      expect(paper(`${line} ET ${underline}`)).toEqual([[129.01, 694.25, 143.02, 698.25]]);
      // 下の行の字（上の端 695）が、幅 4 の帯に掛かる：幅 3 の所
      expect(paper(`${line} 0 -12 Td (bbbbbbbbbbbb) Tj ET ${underline}`)).toEqual([[129.01, 695.25, 143.02, 698.25]]);
      // 下へ出る字だけの語：下にも上にも、インクのない所がない
      expect(paper("BT /F3 10 Tf 100 700 Td (ab gg ab) Tj ET 0.5 w 116.34 698.5 m 129.68 698.5 l S", "gg")).toEqual([null]);
      // そこまでの間に、ほかの図形の境目がある（下線から 2.75 下の、太さ 0.5 の罫線。周りの幅 2.5 には掛からない）：
      // 幅 4・3 の帯には罫線が掛かる。幅 2 の帯は取れる
      expect(paper(`${line} ET ${underline} 100 695.25 m 200 695.25 l S`)).toEqual([[129.01, 696.25, 143.02, 698.25]]);
      // 輪郭の分からない書体（埋め込まれていない）：インクの場所が分からない
      const r = push(open(`${body} 0.5 w 160 698.5 m 184 698.5 l S`));
      expect(r.decorated![0]).toMatchObject({ plain: true, paper: [null] });
    });

    it("keeps the ground of a word behind the word", () => {
      // "oo"（3行目の 220〜232）の地の色：字の前に塗ってある
      const editor = open(`q 1 1 0 rg 220 673 12 11 re f Q ${body}`);
      const r = push(editor);
      expect(read(editor)).toEqual(PUSHED);
      expect(head(editor)).toBe("q 1 1 0 rg 130 661 12 11 re f Q ");
      expect(r.decorated![0]).toMatchObject({ over: false, line: false, plain: true, color: { space: "DeviceRGB", values: [1, 1, 0] } });
      pull(editor);
      expect(head(editor)).toBe("q 1 1 0 rg 220 673 12 11 re f Q ");
    });

    it("does not stretch the ground of a word of the last line when the paragraph grows, and takes it to a line it adds", () => {
      // "qqqq."（最後の行の 142〜172）の地の色。下に、続く段落
      const editor = open(`q 1 1 0 rg 142 661 30 11 re f Q ${body} ${next}`);
      const r = insert(editor, "pppppp", " rrrr ssss tttttt", 6);
      expect(r).toMatchObject({ changed: true, added: 1, overlap: false, sent: 12 });
      expect(read(editor).slice(3)).toEqual(["pppppp rrrr ssss tttttt", "qqqq.", "Caption"]);
      expect(where(editor, "Caption")).toEqual([100, 628]);
      expect(head(editor)).toBe("q 1 1 0 rg 100 649 30 11 re f Q ");
      expect(erase(editor, " rrrr ssss tttttt", 17)).toMatchObject({ changed: true, sent: -12 });
      expect(head(editor)).toBe("q 1 1 0 rg 142 661 30 11 re f Q ");
      expect(where(editor, "Caption")).toEqual([100, 640]);
    });

    it("leaves a rule that is not aligned with the characters where it is", () => {
      // 1行目の下の線（160〜200）：右の端が、字の境目（196・202）にない
      const editor = open(`${body} 0.5 w 160 698.5 m 200 698.5 l S`);
      const r = push(editor);
      expect(r).toMatchObject({ changed: true });
      expect(r.decorated).toBeUndefined();
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 200 698.5 l S");
    });

    it("does not rewrite the decorations of the lines it leaves as they are", () => {
      const editor = open(`${body} 0.5 w 160 698.5 m 184 698.5 l S`);
      const r = insert(editor, "llll", "x");
      expect(r).toMatchObject({ changed: true });
      expect(r.decorated).toBeUndefined();
      expect(tail(editor)).toBe("0.5 w 160 698.5 m 184 698.5 l S");
    });

    it("joins the underlines drawn line by line when their words come to one line", () => {
      // 行をまたぐ句 "eeee ffff" の下線：行ごとに、別の経路（行の端の空白には掛けていない）
      const editor = open(`${body} 0.5 w 220 698.5 m 244 698.5 l S 100 686.5 m 124 686.5 l S`);
      erase(editor, "aaaa ", 5);
      expect(read(editor)[0]).toBe("bbbb cccc dddd eeee ffff");
      // 間の空白は、前の下線が覆う：切れ目が見えない
      expect(tail(editor)).toBe("0.5 w 190 698.5 m 220 698.5 l S 220 698.5 m 244 698.5 l S");
      insert(editor, "bbbb", "aaaa ");
      expect(read(editor)).toEqual(BODY);
      expect(tail(editor)).toBe("0.5 w 220 698.5 m 244 698.5 l S 100 686.5 m 124 686.5 l S");
    });

    it("keeps two underlines of one path on one line apart", () => {
      // "bbbb" と "dddd" の下線を、1つの経路で
      const editor = open(`${body} 0.5 w 130 698.5 m 154 698.5 l 190 698.5 m 214 698.5 l S`);
      insert(editor, "cccc", "x", 4);
      expect(tail(editor)).toBe("0.5 w 130 698.5 m 154 698.5 l 196 698.5 m 220 698.5 l S");
      // 間の語を消して隣り合っても、間の空白には掛けない（行の切れ目ではなかった）
      erase(editor, "ccccx ", 6);
      expect(read(editor)[0]).toBe("aaaa bbbb dddd eeee ffff");
      expect(tail(editor)).toBe("0.5 w 130 698.5 m 154 698.5 l 160 698.5 m 184 698.5 l S");
    });

    it("leaves an underline where it is when its word goes outside the clip it is drawn under", () => {
      // 1行目だけが見える切り抜きの中の、"eeee" の下線：2行目へ動かすと、見えなくなる
      const editor = open(`${body} 90 690 200 22 re W n 0.5 w 220 698.5 m 244 698.5 l S`);
      const r = push(editor);
      expect(r).toMatchObject({ changed: true, left: 1 });
      expect(r.decorated).toBeUndefined();
      expect(tail(editor)).toBe("90 690 200 22 re W n 0.5 w 220 698.5 m 244 698.5 l S");
      // 残した下線は、もう字に付いていない：字が戻って、また同じ所に来ても、付け直さない（知らせは、残したときの1回）
      pull(editor);
      const again = push(editor);
      expect(again.left).toBeUndefined();
      expect(tail(editor)).toBe("90 690 200 22 re W n 0.5 w 220 698.5 m 244 698.5 l S");
    });

    it("does not take a rule for an underline when the text grows up to its end", () => {
      // 最後の行 "pppppp qqqq."（100〜172）の下の罫線（100〜184）：行の終わりより先まで。字に付いていない
      const rule = "0.5 w 100 662.5 m 184 662.5 l S";
      const editor = open(`${body} ${rule}`);
      // 行が、罫線の終わりまで伸びる：罫線の端が、字の端にそろう
      type(editor, "qqqq.", "xx", 5);
      expect(read(editor)[3]).toBe("pppppp qqqq.xx");
      expect(tail(editor)).toBe(rule);
      // 続けて打っても、消して戻しても、罫線は動かない（字が動いた後の配置から、付いているかを決め直さない）
      type(editor, "qqqq.xx", "y", 7);
      expect(tail(editor)).toBe(rule);
      erase(editor, "xxy", 3);
      expect(read(editor)).toEqual(BODY);
      expect(tail(editor)).toBe(rule);
    });

    it("does not take a ground that covers two lines for the ground of one", () => {
      // 1行目と2行目の字の中ほどまでを覆う地（100〜244、690〜704）：端は、1行目の字にそろっている
      const ground = "0.9 g 100 690 144 14 re f 0 g";
      const editor = open(`${ground} ${body}`);
      const r = push(editor);
      expect(r).toMatchObject({ changed: true });
      expect(r.decorated).toBeUndefined();
      expect(r.left).toBeUndefined();
      expect(head(editor)!.trim()).toBe(ground);
    });

    it("keeps a decoration it knows on its characters at the very edge of the tolerance", () => {
      // "cccc"（160〜184）の下線の終わりが、字の大きさの 0.05 倍（0.5）より、ほんの少し先：初めて見るなら、付かない。
      // 前の編集で付いていた飾り（作り直した数の、最後の桁が違う）は、付く
      const lines = open(body).page(0).lines;
      const candidate: DecorCandidate = { kind: "shape", index: 0, parts: [[160, 698.5, 184.5000001, 698.5]], half: 0.25, style: "" };
      const [d, n] = [lines[0]!.direction, lines[0]!.normal];
      expect(findDecorations(lines, d, n, [candidate])).toHaveLength(0);
      expect(findDecorations(lines, d, n, [{ ...candidate, known: true }])).toHaveLength(1);
      expect(findDecorations(lines, d, n, [{ ...candidate, parts: [[160, 698.5, 184.5, 698.5]] }])).toHaveLength(1);
    });

    it("keeps what it has sent in step when an underline goes away", () => {
      // "cccc" の下線（図形 0）と、続く段落の下の罫線（図形 1）。行を足して罫線を送った後で、下線の語を消す
      const editor = open(`${body} 0.5 w 160 698.5 m 184 698.5 l S ${next} 100 630 m 244 630 l S`);
      const rule = () => editor.page(0).text.shapes.map((x) => x.box.map(round)).pop();
      // 打った語は、消して短くなった行へ上がりうる（元の行がない：まとめて入れたときと同じ）。消した後も行が足りないだけ打つ
      expect(insert(editor, "qqqq.", " rrrr ssss tttt uuuu vvvv wwww", 5)).toMatchObject({ changed: true, added: 1, sent: 12 });
      expect(rule()).toEqual([100, 618, 244, 618]);
      expect(erase(editor, "cccc ", 5)).toMatchObject({ changed: true });
      expect(editor.page(0).text.shapes).toHaveLength(1);
      expect(rule()).toEqual([100, 618, 244, 618]);
      // 行が減れば、罫線は元の所へ戻る
      expect(remove(editor, " rrrr", "wwww")).toMatchObject({ changed: true, sent: -12 });
      expect(rule()).toEqual([100, 630, 244, 630]);
      expect(where(editor, "Caption")).toEqual([100, 640]);
    });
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
    const dict = (editor: DocumentEditor, num: number) => editor.doc.getObject(num, 0) as PdfDict;
    const numbers = (editor: DocumentEditor, num: number, key: string) => {
      const o = editor.doc.resolve(dict(editor, num).get(key)) as PdfObject[] | undefined;
      return Array.isArray(o) ? o.map((v) => round(editor.doc.resolve(v) as number)) : null;
    };
    const listed = (editor: DocumentEditor) => (editor.doc.resolve(dict(editor, 3).get("Annots")) as PdfObject[]).length;
    const URI = "/A << /S /URI /URI (https://example.com/) >>";

    it("moves the link of a word with the word", () => {
      // "cccc"（160〜184）のリンク：字の周りに余白
      const editor = withAnnotations(body, "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [158 697 186 710] /Border [0 0 0] ${URI} >>` });
      const r = push(editor);
      expect(r).toMatchObject({ changed: true });
      expect(r.left).toBeUndefined();
      // リンクは見えない：画面に返す飾りは、ない
      expect(r.decorated).toBeUndefined();
      expect(numbers(editor, 30, "Rect")).toEqual([176, 697, 204, 710]);
      expect(numbers(editor, 30, "QuadPoints")).toBeNull();
      pull(editor);
      expect(numbers(editor, 30, "Rect")).toEqual([158, 697, 186, 710]);
      expect(editor.undo() && editor.undo()).toBe(true);
      expect(numbers(editor, 30, "Rect")).toEqual([158, 697, 186, 710]);
    });

    it("covers the words of a link on two lines with two quadrilaterals, and goes back to the range alone", () => {
      // "dddd eeee"（190〜244）のリンク
      const editor = withAnnotations(body, "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [188 697 246 710] /Border [0 0 0] ${URI} >>` });
      push(editor);
      // 四角は、左上・右上・左下・右下の順。範囲は、四角の全体
      expect(numbers(editor, 30, "QuadPoints")).toEqual([206, 710, 234, 710, 206, 697, 234, 697, 98, 698, 126, 698, 98, 685, 126, 685]);
      expect(numbers(editor, 30, "Rect")).toEqual([98, 685, 234, 710]);
      // 次の編集でも、同じ字に付いている
      insert(editor, "xxxbbbb", "x");
      expect(numbers(editor, 30, "QuadPoints")).toEqual([212, 710, 240, 710, 212, 697, 240, 697, 98, 698, 126, 698, 98, 685, 126, 685]);
      erase(editor, "xxxxbbbb", 4);
      expect(read(editor)).toEqual(BODY);
      expect(numbers(editor, 30, "Rect")).toEqual([188, 697, 246, 710]);
      expect(numbers(editor, 30, "QuadPoints")).toBeNull();
    });

    it("removes a link when all of its characters are erased", () => {
      const editor = withAnnotations(body, "30 0 R 31 0 R", {
        30: `<< /Type /Annot /Subtype /Link /Rect [158 697 186 710] ${URI} >>`,
        31: `<< /Type /Annot /Subtype /Link /Rect [98 661 138 674] ${URI} >>`,
      });
      expect(editor.page(0).annotations()).toHaveLength(2);
      expect(erase(editor, "cccc ", 5)).toMatchObject({ changed: true });
      expect(listed(editor)).toBe(1);
      // 残ったリンクの語 "pppppp" は、3行目の終わり（208〜244）へ上がっている
      expect(editor.page(0).annotations().map((a) => a.box.map(round))).toEqual([[206, 673, 246, 686]]);
      expect(editor.undo()).toBe(true);
      expect(listed(editor)).toBe(2);
      expect(numbers(editor, 30, "Rect")).toEqual([158, 697, 186, 710]);
    });

    it("leaves a link that covers the row from edge to edge where it is", () => {
      // 目次の行のリンク：行の右の端より先まで
      const editor = withAnnotations(body, "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [98 697 300 710] ${URI} >>` });
      const r = push(editor);
      expect(r).toMatchObject({ changed: true });
      expect(r.left).toBeUndefined();
      expect(numbers(editor, 30, "Rect")).toEqual([98, 697, 300, 710]);
    });

    it("joins the links made line by line for one target without a gap", () => {
      // 行をまたぐ句 "eeee ffff" のリンク：行ごとに、別の注釈（同じ行き先）
      const editor = withAnnotations(body, "30 0 R 31 0 R", {
        30: `<< /Type /Annot /Subtype /Link /Rect [220 697 244 710] ${URI} >>`,
        31: `<< /Type /Annot /Subtype /Link /Rect [100 685 124 698] ${URI} >>`,
      });
      erase(editor, "aaaa ", 5);
      expect(numbers(editor, 30, "Rect")).toEqual([190, 697, 220, 710]);
      expect(numbers(editor, 31, "Rect")).toEqual([220, 697, 244, 710]);
    });

    it("does not take a link for the link of the characters when the text grows up to its edge", () => {
      // 最後の行の "qqqq."（142〜172）を、広く囲むリンク（終わりは 178：字の大きさの 0.25 倍より先）。字に付いていない
      const editor = withAnnotations(body, "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [140 661 178 674] /Border [0 0 0] ${URI} >>` });
      // 行が、リンクの終わりまで伸びる
      type(editor, "qqqq.", "x", 5);
      expect(numbers(editor, 30, "Rect")).toEqual([140, 661, 178, 674]);
      // 続けて打っても、消して戻しても、動かない
      type(editor, "qqqq.x", "y", 6);
      expect(numbers(editor, 30, "Rect")).toEqual([140, 661, 178, 674]);
      erase(editor, "xy", 2);
      expect(read(editor)).toEqual(BODY);
      expect(numbers(editor, 30, "Rect")).toEqual([140, 661, 178, 674]);
    });

    it("carries a link over a space that the font cannot write, typed one by one as when pasted", () => {
      // 空白の字のない書体（どの字も幅 5）：語の間は位置で空ける。"the" 100〜115、"end" 118〜133 にリンク（余白 2）
      const NO_SPACE = `<< /Type /Font /Subtype /Type1 /BaseFont /Words /FirstChar 65 /LastChar 122 /Widths [${Array(58).fill(500).join(" ")}] >>`;
      const make = () => withAnnotations("BT /F1 10 Tf 100 700 Td [(the)-300(end)] TJ ET", "30 0 R", { 10: NO_SPACE, 30: `<< /Type /Annot /Subtype /Link /Rect [116 698 135 709] /Border [0 0 0] ${URI} >>` });
      // 段落の終わりの空白は、文書に書けない（編集器が覚える）：リンクは、そのまま
      const typed = make();
      const end = find(typed.page(0), "end", 3);
      let r = typed.page(0).edit(end, end, " ");
      expect(r).toMatchObject({ changed: false });
      expect(numbers(typed, 30, "Rect")).toEqual([116, 698, 135, 709]);
      // 続けて打った字は、空白ごと、リンクの字：まとめて入れたときと同じ
      r = typed.page(0).edit(r.position!, r.position!, "x");
      expect(r).toMatchObject({ changed: true });
      expect(numbers(typed, 30, "Rect")).toEqual([116, 698, 143, 709]);
      const pasted = make();
      pasted.page(0).edit(end, end, " x");
      expect(numbers(pasted, 30, "Rect")).toEqual([116, 698, 143, 709]);
      // 消すと、元の範囲
      r = typed.page(0).erase(r.position!, -1);
      expect(numbers(typed, 30, "Rect")).toEqual([116, 698, 135, 709]);
      // リンクでない語の後ろなら、受け継がない
      const plain = withAnnotations("BT /F1 10 Tf 100 700 Td [(end)-300(the)] TJ ET", "30 0 R", { 10: NO_SPACE, 30: `<< /Type /Annot /Subtype /Link /Rect [98 698 117 709] /Border [0 0 0] ${URI} >>` });
      const last = find(plain.page(0), "the", 3);
      r = plain.page(0).edit(last, last, " ");
      plain.page(0).edit(r.position!, r.position!, "x");
      expect(numbers(plain, 30, "Rect")).toEqual([98, 698, 117, 709]);
    });

    it("leaves a link as it is when the row its words would need is refused", () => {
      // 段落（700〜664）のすぐ下（656）に、動かせない罫線（パターンで引いた線）。足す行は、罫線に重なる：編集を断る
      const editor = withAnnotations(`${body} /Pattern CS /P1 SCN 0 w 100 656 m 244 656 l S`, "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [140 661 174 674] /Border [0 0 0] ${URI} >>` });
      // "qqqq."（142〜172）のリンクの後ろに打つ語は、リンクの字："tttt" は、足す行へ。文書も、リンクも変えない
      expect(insert(editor, "qqqq.", " rrrr ssss tttt", 5)).toMatchObject({ changed: false, refused: "room", overlap: true, held: "fixed" });
      expect(read(editor).slice(3)).toEqual(["pppppp qqqq."]);
      expect(numbers(editor, 30, "Rect")).toEqual([140, 661, 174, 674]);
      expect(numbers(editor, 30, "QuadPoints")).toBeNull();
      // 行が増えない語は入り、リンクは、打った字まで伸びる。消すと、元の範囲
      expect(insert(editor, "qqqq.", " rrrr ssss", 5)).toMatchObject({ changed: true, added: 0, overlap: false });
      expect(numbers(editor, 30, "Rect")).toEqual([140, 661, 234, 674]);
      remove(editor, " rrrr", "ssss");
      expect(read(editor).slice(3)).toEqual(["pppppp qqqq."]);
      expect(numbers(editor, 30, "Rect")).toEqual([140, 661, 174, 674]);
    });

    it("takes the link and the underline of a word to the page added after the page, with the word", () => {
      // ページの下の端の近くの段落（58〜22。本文は、下の端 20 まで）。最後の行の "qqqq."（142〜172）に、リンクと下線
      const editor = withAnnotations(`${stack(100, 58, BODY)} 0 0 1 RG 0.5 w 142 20.5 m 172 20.5 l S`, "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [140 19 174 32] /Border [0 0 0] ${URI} >>` });
      const bytes = editor.doc.save();
      /** 文書のページごとの、注釈の数と、図形の範囲 */
      const pages = () =>
        editor.doc.getPages().map((p) => {
          const annots = editor.doc.resolve(p.dict.get("Annots"));
          return { annotations: Array.isArray(annots) ? annots.length : 0, shapes: editor.extractor.page(p.dict).shapes.map((x) => x.box.map(round)) };
        });
      // 行の頭に語を打つ："qqqq." は、次の行へ：本文の下の端を越えるので、続きのページ（本文の上の端から：58）。
      // リンクも下線も、語と一緒に、そのページへ（ページでの位置に）
      const r = insert(editor, "pppppp", "xxxx yyyy zzzz ");
      expect(r).toMatchObject({ changed: true, added: 1, sheets: { before: 1, after: 2 } });
      expect(r.left).toBeUndefined();
      expect(saved(editor)).toEqual([["58:aaaa bbbb cccc dddd eeee", "46:ffff gggg hhhh iiiiiii", "34:kkkk llll mmmm nnnn oo", "22:xxxx yyyy zzzz pppppp"], ["58:qqqq."]]);
      expect(numbers(editor, 30, "Rect")).toEqual([98, 55, 132, 68]);
      expect(pages()).toEqual([{ annotations: 0, shapes: [] }, { annotations: 1, shapes: [[100, 56.5, 130, 56.5]] }]);
      // 続きのページで、リンクの語の後ろに打つ：リンクと下線は、打った字まで伸びる
      expect(insert(editor, "qqqq.", " rrrr", 5)).toMatchObject({ changed: true, added: 0, sheets: { before: 2, after: 2 } });
      expect(numbers(editor, 30, "Rect")).toEqual([98, 55, 162, 68]);
      expect(pages()[1]).toEqual({ annotations: 1, shapes: [[100, 56.5, 160, 56.5]] });
      // 先に打った語を消す：語は、元のページの、元の行へ戻る。リンクと下線も
      const page = editor.page(0);
      expect(page.edit(find(page, "xxxx"), find(page, "zzzz ", 5), "")).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
      expect(numbers(editor, 30, "Rect")).toEqual([140, 19, 204, 32]);
      expect(pages()).toEqual([{ annotations: 1, shapes: [[142, 20.5, 202, 20.5]] }]);
      // 残りも消すと、元のバイト列
      remove(editor, " rrrr", "rrrr");
      expect(editor.doc.save()).toEqual(bytes);
    });

    it("keeps the rows that a link covers on one page", () => {
      // "pppppp qqqq."（100〜172）のリンク。行の頭に語を打つと、"qqqq." は次の行へ：その行は、本文の下の端を越える。
      // 切れ目は、リンクをまたがない（ほかの段落の注釈・図形と同じ）："pppppp" の行も、一緒に続きのページへ行き、
      // リンクは、そのページで、2つの行の語を覆う。まとめて入れても、1字ずつ打っても、同じ
      const make = () => withAnnotations(stack(100, 58, BODY), "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [100 19 174 32] /Border [0 0 0] ${URI} >>` });
      const editor = make();
      const r = insert(editor, "pppppp", "xxxx yyyy zzzz ");
      expect(r).toMatchObject({ changed: true, added: 1, sheets: { before: 1, after: 2 } });
      expect(r.left).toBeUndefined();
      expect(saved(editor)).toEqual([["58:aaaa bbbb cccc dddd eeee", "46:ffff gggg hhhh iiiiiii", "34:kkkk llll mmmm nnnn oo"], ["58:xxxx yyyy zzzz pppppp", "46:qqqq."]]);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([190, 68, 228, 68, 190, 55, 228, 55, 100, 56, 132, 56, 100, 43, 132, 43]);
      expect(numbers(editor, 30, "Rect")).toEqual([100, 43, 228, 68]);
      expect(editor.doc.getPages().map((p) => Array.isArray(editor.doc.resolve(p.dict.get("Annots"))))).toEqual([false, true]);
      const typed = make();
      let at = find(typed.page(0), "pppppp");
      for (const ch of "xxxx yyyy zzzz ") at = typed.page(0).edit(at, at, ch).position!;
      expect(saved(typed)).toEqual(saved(editor));
      expect(numbers(typed, 30, "QuadPoints")).toEqual(numbers(editor, 30, "QuadPoints"));
      expect(numbers(typed, 30, "Rect")).toEqual(numbers(editor, 30, "Rect"));
      // 消すと、元のページの、元の範囲
      const bytes = make().doc.save();
      const page = editor.page(0);
      expect(page.edit(find(page, "xxxx"), find(page, "zzzz ", 5), "")).toMatchObject({ changed: true, sheets: { before: 2, after: 1 } });
      expect(numbers(editor, 30, "Rect")).toEqual([100, 19, 174, 32]);
      expect(editor.doc.save()).toEqual(bytes);
    });

    it("tells the screen that a highlight moved, and that it cannot be painted as a plain colour", () => {
      // "cccc"（160〜184）の蛍光ペン（外観なし：表示するソフトが描く）と、その下の下線（図形）
      const editor = withAnnotations(`${body} 0.5 w 160 698.5 m 184 698.5 l S`, "30 0 R", { 30: "<< /Type /Annot /Subtype /Highlight /Rect [160 697 184 708] /QuadPoints [160 708 184 708 160 697 184 697] /C [1 1 0] >>" });
      const r = push(editor);
      expect(numbers(editor, 30, "Rect")).toEqual([178, 697, 202, 708]);
      expect(r.decorated).toHaveLength(2);
      // 下線は、蛍光ペンのすぐそば：一色の周りではない
      expect(r.decorated![0]).toMatchObject({ annotation: false, plain: false });
      expect(r.decorated![1]).toMatchObject({ annotation: true, plain: false });
      expect(quads(r.decorated![1]!.from)).toEqual([[[160, 697], [184, 697], [184, 708], [160, 708]]]);
      expect(quads(r.decorated![1]!.to)).toEqual([[[178, 697], [202, 697], [202, 708], [178, 708]]]);
    });

    it("keeps the range of an annotation that is narrower than its quadrilaterals as narrow", () => {
      // "cccc" の下線の注釈：範囲（/Rect）が、四角（/QuadPoints）より狭い（作った側の丸め）
      const editor = withAnnotations(body, "30 0 R", { 30: "<< /Type /Annot /Subtype /Underline /Rect [160.5 698 183.5 707] /QuadPoints [160 708 184 708 160 697.5 184 697.5] /C [1 0 0] >>" });
      push(editor);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([178, 708, 202, 708, 178, 697.5, 202, 697.5]);
      expect(numbers(editor, 30, "Rect")).toEqual([178.5, 698, 201.5, 707]);
      pull(editor);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([160, 708, 184, 708, 160, 697.5, 184, 697.5]);
      expect(numbers(editor, 30, "Rect")).toEqual([160.5, 698, 183.5, 707]);
    });

    it("joins a link over the blank of a line break again when the character typed at the end of the line is erased", () => {
      // "dddd eeee" のリンク。1字足して、1行目の空きを1字分とする（行の幅の限りは 27 字の手前：1行目は 25 字）
      const editor = withAnnotations(body, "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [188 697 246 710] /Border [0 0 0] ${URI} >>` });
      insert(editor, "aaaa", "a");
      expect(numbers(editor, 30, "Rect")).toEqual([194, 697, 252, 710]);
      // 句の中に空白を打つ（行に収まる）。続けて1字打つと、"eeee" が次の行へ
      const at = find(editor.page(0), "dddd", 4);
      const spaced = editor.page(0).edit(at, at, " ");
      expect(numbers(editor, 30, "Rect")).toEqual([194, 697, 258, 710]);
      const typed = editor.page(0).edit(spaced.position!, spaced.position!, "x");
      expect(read(editor).slice(0, 2)).toEqual(["aaaaa bbbb cccc dddd x", "eeee ffff gggg hhhh"]);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([194, 710, 234, 710, 194, 697, 234, 697, 98, 698, 126, 698, 98, 685, 126, 685]);
      // 打った字を消すと、"eeee" が戻る：リンクは、間の空白ごと、1つの範囲に
      editor.page(0).erase(typed.position!, -1);
      expect(read(editor)[0]).toBe("aaaaa bbbb cccc dddd  eeee");
      expect(numbers(editor, 30, "QuadPoints")).toBeNull();
      expect(numbers(editor, 30, "Rect")).toEqual([194, 697, 258, 710]);
    });

    it("joins a link over the line breaks on both sides of a line that is erased", () => {
      // 1行目の終わりの "eeee"・2行目のすべて（1語）・3行目の始まりの "kkkk" のリンク
      const rows = ["aaaa eeee", "ffffffffffffffffffffffff", "kkkk llll mmmm nnnn oooo"];
      const quad = "130 710 154 710 130 697 154 697 100 698 244 698 100 685 244 685 100 686 124 686 100 673 124 673";
      const editor = withAnnotations(stack(100, 700, rows), "30 0 R", { 30: `<< /Type /Annot /Subtype /Link /Rect [100 673 244 710] /QuadPoints [${quad}] /Border [0 0 0] ${URI} >>` });
      expect(read(editor)).toEqual(rows);
      // 2行目の語を消す：前後の語が、1行目に並ぶ。間の空白にも掛かる（行の切れ目をまたいで、続いていた）
      const r = editor.page(0).edit({ line: 1, index: 0 }, { line: 1, index: 24 }, "");
      expect(r).toMatchObject({ changed: true });
      expect(read(editor)).toEqual(["aaaa eeee  kkkk llll", "mmmm nnnn oooo"]);
      expect(numbers(editor, 30, "QuadPoints")).toBeNull();
      expect(numbers(editor, 30, "Rect")).toEqual([130, 697, 190, 710]);
    });

    /** 注釈 num の外観（/AP の /N）のフォーム */
    const form = (editor: DocumentEditor, num: number) => editor.doc.resolve((editor.doc.resolve(dict(editor, num).get("AP")) as PdfDict).get("N")) as PdfStream;
    /** 注釈 num の外観の内容 */
    const appearance = (editor: DocumentEditor, num: number) => Buffer.from(editor.doc.decodeStream(form(editor, num))).toString("latin1");
    /** 注釈 num の外観が描く図形の範囲（ページの上） */
    const drawn = (editor: DocumentEditor, num: number) => editor.page(0).text.shapes.filter((x) => x.annotation?.num === num).map((x) => x.box.map(round));
    /** 注釈 num の外観の行列（なければ単位） */
    const matrix = (editor: DocumentEditor, num: number) => {
      const m = editor.doc.resolve(form(editor, num).dict.get("Matrix")) as PdfObject[] | undefined;
      return m ? m.map((v) => round(editor.doc.resolve(v) as number)) : [1, 0, 0, 1, 0, 0];
    };

    it("moves a highlight that has an appearance as one piece, and redraws it on each line while its words are on two lines", () => {
      // "dddd eeee" の蛍光ペン：外観（/AP）は、範囲に合わせて描かれる（四角が1つなら、伸び縮みさせて動かす）
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Highlight /Rect [190 697.5 244 708] /QuadPoints [190 708 244 708 190 697.5 244 697.5] /C [1 1 0] /CA 0.5 /AP << /N 31 0 R >> >>",
        31: ["/Type /XObject /Subtype /Form /BBox [190 697.5 244 708]", "1 1 0 rg 190 697.5 54 10.5 re f"],
      };
      const make = () => {
        const editor = withAnnotations(body, "30 0 R", objects);
        // 同じ行の中で動く・伸びる：範囲と四角を書き換える（外観は、元のもの）
        const r = insert(editor, "kkkk", "x");
        expect(r).toMatchObject({ changed: true });
        expect(numbers(editor, 30, "Rect")).toEqual([190, 697.5, 244, 708]);
        erase(editor, "bbbb", 2);
        expect(numbers(editor, 30, "Rect")).toEqual([178, 697.5, 232, 708]);
        expect(numbers(editor, 30, "QuadPoints")).toEqual([178, 708, 232, 708, 178, 697.5, 232, 697.5]);
        expect(appearance(editor, 30)).toBe("1 1 0 rg 190 697.5 54 10.5 re f");
        return editor;
      };
      const editor = make();
      // 2行に分かれる（"dddd" は1行目、"eeee" は2行目）：外観を、行ごとの四角で、元の描き方のまま作り直す（どの字も
      // 覆う。残さない：#34・#55）。手本は元の四角の描く単位（四角の端に合わせた re）。前の編集で外観を伸び縮みさせて
      // 動かした分（左へ 12）は、外観の行列に残る
      const split = insert(editor, "bb", "xxxxxx");
      expect(split).toMatchObject({ changed: true });
      expect(split.left).toBeUndefined();
      expect(read(editor).slice(0, 2)).toEqual(["aaaa xxxxxxbb cccc dddd", "eeee ffff gggg hhhh"]);
      expect(numbers(editor, 30, "Rect")).toEqual([100, 685.5, 238, 708]);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([214, 708, 238, 708, 214, 697.5, 238, 697.5, 100, 696, 124, 696, 100, 685.5, 124, 685.5]);
      expect(appearance(editor, 30)).toBe("1 1 0 rg\n226 697.5 24 10.5 re\nf\n112 685.5 24 10.5 re\nf\n");
      expect(matrix(editor, 30)).toEqual([1, 0, 0, 1, -12, 0]);
      // 1字ずつ打っても、同じ
      const typed = make();
      type(typed, "bb", "xxxxxx");
      expect(numbers(typed, 30, "QuadPoints")).toEqual(numbers(editor, 30, "QuadPoints"));
      expect(drawn(typed, 30)).toEqual(drawn(editor, 30));
      // 2行目の "eeee" の中に打った字も、飾りの字
      insert(editor, "eeee", "y", 2);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([214, 708, 238, 708, 214, 697.5, 238, 697.5, 100, 696, 130, 696, 100, 685.5, 130, 685.5]);
      erase(editor, "eeyee", 1, 2);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([214, 708, 238, 708, 214, 697.5, 238, 697.5, 100, 696, 124, 696, 100, 685.5, 124, 685.5]);
      // 句が、また1つの行に入れば、四角は1つ
      const whole = insert(editor, "xxxxxxbb", "xxxx");
      expect(whole.left).toBeUndefined();
      expect(read(editor).slice(0, 2)).toEqual(["aaaa xxxxxxxxxxbb cccc", "dddd eeee ffff gggg hhhh"]);
      expect(numbers(editor, 30, "Rect")).toEqual([100, 685.5, 154, 696]);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([100, 696, 154, 696, 100, 685.5, 154, 685.5]);
      // 消して戻せば、元の所
      erase(editor, "xxxxxxxxxxbb", 10);
      expect(numbers(editor, 30, "Rect")).toEqual([178, 697.5, 232, 708]);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([178, 708, 232, 708, 178, 697.5, 232, 697.5]);
      // 取り消せば、元の外観
      while (editor.undo());
      expect(numbers(editor, 30, "Rect")).toEqual([190, 697.5, 244, 708]);
      expect(appearance(editor, 30)).toBe("1 1 0 rg 190 697.5 54 10.5 re f");
    });

    it("redraws a highlight that has an appearance and two quadrilaterals with its words", () => {
      // "eeee ffff"（1行目の終わりと、2行目の始まり）の蛍光ペン：外観は、範囲の全体に合わせて描かれる（伸び縮みさせても、
      // 新しい四角に重ならない）
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Highlight /Rect [100 685.5 244 708] /QuadPoints [220 708 244 708 220 697.5 244 697.5 100 696 124 696 100 685.5 124 685.5] /C [1 1 0] /AP << /N 31 0 R >> >>",
        31: ["/Type /XObject /Subtype /Form /BBox [100 685.5 244 708]", "1 1 0 rg 220 697.5 24 10.5 re f 100 685.5 24 10.5 re f"],
      };
      const editor = withAnnotations(body, "30 0 R", objects);
      const r = push(editor);
      expect(r).toMatchObject({ changed: true });
      expect(r.left).toBeUndefined();
      // "eeee ffff" は2行目の始まり（100〜154）
      expect(numbers(editor, 30, "Rect")).toEqual([100, 685.5, 154, 696]);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([100, 696, 154, 696, 100, 685.5, 154, 685.5]);
      expect(appearance(editor, 30)).toBe("1 1 0 rg\n100 685.5 54 10.5 re\nf\n");
      // 戻せば、元の所（2つの四角）
      expect(pull(editor).left).toBeUndefined();
      expect(numbers(editor, 30, "Rect")).toEqual([100, 685.5, 244, 708]);
      expect(numbers(editor, 30, "QuadPoints")).toEqual([220, 708, 244, 708, 220, 697.5, 244, 697.5, 100, 696, 124, 696, 100, 685.5, 124, 685.5]);
    });

    it("redraws an annotation with two quadrilaterals as it was drawn: its rounded ends and the height of its line", () => {
      // "eeee ffff"（1行目の終わりと、2行目の始まり）に付けた注釈。押すと、2行目の始まりの1つの四角（100〜154）になる
      const draw = (kind: string, look: string) => {
        const objects: Objects = {
          30: `<< /Type /Annot /Subtype /${kind} /Rect [96 685.5 248 708] /QuadPoints [220 708 244 708 220 697.5 244 697.5 100 696 124 696 100 685.5 124 685.5] /C [1 0 0] /AP << /N 31 0 R >> >>`,
          31: ["/Type /XObject /Subtype /Form /BBox [96 685.5 248 708]", look],
        };
        const editor = withAnnotations(body, "30 0 R", objects);
        const r = push(editor);
        expect(r, kind).toMatchObject({ changed: true });
        expect(r.left, kind).toBeUndefined();
        expect(numbers(editor, 30, "QuadPoints"), kind).toEqual([100, 696, 154, 696, 100, 685.5, 154, 685.5]);
        expect(matrix(editor, 30), kind).toEqual([1, 0, 0, 1, 0, 0]);
        return { content: appearance(editor, 30), rect: numbers(editor, 30, "Rect") };
      };
      // 下線：四角の下の辺から 0.5 上の線（1つの命令で、2つの行の線を引く）。高さと、両端の位置は元のまま
      expect(draw("Underline", "1 0 0 RG 220 698 m 244 698 l 100 686 m 124 686 l S")).toEqual({ content: "1 0 0 RG\n100 686 m\n154 686 l\nS\n", rect: [99.5, 685.5, 154.5, 686.5] });
      // 蛍光ペン：両端が丸く、四角から左右に 3 はみ出す。丸みとはみ出しは元のまま、まっすぐな所が伸びる
      const round = "1 1 0 rg 220 697.5 m 217 700 217 705.5 220 708 c 244 708 l 247 705.5 247 700 244 697.5 c f 100 685.5 m 97 688 97 693.5 100 696 c 124 696 l 127 693.5 127 688 124 685.5 c f";
      expect(draw("Highlight", round)).toEqual({ content: "1 1 0 rg\n100 685.5 m\n97 688 97 693.5 100 696 c\n154 696 l\n157 693.5 157 688 154 685.5 c\nf\n", rect: [97, 685.5, 157, 696] });
    });

    it("refuses to move an annotation drawn as one outline over two lines, which it cannot redraw as it was drawn", () => {
      // 2つの行の四角を、1つの輪郭で塗った蛍光ペン：行ごとの描き方が分からない。元の所に残さず、断る（#55）
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Highlight /Rect [100 685.5 244 708] /QuadPoints [220 708 244 708 220 697.5 244 697.5 100 696 124 696 100 685.5 124 685.5] /C [1 1 0] /AP << /N 31 0 R >> >>",
        31: ["/Type /XObject /Subtype /Form /BBox [100 685.5 244 708]", "1 1 0 rg 220 708 m 244 708 l 244 696 l 124 696 l 124 685.5 l 100 685.5 l 100 697.5 l 220 697.5 l h f"],
      };
      const editor = withAnnotations(body, "30 0 R", objects);
      const before = contentOf(editor);
      expect(push(editor)).toMatchObject({ changed: false, refused: "decor" });
      expect(contentOf(editor)).toBe(before);
      expect(numbers(editor, 30, "Rect")).toEqual([100, 685.5, 244, 708]);
    });

    it("refuses to move an annotation with an appearance and two quadrilaterals that it cannot redraw", () => {
      // 外観を持つリンク（文字に付ける注釈でない）：外観を作り直せない。元の所に残して編集を通さず、断る（#34）
      const objects: Objects = {
        30: `<< /Type /Annot /Subtype /Link /Rect [100 685.5 244 708] /QuadPoints [220 708 244 708 220 697.5 244 697.5 100 696 124 696 100 685.5 124 685.5] ${URI} /AP << /N 31 0 R >> >>`,
        31: ["/Type /XObject /Subtype /Form /BBox [100 685.5 244 708]", "1 0 0 rg 220 698 24 0.5 re f 100 686 24 0.5 re f"],
      };
      const editor = withAnnotations(body, "30 0 R", objects);
      const before = contentOf(editor);
      const r = push(editor);
      expect(r).toMatchObject({ changed: false, refused: "decor" });
      expect(contentOf(editor)).toBe(before);
      expect(numbers(editor, 30, "Rect")).toEqual([100, 685.5, 244, 708]);
    });

    it("gives no room past where a typed character would be refused for an annotation it cannot move (the caret's room, as the edit itself decides)", () => {
      // 上と同じ外観つきのリンク（"eeee" と "ffff"）。"bbbb" の前に打つと、リンクの字が動くので断られる（decor）。
      // キャレットの幅（画面が先に映す字の限り）は、断られる字の手前まで：越える字は断られる（full。画面は、断られて
      // 消える字を先に映さない）。前は、行が伸びるだけの幅（2字）を返し、画面が映した字が断られて消えた
      const objects: Objects = {
        30: `<< /Type /Annot /Subtype /Link /Rect [100 685.5 244 708] /QuadPoints [220 708 244 708 220 697.5 244 697.5 100 696 124 696 100 685.5 124 685.5] ${URI} /AP << /N 31 0 R >> >>`,
        31: ["/Type /XObject /Subtype /Form /BBox [100 685.5 244 708]", "1 0 0 rg 220 698 24 0.5 re f 100 686 24 0.5 re f"],
      };
      const editor = withAnnotations(body, "30 0 R", objects);
      const at = find(editor.page(0), "bbbb");
      const room = caretRoom(editor.page(0), at, editor.encoders, "x", 6)!;
      const fit = Math.floor(room.limit / 6 + 1e-9);
      expect(room).toMatchObject({ limit: 0, anchor: "start", full: true });
      expect(room.wrap).toBeUndefined();
      if (fit >= 1) expect(withAnnotations(body, "30 0 R", objects).page(0).edit(at, at, "x".repeat(fit))).toMatchObject({ changed: true });
      expect(editor.page(0).edit(at, at, "x".repeat(fit + 1))).toMatchObject({ changed: false, refused: "decor" });
      // リンクの字を動かさない所（最後の行の "qqqq" の前）では、断られない：幅があり、その幅まで打てる
      const free = find(editor.page(0), "qqqq");
      const spare = caretRoom(editor.page(0), free, editor.encoders, "x", 6)!;
      expect(spare.full).toBeUndefined();
      expect(spare.limit).toBeGreaterThan(0);
      expect(withAnnotations(body, "30 0 R", objects).page(0).edit(free, free, "x".repeat(Math.floor(spare.limit / 6 + 1e-9)))).toMatchObject({ changed: true });
    });

    it("removes a highlight together with the appearance it draws when all of its words are erased", () => {
      // "cccc" の蛍光ペン（外観つき）と、次の行の "gggg" の蛍光ペン
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Highlight /Rect [160 697.5 184 708] /QuadPoints [160 708 184 708 160 697.5 184 697.5] /C [1 1 0] /AP << /N 31 0 R >> >>",
        31: ["/Type /XObject /Subtype /Form /BBox [160 697.5 184 708]", "1 1 0 rg 160 697.5 24 10.5 re f"],
        32: "<< /Type /Annot /Subtype /Highlight /Rect [130 685.5 154 696] /QuadPoints [130 696 154 696 130 685.5 154 685.5] /C [0 1 0] /AP << /N 33 0 R >> >>",
        33: ["/Type /XObject /Subtype /Form /BBox [130 685.5 154 696]", "0 1 0 rg 130 685.5 24 10.5 re f"],
      };
      const editor = withAnnotations(body, "30 0 R 32 0 R", objects);
      const drawn = () => editor.page(0).text.shapes.map((x) => x.box.map(round));
      expect(drawn()).toEqual([[160, 697.5, 184, 708], [130, 685.5, 154, 696]]);
      const r = erase(editor, "cccc ", 5);
      expect(r).toMatchObject({ changed: true });
      expect(r.left).toBeUndefined();
      expect(listed(editor)).toBe(1);
      // 残った蛍光ペンは、語 "gggg"（1行目の終わりへ上がった "ffff" の後ろで、2行目の始まり）の所
      expect(read(editor).slice(0, 2)).toEqual(["aaaa bbbb dddd eeee ffff", "gggg hhhh iiiiiii kkkk"]);
      expect(drawn()).toEqual([[100, 685.5, 124, 696]]);
      expect(editor.undo()).toBe(true);
      expect(listed(editor)).toBe(2);
      expect(drawn()).toEqual([[160, 697.5, 184, 708], [130, 685.5, 154, 696]]);
    });

    it("stretches the appearance of a highlight with its words, keeping what it draws on them", () => {
      // 範囲（/Rect）は、四角より 1 ずつ広い。外観は、範囲に合わせて伸び縮みして描かれる
      const objects: Objects = {
        30: "<< /Type /Annot /Subtype /Highlight /Rect [189 696.5 245 709] /QuadPoints [190 708 244 708 190 697.5 244 697.5] /C [1 1 0] /AP << /N 31 0 R >> >>",
        31: ["/Type /XObject /Subtype /Form /BBox [189 696.5 245 709]", "1 1 0 rg 190 697.5 54 10.5 re f"],
      };
      const editor = withAnnotations(body, "30 0 R", objects);
      const drawn = () => editor.page(0).text.shapes.map((x) => x.box.map(round));
      expect(drawn()).toEqual([[190, 697.5, 244, 708]]);
      // 句を短くする（"dddd eeee" → "dd eeee"：42pt）：余白も、同じ割合で縮める。描かれる地は、字の所
      const r = erase(editor, "dddd", 2);
      expect(r).toMatchObject({ changed: true });
      expect(r.left).toBeUndefined();
      expect(numbers(editor, 30, "QuadPoints")).toEqual([190, 708, 232, 708, 190, 697.5, 232, 697.5]);
      expect(numbers(editor, 30, "Rect")).toEqual([round(190 - 42 / 54), 696.5, round(232 + 42 / 54), 709]);
      expect(drawn()).toEqual([[190, 697.5, 232, 708]]);
      // 句の中に打って戻せば、元の範囲
      insert(editor, "dd eeee", "dd", 1);
      expect(numbers(editor, 30, "Rect")).toEqual([189, 696.5, 245, 709]);
      expect(drawn()).toEqual([[190, 697.5, 244, 708]]);
    });
  });
});
