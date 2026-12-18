// 行が元の字の範囲の外へ伸びる編集：伸びた所が、ほかの字・図形に重なるか、ページの外へ出るなら、何も変えずに断る
// （pdf-editor#44：表の右寄せの数が欄の罫線を越えた。#30：1行が右へ伸びてページの端を越えた）。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, lineText } from "../src";
import { lineOf, open } from "./helpers/edit";

const table = () => new DocumentEditor(PdfDocument.load(readFileSync(new URL("./fixtures/layout/table-en.pdf", import.meta.url))));
const xs = (editor: DocumentEditor, text: string) => {
  const page = editor.page(0);
  const line = page.lines[lineOf(page, text)]!;
  return line.elements.filter((e) => e.kind === "cell").map((e) => (e.kind === "cell" ? page.text.chars[e.chars[0]!]!.matrix[4] : 0));
};

describe("a line that grows past what it covered", () => {
  it("reads a number in a ruled column as right-aligned, and grows it to the left", () => {
    const editor = table();
    const before = xs(editor, "1977");
    const page = editor.page(0);
    const i = lineOf(page, "1977");
    const at = { line: i, index: page.lines[i]!.elements.length };
    expect(page.edit(at, at, "00")).toMatchObject({ changed: true });
    const after = xs(editor, "197700");
    // 右端はそのまま（字の幅がそろった数字：最後の字の位置が同じ）
    expect(after[after.length - 1]).toBeCloseTo(before[before.length - 1]!, 3);
    expect(after[0]!).toBeLessThan(before[0]!);
  });

  it("refuses a number that would cross the rule of its column, and changes nothing", () => {
    const editor = table();
    const page = editor.page(0);
    const i = lineOf(page, "1977");
    const at = { line: i, index: page.lines[i]!.elements.length };
    const r = page.edit(at, at, "000000");
    expect(r).toMatchObject({ changed: false, refused: "room", overlap: true });
    expect(editor.page(0).lines.map(lineText)).toContain("1977");
    expect(editor.canUndo).toBe(false);
  });

  it("refuses a line that would run off the right edge of the page", () => {
    // 1行だけの、ページの端の近くまで届く行
    const editor = open("BT /F1 12 Tf 400 700 Td (Short line near the edge) Tj ET");
    const page = editor.page(0);
    const at = { line: 0, index: page.lines[0]!.elements.length };
    const r = page.edit(at, at, " and many more words than the page can hold");
    expect(r).toMatchObject({ changed: false, refused: "room" });
    expect(editor.canUndo).toBe(false);
    // 収まる分は打てる
    const ok = editor.page(0).edit(at, at, "!");
    expect(ok).toMatchObject({ changed: true });
  });

  it("decides the same whether the words are inserted at once or typed one by one", () => {
    // 同じ高さに並ぶ2つの項目（監査役の pdf-editor#50：issue2462 の「Phase 1」「Phase 2」）。左の項目は切り抜きの中にあり、
    // 組み直すと切り抜きにかかる（段落にできず、1行の書き換えになる）。どちらの入れ方でも、右の項目に重なるので断る
    const content = "q 90 690 200 30 re W n BT /F1 12 Tf 100 700 Td (Phase 1) Tj ET Q BT /F1 12 Tf 195 700 Td (Phase 2) Tj ET";
    const at = (editor: DocumentEditor) => {
      const page = editor.page(0);
      const i = lineOf(page, "Phase 1");
      return { line: i, index: lineText(page.lines[i]!).indexOf(" ") };
    };
    const once = open(content);
    expect(once.page(0).edit(at(once), at(once), " Phase Phase")).toMatchObject({ changed: false, refused: "room" });
    const typed = open(content);
    let where = at(typed);
    let refused: unknown = undefined;
    for (const ch of " Phase Phase") {
      const r = typed.page(0).edit(where, where, ch);
      if (r.refused) {
        refused = r.refused;
        break;
      }
      where = r.position ?? where;
    }
    expect(refused).toBe("room");
    expect(typed.page(0).lines.map(lineText)).toContain("Phase 2");
  });

  it("decides the same for a line rewritten in place, typed one by one or inserted at once (#51: issue13447)", () => {
    // 行の中の書き換え（段落にできない行）。右に、行より背の高い図形。まとめて入れれば、伸びた所が図形にかかって断る。
    // 前は、1字ずつ打つと、伸びかけて図形に触れた帯を次の字では「元から重なっていた」と見て、最後まで打てた。今は、
    // 最初の書き換えの前の帯の外を伸びた所と見る（LineHome）：どちらも断る
    const content = "BT /F1 12 Tf 100 700 Td (Alpha beta) Tj ET 0 0 1 rg 158 690 30 30 re f";
    const text = " gamma gamma";
    const once = open(content);
    const n = lineText(once.page(0).lines[0]!).length;
    expect(once.page(0).replace(0, { from: n, to: n, text })).toMatchObject({ changed: false, refused: "room" });
    const typed = open(content);
    let refused: unknown = undefined;
    let k = n;
    for (const ch of text) {
      const r = typed.page(0).replace(0, { from: k, to: k, text: ch });
      if (!r.changed) {
        refused = r.refused;
        break;
      }
      k++;
    }
    expect(refused).toBe("room");
    expect(k - n).toBeLessThan(text.length);
    // 取り消すと、覚えた帯も戻る：同じ所からまた打っても、同じ字で断る
    while (typed.canUndo) typed.undo();
    let again = n;
    for (const ch of text) {
      const r = typed.page(0).replace(0, { from: again, to: again, text: ch });
      if (!r.changed) break;
      again++;
    }
    expect(again).toBe(k);
  });

  it("does not refuse to put a word back on the ground it stood on, after typing moved it away", () => {
    // 語ごとに色の面を敷いた1行（監査役の pdf-editor#50：issue11651）。語を足すと「world」が次の行へ送られ、消して
    // 戻すと元の面の上へ戻る：元から段落の場所だった面なので、断らない（まとめて入れても通る）
    const content = "1 0 0 rg 0 270 46.4 30 re f 0 0 1 rg 46.4 270 50.1 30 re f 0 g BT /F1 15 Tf 5 279.18 Td (Hello world) Tj ET";
    const editor = open(content);
    const text = " Hello world";
    let at = { line: 0, index: 5 };
    for (const ch of text) {
      const r = editor.page(0).edit(at, at, ch);
      expect(r.refused).toBeUndefined();
      at = r.position ?? at;
    }
    for (let k = 0; k < text.length; k++) {
      const r = editor.page(0).erase(at, -1);
      expect(r.refused).toBeUndefined();
      at = r.position ?? at;
    }
    expect(editor.page(0).lines.map(lineText)).toEqual(["Hello world"]);
  });

  describe("annotations (#35)", () => {
    // 見出し「Name:」の右に、空の入力欄（Widget。外観は枠だけ）。行が伸びて字が欄に入るなら断る（打てた字は消して戻せる）
    const objects = (widget = "/Rect [120 696 270 712]") => ({
      30: `<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) ${widget} /AP << /N 31 0 R >> >>`,
      31: ["/Type /XObject /Subtype /Form /BBox [0 0 150 16]", "0 G 0.5 0 0 149.5 15.5 re S"] as [string, string],
    });
    const form = (widget?: string) => open("BT /F1 12 Tf 72 700 Td (Name:) Tj ET", objects(widget), undefined, "30 0 R");
    const at = { line: 0, index: "Name:".length };
    const at4 = { line: 0, index: "Name".length };

    it("refuses a word that would grow into a form field beside it, at once or typed, and erases what was typed", () => {
      expect(form().page(0).edit(at, at, "Smithsonian")).toMatchObject({ changed: false, refused: "room", overlap: true });
      const editor = form();
      let caret = at;
      let typed = 0;
      for (const ch of "Smithsonian") {
        const r = editor.page(0).edit(caret, caret, ch);
        if (!r.changed) {
          expect(r).toMatchObject({ refused: "room", overlap: true });
          break;
        }
        typed++;
        caret = r.position ?? caret;
      }
      expect(typed).toBeGreaterThan(0);
      expect(typed).toBeLessThan("Smithsonian".length);
      for (let k = 0; k < typed; k++) {
        const r = editor.page(0).erase(caret, -1);
        expect(r.refused).toBeUndefined();
        caret = r.position ?? caret;
      }
      expect(editor.page(0).lines.map(lineText)).toEqual(["Name:"]);
    });

    it("sends words that can wrap to the next line instead", () => {
      const editor = form();
      expect(editor.page(0).edit(at, at, " Smith")).toMatchObject({ changed: true });
      expect(editor.page(0).lines.map(lineText)).toEqual(["Name: ", "Smith"]);
    });

    it("does not take a field the typed characters crept into for one the line was in from the start (#51)", () => {
      // 欄が見出しの終わりの空白のすぐ後ろから始まり、欄の外観に字がある（issue19389）。空白を打つと、行の帯が欄の縁に
      // 届く。次の字からも、欄は元から行にかかっていたものではない：まとめて入れても1字ずつ打っても、欄に入る字で断る
      const ap = (t: string): [string, string] => ["/Type /XObject /Subtype /Form /BBox [0 0 150 11.1] /Resources << /Font << /F1 10 0 R >> >>", `/Tx BMC q 0 g BT /F1 12 Tf 2 1.242 Tm (${t}) Tj ET Q EMC`];
      const labels = () =>
        open(
          "BT /F1 12 Tf 72 700 Td (Name: ) Tj 0 -28.8 Td (City: ) Tj ET",
          {
            30: "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /F 4 /Rect [110.676 697.5 260.676 708.6] /AP << /N 31 0 R >> >>",
            31: ap("Jane Doe"),
            32: "<< /Type /Annot /Subtype /Widget /FT /Tx /T (city) /F 4 /Rect [100 668.7 250 679.8] /AP << /N 33 0 R >> >>",
            33: ap("Kyoto"),
          },
          undefined,
          "30 0 R 32 0 R",
        );
      const text = " Name Name";
      expect(labels().page(0).edit(at4, at4, text)).toMatchObject({ changed: false, refused: "room" });
      const editor = labels();
      let caret = at4;
      let typed = "";
      for (const ch of text) {
        const r = editor.page(0).edit(caret, caret, ch);
        if (!r.changed) {
          expect(r).toMatchObject({ refused: "room" });
          break;
        }
        typed += ch;
        caret = r.position ?? caret;
      }
      expect(typed).toBe(" ");
    });

    it("lets a line grow inside a field it was already in, and past a hidden field", () => {
      expect(form("/Rect [60 694 400 716]").page(0).edit(at, at, "Smithsonian")).toMatchObject({ changed: true });
      expect(form("/F 2 /Rect [120 696 270 712]").page(0).edit(at, at, "Smithsonian")).toMatchObject({ changed: true });
    });
  });

  it("joins two cells of a row without pulling the rows below up into it (#51)", () => {
    // 表の行ごとに、記号（ZapfDingbats）と名前が同じベースラインに並ぶ（pdf.js の ZapfDingbats.pdf）。名前の段落を前の
    // 段落（記号）とつないでも、行は1つのまま：下の行を上へ詰めると、つないだ行に重なる
    const rows = ["a184", "a197", "a185", "a194", "a198"]
      .map((k, i) => `BT /F3 11 Tf 1 0 0 1 63.89 ${315.8 - 13.2 * i} Tm (\\365) Tj /F1 11 Tf 1 0 0 1 86.65 ${315.8 - 13.2 * i} Tm (${k}) Tj ET`)
      .join(" ");
    const editor = open(rows, { 12: "<< /Type /Font /Subtype /Type1 /BaseFont /ZapfDingbats >>" }, "<< /Font << /F1 10 0 R /F3 12 0 R >> >>");
    const below = editor.page(0).lines.slice(6).map((l) => l.baseline);
    const r = editor.page(0).erase({ line: 5, index: 0 }, -1);
    expect(r).toMatchObject({ changed: true });
    expect(r.sent ?? 0).toBe(0);
    const page = editor.page(0);
    expect(lineText(page.lines[4]!)).toBe("\u27b5 a185");
    expect(page.lines.slice(5).map((l) => l.baseline)).toEqual(below);
  });

  it("composes a space past the clip edge the same whether typed or inserted at once (#51)", () => {
    // 右の欄の行の終わりが、ページの切り抜きの縁を少し越えている（issue11913）。空白は何も描かないので、縁の外に置いても
    // 欠けない：段落として組み、語を次の行へ送る。まとめて入れても1字ずつ打っても同じ組み
    const content =
      "q 28.5 28.48 537.75 785 re W n BT /F1 9 Tf 506 700 Td ([2001] IESC 63) Tj ET BT /F1 9 Tf 252 690 Td (THE SUPREME COURT) Tj ET " +
      "BT /F1 9 Tf 506 680 Td (326 & 327/00) Tj ET BT /F1 9 Tf 28.5 670 Td (Keane C.J.) Tj ET Q";
    const at = { line: 0, index: "[2001] IESC 63".length };
    const once = open(content);
    expect(once.page(0).edit(at, at, " more")).toMatchObject({ changed: true });
    const typed = open(content);
    let caret = at;
    for (const ch of " more") {
      const r = typed.page(0).edit(caret, caret, ch);
      expect(r, JSON.stringify(ch)).toMatchObject({ changed: true });
      caret = r.position ?? caret;
    }
    expect(typed.page(0).lines.map(lineText)).toEqual(once.page(0).lines.map(lineText));
    expect(once.page(0).lines.map(lineText)[0]).toBe("[2001] IESC 63 ");
  });
});
