import { expect, test } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { book, readBook } from "./helpers/privacy";

function editing(){
  const s = new EditSession(PdfDocument.load(book()));
  s.similar = false;
  s.rendered(0, 0);
  s.press(0, [32, 154], 3, "caret");
  return s;
}

test("undo and redo use the current lines of a whole typing group, not stored page bytes", () => {
  const s = editing();
  s.insert("a");
  s.insert("b");
  const result = s.getSnapshot();
  expect(result.revision).toBe(2);
  expect(result.echo?.history).toBeUndefined();
  s.rendered(0, 2);
  const edited = readBook(s.doc.rewrite());
  s.undo();
  const prev = s.getSnapshot();
  expect(prev.canUndo).toBe(false);
  expect(prev.echo?.history).toBe(true);
  expect(prev.echo?.covers.some(c => c.born <= 2 && c.revision === 3)).toBe(true);
  expect(readBook(s.doc.rewrite()).pages[0]!.visible).toBe("OrchidKeep");
  s.redo();
  const next = s.getSnapshot();
  expect(next.revision).toBe(4);
  expect(next.echo?.history).toBe(true);
  expect(next.canRedo).toBe(false);
  expect(readBook(s.doc.rewrite())).toEqual(edited);
  s.unshown(3);
  expect(s.getSnapshot().echo).not.toBeNull();
  s.unshown(4);
  expect(s.getSnapshot().echo).toBeNull();
});

test("undo of an emptied paragraph and traversal with no available step are conservative", () => {
  const s = editing();
  s.selectParagraph();
  s.remove(-1);
  expect(s.getSnapshot().ghost).not.toBeNull();
  s.undo();
  expect(s.getSnapshot().echo).toBeNull();
  const rev = s.getSnapshot().revision;
  s.undo();
  expect(s.getSnapshot().revision).toBe(rev);
  s.redo();
  expect(s.getSnapshot().echo).toBeNull();
  expect(s.getSnapshot().ghost).not.toBeNull();
});
