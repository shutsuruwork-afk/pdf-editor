import { expect, it, vi } from "vitest";
import { changePdfSelection, DocumentEditor, PdfDocument, lineText, type PdfRef } from "../src";
import { contentOf, open, placed } from "./helpers/edit";

const content = "BT /F2 12 Tf 30 705 Td (MARK HOME) Tj ET";
const at = { line: 0, index: 2 };
const save = (editor: DocumentEditor) => editor.doc.rewrite({ randomBytes: (n) => new Uint8Array(n) });
const text = (editor: DocumentEditor) => editor.page(0).lines.map(lineText);
const edit = (editor: DocumentEditor, insert: string) =>
  expect(changePdfSelection(editor.page(0), { from: at, to: at, text: insert })).toMatchObject({ changed: true, rejected: [] });

it("restores a verified page at the same object mark, but reads each new write including a branch after Undo", () => {
  const e = open(content);
  const parse = vi.spyOn(e.extractor, "page");
  const before = e.page(0), original = placed(before);
  edit(e, "X");
  const after = placed(e.page(0)), bytes = save(e);
  expect(parse).toHaveBeenCalledTimes(2);
  expect(e.undo()).toBe(true);
  expect(placed(e.page(0))).toEqual(original);
  expect(e.page(0)).not.toBe(before);
  expect(e.redo()).toBe(true);
  expect(placed(e.page(0))).toEqual(after);
  expect(save(e)).toEqual(bytes);
  expect(e.undo()).toBe(true);
  expect(text(e)).toEqual(["MARK HOME"]);
  expect(parse).toHaveBeenCalledTimes(2);
  edit(e, "Y");
  expect(parse).toHaveBeenCalledTimes(3);
  expect(e.canRedo).toBe(false);
  expect(text(e)).toEqual(["MAYRK HOME"]);
  expect(text(new DocumentEditor(PdfDocument.load(save(e))))).toEqual(text(e));
});

it("rebuilds held gaps and reading from the history, also when keystrokes are joined", () => {
  const e = open(content);
  const parse = vi.spyOn(e.extractor, "page");
  const old = contentOf(e);
  e.page(0);
  e.hold(0, [{ char: 8, side: "after", widths: [4] }]);
  expect(text(e)).toEqual(["MARK HOME "]);
  edit(e, "a");
  edit(e, "b");
  expect(e.joinLast()).toBe(true);
  const written = save(e), after = placed(e.page(0));
  const calls = parse.mock.calls.length;
  expect(e.undo()).toBe(true);
  expect(e.canUndo).toBe(false);
  expect(contentOf(e)).toEqual(old);
  // 編集の前に覚えていた隙間も戻る（一覧 B72）
  expect(text(e)).toEqual(["MARK HOME "]);
  expect(e.redo()).toBe(true);
  expect(placed(e.page(0))).toEqual(after);
  expect(save(e)).toEqual(written);
  expect(parse.mock.calls.length).toBe(calls);
});

it("font changes force a fresh read even when the page dictionary is unchanged", () => {
  const e = open(content);
  const prior = e.page(0).text.chars[0]!.font;
  const ref = e.extractor.fonts.refOf(prior) as PdfRef;
  const before = e.doc.getObject(ref.num, ref.gen)!;
  const changes = [{ ref, before, after: e.doc.getObject(10, 0)!, font: true }];
  e.apply(changes);
  e.commit(changes);
  expect(e.page(0).text.chars[0]!.font).not.toBe(prior);
  expect(e.undo()).toBe(true);
  const parse = vi.spyOn(e.extractor, "page");
  expect(text(e)).toEqual(["MARK HOME"]);
  expect(parse).toHaveBeenCalledOnce();
  expect(e.page(0).text.chars[0]!.font).not.toBe(prior);
});
