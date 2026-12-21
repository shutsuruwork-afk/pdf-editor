// DocumentEditor.guardedEdit：編集を外に見せる前に確かめ（画面の復旧で、前の復旧用コピーを消す）、だめなら
// 文書・履歴・版を編集の前に戻す。何も変えない編集では確かめない。
import { describe, expect, it } from "vitest";
import { contentOf, edit, lines, open } from "./helpers/edit";

describe("guardedEdit", () => {
  it("accepts a change after the check, and keeps it undoable", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET");
    let checks = 0;
    e.guardedEdit(() => edit(e, "abc", "b", "x"), () => checks++, true);
    expect(checks).toBe(1);
    expect(lines(e)).toEqual(["axc"]);
    expect(e.revision).toBe(1);
    expect(e.canUndo).toBe(true);
  });

  it("restores the document, history and revision when the check fails", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET");
    edit(e, "abc", "c", "cd");
    const before = { content: contentOf(e), revision: e.revision };
    expect(() => e.guardedEdit(() => edit(e, "abcd", "b", "x"), () => { throw new Error("cannot invalidate"); }, true)).toThrow("cannot invalidate");
    expect(contentOf(e)).toBe(before.content);
    expect(lines(e)).toEqual(["abcd"]);
    expect(e.revision).toBe(before.revision);
    // 戻した後も、前の編集はそのまま取り消せ、続けて編集できる
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["abc"]);
    edit(e, "abc", "a", "z");
    expect(lines(e)).toEqual(["zbc"]);
  });

  it("does not check an edit that changed nothing", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET");
    let checks = 0;
    const r = e.guardedEdit(() => e.page(0).replace(0, { from: 1, to: 1, text: "" }), () => checks++, true);
    expect(r.changed).toBe(false);
    expect(checks).toBe(0);
  });
});

describe("an edit that fails after it was written", () => {
  it("leaves neither a new revision nor unused objects behind", () => {
    const e = open("BT /F1 10 Tf 100 700 Td (abc) Tj ET");
    edit(e, "abc", "c", "cd");
    const before = { revision: e.revision, point: e.historyPoint, next: e.doc.changeMark().next, size: e.doc.changeMark().changes.size };
    expect(() => e.attempt(() => {
      const ref = e.doc.createObject(1);
      const change = { ref, before: 1, after: 2 };
      e.apply([change]);
      e.revert([change]);
      throw new Error("not written back as planned");
    })).toThrow("not written back as planned");
    expect({ revision: e.revision, point: e.historyPoint, next: e.doc.changeMark().next, size: e.doc.changeMark().changes.size }).toEqual(before);
    expect(e.undo()).toBe(true);
    expect(lines(e)).toEqual(["abc"]);
  });
});
