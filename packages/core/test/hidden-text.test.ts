// 入れた字が切り抜きの外へ出て紙面に見えない編集は、文書にも履歴にも残さずに断る（EditResult.refused の "hidden"。
// docs/decisions.md の「見えなくなる字は入れない」）。足した文字（rewriteWithAdditions の印）は、印の大きさの
// フォーム（/BBox と、そのすぐ内側の切り抜き）に描かれる：行の終わりに足した字は、枠の外に出る
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, TextExtractor, lineText, rewriteWithAdditions, type DocumentEditor as Editor, type EditResult } from "../src";
import { basicObjects, PdfBuilder } from "./helpers/build";
import { contentOf, edit, open } from "./helpers/edit";
import { empty, font, simple, square } from "./helpers/truetype";

/** 編集の前と後で同じでなければならないもの：内容・字・版・取り消し・文書の変更の記録 */
const state = (editor: Editor) => {
  const mark = editor.doc.changeMark();
  return [contentOf(editor), editor.page(0).text.chars.map((c) => [c.text, c.matrix[4], c.matrix[5]]), editor.revision, editor.canUndo, [...mark.changes.keys()], mark.next];
};
const refuses = (editor: Editor, change: () => EditResult) => {
  const before = state(editor);
  expect(change()).toMatchObject({ changed: false, refused: "hidden" });
  expect(state(editor)).toEqual(before);
};
/** 行の終わりに text を入れる（画面と同じ入口） */
const append = (editor: Editor, text: string) => {
  const page = editor.page(0);
  const end = page.lines[0]!.stops.length - 1;
  return page.edit({ line: 0, index: end }, { line: 0, index: end }, text);
};
/** 保存したPDFから読んだ字 */
const saved = (editor: Editor) => {
  const doc = PdfDocument.load(editor.doc.rewrite());
  return new TextExtractor(doc).page(doc.getPages()[0]!.dict).chars.map((c) => c.text).join("");
};

describe("text that would be clipped out of sight", () => {
  // 行の字（Courier 10pt：1字 6pt）を、x 100〜160 の矩形で切り抜いて描いたページ。Hello は 100〜130
  const clipped = "q 100 690 60 20 re W n BT /F2 10 Tf 100 700 Td (Hello) Tj ET Q";

  it("refuses text typed past the edge of the clip, and keeps the document, its history and its revision", () => {
    const editor = open(clipped);
    refuses(editor, () => append(editor, " World"));
    expect(saved(editor)).toBe("Hello");
  });

  it("still takes text that stays inside the clip", () => {
    const editor = open(clipped);
    expect(append(editor, " Wor")).toMatchObject({ changed: true });
    expect(lineText(editor.page(0).lines[0]!)).toBe("Hello Wor");
    expect(editor.page(0).text.chars.every((c) => c.matrix[4] + 6 <= 160)).toBe(true);
  });

  it("refuses moving the existing letters out of the clip (a line kept to its end)", () => {
    const editor = open(clipped);
    refuses(editor, () => edit(editor, "Hello", "H", "HHH", 0, "end"));
  });

  it("leaves a line that was already drawn past the clip editable where nothing new goes further out", () => {
    // 行の頭の字が、もとから切り抜きの左へ出ている：入れた字は、それより外へは出ない
    const editor = open("q 101 690 60 20 re W n BT /F2 10 Tf 100 700 Td (Hello) Tj ET Q");
    expect(append(editor, "!")).toMatchObject({ changed: true });
  });

  // 切り抜きの経路が矩形でないとき、囲む矩形の中でも見えない所がある
  it("refuses text typed over a hole in the clip", () => {
    // 写真の所をくり抜いた切り抜き（実在の文書の issue13447 と同じ形）：135〜155 に入った字は見えない
    const editor = open("q 90 680 110 40 re 135 690 20 20 re W* n BT /F2 10 Tf 100 700 Td (Hello) Tj ET Q");
    refuses(editor, () => append(editor, "ab"));
    expect(saved(editor)).toBe("Hello");
  });

  it("refuses text typed past the slanted edge of the clip, and takes text that stays inside it", () => {
    // 右の縁が (150, 680) から (130, 720) へ傾く：字の高さでは 137〜140 あたり
    const slanted = "q 90 680 m 150 680 l 130 720 l 90 720 l h W n BT /F2 10 Tf 100 700 Td (Hell) Tj ET Q";
    const past = open(slanted);
    refuses(past, () => append(past, "oooo"));
    const inside = open(slanted);
    expect(append(inside, "o")).toMatchObject({ changed: true });
  });

  it("refuses text typed past the edge of a turned form's box", () => {
    // 45 度回したフォームの枠（字は 0〜30）：囲む矩形の角には、枠の外が大きく残る
    const turned = (box: string) => open("/Fm Do", { 12: [`/Type /XObject /Subtype /Form /BBox [${box}] /Matrix [0.7071 0.7071 -0.7071 0.7071 200 200]`, "BT /F2 10 Tf 0 0 Td (Hello) Tj ET"] }, "<< /Font << /F2 11 0 R >> /XObject << /Fm 12 0 R >> >>");
    const editor = turned("0 -20 60 35");
    refuses(editor, () => append(editor, " World"));
    const wide = turned("0 -20 120 35");
    expect(append(wide, " World")).toMatchObject({ changed: true });
  });

  it("does not refuse where a clip with curves might show the text", () => {
    // 曲線のある切り抜きは、どこまで見えるか確かめない：囲む矩形の中なら、これまでどおり入る
    const editor = open("q 90 680 m 200 680 l 200 700 200 720 180 720 c 90 720 l h W n BT /F2 10 Tf 100 700 Td (Hello) Tj ET Q");
    expect(append(editor, " World")).toMatchObject({ changed: true });
  });

  // 報告の再現：足した文字の行（印のフォームの中）の終わりに字を入れると、保存データにだけ字が増え、紙面は変わらなかった
  it("refuses text added at the end of a line written by rewriteWithAdditions", () => {
    const face = font({
      glyphs: [empty, simple([square(10, -30, 590, 700)]), empty, empty, simple([square(10, 0, 90, 90)])],
      advances: [500, 600, 320, 500, 700], cmap: [[3, 1, { 65: 1, 66: 1, 67: 2, 32: 3, 68: 4 }]],
    });
    const b = basicObjects(new PdfBuilder());
    b.xrefTable("<< /Root 1 0 R /Size 5 >>");
    const r = rewriteWithAdditions(PdfDocument.load(b.bytes()), [{ page: 0, items: [{ kind: "text", text: "AB A", x: 52, y: 696, font: face, size: 20 }] }]);
    if (!r.ok) throw Error(r.message);
    const editor = new DocumentEditor(PdfDocument.load(r.bytes));
    expect(editor.page(0).text.chars.every((c) => c.run.clip !== null)).toBe(true);
    refuses(editor, () => append(editor, "B"));
    expect(saved(editor)).toBe("AB A");
    // 枠の中の書き換え（同じ幅の字）は、これまでどおり
    expect(edit(editor, "AB A", "A", "B")).toMatchObject({ changed: true });
    expect(saved(editor)).toBe("BB A");
  });
});
