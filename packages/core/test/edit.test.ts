// その場での書き換え（Phase 2）：行の文字を書き換え、文字を描く命令だけを書き直す。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DocumentEditor, EditError, PdfDict, PdfDocument, PdfRef, PdfStream, TextExtractor, cffGlyphOutline, lineText, loadPredefined, outlineDistance, trueTypeGlyphOutline, type1GlyphOutline, type GlyphOutline } from "../src";
import { cffFont, rect, type CffStep } from "./helpers/cff";
import { type1Font } from "./helpers/type1";
import { PdfBuilder, enc } from "./helpers/build";
import { empty, font as trueTypeFont, simple, square } from "./helpers/truetype";
import { HELVETICA, build, contentOf, edit, lineOf, lines, open, placed, streamText } from "./helpers/edit";
import { steadyLead, usualLead, type LineElement } from "../src/edit/line";

describe("editing a line in place", () => {
  it("rewrites only the text-showing operator", () => {
    const e = open("0.5 g 10 10 50 50 re f\nBT /F1 12 Tf 100 700 Td (Hello World) Tj ET\n1 0 0 RG 0 0 m 9 9 l S");
    const r = edit(e, "Hello World", "World", "There");
    expect(r).toMatchObject({ changed: true, rejected: [] });
    expect(contentOf(e)).toBe("0.5 g 10 10 50 50 re f\nBT /F1 12 Tf 100 700 Td (Hello There) Tj ET\n1 0 0 RG 0 0 m 9 9 l S");
    expect(lines(e)).toEqual(["Hello There"]);
  });

  it("inserts, deletes and replaces, moving the rest of the line", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc def) Tj ET");
    const before = placed(e.page(0));
    edit(e, "abc def", "b", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (ac def) Tj ET");
    // b（5.56）の分だけ、後ろが左へ
    const after = placed(e.page(0));
    expect(after.map((c) => c[0]).join("")).toBe("ac def");
    expect(after[0]).toEqual(before[0]);
    expect(after[1]![1]).toBeCloseTo(before[2]![1] - 5.56, 6);
    edit(e, "ac def", "c", "cxyz");
    expect(lines(e)).toEqual(["acxyz def"]);
    edit(e, "acxyz def", "xyz", "b");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (acb def) Tj ET");
  });

  it("puts the caret after the inserted text", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET");
    const r = e.page(0).replace(0, { from: 1, to: 1, text: "xx" });
    // a（5.56）+ x（5）× 2
    expect(r.caret[0]).toBeCloseTo(100 + 5.56 + 10, 6);
    expect(r.caret[1]).toBeCloseTo(700, 6);
    const page = e.page(0);
    expect(page.locate(r.caret)).toEqual({ line: 0, index: 3 });
  });

  it("keeps the kerning between glyphs that stay neighbours and drops it where the neighbours change", () => {
    const e = open("BT /F1 10 Tf 100 700 Td [(A) 80 (V) 70 (A) 60 (Tabcdef)] TJ ET");
    e.page(0).replace(0, { from: 2, to: 2, text: "x" });
    // A–V と A–T の字詰めは残り、V–x・x–A にはない
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(A)80(VxA)60(Tabcdef)] TJ ET");
    edit(e, "AVxATabcdef", "x", "");
    // 打った字を消すと、文が打つ前と同じに戻るので、打つ前の文書に戻る（V と A の字詰めも元のまま：DocumentEditor.settle）
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(A) 80 (V) 70 (A) 60 (Tabcdef)] TJ ET");
  });

  it("gives new neighbours the usual gap of a line that is letter-spaced by TJ numbers", () => {
    const e = open("BT /F1 10 Tf 100 700 Td [(a) -100 (b) -100 (c) -100 (d)] TJ ET");
    e.page(0).replace(0, { from: 2, to: 2, text: "x" });
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(a)-100(b)-100(x)-100(c)-100(d)] TJ ET");
    edit(e, "abxcd", "bx", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(a)-100(c)-100(d)] TJ ET");
  });

  it("keeps the characters that the replacement has in common with what it replaces", () => {
    const e = open("BT /F1 10 Tf 100 700 Td [(A) 80 (V) 70 (A) 60 (Tabcdef)] TJ ET");
    // 「VA」を「VxA」に：V と A は同じ字なので残り、x だけが入る
    const r = edit(e, "AVATabcdef", "VA", "VxA");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(A)80(VxA)60(Tabcdef)] TJ ET");
    // キャレットは入れた文字列の終わり（A の後ろ）
    expect(e.page(0).locate(r.caret)).toEqual({ line: 0, index: 4 });
  });

  it("leaves the other line in the same operator exactly where it was", () => {
    // 1つの TJ に、離れた2つの欄
    const e = open("BT /F1 10 Tf 100 700 Td [(Name) -9000 (Value)] TJ ET");
    expect(lines(e)).toEqual(["Name", "Value"]);
    const before = e.page(0).text.chars.filter((c) => "Value".includes(c.text)).map((c) => c.matrix);
    edit(e, "Name", "e", "es");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(Names)-8500(Value)] TJ ET");
    const after = e.page(0).text.chars.filter((c) => "Value".includes(c.text)).map((c) => c.matrix);
    expect(after).toEqual(before);
    // 後ろの欄を直しても、前の欄は変わらない
    edit(e, "Value", "V", "");
    // 行の始まりを保つ：残りは V のあった位置から
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(Names)-8500(alue)] TJ ET");
    // 行の終わりを保つなら、前の字が右へ寄る（l 2.22 の分、前の欄との間が広がる）
    edit(e, "alue", "l", "", 0, "end");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(Names)-8722(aue)] TJ ET");
  });

  it("lets the text flow on through the following operators of the same line", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (Hello ) Tj /F2 10 Tf (World) Tj ET");
    edit(e, "Hello World", "Hello", "Hi");
    // 続きの命令はペンの続きから描くので、書き換えなくても左へ寄る
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (Hi ) Tj /F2 10 Tf (World) Tj ET");
    expect(placed(e.page(0))[3]).toEqual(["W", 100 + 7.22 + 2.22 + 2.78, 700]);
  });

  it("moves the words of the line that are positioned by their own operators", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (Hello) Tj 27 0 Td (World) Tj ET");
    expect(lines(e)).toEqual(["Hello World"]);
    edit(e, "Hello World", "llo", "");
    // World は自分の Td で置かれている：ペンを送って、同じだけ左へ（l 2.22 × 2 + o 5.56 = 10）
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (He) Tj 27 0 Td [1000(World)] TJ ET");
    expect(placed(e.page(0))[2]).toEqual(["W", 117, 700]);
  });

  it("inserts with the font, size and position of the glyph before the caret", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (ab) Tj /F2 20 Tf 3 Ts (cd) Tj ET");
    e.page(0).replace(0, { from: 3, to: 3, text: "x" });
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (ab) Tj /F2 20 Tf 3 Ts (cxd) Tj ET");
    // 書体の変わり目では、前の字の書体
    e.page(0).replace(0, { from: 2, to: 2, text: "w" });
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (abw) Tj /F2 20 Tf 3 Ts (cxd) Tj ET");
    // 行の頭に入れる字は、後ろの字の書体
    e.page(0).replace(0, { from: 0, to: 0, text: "z" });
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (zabw) Tj /F2 20 Tf 3 Ts (cxd) Tj ET");
    // 選んだ範囲を置き換える字は、消す最初の字の書体
    edit(e, "zabwcxd", "cx", "y");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (zabw) Tj /F2 20 Tf 3 Ts (yd) Tj ET");
    edit(e, "zabwyd", "wy", "q");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (zabq) Tj /F2 20 Tf 3 Ts (d) Tj ET");
  });

  it("accounts for character spacing, word spacing and horizontal scaling", () => {
    const e = open("BT /F1 10 Tf 2 Tc 5 Tw 50 Tz 100 700 Td (a b) Tj 16 0 Td (c) Tj ET");
    expect(lines(e)).toEqual(["a bc"]);
    const before = placed(e.page(0));
    edit(e, "a bc", "a ", "");
    // a：(5.56 + 2) × 0.5 = 3.78、空白：(2.78 + 2 + 5) × 0.5 = 4.89。TJ の数は Tz の前の大きさで：8.67 / (10 × 0.5) × 1000
    expect(contentOf(e)).toBe("BT /F1 10 Tf 2 Tc 5 Tw 50 Tz 100 700 Td (b) Tj 16 0 Td [1734(c)] TJ ET");
    const after = placed(e.page(0));
    expect(after[1]![1]).toBeCloseTo(before[3]![1] - 8.67, 6);
  });

  it("rewrites ' and \" keeping their line move and spacing", () => {
    const e = open("BT /F1 10 Tf 14 TL 100 700 Td (one) Tj (two) ' 1 2 (six) \" ET");
    edit(e, "two", "w", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 14 TL 100 700 Td (one) Tj (to) ' 1 2 (six) \" ET".replace("(to) '", "T* (to) Tj"));
    edit(e, "six", "i", "");
    expect(contentOf(e)).toContain("1 Tw 2 Tc T* (sx) Tj");
    expect(lines(e)).toEqual(["one", "to", "sx"]);
  });

  it("removes an operator that shows nothing any more", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (ab) Tj 0 -20 Td (cd)Tj ET");
    edit(e, "cd", "cd", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (ab) Tj 0 -20 Td ET");
    expect(lines(e)).toEqual(["ab"]);
  });

  it("keeps hexadecimal strings hexadecimal and escapes literal strings", () => {
    const e = open("BT /F1 10 Tf 100 700 Td <4142> Tj 0 -20 Td (x) Tj ET");
    edit(e, "AB", "B", "BC");
    edit(e, "x", "x", "(\\)");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td <414243> Tj 0 -20 Td (\\(\\\\\\)) Tj ET");
    expect(lines(e)).toEqual(["ABC", "(\\)"]);
  });

  it("follows rotated and scaled text", () => {
    // 90° 回した行（上へ進む）を、2倍の CTM の中で
    const e = open("q 2 0 0 2 0 0 cm BT /F1 10 Tf 0 1 -1 0 100 50 Tm (abc) Tj ET Q");
    const before = placed(e.page(0));
    edit(e, "abc", "a", "");
    expect(contentOf(e)).toBe("q 2 0 0 2 0 0 cm BT /F1 10 Tf 0 1 -1 0 100 50 Tm (bc) Tj ET Q");
    expect(placed(e.page(0))[0]).toEqual(["b", before[0]![1], before[0]![2]]);
  });

  it("refuses characters the font has no glyph for, and changes nothing", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET");
    const r = e.page(0).replace(0, { from: 3, to: 3, text: "日本日" });
    expect(r).toMatchObject({ changed: false, rejected: ["日", "本"] });
    // 書ける字が混ざっていても、一部だけは入れない。選んだ範囲も消さない
    const mixed = e.page(0).replace(0, { from: 1, to: 3, text: "d日e" });
    expect(mixed).toMatchObject({ changed: false, rejected: ["日"] });
    expect(e.canUndo).toBe(false);
    expect(e.doc.hasChanges).toBe(false);
    expect(lines(e)).toEqual(["abc"]);
  });

  it("does not touch the document when the text stays the same", () => {
    const e = open("BT /F1 10 Tf 100 700 Td [(ab) -20 (c)] TJ ET");
    const r = edit(e, "abc", "b", "b");
    expect(r.changed).toBe(false);
    expect(e.page(0).replace(0, { from: 0, to: 3, text: "abc" }).changed).toBe(false);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "" }).changed).toBe(false);
    expect(e.doc.hasChanges).toBe(false);
    expect(e.canUndo).toBe(false);
  });

  it("holds the end or the centre of the line when asked", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET");
    const before = placed(e.page(0));
    edit(e, "abc", "b", "", 0, "end");
    // b（5.56）を消して、終わりが動かない：a が右へ
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [-556(ac)] TJ ET");
    expect(placed(e.page(0))[1]).toEqual(["c", before[2]![1], 700]);
    edit(e, "ac", "c", "", 0, "center");
    // c（5）を消して、中央が動かない：a が 2.5 右へ
    expect(placed(e.page(0))[0]![1]).toBeCloseTo(before[0]![1] + 5.56 + 2.5, 6);
  });
});

describe("spaces at the edges of a line", () => {
  it("keeps the space that the deletion of the first word leaves, as a character of the line", () => {
    const e = open("BT /F1 14 Tf 20 150 Td (Hello World) Tj ET");
    edit(e, "Hello World", "Hello", "");
    // 行は空白から始まる（空白は行の前に取り残されない）。打った字は行の始まりに入り、空白は消せる
    expect(lines(e)).toEqual([" World"]);
    expect(e.page(0).lines[0]!.stops[0]).toBeCloseTo(20, 6);
    e.page(0).replace(0, { from: 0, to: 0, text: "o H" });
    expect(contentOf(e)).toBe("BT /F1 14 Tf 20 150 Td (o H World) Tj ET");
    edit(e, "o H World", "o H ", "");
    expect(contentOf(e)).toBe("BT /F1 14 Tf 20 150 Td (World) Tj ET");
    expect(placed(e.page(0))[0]).toEqual(["W", 20, 150]);
  });

  it("takes only the spaces that lead straight into the line", () => {
    // 離れたところの空白・別の行の空白は、行の字にしない
    const e = open("BT /F1 10 Tf 100 700 Td (  ) Tj 200 0 Td (far) Tj -200 -20 Td ( ) Tj 0 -20 Td (  near) Tj ET");
    expect(lines(e)).toEqual(["far", "  near"]);
    expect(e.page(0).lines.map((l) => l.elements.length)).toEqual([3, 6]);
  });
});

describe("spaces without a space glyph", () => {
  it("treats a gap between words as an element that can be deleted", () => {
    const e = open("BT /F1 10 Tf 100 700 Td [(Hello) -400 (World)] TJ ET");
    expect(lines(e)).toEqual(["Hello World"]);
    const page = e.page(0);
    expect(page.lines[0]!.elements.map((x) => x.kind)).toEqual(["cell", "cell", "cell", "cell", "cell", "gap", "cell", "cell", "cell", "cell", "cell"]);
    edit(e, "Hello World", " ", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (HelloWorld) Tj ET");
  });

  it("keeps the gap when text is typed on either side of it", () => {
    const e = open("BT /F1 10 Tf 100 700 Td [(Hello) -400 (World)] TJ ET");
    edit(e, "Hello World", "o", "os");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(Hellos)-400(World)] TJ ET");
    edit(e, "Hellos World", "W", "xW");
    // 隙間の後ろに入れた字は、前の語の書体で、隙間の後ろに置かれる
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td [(Hellos)-400(xWorld)] TJ ET");
  });
});

describe("spaces typed in a font that has no space glyph", () => {
  // 字は A〜z だけ（どれも幅 500）。空白の字はない（TeX の組版など、語の間を位置で空ける文書の書体）
  const NO_SPACE = `<< /Type /Font /Subtype /Type1 /BaseFont /Words /FirstChar 65 /LastChar 122 /Widths [${Array(58).fill(500).join(" ")}] >>`;
  const start = (content: string) => open(content, { 12: NO_SPACE }, "<< /Font << /F3 12 0 R >> >>");
  /** 行 0 の境目 at に、1字ずつ打つ（打つたびに、編集器の返したキャレットから続ける） */
  const type = (e: DocumentEditor, at: number, text: string, anchor?: "start" | "center" | "end") => {
    let index = at;
    for (const ch of text) index = e.page(0).replace(0, { from: index, to: index, text: ch }, anchor ? { anchor } : {}).index;
    return index;
  };

  it("holds a space typed at the end of a line, and writes it as the gap before the next letter", () => {
    const e = start("BT /F3 10 Tf 100 700 Td [(Some)-300(words)] TJ ET");
    expect(lines(e)).toEqual(["Some words"]);
    const revision = e.revision;
    const r = e.page(0).replace(0, { from: 10, to: 10, text: " " });
    // 文書は変わらない（隙間は、あとに字がなければ書けない）。行の終わりに隙間が1つ増え、キャレットはその先
    expect(r).toMatchObject({ changed: false, rejected: [], index: 11 });
    expect(e.revision).toBe(revision);
    expect(e.canUndo).toBe(false);
    expect(contentOf(e)).toBe("BT /F3 10 Tf 100 700 Td [(Some)-300(words)] TJ ET");
    expect(lines(e)).toEqual(["Some words "]);
    // 隙間の幅は、行の語の間隔（3）。行の終わり 100 + 20 + 3 + 25 = 148 の先
    expect(e.page(0).lines[0]!.stops.slice(-2)).toEqual([148, 151]);
    expect(r.caret[0]).toBeCloseTo(151, 9);
    expect(e.page(0).locate(r.caret)).toEqual({ line: 0, index: 11 });
    e.page(0).replace(0, { from: 11, to: 11, text: "x" });
    expect(contentOf(e)).toBe("BT /F3 10 Tf 100 700 Td [(Some)-300(words)-300(x)] TJ ET");
    expect(lines(e)).toEqual(["Some words x"]);
  });

  it("types words one key at a time", () => {
    const e = start("BT /F3 10 Tf 100 700 Td (Some) Tj ET");
    type(e, 4, " more words");
    // 語の間隔のない行では、字の大きさから（0.28 em）
    expect(contentOf(e)).toBe("BT /F3 10 Tf 100 700 Td [(Some)-280(more)-280(words)] TJ ET");
    expect(lines(e)).toEqual(["Some more words"]);
  });

  it("deletes a held space again, and forgets it when the document changes elsewhere", () => {
    const e = start("BT /F3 10 Tf 100 700 Td (Some) Tj 0 -20 Td (Other) Tj ET");
    expect(type(e, 4, "  ")).toBe(6);
    expect(lines(e)).toEqual(["Some  ", "Other"]);
    const r = e.page(0).replace(0, { from: 5, to: 6, text: "" });
    expect(r).toMatchObject({ changed: false, index: 5 });
    expect(lines(e)).toEqual(["Some ", "Other"]);
    expect(e.canUndo).toBe(false);
    // ほかの行を書き換えたら、書けなかった空白は忘れる（文書にはもともとない）
    edit(e, "Other", "O", "Ano");
    expect(lines(e)).toEqual(["Some", "Another"]);
    expect(contentOf(e)).toBe("BT /F3 10 Tf 100 700 Td (Some) Tj 0 -20 Td (Another) Tj ET");
  });

  it("keeps the gap that is left at the end when the last word is deleted", () => {
    const e = start("BT /F3 10 Tf 100 700 Td [(Some)-300(words)] TJ ET");
    const r = edit(e, "Some words", "words", "");
    expect(r).toMatchObject({ changed: true, index: 5 });
    expect(contentOf(e)).toBe("BT /F3 10 Tf 100 700 Td (Some) Tj ET");
    expect(lines(e)).toEqual(["Some "]);
    type(e, 5, "text");
    expect(contentOf(e)).toBe("BT /F3 10 Tf 100 700 Td [(Some)-300(text)] TJ ET");
  });

  it("does not move a centred or right-aligned line for a space that has nothing after it", () => {
    for (const anchor of ["center", "end"] as const) {
      const e = start("BT /F3 10 Tf 100 700 Td (Some) Tj ET");
      const r = e.page(0).replace(0, { from: 4, to: 4, text: " " }, { anchor });
      expect(r).toMatchObject({ changed: false, index: 5 });
      expect(placed(e.page(0))[0]).toEqual(["S", 100, 700]);
      e.page(0).replace(0, { from: 5, to: 5, text: "x" }, { anchor });
      // 行は 2.8 + 5 だけ長くなる：右寄せなら全部、中央寄せなら半分、左へ
      const moved = anchor === "end" ? 7.8 : 3.9;
      const at = (x: number) => Math.round((x - moved) * 1000) / 1000;
      expect(placed(e.page(0)).map((c) => [c[0], c[1]])).toEqual([["S", at(100)], ["o", at(105)], ["m", at(110)], ["e", at(115)], ["x", at(122.8)]]);
    }
  });
});

describe("overprinted (bold) text", () => {
  it("edits every copy of a glyph that is drawn twice", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (Bold) Tj 0.3 0 Td (Bold) Tj ET");
    expect(lines(e)).toEqual(["Bold"]);
    edit(e, "Bold", "l", "lx");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (Bolxd) Tj 0.3 0 Td (Bolxd) Tj ET");
    edit(e, "Bolxd", "ol", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (Bxd) Tj 0.3 0 Td (Bxd) Tj ET");
    expect(lines(e)).toEqual(["Bxd"]);
  });
});

describe("where the edit is written", () => {
  it("gives the page a content stream of its own, leaving a page that shared it untouched", () => {
    const b = build("BT /F1 10 Tf 100 700 Td (shared) Tj ET", {
      2: "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
      5: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> >>",
    });
    const e = new DocumentEditor(PdfDocument.load(b));
    edit(e, "shared", "shared", "mine", 1);
    expect(lines(e, 0)).toEqual(["shared"]);
    expect(lines(e, 1)).toEqual(["mine"]);
    expect(streamText(e, 4)).toBe("BT /F1 10 Tf 100 700 Td (shared) Tj ET");
    // 保存して読み直しても同じ
    const again = PdfDocument.load(e.doc.rewrite());
    const x = new TextExtractor(again);
    expect(again.getPages().map((p) => x.page(p.dict).chars.map((c) => c.text).join(""))).toEqual(["shared", "mine"]);
  });

  it("joins a page's several content streams into the new one", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (one) Tj", {
      3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents [4 0 R 5 0 R] /Resources << /Font << /F1 10 0 R >> >> >>",
      5: ["", "0 -20 Td (two) Tj ET"],
    });
    edit(e, "two", "w", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (one) Tj\n0 -20 Td (to) Tj ET");
    expect(lines(e)).toEqual(["one", "to"]);
  });

  it("edits a form XObject only where it was touched: the other places that draw it stay", () => {
    const b = build(
      "/X Do 1 0 0 1 0 -100 cm /X Do",
      {
        2: "<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>",
        5: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F1 10 0 R >> >>", "BT /F1 10 Tf 100 700 Td (stamp) Tj ET"],
        6: "<< /XObject << /X 5 0 R >> >>",
        7: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 8 0 R /Resources 6 0 R >>",
        8: ["", "/X Do"],
      },
      "6 0 R",
    );
    const e = new DocumentEditor(PdfDocument.load(b));
    expect(lines(e)).toEqual(["stamp", "stamp"]);
    edit(e, "stamp", "st", "cl");
    // 同じページのもう1つの描画も、同じ資源を使うほかのページも、元のフォームも変わらない
    expect(lines(e)).toEqual(["clamp", "stamp"]);
    expect(lines(e, 1)).toEqual(["stamp"]);
    expect(streamText(e, 5)).toBe("BT /F1 10 Tf 100 700 Td (stamp) Tj ET");
    // 同じ名前を2度描いているので、触った Do だけが新しい名前で複製を描く
    expect(contentOf(e)).toBe("/X-1 Do 1 0 0 1 0 -100 cm /X Do");
    // 続けて編集しても、保存して読み直しても同じ
    edit(e, "clamp", "p", "");
    edit(e, "stamp", "s", "");
    expect(lines(e)).toEqual(["clam", "tamp"]);
    expect(lines(e, 1)).toEqual(["stamp"]);
    const again = new DocumentEditor(PdfDocument.load(e.doc.rewrite()));
    expect([lines(again, 0), lines(again, 1)]).toEqual([["clam", "tamp"], ["stamp"]]);
    // 取り消すと、元のとおり
    e.undo();
    e.undo();
    e.undo();
    expect(contentOf(e)).toBe("/X Do 1 0 0 1 0 -100 cm /X Do");
    expect(lines(e)).toEqual(["stamp", "stamp"]);
  });

  it("keeps the name of a form that the page draws once", () => {
    const e = open(
      "q /X Do Q",
      { 5: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F1 10 0 R >> >>", "BT /F1 10 Tf 100 700 Td (stamp) Tj ET"] },
      "<< /XObject << /X 5 0 R >> >>",
    );
    edit(e, "stamp", "st", "cl");
    expect(contentOf(e)).toBe("q /X Do Q");
    expect(lines(e)).toEqual(["clamp"]);
    expect(streamText(e, 5)).toBe("BT /F1 10 Tf 100 700 Td (stamp) Tj ET");
  });

  it("copies the path to a nested form, and gives a form without resources those it was using", () => {
    // ページ → /A（資源なし：ページの資源を使う）→ /B（字）。/A は2度、/B は /A の中で1度
    const e = open(
      "/A Do 1 0 0 1 0 -100 cm /A Do",
      {
        5: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800]", "0.5 g /B Do"],
        6: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800]", "BT /F1 10 Tf 100 700 Td (deep) Tj ET"],
      },
      "<< /Font << /F1 10 0 R >> /XObject << /A 5 0 R /B 6 0 R >> >>",
    );
    expect(lines(e)).toEqual(["deep", "deep"]);
    const page = e.page(0);
    // 2つ目の描画（下の行）を編集する
    const lower = page.text.chars[page.lines[0]!.line.chars[0]!]!.matrix[5] < 650 ? 0 : 1;
    page.replace(lower, { from: 0, to: 1, text: "k" });
    expect(lines(e).sort()).toEqual(["deep", "keep"]);
    expect(contentOf(e)).toBe("/A Do 1 0 0 1 0 -100 cm /A-1 Do");
    expect(streamText(e, 5)).toBe("0.5 g /B Do");
    expect(streamText(e, 6)).toBe("BT /F1 10 Tf 100 700 Td (deep) Tj ET");
    const again = new DocumentEditor(PdfDocument.load(e.doc.rewrite()));
    expect(lines(again).sort()).toEqual(["deep", "keep"]);
    expect(placed(again.page(0)).filter((c) => c[0] === "k")).toEqual([["k", 100, 600]]);
  });

  it("edits a form that is drawn with different inherited text state, in that place only", () => {
    // フォームは書体を決めずに字を描く：呼ぶ側の字間が違うと、同じ命令が別の位置になる
    const e = open(
      "BT /F1 10 Tf ET /X Do BT 3 Tc ET 1 0 0 1 0 -100 cm /X Do",
      { 5: ["/Type /XObject /Subtype /Form /BBox [0 0 600 800]", "BT 100 700 Td (stamp) Tj 40 0 Td (x) Tj ET"] },
      "<< /Font << /F1 10 0 R >> /XObject << /X 5 0 R >> >>",
    );
    const before = placed(e.page(0));
    const page = e.page(0);
    const upper = page.text.chars[page.lines[0]!.line.chars[0]!]!.matrix[5] > 650 ? 0 : 1;
    page.replace(upper, { from: 0, to: 1, text: "" });
    const after = placed(e.page(0));
    // 最初の描画は s が消え、2つ目の描画は1字も動かない
    expect(after.map((c) => c[0]).join("")).toBe("tampxstampx");
    expect(after.slice(5)).toEqual(before.slice(6));
  });

  it("does not offer annotation appearances, invisible text or stacked glyphs for editing", () => {
    const e = open("BT /F1 10 Tf 3 Tr 100 700 Td (hidden) Tj 0 Tr 1 0 0 1 300 700 Tm (A) Tj 1 0 0 1 300 690 Tm (B) Tj 1 0 0 1 300 680 Tm (C) Tj ET", {
      3: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> /Annots [5 0 R] >>",
      5: "<< /Type /Annot /Subtype /Stamp /Rect [10 10 110 30] /AP << /N 6 0 R >> >>",
      6: ["/Type /XObject /Subtype /Form /BBox [0 0 100 20] /Resources << /Font << /F1 10 0 R >> >>", "BT /F1 10 Tf 2 5 Td (note) Tj ET"],
    });
    const page = e.page(0);
    const lock = Object.fromEntries(page.lines.map((l) => [lineText(l), l.locked]));
    expect(lock).toEqual({ hidden: "invisible", ABC: "direction", note: "annotation" });
    expect(() => page.replace(lineOf(page, "note"), { from: 0, to: 1, text: "" })).toThrow(EditError);
  });
});

describe("text that is drawn but cannot be seen", () => {
  const locks = (e: DocumentEditor) => Object.fromEntries(e.page(0).lines.map((l) => [lineText(l), l.locked]));

  it("locks text painted with an opacity of zero (a recognised-text layer over a scan)", () => {
    // 塗りの不透明度 0（ca）。線だけの字（Tr 1）は線の不透明度（CA）で決まる。q/Q で戻る
    const e = open(
      "BT /F1 10 Tf 100 700 Td (seen) Tj ET q /Clear gs BT /F1 10 Tf 100 600 Td (unseen) Tj ET BT /F1 10 Tf 1 Tr 100 500 Td (outline) Tj ET Q " +
        "q /NoLine gs BT /F1 10 Tf 1 Tr 100 400 Td (no outline) Tj ET BT /F1 10 Tf 2 Tr 100 300 Td (filled) Tj ET Q BT /F1 10 Tf 100 200 Td (after) Tj ET",
      {},
      "<< /Font << /F1 10 0 R >> /ExtGState << /Clear << /ca 0 >> /NoLine << /CA 0 >> >> >>",
    );
    expect(locks(e)).toEqual({ seen: null, unseen: "invisible", outline: null, "no outline": "invisible", filled: null, after: null });
    expect(() => edit(e, "unseen", "un", "")).toThrow(EditError);
  });

  it("locks text inside a transparency group that is painted with an opacity of zero", () => {
    const form = (group: string) =>
      [`/Type /XObject /Subtype /Form /BBox [0 0 600 800] ${group} /Resources << /Font << /F1 10 0 R >> /ExtGState << /Solid << /ca 1 >> >> >>`, "/Solid gs BT /F1 10 Tf 100 700 Td (group) Tj ET"] as [string, string];
    const resources = "<< /Font << /F1 10 0 R >> /XObject << /X 5 0 R >> /ExtGState << /Clear << /ca 0 >> /Half << /ca 0.5 >> >> >>";
    // グループの中で不透明度を 1 に戻しても、グループの全体が不透明度 0 で描かれる
    expect(locks(open("/Clear gs /X Do", { 5: form("/Group << /S /Transparency >>") }, resources))).toEqual({ group: "invisible" });
    expect(locks(open("/Half gs /X Do", { 5: form("/Group << /S /Transparency >>") }, resources))).toEqual({ group: null });
    // グループでないフォームは、呼んだ側の状態を受け継ぐだけ（中で 1 に戻せば見える）
    expect(locks(open("/Clear gs /X Do", { 5: form("") }, resources))).toEqual({ group: null });
  });

  it("locks text in optional content (a layer) that the default configuration does not show", () => {
    const content =
      "/OC /Shown BDC BT /F1 10 Tf 100 700 Td (shown) Tj ET EMC /OC /Hidden BDC BT /F1 10 Tf 100 600 Td (hidden) Tj ET " +
      "/Span BMC BT /F1 10 Tf 100 500 Td (nested) Tj ET EMC EMC BT /F1 10 Tf 100 400 Td (plain) Tj ET /X Do /Y Do " +
      "/OC /Either BDC BT /F1 10 Tf 100 100 Td (either) Tj ET EMC /OC /Both BDC BT /F1 10 Tf 100 50 Td (both) Tj ET EMC";
    const form = (text: string, y: number, oc: string) =>
      [`/Type /XObject /Subtype /Form /BBox [0 0 600 800] ${oc} /Resources << /Font << /F1 10 0 R >> >>`, `BT /F1 10 Tf 100 ${y} Td (${text}) Tj ET`] as [string, string];
    const e = open(
      content,
      {
        1: "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [20 0 R 21 0 R] /D << /OFF [21 0 R] >> >> >>",
        5: form("form shown", 300, "/OC 20 0 R"),
        6: form("form hidden", 200, "/OC 21 0 R"),
        20: "<< /Type /OCG /Name (Shown) >>",
        21: "<< /Type /OCG /Name (Hidden) >>",
        // 所属の辞書：どれかが表示（既定）なら見える。すべて表示でなければ見えない
        22: "<< /Type /OCMD /OCGs [20 0 R 21 0 R] >>",
        23: "<< /Type /OCMD /OCGs [20 0 R 21 0 R] /P /AllOn >>",
      },
      "<< /Font << /F1 10 0 R >> /XObject << /X 5 0 R /Y 6 0 R >> /Properties << /Shown 20 0 R /Hidden 21 0 R /Either 22 0 R /Both 23 0 R >> >>",
    );
    expect(locks(e)).toEqual({
      shown: null,
      hidden: "invisible",
      nested: "invisible",
      plain: null,
      "form shown": null,
      "form hidden": "invisible",
      either: null,
      both: "invisible",
    });
    edit(e, "shown", "s", "");
    expect(locks(e)).toMatchObject({ hown: null, hidden: "invisible" });
  });
});

describe("what cannot be edited safely", () => {
  it("locks a line whose glyph widths the document does not give", () => {
    // 標準14書体でなく、/Widths もない：表示するソフトは代わりの書体の幅で送るので、字の位置が分からない
    const e = open("BT /F9 10 Tf 100 700 Td (unknown) Tj ET", { 5: "<< /Type /Font /Subtype /TrueType /BaseFont /Tahoma >>" }, "<< /Font << /F9 5 0 R >> >>");
    expect(e.page(0).lines.map((l) => l.locked)).toEqual(["metrics"]);
  });

  it("refuses to move text of zero size that follows in the same operator sequence", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj /F1 0 Tf (hidden) Tj ET");
    expect(() => edit(e, "abc", "b", "")).toThrow(EditError);
    expect(e.doc.hasChanges).toBe(false);
    expect(lines(e)).toEqual(["abc"]);
  });

  it("locks the text of content whose data is damaged: how it reads is only a guess", () => {
    // 16進のデータに、あってはならない字がある（§7.4.2）：飛ばして読む実装も、0 として読む実装もある。こちらの読み方で
    // 書き直すと、ほかの閲覧ソフトでの見え方が変わりうる。
    const hex = (text: string) => Buffer.from(text, "latin1").toString("hex");
    const page = hex("BT /F1 10 Tf 100 700 Td (page) Tj ET /X Do");
    const form = "BT /F1 10 Tf 100 600 Td (form) Tj ET";
    const dict = "/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F1 10 0 R >> >>";
    const build2 = (pageData: string, formData: string) => {
      const b = new PdfBuilder();
      b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
      b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
      b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> /XObject << /X 5 0 R >> >> >>");
      b.stream(4, "/Filter /ASCIIHexDecode", enc(pageData));
      b.stream(5, `${dict} /Filter /ASCIIHexDecode`, enc(formData));
      b.obj(10, HELVETICA);
      b.xrefTable("<< /Size 11 /Root 1 0 R >>");
      return new DocumentEditor(PdfDocument.load(b.bytes()));
    };
    const locks = (e: DocumentEditor) => Object.fromEntries(e.page(0).lines.map((l) => [lineText(l), l.locked]));
    expect(locks(build2(`${page}>`, `${hex(form)}>`))).toEqual({ page: null, form: null });
    // 終わりの印がないだけなら、どの実装も同じに読む
    expect(locks(build2(page, hex(form)))).toEqual({ page: null, form: null });
    // フォームのデータが壊れている：フォームの字だけ
    const inForm = build2(`${page}>`, `${hex(form).slice(0, 20)}!${hex(form).slice(20)}>`);
    expect(locks(inForm)).toEqual({ page: null, form: "damaged" });
    expect(() => edit(inForm, "form", "f", "")).toThrow(EditError);
    edit(inForm, "page", "p", "");
    expect(lines(inForm)).toEqual(["age", "form"]);
    // ページのデータが壊れている：そこから描かれるフォームの字も（フォームを複製すると、ページの資源を書き直す）
    expect(locks(build2(`${page.slice(0, 20)}!${page.slice(20)}>`, `${hex(form)}>`))).toEqual({ page: "damaged", form: "damaged" });
  });

  it("locks the text of forms that draw themselves", () => {
    // A が B を、B が A を描く（どこで止めるかは実装ごとに違う）。輪の外のフォーム C と、ページの字は編集できる
    const form = (text: string, y: number, draws: string, resources: string) =>
      [`/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F1 10 0 R >> /XObject << ${resources} >> >>`, `BT /F1 10 Tf 100 ${y} Td (${text}) Tj ET ${draws}`] as [string, string];
    const e = open(
      "BT /F1 10 Tf 100 700 Td (page) Tj ET /C Do",
      {
        5: form("outer", 600, "/A Do", "/A 6 0 R"),
        6: form("first", 500, "/B Do", "/B 7 0 R"),
        7: form("second", 400, "/A Do", "/A 6 0 R"),
      },
      "<< /Font << /F1 10 0 R >> /XObject << /C 5 0 R >> >>",
    );
    expect(Object.fromEntries(e.page(0).lines.map((l) => [lineText(l), l.locked]))).toEqual({ page: null, outer: null, first: "damaged", second: "damaged" });
    edit(e, "outer", "o", "");
    expect(lines(e)).toEqual(["page", "uter", "first", "second"]);
  });

  it("keeps text without a font as it is when it follows an edit", () => {
    // 書体を決めずに描いた字（読めない）が、編集した行の後ろにある：バイトも、数も、そのまま
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET BT 10 0 0 10 300 700 Tm [(x) -50 (y)] TJ ET");
    edit(e, "abc", "b", "");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (ac) Tj ET BT 10 0 0 10 300 700 Tm [(x) -50 (y)] TJ ET");
  });
});

describe("undo and redo", () => {
  it("restores the document exactly", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj 0 -20 Td (def) Tj ET");
    const random = () => ({ randomBytes: (n: number) => new Uint8Array(n) });
    const original = e.doc.rewrite(random());
    edit(e, "abc", "b", "x");
    const first = e.doc.rewrite(random());
    edit(e, "def", "e", "");
    expect(lines(e)).toEqual(["axc", "df"]);
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["axc", "def"]);
    expect(Buffer.from(e.doc.rewrite(random())).equals(Buffer.from(first))).toBe(true);
    expect(e.undo()).toBe(true);
    expect(e.undo()).toBe(false);
    expect(Buffer.from(e.doc.rewrite(random())).equals(Buffer.from(original))).toBe(true);
    expect(e.redo()).toBe(true);
    expect(e.redo()).toBe(true);
    expect(e.redo()).toBe(false);
    expect(lines(e)).toEqual(["axc", "df"]);
    // 新しい編集で、やり直しは消える
    e.undo();
    edit(e, "def", "d", "");
    expect(e.canRedo).toBe(false);
  });

  it("leaves nothing to save once every edit is undone, not even the objects the edits created", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj 0 -20 Td (def) Tj ET");
    const random = () => ({ randomBytes: (n: number) => new Uint8Array(n) });
    const original = e.doc.save(random());
    edit(e, "abc", "b", "x");
    edit(e, "def", "e", "");
    const edited = e.doc.save(random());
    expect(edited.length).toBeGreaterThan(original.length);
    expect(e.undo()).toBe(true);
    expect(e.undo()).toBe(true);
    // 増分保存は元のバイト列そのもの（何も変えない更新を足すと、xref を作り直して読む読み手で読み方が変わりうる）
    expect(Buffer.from(e.doc.save(random())).equals(Buffer.from(original))).toBe(true);
    // やり直すと、編集したものを同じに保存する
    expect(e.redo()).toBe(true);
    expect(e.redo()).toBe(true);
    expect(Buffer.from(e.doc.save(random())).equals(Buffer.from(edited))).toBe(true);
  });
});

describe("undo units", () => {
  it("joins consecutive edits so that they are undone and redone together", () => {
    const e = open("BT /F1 12 Tf 100 700 Td (ab) Tj ET");
    expect(e.joinLast()).toBe(false);
    const random = () => ({ randomBytes: (n: number) => new Uint8Array(n) });
    const before = e.doc.rewrite(random());
    for (const [i, c] of [..."xyz"].entries()) e.page(0).replace(0, { from: 2 + i, to: 2 + i, text: c });
    expect(e.joinLast()).toBe(true);
    // 残りは「x」と「yz」の2つ
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["abx"]);
    expect(e.redo()).toBe(true);
    expect(lines(e)).toEqual(["abxyz"]);
    expect(e.joinLast()).toBe(true);
    expect(e.joinLast()).toBe(false);
    expect(e.undo()).toBe(true);
    expect(e.undo()).toBe(false);
    expect(lines(e)).toEqual(["ab"]);
    expect(Buffer.from(e.doc.rewrite(random())).equals(Buffer.from(before))).toBe(true);
    expect(e.redo()).toBe(true);
    expect(lines(e)).toEqual(["abxyz"]);
  });
});

describe("what a font can write", () => {
  it("offers only the glyphs of a Type 3 font, and makes a gap for a space it lacks", () => {
    const e = open(
      "BT /F3 10 Tf 100 700 Td [(abab) -500 (baba)] TJ ET",
      {
        5: "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /a 6 0 R /b 6 0 R >> /Encoding << /Type /Encoding /Differences [97 /a /b /c] >> /FirstChar 97 /LastChar 99 /Widths [600 500 400] >>",
        6: ["", "600 0 d0 0 0 500 500 re f"],
      },
      "<< /Font << /F3 5 0 R >> >>",
    );
    expect(lines(e)).toEqual(["abab baba"]);
    // c は幅も名前もあるが、字形（CharProcs）がない
    expect(e.page(0).replace(0, { from: 5, to: 5, text: "c" })).toMatchObject({ changed: false, rejected: ["c"] });
    // 空白の字はないので、行の語の間隔と同じ隙間を空ける
    e.page(0).replace(0, { from: 5, to: 5, text: "a " });
    expect(contentOf(e)).toBe("BT /F3 10 Tf 100 700 Td [(abab)-500(a)-500(baba)] TJ ET");
    expect(lines(e)).toEqual(["abab a baba"]);
  });

  it("offers the characters of the character collection of a CJK font that is not embedded, and no others", async () => {
    await loadPredefined({ cmaps: ["UniJIS-UCS2-H"], collections: ["Adobe-Japan1"] });
    const e = open(
      "BT /F9 10 Tf 100 700 Td <65e5672c> Tj ET",
      {
        5: "<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding /UniJIS-UCS2-H /DescendantFonts [6 0 R] >>",
        6: "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 7 0 R >>",
        7: "<< /Type /FontDescriptor /FontName /KozMinPr6N-Regular /Flags 6 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
      },
      "<< /Font << /F9 5 0 R >> >>",
    );
    expect(lines(e)).toEqual(["日本"]);
    // ハングルは Adobe-Japan1 にない：CMap に対応がなく、CID 0（.notdef）になる
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "語한" })).toMatchObject({ changed: false, rejected: ["한"] });
    e.page(0).replace(0, { from: 2, to: 2, text: "語" });
    expect(contentOf(e)).toBe("BT /F9 10 Tf 100 700 Td <65e5672c8a9e> Tj ET");
    expect(lines(e)).toEqual(["日本語"]);
  });

  it("writes into a standard font any character of its encoding", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (a) Tj ET", { 10: `${HELVETICA.slice(0, -2)}/Encoding /WinAnsiEncoding >>` });
    edit(e, "a", "a", "é€—");
    expect(contentOf(e)).toBe("BT /F1 10 Tf 100 700 Td (\xe9\x80\x97) Tj ET");
  });
});

describe("documents whose author forbids changes", () => {
  // qpdf で暗号化したもの（test/fixtures/make.mjs）。利用者パスワードは空、所有者パスワードは "owner"
  const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));

  it.each(["aes-256-no-modify.pdf", "rc4-40-no-modify.pdf", "aes-128-annotate-only.pdf"])("locks every line of %s, unless opened by the owner", (name) => {
    const doc = PdfDocument.load(fixture(name));
    expect(doc.mayModify).toBe(false);
    const page = new DocumentEditor(doc).page(0);
    const contents = doc.getPages()[0]!.dict.get("Contents");
    expect(page.lines.map((l) => [l.line.text, l.locked])).toEqual([["Hello, encrypted world", "restricted"]]);
    expect(() => page.replace(0, { from: 0, to: 5, text: "Howdy" })).toThrow(EditError);
    expect(doc.getPages()[0]!.dict.get("Contents")).toBe(contents);
    expect(new DocumentEditor(doc).page(0).lines[0]!.line.text).toBe("Hello, encrypted world");

    // 所有者パスワードで開けば、すべて許される（§7.6.4.1）
    const owned = PdfDocument.load(fixture(name), { password: "owner" });
    expect(owned.mayModify).toBe(true);
    const editor = new DocumentEditor(owned);
    expect(editor.page(0).replace(0, { from: 0, to: 5, text: "Howdy" })).toMatchObject({ changed: true, rejected: [] });
    expect(editor.page(0).lines.map((l) => [l.line.text, l.locked])).toEqual([["Howdy, encrypted world", null]]);
  });

  it("lets anyone change a document that allows it", () => {
    for (const name of ["plain.pdf", "aes-256.pdf", "rc4-40.pdf"]) {
      const doc = PdfDocument.load(fixture(name));
      expect(doc.mayModify).toBe(true);
      expect(new DocumentEditor(doc).page(0).lines[0]!.locked).toBeNull();
    }
  });
});

describe("documents that embed a font whose license forbids editing", () => {
  // 小さな TrueType（OS/2 の fsType だけが要る）。中身は文字列（1字 = 1バイト）にしてストリームに置く
  const trueType = (fsType: number | null) => {
    const u16 = (v: number) => [(v >> 8) & 255, v & 255];
    const u32 = (v: number) => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
    const os2 = new Array<number>(78).fill(0);
    if (fsType !== null) os2.splice(8, 2, ...u16(fsType));
    const headTable = new Array<number>(54).fill(0);
    headTable.splice(18, 2, ...u16(1000));
    const tables: [string, number[]][] = [["head", headTable], ["maxp", [...u32(0x5000), ...u16(1)]], ["hhea", [...new Array<number>(34).fill(0), ...u16(1)]], ["hmtx", [...u16(500), 0, 0]]];
    if (fsType !== null) tables.push(["OS/2", os2]);
    let offset = 12 + tables.length * 16;
    const out = [...u32(0x00010000), ...u16(tables.length), 0, 0, 0, 0, 0, 0];
    const body: number[] = [];
    for (const [tag, t] of tables) {
      out.push(...[...tag].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, ...u32(offset), ...u32(t.length));
      body.push(...t);
      offset += t.length;
    }
    return String.fromCharCode(...out, ...body);
  };
  const font = (fsType: number | null) => ({
    12: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Licensed /FirstChar 32 /LastChar 32 /Widths [500] /FontDescriptor 13 0 R >>",
    13: "<< /Type /FontDescriptor /FontName /ABCDEF+Licensed /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
    14: ["", trueType(fsType)] as [string, string],
  });
  const text = "BT /F1 12 Tf 100 700 Td (Hello World) Tj ET";
  // 字を描ける、印のある TrueType（A・B）
  const drawing = (fsType: number) => {
    const os2 = new Array<number>(78).fill(0);
    os2.splice(8, 2, (fsType >> 8) & 255, fsType & 255);
    const program = trueTypeFont({ glyphs: [empty, simple([square(0, 0, 500, 700)]), simple([square(0, 0, 400, 700)])], advances: [500, 600, 600], cmap: [[3, 1, { 65: 1, 66: 2 }]], extra: { "OS/2": os2 } });
    return {
      16: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Licensed /FirstChar 65 /LastChar 66 /Widths [600 600] /Encoding /WinAnsiEncoding /FontDescriptor 17 0 R >>",
      17: "<< /Type /FontDescriptor /FontName /ABCDEF+Licensed /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 18 0 R >>",
      18: ["", String.fromCharCode(...program)] as [string, string],
    };
  };

  it("locks only the lines drawn with a font for preview and print only, or restricted (user's decision)", () => {
    for (const fsType of [0x0004, 0x0002, 0x0104]) {
      const two = `${text} BT /F9 12 Tf 100 600 Td (ABBA) Tj ET`;
      const e = open(two, { ...font(null), ...drawing(fsType) }, "<< /Font << /F1 10 0 R /F9 16 0 R >> >>");
      // 開いたときに知らせる書体
      expect(e.license).toMatchObject({ name: "Licensed", permission: { fsType } });
      const page = e.page(0);
      expect(page.lines.map((l) => [lineText(l), l.locked])).toEqual([["Hello World", null], ["ABBA", "license"]]);
      expect(() => page.replace(lineOf(page, "ABBA"), { from: 0, to: 1, text: "B" })).toThrow(EditError);
      // ほかの書体の行は直せる
      expect(page.replace(lineOf(page, "Hello World"), { from: 0, to: 5, text: "Howdy" })).toMatchObject({ changed: true });
    }
    // 文字に使っていなければ、どの行も直せる（開いたときには知らせる）
    const unused = open(text, font(4), "<< /Font << /F1 10 0 R /F9 12 0 R >> >>");
    expect(unused.license).toMatchObject({ name: "Licensed" });
    expect(unused.page(0).lines.map((l) => l.locked)).toEqual([null]);
  });

  it("does not add glyphs to a font whose license forbids editing", () => {
    const e = open("BT /F9 12 Tf 100 600 Td (ABBA) Tj ET", drawing(4), "<< /Font << /F9 16 0 R >> >>");
    const missing = new Map([[e.page(0).text.chars[0]!.font, ["C"]]]);
    expect(e.supplement(missing)).toBeNull();
    expect(e.supplementProblem).toMatch(/licence forbids/);
  });

  it("lets the document be edited when the font allows it, declares nothing, or is not part of the document", () => {
    for (const fsType of [0x0000, 0x0008, 0x000c, null]) {
      const e = open(text, font(fsType), "<< /Font << /F1 10 0 R /F9 12 0 R >> >>");
      expect(e.license).toBeNull();
      expect(e.page(0).lines.map((l) => l.locked)).toEqual([null]);
    }
    // どこからも辿れないフォント（保存すると消えるもの）は、文書に含まれない
    const orphan = open(text, font(4));
    expect(orphan.license).toBeNull();
    expect(orphan.page(0).replace(0, { from: 0, to: 5, text: "Howdy" })).toMatchObject({ changed: true });
  });
});

describe("typing a character the line's font lacks, taking its glyph from the same typeface elsewhere in the document", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const A = simple([square(10, 0, 600, 700)]);
  const B = simple([square(20, 0, 560, 700)]);
  const C = simple([square(40, -200, 560, 720)]);
  /** F1：部分集合 A・B。F2：同じ書体の別の部分集合 A・Ç（a は F2 の A の輪郭、revision は F2 の版） */
  const doc = (a = A, revision = 0x00010000) => ({
    10: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>",
    11: "<< /Type /Font /Subtype /TrueType /BaseFont /GHIJKL+Test /FirstChar 65 /LastChar 199 /Widths [667" + " 0".repeat(133) + " 611] /Encoding /WinAnsiEncoding /FontDescriptor 13 0 R >>",
    12: "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
    13: "<< /Type /FontDescriptor /FontName /GHIJKL+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 15 0 R >>",
    14: ["", str(trueTypeFont({ glyphs: [empty, A, B], advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] }))] as [string, string],
    15: ["", str(trueTypeFont({ revision, glyphs: [empty, a, C], advances: [500, 667, 611], cmap: [[3, 1, { 65: 1, 0xc7: 2 }]], post: [".notdef", "A", "Ccedilla"] }))] as [string, string],
  });
  const content = "BT /F1 12 Tf 100 700 Td (AB) Tj ET BT /F2 12 Tf 100 600 Td (A\\307) Tj ET";
  const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";

  it("adds the glyph to the font and writes the character, as one edit to undo", () => {
    const e = open(content, doc(), resources);
    const fontBefore = e.doc.getObject(10, 0);
    expect(lines(e)).toEqual(["AB", "AÇ"]);
    const r = e.page(0).replace(lineOf(e.page(0), "AB"), { from: 2, to: 2, text: "Ç" });
    expect(r).toMatchObject({ changed: true, rejected: [], supplied: ["Ç"] });
    expect(lines(e)).toEqual(["ABÇ", "AÇ"]);
    // F1 のコード 0xC7 に字形を足した（WinAnsi がその名前を置くコード）
    const page = e.page(0);
    const added = page.text.chars.find((c) => c.text === "Ç" && c.font.name === "ABCDEF+Test")!;
    expect([added.glyph.code, added.font.presence(added.glyph), Math.round(added.glyph.width)]).toEqual([0xc7, "present", 611]);
    // 取り消すと、フォントも内容も元に戻る。やり直すと、また両方
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["AB", "AÇ"]);
    expect(e.doc.getObject(10, 0)).toBe(fontBefore);
    expect(e.canUndo).toBe(false);
    expect(e.redo()).toBe(true);
    expect(lines(e)).toEqual(["ABÇ", "AÇ"]);
    // 足したフォントで続けて打てる（もう字形がある）
    const again = e.page(0).replace(lineOf(e.page(0), "ABÇ"), { from: 3, to: 3, text: "Ç" });
    expect(again).toMatchObject({ changed: true, rejected: [] });
    expect(again.supplied).toBeUndefined();
    expect(lines(e)).toEqual(["ABÇÇ", "AÇ"]);
  });

  it("does not discard redo or advance the revision when the supplemented glyph will be cut by the paper", () => {
    const place = content.replace("100 700", "595 700");
    const fixed = { randomBytes: (n: number) => new Uint8Array(n).fill(17) };
    for (const how of ["line", "paragraph"]) {
      const e = open(place, doc(), resources);
      const font = e.doc.getObject(10, 0);
      const before = e.doc.rewrite(fixed);
      const second = lineOf(e.page(0), "AÇ");
      expect(e.page(0).replace(second, {from: 1, to: 2, text: "A"}).changed).toBe(true);
      const savedRedo = e.doc.rewrite(fixed);
      expect(e.undo()).toBe(true);
      const revision = e.revision;
      const p = e.page(0);
      const line = lineOf(p, "AB");
      const r = how === "line" ? p.replace(line, {from: 2, to: 2, text: "Ç"}) :
        p.edit({line, index: 2}, {line, index: 2}, "Ç");
      expect(r).toMatchObject({changed: false, refused: "room", outside: true});
      expect(e.revision).toBe(revision);
      expect(e.doc.getObject(10, 0)).toBe(font);
      expect(e.doc.rewrite(fixed)).toEqual(before);
      expect(e.redo()).toBe(true);
      expect(e.doc.rewrite(fixed)).toEqual(savedRedo);
    }
  });

  it("does not take a glyph from a font of the same name and version whose common glyphs differ, nor from another version", () => {
    for (const [a, revision] of [[A, 0x00020000], [empty, 0x00020000]] as const) {
      const e = open(content, doc(a, revision), resources);
      expect(e.page(0).replace(lineOf(e.page(0), "AB"), { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: false, rejected: ["Ç"] });
    }
  });

  it("takes a glyph from the same version even when no other character is common to both", () => {
    // F2 の A は空（字形なし）：どちらにも描く字がない。head の版・日時が同じなので同じ書体
    const e = open(content, doc(empty), resources);
    expect(e.page(0).replace(lineOf(e.page(0), "AB"), { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
  });

  it("does not take a glyph from a font of the same name whose common glyphs differ (another version)", () => {
    const e = open(content, doc(simple([square(10, 0, 610, 700)])), resources);
    const r = e.page(0).replace(lineOf(e.page(0), "AB"), { from: 2, to: 2, text: "Ç" });
    expect(r).toMatchObject({ changed: false, rejected: ["Ç"] });
    expect(r.supplied).toBeUndefined();
    expect(e.canUndo).toBe(false);
    expect(lines(e)).toEqual(["AB", "AÇ"]);
  });
});

describe("taking a missing glyph from a font installed on the computer", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const A = simple([square(10, 0, 600, 700)]);
  const B = simple([square(20, 0, 560, 700)]);
  const C = simple([square(40, -200, 560, 720)]);
  /** 文書：部分集合 A・B だけ（兄弟なし） */
  const objects = {
    10: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>",
    12: "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
    14: ["", str(trueTypeFont({ revision: 0x00050000, glyphs: [empty, A, B], advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] }))] as [string, string],
  };
  /** パソコンのフォント：同じ書体の全体（A・B・Ç）。revision は版、fsType はライセンスの印 */
  const installed = (revision = 0x00050000, fsType?: number) =>
    trueTypeFont({
      revision,
      glyphs: [empty, A, B, C],
      advances: [500, 667, 667, 611],
      cmap: [[3, 1, { 65: 1, 66: 2, 0xc7: 3 }]],
      ...(fsType === undefined ? {} : { extra: { "OS/2": [0, 0, 0, 0, 0, 0, 0, 0, fsType >> 8, fsType & 255, ...new Array<number>(68).fill(0)] } }),
    });
  /** TrueType Collection：フォントを並べ、各フォントの表の位置をファイルの先頭からにする */
  const collection = (fonts: Uint8Array[]) => {
    const head = 12 + 4 * fonts.length;
    const bases: number[] = [];
    let at = head;
    for (const f of fonts) {
      bases.push(at);
      at += (f.length + 3) & ~3;
    }
    const out = new Uint8Array(at);
    const v = new DataView(out.buffer);
    out.set([0x74, 0x74, 0x63, 0x66]);
    v.setUint32(4, 0x00010000);
    v.setUint32(8, fonts.length);
    fonts.forEach((f, i) => {
      v.setUint32(12 + i * 4, bases[i]!);
      out.set(f, bases[i]!);
      const tables = (f[4]! << 8) | f[5]!;
      for (let t = 0; t < tables; t++) v.setUint32(bases[i]! + 12 + t * 16 + 8, v.getUint32(bases[i]! + 12 + t * 16 + 8) + bases[i]!);
    });
    return out;
  };
  const content = "BT /F1 12 Tf 100 700 Td (AB) Tj ET";

  it("names the fonts it lacks a glyph in, and takes the glyph once the same version is given", () => {
    const e = open(content, objects, "<< /Font << /F1 10 0 R >> >>");
    const r = e.page(0).replace(0, { from: 2, to: 2, text: "Ç" });
    expect(r).toMatchObject({ changed: false, rejected: ["Ç"], wantedFonts: ["Test"] });
    expect(e.addFontSource(installed())).toBe(1);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
    expect(lines(e)).toEqual(["ABÇ"]);
    // 取り消しても、渡したフォントは覚えている（字形を足してからフォントを読み直しても）
    e.undo();
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
  });

  it("finds the font inside a collection", () => {
    const e = open(content, objects, "<< /Font << /F1 10 0 R >> >>");
    expect(e.addFontSource(collection([installed(0x00010000), installed()]))).toBe(2);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
  });

  it("does not use another version, nor a font whose license does not allow embedding for editing", () => {
    const e = open(content, objects, "<< /Font << /F1 10 0 R >> >>");
    expect(e.addFontSource(installed(0x00060000))).toBe(1);
    expect(e.addFontSource(installed(0x00050000, 0x0004))).toBe(0);
    expect(e.addFontSource(installed(0x00050000, 0x0100))).toBe(0);
    expect(e.addFontSource(Uint8Array.of(1, 2, 3))).toBe(0);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: false, rejected: ["Ç"] });
    // 編集可（0x0008）なら使える
    expect(e.addFontSource(installed(0x00050000, 0x0008))).toBe(1);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
  });
});

describe("taking a missing glyph from the same typeface in another format (TrueType and CFF)", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  // TrueType の字形（hmtx の左の余白はどれも 10：描くソフトは字形の左端を 10 にずらす）と、描かれる位置の同じ CFF の字形
  const tt = { A: simple([square(10, 0, 600, 700)]), B: simple([square(20, 0, 560, 700)]), C: simple([square(40, -200, 560, 720)]) };
  const cff = { A: rect(10, 0, 600, 700), B: rect(10, 0, 550, 700), C: rect(10, -200, 530, 720) };
  const widths = { A: 667, B: 667, C: 611 };
  const names = { A: "A", B: "B", C: "Ccedilla" };
  const codes = { A: 65, B: 66, C: 0xc7 };
  type Key = keyof typeof tt;
  /** name 表（PostScript の名前、Windows の Unicode） */
  const nameTable = (name: string) => {
    const text = [...name].flatMap((c) => [0, c.charCodeAt(0)]);
    return [0, 0, 0, 1, 0, 18, 0, 3, 0, 1, 0x04, 0x09, 0, 6, 0, text.length, 0, 0, ...text];
  };
  const trueType = (keys: Key[], o: { name?: string; revision?: number } = {}) =>
    trueTypeFont({
      ...(o.revision ? { revision: o.revision } : {}),
      glyphs: [empty, ...keys.map((k) => tt[k])],
      advances: [500, ...keys.map((k) => widths[k])],
      cmap: [[3, 1, Object.fromEntries(keys.map((k, i) => [codes[k], i + 1]))]],
      post: [".notdef", ...keys.map((k) => names[k])],
      ...(o.name ? { extra: { name: nameTable(o.name) } } : {}),
    });
  const compact = (keys: Key[], shapes: Partial<Record<Key, CffStep[]>> = {}) =>
    cffFont({ glyphs: [{ name: ".notdef", width: 500, path: [] }, ...keys.map((k) => ({ name: names[k], width: widths[k], path: shapes[k] ?? cff[k] }))], defaultWidthX: 500 });
  /** 書体 Test の、format の形式の部分集合（keys の字）のフォント（番号 num、記述子 num + 2、プログラム num + 4） */
  const fontObjects = (num: number, tag: string, format: "TrueType" | "CFF", keys: Key[], shapes: Partial<Record<Key, CffStep[]>> = {}) => {
    const last = codes[keys.at(-1)!];
    const w = Array.from({ length: last - 64 }, (_, i) => keys.find((k) => codes[k] === 65 + i)).map((k) => (k ? widths[k] : 0));
    const subtype = format === "TrueType" ? "TrueType" : "Type1";
    const file = format === "TrueType" ? "FontFile2" : "FontFile3";
    return {
      [num]: `<< /Type /Font /Subtype /${subtype} /BaseFont /${tag}+Test /FirstChar 65 /LastChar ${last} /Widths [${w.join(" ")}] /Encoding /WinAnsiEncoding /FontDescriptor ${num + 2} 0 R >>`,
      [num + 2]: `<< /Type /FontDescriptor /FontName /${tag}+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /${file} ${num + 4} 0 R >>`,
      [num + 4]: [format === "CFF" ? "/Subtype /Type1C" : "", str(format === "TrueType" ? trueType(keys) : compact(keys, shapes))] as [string, string],
    };
  };
  const content = "BT /F1 12 Tf 100 700 Td (AB) Tj ET BT /F2 12 Tf 100 600 Td (A\\307) Tj ET";
  const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";
  const typeCedilla = (e: DocumentEditor) => e.page(0).replace(lineOf(e.page(0), "AB"), { from: 2, to: 2, text: "Ç" });

  for (const [first, second] of [["TrueType", "CFF"], ["CFF", "TrueType"]] as const) {
    it(`adds a glyph to a ${first} font from a ${second} font of the same typeface, where it is drawn`, () => {
      const e = open(content, { ...fontObjects(10, "ABCDEF", first, ["A", "B"]), ...fontObjects(11, "GHIJKL", second, ["A", "C"]) }, resources);
      expect(lines(e)).toEqual(["AB", "AÇ"]);
      expect(typeCedilla(e)).toMatchObject({ changed: true, rejected: [], supplied: ["Ç"] });
      expect(lines(e)).toEqual(["ABÇ", "AÇ"]);
      const added = e.page(0).text.chars.find((c) => c.text === "Ç" && c.font.name === "ABCDEF+Test")!;
      expect([added.glyph.code, added.font.presence(added.glyph), Math.round(added.glyph.width)]).toEqual([0xc7, "present", 611]);
      // 足した字形は、取り寄せ元の描く字形と同じ形（TrueType に書いた2次の曲線は丸めの分まで）
      const target = added.font;
      const outline = target.trueType ? trueTypeGlyphOutline(target.trueType.sfnt, target.trueType.glyph(added.glyph)) : cffGlyphOutline(target.cff!.cff, target.cff!.glyph(added.glyph));
      const source: GlyphOutline = { path: [], advance: 611, em: 1000, clockwise: false };
      expect(outlineDistance(outline, { ...source, path: [{ op: "move", x: 10, y: -200 }, { op: "line", x: 530, y: -200 }, { op: "line", x: 530, y: 720 }, { op: "line", x: 10, y: 720 }] })).toBeLessThan(1e-6);
      expect(e.undo()).toBe(true);
      expect(lines(e)).toEqual(["AB", "AÇ"]);
    });
  }

  it("does not take a glyph from another format when a common glyph differs by more than the conversion could", () => {
    // 写しの丸め・近似は 5.3/1000 em まで：15/1000 em 違えば別の作りの書体
    for (const first of ["TrueType", "CFF"] as const) {
      const objects = first === "TrueType" ? { ...fontObjects(10, "ABCDEF", "TrueType", ["A", "B"]), ...fontObjects(11, "GHIJKL", "CFF", ["A", "C"], { A: rect(10, 0, 615, 700) }) } : { ...fontObjects(10, "ABCDEF", "CFF", ["A", "B"], { A: rect(10, 0, 615, 700) }), ...fontObjects(11, "GHIJKL", "TrueType", ["A", "C"]) };
      const e = open(content, objects, resources);
      expect(typeCedilla(e)).toMatchObject({ changed: false, rejected: ["Ç"] });
    }
  });

  it("takes a glyph for a CFF font from an installed TrueType font of the same name", () => {
    const e = open("BT /F1 12 Tf 100 700 Td (AB) Tj ET", fontObjects(10, "ABCDEF", "CFF", ["A", "B"]), "<< /Font << /F1 10 0 R >> >>");
    const r = e.page(0).replace(0, { from: 2, to: 2, text: "Ç" });
    expect(r).toMatchObject({ changed: false, rejected: ["Ç"], wantedFonts: ["Test"] });
    // 名前の違うフォントは使わない（形が同じでも、ほかの字がその書体のものとは限らない）
    expect(e.addFontSource(trueType(["A", "B", "C"], { name: "Other" }))).toBe(1);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: false, rejected: ["Ç"] });
    expect(e.addFontSource(trueType(["A", "B", "C"], { name: "Test" }))).toBe(1);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
    expect(lines(e)).toEqual(["ABÇ"]);
  });
});

describe("typing a character a Type 1 font lacks", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const shapes = { A: rect(10, 0, 600, 700), B: rect(20, 0, 560, 700), Ccedilla: rect(10, -200, 530, 720) };
  const widths = { A: 667, B: 667, Ccedilla: 611 };
  type Name = keyof typeof shapes;
  /** Type 1 のプログラムと、ストリームの /Length1・/Length2・/Length3 */
  const program = (names: Name[], shape: Partial<Record<Name, CffStep[]>> = {}): [string, string] => {
    const data = type1Font({ glyphs: [{ name: ".notdef", width: 500 }, ...names.map((n) => ({ name: n, width: widths[n], path: shape[n] ?? shapes[n] }))] });
    const text = str(data);
    const length1 = text.indexOf("eexec") + 6;
    const length2 = text.indexOf("\n0000") - length1;
    return [`/Length1 ${length1} /Length2 ${length2} /Length3 ${data.length - length1 - length2}`, text];
  };
  const fontObjects = (num: number, tag: string, names: Name[], shape: Partial<Record<Name, CffStep[]>> = {}) => {
    const last = names.includes("Ccedilla") ? 0xc7 : 66;
    const w = Array.from({ length: last - 64 }, (_, i) => (i === 0 ? widths.A : i === 1 && names.includes("B") ? widths.B : 65 + i === 0xc7 ? widths.Ccedilla : 0));
    return {
      [num]: `<< /Type /Font /Subtype /Type1 /BaseFont /${tag}+Test /FirstChar 65 /LastChar ${last} /Widths [${w.join(" ")}] /Encoding /WinAnsiEncoding /FontDescriptor ${num + 2} 0 R >>`,
      [num + 2]: `<< /Type /FontDescriptor /FontName /${tag}+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /CharSet (${names.map((n) => `/${n}`).join("")}) /FontFile ${num + 4} 0 R >>`,
      [num + 4]: program(names, shape),
    };
  };
  const content = "BT /F1 12 Tf 100 700 Td (AB) Tj ET BT /F2 12 Tf 100 600 Td (A\\307) Tj ET";
  const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";
  const type = (e: DocumentEditor) => e.page(0).replace(lineOf(e.page(0), "AB"), { from: 2, to: 2, text: "Ç" });

  it("adds the glyph from another Type 1 embedding of the same typeface, with the lengths of the new program", () => {
    const e = open(content, { ...fontObjects(10, "ABCDEF", ["A", "B"]), ...fontObjects(11, "GHIJKL", ["A", "Ccedilla"]) }, resources);
    expect(lines(e)).toEqual(["AB", "AÇ"]);
    expect(type(e)).toMatchObject({ changed: true, rejected: [], supplied: ["Ç"] });
    expect(lines(e)).toEqual(["ABÇ", "AÇ"]);
    const added = e.page(0).text.chars.find((c) => c.text === "Ç" && c.font.name === "ABCDEF+Test")!;
    expect([added.glyph.code, added.font.presence(added.glyph), Math.round(added.glyph.width)]).toEqual([0xc7, "present", 611]);
    const outline = type1GlyphOutline(added.font.type1!.program, added.font.type1!.glyph(added.glyph)!);
    expect(outlineDistance(outline, { path: [{ op: "move", x: 10, y: -200 }, { op: "line", x: 530, y: -200 }, { op: "line", x: 530, y: 720 }, { op: "line", x: 10, y: 720 }], advance: 611, em: 1000, clockwise: false })).toBeLessThan(1e-9);
    // 記述子：CharSet に名前を足し、新しいプログラムのストリームの長さ
    const font = e.doc.resolve(new PdfRef(10, 0)) as PdfDict;
    const descriptor = e.doc.resolve(font.get("FontDescriptor")) as PdfDict;
    expect(String.fromCharCode(...(e.doc.resolve(descriptor.get("CharSet")) as { bytes: Uint8Array }).bytes)).toBe("/A/B/Ccedilla");
    const stream = e.doc.resolve(descriptor.get("FontFile")) as PdfStream;
    const n = (k: string) => e.doc.resolve(stream.dict.get(k)) as number;
    expect(n("Length1") + n("Length2") + n("Length3")).toBe(e.doc.decodeStream(stream).length);
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["AB", "AÇ"]);
  });

  it("adds the glyph from a TrueType embedding of the same typeface, and refuses a Type 1 sibling whose common glyph differs", () => {
    const tt = { A: simple([square(10, 0, 600, 700)]), C: simple([square(10, -200, 530, 720)]) };
    const trueType = {
      11: "<< /Type /Font /Subtype /TrueType /BaseFont /GHIJKL+Test /FirstChar 65 /LastChar 199 /Widths [667" + " 0".repeat(133) + " 611] /Encoding /WinAnsiEncoding /FontDescriptor 13 0 R >>",
      13: "<< /Type /FontDescriptor /FontName /GHIJKL+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 15 0 R >>",
      15: ["", str(trueTypeFont({ glyphs: [empty, tt.A, tt.C], advances: [500, 667, 611], cmap: [[3, 1, { 65: 1, 0xc7: 2 }]], post: [".notdef", "A", "Ccedilla"] }))] as [string, string],
    };
    const e = open(content, { ...fontObjects(10, "ABCDEF", ["A", "B"]), ...trueType }, resources);
    expect(type(e)).toMatchObject({ changed: true, supplied: ["Ç"] });
    const other = open(content, { ...fontObjects(10, "ABCDEF", ["A", "B"]), ...fontObjects(11, "GHIJKL", ["A", "Ccedilla"], { A: rect(10, 0, 601, 700) }) }, resources);
    expect(type(other)).toMatchObject({ changed: false, rejected: ["Ç"] });
  });

  it("names the Type 1 font it lacks a glyph in (the screen looks for it on the computer, then asks the similar typefaces)", () => {
    const e = open("BT /F1 12 Tf 100 700 Td (AB) Tj ET", fontObjects(10, "ABCDEF", ["A", "B"]), "<< /Font << /F1 10 0 R >> >>");
    expect(type(e)).toMatchObject({ changed: false, rejected: ["Ç"], wantedFonts: ["Test"] });
  });
});

describe("typing a character whose glyph the font's program already has", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  const A = simple([square(10, 0, 600, 700)]);
  const B = simple([square(20, 0, 560, 700)]);
  const C = simple([square(40, -200, 560, 720)]);
  /** プログラム：A・B・Ç（(3,1) の cmap で引ける）。辞書は A・B だけ */
  const program = str(trueTypeFont({ glyphs: [empty, A, B, C], advances: [500, 667, 667, 611], cmap: [[3, 1, { 65: 1, 66: 2, 0xc7: 3 }]], post: [".notdef", "A", "B", "Ccedilla"] }));
  const descriptor = "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>";

  it("maps a code to the glyph without adding one (simple font)", () => {
    const e = open(
      "BT /F1 12 Tf 100 700 Td (AB) Tj ET",
      { 10: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>", 12: descriptor, 14: ["", program] },
      "<< /Font << /F1 10 0 R >> >>",
    );
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
    expect(lines(e)).toEqual(["ABÇ"]);
    // プログラム・記述子はそのまま。辞書に字幅とコードだけ
    const font = e.doc.getObject(10, 0) as PdfDict;
    expect(font.get("FontDescriptor")).toEqual(new PdfRef(12, 0));
    expect([font.get("FirstChar"), font.get("LastChar")]).toEqual([65, 0xc7]);
  });

  it("uses the CID another font sharing the program draws it with (CID font)", () => {
    // F1・F2 は同じ CIDFont のプログラムを使う。F2 の辞書は Ç（CID 3）を持つ
    const type0 = (cid: number, w: string, tu: number) =>
      `<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Test /Encoding /Identity-H /DescendantFonts [${cid} 0 R] /ToUnicode ${tu} 0 R >>`;
    const cidFont = (w: string) => `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Test /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 12 0 R /DW 1000 /W ${w} >>`;
    const tu = (pairs: string) => ["", `begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange ${pairs} endcmap`] as [string, string];
    const e = open(
      "BT /F1 12 Tf 100 700 Td <00010002> Tj ET BT /F2 12 Tf 100 600 Td <0003> Tj ET",
      {
        10: type0(20, "", 30), 11: type0(21, "", 31), 12: descriptor, 14: ["", program],
        20: cidFont("[1 [667 667]]"), 21: cidFont("[3 [611]]"),
        30: tu("2 beginbfchar <0001> <0041> <0002> <0042> endbfchar"), 31: tu("1 beginbfchar <0003> <00C7> endbfchar"),
      },
      "<< /Font << /F1 10 0 R /F2 11 0 R >> >>",
    );
    expect(lines(e)).toEqual(["AB", "Ç"]);
    expect(e.page(0).replace(0, { from: 2, to: 2, text: "Ç" })).toMatchObject({ changed: true, supplied: ["Ç"] });
    expect(lines(e)).toEqual(["ABÇ", "Ç"]);
    const cid = e.doc.getObject(20, 0) as PdfDict;
    expect(cid.get("W")).toEqual([1, [667, 667], 3, [611]]);
    expect(cid.get("FontDescriptor")).toEqual(new PdfRef(12, 0));
  });
});

describe("lines that cannot be edited because of how their glyphs are set", () => {
  const str = (b: Uint8Array) => String.fromCharCode(...b);

  it("locks a line with right-to-left characters, in the supplementary planes too", () => {
    const G = simple([square(10, 0, 600, 700)]);
    const program = str(trueTypeFont({ glyphs: [empty, G, G, G], advances: [500, 600, 600, 600], cmap: [[3, 1, { 65: 1 }]], post: [".notdef", "A", "B", "C"] }));
    const e = open(
      "BT /F1 12 Tf 100 700 Td <00010001> Tj 0 -40 Td <00020002> Tj 0 -40 Td <00030003> Tj ET",
      {
        10: "<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+Test /Encoding /Identity-H /DescendantFonts [20 0 R] /ToUnicode 30 0 R >>",
        12: "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 4 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
        14: ["", program],
        20: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /ABCDEF+Test /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 12 0 R /DW 600 /CIDToGIDMap /Identity >>",
        // A、ヘブライ文字のアレフ、古ハンガリー文字（U+10C80。補助面の、右から左の文字）
        30: ["", "begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 3 beginbfchar <0001> <0041> <0002> <05D0> <0003> <D803DC80> endbfchar endcmap"],
      },
      "<< /Font << /F1 10 0 R >> >>",
    );
    expect(e.page(0).lines.map((l) => [lineText(l), l.locked])).toEqual([["AA", null], ["\u05d0\u05d0", "bidi"], ["\u{10c80}\u{10c80}", "bidi"]]);
  });

  it("locks a line whose glyph widths do not agree with where its glyphs are set", () => {
    // 辞書の字幅は 2000（10pt で 20pt）。字は、1字ごとに 15pt 戻して、5pt おきに描いてある。新しい字を、字幅と
    // ふつうの字間で置くと、隣の字に重なる。字間を少し詰めただけの行（2行目）は、編集できる
    const WIDE = `<< /Type /Font /Subtype /Type1 /BaseFont /Wide /FirstChar 65 /LastChar 122 /Widths [${Array(58).fill(2000).join(" ")}] >>`;
    const e = open("BT /F3 10 Tf 100 700 Td [(S) 1500 (o) 1500 (m) 1500 (e)] TJ 0 -40 Td [(T) 100 (i) 100 (g) 100 (h) 100 (t)] TJ ET", { 12: WIDE }, "<< /Font << /F3 12 0 R >> >>");
    expect(e.page(0).lines.map((l) => [lineText(l), l.locked])).toEqual([["Some", "metrics"], ["Tight", null]]);
    expect(() => e.page(0).replace(0, { from: 4, to: 4, text: "x" })).toThrow(EditError);
  });

  it("does not lock a tightly kerned line for a space typed into it", () => {
    // A と V を 200 ずつ詰めた行（40pt：ふつうの字間 −8pt）に、空白と AVAV を打つ。空白の送り（11pt）は、ふつうの字間で
    // 半分より詰まって見えるが、空白は何も描かないので、行は編集できるまま
    const e = open("BT /F1 40 Tf 20 100 Td [(A) 200 (V) 200 (A) 200 (V)] TJ ET", { 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>" }, "<< /Font << /F1 10 0 R >> >>");
    expect(e.page(0).lines.map((l) => l.locked)).toEqual([null]);
    const end = e.page(0).lines[0]!.elements.length;
    expect(e.page(0).edit({ line: 0, index: end }, { line: 0, index: end }, " AVAV")).toMatchObject({ changed: true });
    expect(e.page(0).lines.map((l) => [lineText(l), l.locked])).toEqual([["AVAV AVAV", null]]);
  });
});

describe("the usual letter spacing of lines", () => {
  /** 字間が leads の行（字の送りは 5） */
  const cells = (leads: readonly number[], text = "a"): LineElement[] => {
    let x = 0;
    return [0, ...leads].map((lead, i) => {
      const e = { kind: "cell" as const, chars: [i], text, start: x + lead, advance: 5, lead, blank: false };
      x += lead + 5;
      return e;
    });
  };

  it("is the median over the letters of all the lines given, leaders and punctuation aside", () => {
    expect(usualLead(cells([0, 0.2, 0, 0.1, 0]))).toBe(0);
    expect(usualLead(cells([0.1, 0.1]), cells([0.3, 0.3, 0.3]))).toBe(0.3);
    // 点線（目次の「.....」）の間隔は、語の字間ではない
    expect(usualLead([...cells([0.1, 0.1]), ...cells([2, 2, 2, 2, 2], ".").map((e) => ({ ...e, lead: 2 }))])).toBe(0.1);
    expect(usualLead(cells([]))).toBe(0);
  });

  it("is the line's own only where more than half of its letters are spaced alike", () => {
    expect(steadyLead(cells([0.5, 0.5, 0.5003, 0.9, 0.1]))).toBe(0.5);
    expect(steadyLead(cells([0.1, 0.2, 0.3, 0.4]))).toBeNull();
    expect(steadyLead(cells([]))).toBeNull();
  });
});

describe("reading the codes of every page ahead of time", () => {
  it("reads each page not read yet once, then has nothing left; typing goes on as before", () => {
    // 3ページの文書。DocumentEditor.prepare は、まだ読んでいないページ（使っているコードを覚えていないページ）を1つずつ読む
    const page = (contents: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${contents} 0 R /Resources << /Font << /F1 10 0 R >> >> >>`;
    const data = build("BT /F1 12 Tf 72 700 Td (First page) Tj ET", {
      2: "<< /Type /Pages /Kids [3 0 R 20 0 R 21 0 R] /Count 3 >>",
      20: page(22),
      21: page(23),
      22: ["", "BT /F1 12 Tf 72 700 Td (Second page) Tj ET"],
      23: ["", "BT /F1 12 Tf 72 700 Td (Third page) Tj ET"],
    });
    const editor = new DocumentEditor(PdfDocument.load(data));
    expect(editor.pageCount).toBe(3);
    // 1ページ目は、開いて読んだ字から（読み直さない）。ほかの2ページは、ここで読む
    editor.page(0);
    let read = 0;
    while (editor.prepare()) read++;
    expect(read).toBe(3);
    expect(editor.prepare()).toBe(false);
    expect(edit(editor, "First page", "First", "1st")).toMatchObject({ changed: true });
    // 書き換えたページは読み直すので、もう一度下ごしらえできる（ほかのページは覚えたまま）
    read = 0;
    while (editor.prepare()) read++;
    expect(read).toBeLessThanOrEqual(1);
  });
});
