// 開いた字（合字を開く）で探した所を、文書の字の位置に戻す（src/edit/lines.ts の plainMap。AI の直接編集が使う）
import { expect, it } from "vitest";
import { plainMap, plainText } from "../src/edit/lines";

it("maps each opened character back to the document text, and marks the inside of an opened ligature", () => {
  const raw = "of \uFB01ve \uFB03x";
  const { text, at } = plainMap(raw);
  expect(text).toBe(plainText(raw));
  expect(text).toBe("of five ffix");
  expect(at).toEqual([0, 1, 2, 3, -1, 4, 5, 6, 7, -1, -1, 8, 9]);
  // "five" は合字の頭から：元の 3〜6
  const start = text.indexOf("five");
  expect([at[start], at[start + 4]]).toEqual([3, 6]);
  // "ive" は合字の途中から始まる：切れない
  expect(at[text.indexOf("ive")]).toBe(-1);
});
