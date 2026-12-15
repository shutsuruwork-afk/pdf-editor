import { expect, it } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession, type CutSource } from "../src/edit/session";
import { book, readBook } from "./helpers/privacy";

function paper(second?: string): EditSession {
  const s = new EditSession(PdfDocument.load(book({ second })));
  s.similar = false;
  s.press(0, [32, 154], 3, "word");
  return s;
}
function copied(s: EditSession): CutSource {
  const { revision, selection } = s.getSnapshot();
  return { revision, selection: selection!, text: s.selectedText() };
}
function visible(s: EditSession): string {
  return readBook(s.doc.rewrite()).pages[0]!.visible;
}

it("cuts the exact copied text, and records one undo step", () => {
  const s = paper();
  const old = copied(s);
  expect(old.text).toBe("Orchid");
  s.remove(1, "element", old);
  expect(visible(s)).toBe("Keep");
  expect(s.getSnapshot().revision).toBe(old.revision + 1);
  // 同じ切り取りが遅れてもう一度来ても、隣の字を消す二つ目の編集にはならない。
  s.remove(1, "element", old);
  expect(visible(s)).toBe("Keep");
  expect(s.getSnapshot().revision).toBe(old.revision + 1);
  s.undo();
  expect(visible(s)).toBe("OrchidKeep");
  expect(s.getSnapshot().canUndo).toBe(false);
});

it("does not erase a character next to a replacement made before the cut arrives", () => {
  const s = paper();
  const old = copied(s);
  s.insert("Orbit");
  const { revision } = s.getSnapshot();
  expect(s.selectedText()).toBe("");
  expect(visible(s)).toBe("OrbitKeep");
  s.remove(1, "element", old);
  expect(visible(s)).toBe("OrbitKeep");
  expect(s.getSnapshot().revision).toBe(revision);
  expect(s.getSnapshot().notice?.text).toContain("切り取りませんでした");
  s.undo();
  expect(visible(s)).toBe("OrchidKeep");
  expect(s.getSnapshot().canUndo).toBe(false);
});

it("does not cut an identical word on a different page of the same revision", () => {
  const s = paper("Orchid");
  const old = copied(s);
  s.press(1, [32, 154], 3, "word");
  expect(s.selectedText()).toBe(old.text);
  s.remove(1, "element", old);
  expect(s.getSnapshot().revision).toBe(old.revision);
  expect(readBook(s.doc.rewrite()).pages[1]!.visible).toBe(old.text);
});

it("does not cut if the copied characters do not match those boundaries", () => {
  const s = paper();
  const old = copied(s);
  s.remove(1, "element", { ...old, text: "Other" });
  expect(s.getSnapshot().revision).toBe(old.revision);
  expect(visible(s)).toBe("OrchidKeep");
});
