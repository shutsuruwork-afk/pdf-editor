// 開いた字（合字を開く）で探した所を、文書の字の位置に戻す（src/edit/lines.ts の preparePageSearch。AI の直接編集が使う）
import { expect, it } from "vitest";
import { changedPart, findIn, plainText, preparePageSearch } from "../src/edit/lines";

it("maps each opened character back to the document text, and marks the inside of an opened ligature", () => {
  const raw = "of \uFB01ve \uFB03x";
  const { text, fromPlain } = preparePageSearch(raw, []);
  expect(text).toBe(plainText(raw));
  expect(text).toBe("of five ffix");
  expect(Array.from({ length: text.length + 1 }, (_, i) => fromPlain(i))).toEqual([0, 1, 2, 3, -1, 4, 5, 6, 7, -1, -1, 8, 9]);
  // "five" は合字の頭から：元の 3〜6
  const start = text.indexOf("five");
  expect([fromPlain(start), fromPlain(start + 4)]).toEqual([3, 6]);
  // "ive" は合字の途中から始まる：切れない
  expect(fromPlain(text.indexOf("ive"))).toBe(-1);
});

it("finds across a hyphen at the end of a line only, and counts each place once", () => {
  // 「funda-」で終わる行と「mental」で始まる行。行の中のハイフン（state-of）は、抜いて探さない
  const text = "state-of funda-mental and fundamental";
  const starts = [0, 15];
  const soft = preparePageSearch(text, starts).soft;
  expect(soft).toEqual([14]);
  expect(findIn(text, "fundamental", undefined, soft)).toEqual({ status: "ambiguous", count: 2 });
  expect(findIn(text, "fundamental", 1, soft)).toEqual({ from: 9, to: 21 });
  expect(findIn(text, "fundamental", 2, soft)).toEqual({ from: 26, to: 37 });
  expect(findIn(text, "funda-mental", undefined, soft)).toEqual({ from: 9, to: 21 });
  expect(findIn(text, "stateof", undefined, soft)).toEqual({ status: "missing" });
});

it("tells the part of an edit that changes, keeping the shared head and tail", () => {
  expect(changedPart("主な評価軸（案）", "主な評価軸（最終案）")).toEqual({ head: 6, tail: 2 });
  expect(changedPart("brown", "red")).toEqual({ head: 0, tail: 0 });
  // 字を足すだけ・消すだけ：同じ字は重ねて数えない
  expect(changedPart("aa", "aaa")).toEqual({ head: 2, tail: 0 });
  expect(changedPart("red fox", "fox")).toEqual({ head: 0, tail: 3 });
  // サロゲートの組は割らない（𠮷 と 𠮟 は、上の半分が同じ）
  expect(changedPart("x𠮷", "x𠮟")).toEqual({ head: 1, tail: 0 });
});

it("uses UTF-16 offsets and keeps literal matches first at the same position", () => {
  const raw = "𠮷ﬁ funda-mental ﬃ-fox";
  const start = raw.indexOf("mental"), end = raw.indexOf("fox");
  const classic = preparePageSearch(raw, [end, start, start]);
  expect(classic.text).toBe("𠮷fi funda-mental ffi-fox");
  expect(classic.soft).toEqual([classic.text.indexOf("-"), classic.text.lastIndexOf("-")]);
  expect(classic.fromPlain(1)).toBe(1); // サロゲートはこの表の対象外。行の要素の検査で切らない。
  expect(classic.fromPlain(classic.text.lastIndexOf("ffi") + 1)).toBe(-1);
  expect(classic.fromPlain(classic.text.length)).toBe(raw.length);
  expect(findIn("x-c-cl", "xccl", undefined, [3, 1, 3, 70])).toEqual({ from: 0, to: 6 });
  expect(findIn("ax-a", "ax", undefined, [2])).toEqual({ from: 0, to: 2 });
});
