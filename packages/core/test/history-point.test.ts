// 履歴の点の読むだけの値：取り消し・やり直しで戻る点（undoPoint・redoPoint）と、文書の中身の印（contentPoint）。
// 画面が、取り消す前に、戻る中身を前に描いた画を見せるのに使う。値を読んでも、編集・書き出しは変わらない
import { describe, expect, it } from "vitest";
import { changePdfSelection, PdfRef, type DocumentEditor } from "../src";
import { open } from "./helpers/edit";

const content = "BT /F2 12 Tf 30 705 Td (MARK HOME) Tj ET";
const at = { line: 0, index: 2 };
const save = (editor: DocumentEditor) => editor.doc.rewrite({ randomBytes: (n) => new Uint8Array(n) });
const edit = (editor: DocumentEditor, insert: string) =>
  expect(changePdfSelection(editor.page(0), { from: at, to: at, text: insert })).toMatchObject({ changed: true, rejected: [] });

describe("history points", () => {
  it("names the point that undo and redo restore, and the content point follows it", () => {
    const e = open(content);
    const start = e.historyPoint;
    expect(e.contentPoint).toBe(start);
    expect(e.undoPoint).toBeNull();
    expect(e.redoPoint).toBeNull();
    const original = save(e);

    edit(e, "X");
    const typed = e.historyPoint;
    expect(typed).not.toBe(start);
    expect(e.contentPoint).toBe(typed);
    expect(e.undoPoint).toBe(start);
    expect(e.redoPoint).toBeNull();
    const written = save(e);

    expect(e.undo()).toBe(true);
    expect(e.historyPoint).toBe(start);
    expect(e.contentPoint).toBe(start);
    expect(e.undoPoint).toBeNull();
    expect(e.redoPoint).toBe(typed);
    expect(save(e)).toEqual(original);

    expect(e.redo()).toBe(true);
    expect(e.historyPoint).toBe(typed);
    expect(e.contentPoint).toBe(typed);
    expect(e.undoPoint).toBe(start);
    expect(e.redoPoint).toBeNull();
    expect(save(e)).toEqual(written);

    // 取り消してから別の編集：やり直す点は消え、新しい点
    expect(e.undo()).toBe(true);
    edit(e, "Y");
    expect(e.redoPoint).toBeNull();
    expect(e.undoPoint).toBe(start);
    expect(e.contentPoint).toBe(e.historyPoint);
    expect([start, typed]).not.toContain(e.historyPoint);
  });

  it("undo of joined keystrokes restores the point before the first one", () => {
    const e = open(content);
    const start = e.historyPoint;
    edit(e, "a");
    edit(e, "b");
    expect(e.joinLast()).toBe(true);
    expect(e.undoPoint).toBe(start);
    const end = e.historyPoint;
    expect(e.undo()).toBe(true);
    expect(e.contentPoint).toBe(start);
    expect(e.redoPoint).toBe(end);
  });

  it("has no content point once the change record moves away from the history point", () => {
    const e = open(content);
    const point = e.historyPoint;
    // 編集器を通さずに文書を変えた（同じ値に置き換えても、記録は変わる）
    e.doc.setObject(new PdfRef(10, 0), e.doc.getObject(10, 0));
    expect(e.historyPoint).toBe(point);
    expect(e.contentPoint).toBeNull();
    // 編集すると、記録はその点のものになる
    edit(e, "X");
    expect(e.contentPoint).toBe(e.historyPoint);
  });

  it("keeps the content point when a guarded edit is rolled back", () => {
    const e = open(content);
    const point = e.historyPoint;
    expect(() => e.guardedEdit(() => (edit(e, "X"), { changed: true }), () => {
      throw new Error("no");
    }, true)).toThrow("no");
    expect(e.historyPoint).toBe(point);
    expect(e.contentPoint).toBe(point);
    expect(e.undoPoint).toBeNull();
  });

  it("reading the points changes neither decisions nor bytes", () => {
    const run = (look: boolean) => {
      const e = open(content);
      const seen = () => look && [e.historyPoint, e.contentPoint, e.undoPoint, e.redoPoint];
      seen();
      edit(e, "a");
      seen();
      edit(e, "b");
      seen();
      e.undo();
      seen();
      return [save(e), e.page(0).lines.length, e.canUndo, e.canRedo] as const;
    };
    expect(run(true)).toEqual(run(false));
  });
});
