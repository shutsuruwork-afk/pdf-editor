// ページの外（見えない所）に書かれた行と、見えている行をつなぐ編集（pdf-editor#70）。見えていた字が紙面から消える編集は、
// 文書も履歴も変えずに断る。見えている字が残る編集は、これまでどおり通す。
import { describe, expect, it } from "vitest";
import { lineText, type DocumentEditor } from "../src";
import { contentOf, drawn, open } from "./helpers/edit";

const show = (x: number, y: number, text: string) => `BT /F2 10 Tf ${x} ${y} Td (${text}) Tj ET`;
const lineOf = (editor: DocumentEditor, text: string): number => {
  const i = editor.page(0).lines.findIndex((l) => lineText(l).includes(text));
  expect(i, text).toBeGreaterThanOrEqual(0);
  return i;
};
const erase = (editor: DocumentEditor, text: string, direction: -1 | 1) => {
  const page = editor.page(0);
  const line = lineOf(editor, text);
  return page.erase({ line, index: direction < 0 ? 0 : page.lines[line]!.elements.length }, direction);
};
const REFUSED = { changed: false, refused: "room", outside: true, lost: true };

describe("joining a visible line to a line written off the page", () => {
  for (const [where, x, y] of [["above", 40, 806], ["left of", -90, 400]] as const) {
    it(`refuses to pull the visible line ${where} the page out of sight, from either side`, () => {
      const editor = open([show(x, y, "15.40"), show(40, 16, "All rights reserved.")].join("\n"));
      const before = [contentOf(editor), editor.revision, editor.canUndo];
      expect(erase(editor, "All rights", -1)).toMatchObject(REFUSED);
      expect(erase(editor, "15.40", 1)).toMatchObject(REFUSED);
      expect([contentOf(editor), editor.revision, editor.canUndo]).toEqual(before);
    });
  }

  it("refuses to join a visible line onto the unseen end of a line that runs past the edge", () => {
    const editor = open([show(400, 700, "a".repeat(50)), show(40, 640, "Visible.")].join("\n"));
    const before = [contentOf(editor), editor.revision, editor.canUndo];
    expect(erase(editor, "Visible", -1)).toMatchObject(REFUSED);
    expect([contentOf(editor), editor.revision, editor.canUndo]).toEqual(before);
  });

  it("refuses to join unseen lines when the visible lines below would follow them out of the page", () => {
    // 見えない2つの行をつなぐと、後ろの行が1行分上がる：ページの上の端のすぐ下の行が、上へ出る（B60）
    const page = (y: number) => open([show(40, 834, "First."), show(40, 816, "Second."), show(40, y, "Visible."), show(40, y - 18, "Below.")].join("\n"));
    const editor = page(788);
    const before = [contentOf(editor), editor.revision, editor.canUndo];
    expect(erase(editor, "Second", -1)).toMatchObject(REFUSED);
    expect([contentOf(editor), editor.revision, editor.canUndo]).toEqual(before);
    // 上がってもページの中なら、つなぐ
    expect(erase(page(770), "Second", -1)).toMatchObject({ changed: true });
  });

  it("does not blame an unseen line when the joined line simply runs past the edge", () => {
    // ページを足せない文書（/Parent がない）で、つないだ行が右へ伸びてはみ出す：今までどおりの断り方（lost は立たない）
    const editor = open([show(400, 700, "a".repeat(30)), show(400, 640, "b".repeat(30))].join("\n"), {}, undefined, undefined, false);
    const r = erase(editor, "bbb", -1);
    expect(r).toMatchObject({ changed: false, refused: "room", outside: true });
    expect(r.lost).toBeUndefined();
  });

  it("still joins visible lines, and lines that are both off the page", () => {
    const visible = open([show(40, 700, "First."), show(40, 640, "Second.")].join("\n"));
    expect(erase(visible, "Second", -1)).toMatchObject({ changed: true });
    const unseen = open([show(40, 840, "First."), show(40, 806, "Second."), show(40, 400, "Visible.")].join("\n"));
    expect(erase(unseen, "Second", -1)).toMatchObject({ changed: true });
    // つないだ行の下に行を足す場合も（issue1350 の形：段落の幅に入らず、折り返す）
    const wrapped = open([show(40, 850, "a".repeat(30)), show(40, 832, "b".repeat(30)), show(40, 400, "Visible.")].join("\n"));
    expect(erase(wrapped, "bbb", -1)).toMatchObject({ changed: true });
  });

  it("still rewraps a paragraph whose lines already run past the edge of the page", () => {
    // 行は x 480〜660：ページの右の端（600）を、どの行も元から越えている。1行目が短くなると、2行目の頭の見えていた語が
    // 1行目の終わり（ページの外）へ上がる。作者の組みのとおりの流れなので断らない
    const editor = open(`BT /F2 10 Tf 480 700 Td (aaaaaaaa bbbbbb cccccc dddddd) Tj 0 -12 Td (eeeee ffffff gggggg hhhhhhhh) Tj 0 -12 Td (iiii.) Tj ET`);
    const line = lineOf(editor, "aaaaaaaa");
    const r = editor.page(0).edit({ line, index: 0 }, { line, index: 7 }, "");
    expect(r.changed).toBe(true);
    expect(lineText(editor.page(0).lines[line]!)).toContain("eeeee");
  });

  it("still joins onto a line that only touches the edge of the page", () => {
    // 1行目のベースラインは 793.5：字の上の端（アセント）は、ページの上の端（800）を越える
    const editor = open([show(40, 793.5, "Title."), show(40, 700, "Body.")].join("\n"));
    expect(erase(editor, "Body", -1)).toMatchObject({ changed: true });
    expect(drawn(editor)[0]!.every(([, , y]) => y < 800)).toBe(true);
  });
});

// 傾いた字（10°）の流れは、ページの下の端を、四隅のいちばん下で見る：行の所ではその手前でページの外に出ていても、足した行が
// 収まったと数えていた（pdf.js のコーパスの issue9949）
describe("adding a line below slanted text at the bottom of the page", () => {
  const slanted = (y: number) => `BT /F2 20 Tf 0.984808 0.173648 -0.173648 0.984808 20 ${y} Tm (First words then the rest) Tj ET`;
  const breakAt = (editor: DocumentEditor) => editor.page(0).edit({ line: 0, index: 12 }, { line: 0, index: 12 }, "\n");

  it("refuses a line break that would send the rest of the line off the page", () => {
    const editor = open(slanted(8));
    const before = [contentOf(editor), editor.revision, editor.canUndo];
    const r = breakAt(editor);
    expect(r).toMatchObject({ changed: false, refused: "room", outside: true });
    expect(r.lost).toBeUndefined();
    expect([contentOf(editor), editor.revision, editor.canUndo]).toEqual(before);
  });

  it("still breaks the line where there is room below", () => {
    expect(breakAt(open(slanted(300)))).toMatchObject({ changed: true, added: 1 });
  });
});
