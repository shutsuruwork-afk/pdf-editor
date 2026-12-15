// 語のまとまり（src/edit/navigate.ts の wordUnits）：ダブルクリックで選ぶ語と、語ごとの移動・削除（pdf-editor#42）。
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { DocumentEditor, PageEditor, PdfDocument, type EditableLine } from "@pdf-editor/core";
import { navMove, navPress, wordEdge, wordUnits, type NavPage, type NavSelection } from "../src/edit/navigate";

/** 字ごとに幅 10 の、左から右の行（" " は隙間） */
function lineOf(text: string): EditableLine {
  const chars = Array.from(text);
  const elements = chars.map((c, i) => (c === " " ? { kind: "gap", start: i * 10, width: 10 } : { kind: "cell", chars: [i], text: c, start: i * 10, advance: 10, lead: 0, blank: false }));
  return { elements, locked: null, direction: [1, 0], normal: [0, -1], baseline: 0, ascent: 8, descent: 2, stops: chars.map((_, i) => i * 10).concat(chars.length * 10) } as unknown as EditableLine;
}
function pageOf(...lines: EditableLine[]): NavPage {
  return {
    lines,
    paragraphs: [lines.map((_, i) => i)],
    paragraphOf: () => 0,
    // いちばん近い境目（core の nearestStop と同じ決め方）
    locate: (point) => ({ line: 0, index: Math.max(0, Math.min(lines[0]!.stops.length - 1, Math.round(point[0] / 10))) }),
    neighbour: () => null,
  };
}
const textOf = (line: EditableLine, sel: NavSelection | null | undefined) =>
  sel ? line.elements.slice(Math.min(sel.anchor.index, sel.focus.index), Math.max(sel.anchor.index, sel.focus.index)).map((e) => (e.kind === "gap" ? " " : e.text)).join("") : null;
/** x（字の幅 10）の所をダブルクリックして選ばれる文字列 */
function pick(text: string, x: number): string | null {
  const line = lineOf(text);
  const nav = navPress(pageOf(line), 0, [x, 0], 5, "word", null);
  return textOf(line, nav?.selection);
}

it("selects the word under the pointer, without the punctuation after it", () => {
  const text = "lines and words, and each";
  const at = text.indexOf("words") * 10;
  // 語の初めの字の左半分・終わりの字の右半分（いちばん近い境目は、語の外側の端）でも、その語
  for (const x of [at + 1, at + 25, at + 49]) expect(pick(text, x)).toBe("words");
  expect(pick(text, at + 52)).toBe(",");
  expect(pick(text, at + 58)).toBe(",");
  expect(pick(text, at + 62)).toBe(" ");
  expect(pick("Monday, January 12", 30)).toBe("Monday");
  // 数の中の区切り・語の中のアポストロフィは、語の中
  expect(pick("489,000 yen", 35)).toBe("489,000");
  expect(pick("don't stop", 35)).toBe("don't");
  // 行の外（始まりの前・終わりの後ろ）は、端の語
  expect(pick("Hello World.", -3)).toBe("Hello");
  expect(pick("Hello World", 200)).toBe("World");
});

it("selects one word of text written without spaces", () => {
  const text = "師走の候、貴社ますますご清栄のこととお慶び申し上げます。";
  expect(pick(text, text.indexOf("貴社") * 10 + 3)).toBe("貴社");
  expect(pick(text, text.indexOf("貴社") * 10 + 17)).toBe("貴社");
  expect(pick(text, text.indexOf("清栄") * 10 + 12)).toBe("清栄");
  expect(pick(text, text.indexOf("、") * 10 + 5)).toBe("、");
  expect(pick("単価は489,000円（税込）です。", 45)).toBe("489,000");
});

it("groups runs of spaces and of punctuation, and keeps a ligature whole", () => {
  expect(wordUnits(lineOf("a  b... c")).map((u) => `${u.kind}:${u.from}-${u.to}`)).toEqual(["word:0-1", "space:1-3", "word:3-4", "mark:4-7", "space:7-8", "word:8-9"]);
  // 1つの要素が2字（合字）：要素は分けない
  const line = lineOf("o x");
  const ligature = { ...line, elements: [{ ...line.elements[0]!, text: "fi" }, line.elements[1]!, { ...line.elements[2]!, text: "、。" }] } as unknown as EditableLine;
  expect(wordUnits(ligature).map((u) => `${u.kind}:${u.from}-${u.to}`)).toEqual(["word:0-1", "space:1-2", "mark:2-3"]);
  expect(wordUnits(lineOf(""))).toEqual([]);
});

it("moves and deletes by the same words", () => {
  const line = lineOf("one, two  three");
  const stops = (step: 1 | -1, from: number) => {
    const out: number[] = [];
    for (let i = from; out.length < 8; ) {
      const next = wordEdge(line, i, step);
      if (next === i) break;
      out.push((i = next));
    }
    return out;
  };
  // 前へ：語の終わり・記号の終わりで止まる。後ろへ：語の始まり・記号の始まりで止まる（空白は飛ばす）
  expect(stops(1, 0)).toEqual([3, 4, 8, 15]);
  expect(stops(-1, 15)).toEqual([10, 5, 3, 0]);
  expect(wordEdge(line, 1, 1)).toBe(3);
  expect(wordEdge(line, 2, -1)).toBe(0);
  const ja = lineOf("貴社ますます");
  expect(wordEdge(ja, 0, 1)).toBe(2);
  const moved = navMove(pageOf(ja), { page: 0, anchor: { line: 0, index: 6 }, focus: { line: 0, index: 6 } }, -1, true, "word");
  expect(textOf(ja, moved?.selection)).toBe("ます");
});

// 報告の再現（pdf-editor#42）：Chromium で HTML から作った文書の行で、語の上を押す
it.each([
  ["basic-en.pdf", "words", "words"],
  ["letter-ja.pdf", "貴社", "貴社"],
])("picks the word in %s", (file, word, want) => {
  const doc = PdfDocument.load(new Uint8Array(readFileSync(new URL(`../../../packages/core/test/fixtures/layout/${file}`, import.meta.url))));
  const page = new DocumentEditor(doc).page(0);
  const text = (l: EditableLine) => l.elements.map((e) => (e.kind === "gap" ? " " : e.text)).join("");
  const index = page.lines.findIndex((l) => !l.locked && text(l).includes(word));
  const line = page.lines[index]!;
  const first = text(line).indexOf(word);
  // 語の終わりの字の右寄り（いちばん近い境目は語の終わり：前は、後ろのカンマ・続く字まで選んだ）
  const s = line.stops[first + word.length - 1]! * 0.2 + line.stops[first + word.length]! * 0.8;
  const nav = navPress(page, 0, PageEditor.point(line, s, line.baseline), 2, "word", null);
  expect(nav?.selection && nav.selection.anchor.line).toBe(index);
  expect(textOf(line, nav?.selection)).toBe(want);
});
