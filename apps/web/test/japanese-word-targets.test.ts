import { describe, expect, it, vi } from "vitest";
import { locateLine, type EditableLine, type Vector } from "@pdf-editor/core";
import { navPress, wordEdge, type NavPage } from "../src/edit/navigate";

function sample(text: string | readonly string[], axis: Vector = [1, 0]): EditableLine {
  const cells = typeof text === "string" ? [...text] : text;
  const normal: Vector = [-axis[1], axis[0]];
  return {
    line: { text: cells.join(""), rtl: false, size: 10, chars: [], gaps: [], direction: axis, start: 0, end: cells.length * 10, position: 15 },
    direction: axis, normal, baseline: 15, ascent: 8, descent: 2, stops: Array.from({ length: cells.length + 1 }, (_, i) => i * 10), locked: null,
    elements: cells.map((text, i) => ({ kind: "cell", chars: [], text, start: i * 10, advance: 10, lead: 0, blank: /^\s+$/u.test(text) })),
  };
}
const shape = (l: EditableLine): NavPage => ({
  lines: [l], paragraphs: [[0]], paragraphOf: () => 0, locate: (p, reach) => locateLine([l], p, reach), neighbour: () => null,
});
const pick = (l: EditableLine, s: number) => {
  const p: Vector = [s * l.direction[0] + 14 * l.normal[0], s * l.direction[1] + 14 * l.normal[1]];
  const selection = navPress(shape(l), 0, p, 1, "word", null)?.selection;
  return [selection?.anchor.index, selection?.focus.index];
};

describe("word targets on ordinary PDF text", () => {
  it("selects the pressed Japanese word, including the half of a letter beside a boundary", () => {
    for (const axis of [[1, 0], [0, -1]] as const) {
      const l = sample("就業規則", axis);
      expect(pick(l, 17)).toEqual([0, 2]);
      expect(pick(l, 23)).toEqual([2, 4]);
    }
  });
  it("moves and erases to the same word boundaries, not across the unspaced sentence", () => {
    const l = sample("現在の就業規則を確認する。");
    expect(wordEdge(l, 3, 1)).toBe(5);
    expect(wordEdge(l, 5, -1)).toBe(3);
    expect(wordEdge(l, 7, -1)).toBe(5);
    expect(wordEdge(l, 7, 1)).toBe(8);
    expect(wordEdge(l, 0, -1)).toBe(0);
    expect(wordEdge(l, l.elements.length, 1)).toBe(l.elements.length);
  });
  it("keeps the previous selection of spaces and compact Latin codes inside a mixed line", () => {
    const l = sample("就業  ABC-123  規則");
    expect(pick(l, 34)).toEqual([2, 4]);
    expect(pick(l, 64)).toEqual([4, 11]);
    expect(wordEdge(l, 11, -1)).toBe(4);
    expect(wordEdge(l, 2, 1)).toBe(11);
    expect(pick(sample("99.99-X"), 48)).toEqual([0, 7]);
  });
  it("never cuts through one PDF element even when it contains several Japanese characters", () => {
    const l = sample(["就業規", "則", "を", "作", "る"]);
    expect(pick(l, 7)).toEqual([0, 1]);
    expect(pick(l, 17)).toEqual([1, 2]);
    expect(wordEdge(l, 1, -1)).toBe(0);
  });
  it("maps surrogate pairs and element indices without shifting the next word", () => {
    const l = sample(["𠮷", "田", "の", "就", "業", "規", "則"]);
    expect(pick(l, 47)).toEqual([3, 5]);
    expect(wordEdge(l, 5, -1)).toBe(3);
  });
  it("uses only one editable element when a dictionary is unavailable or the run is very long", () => {
    const long = sample("就業規則".repeat(1050));
    expect(wordEdge(long, long.elements.length, -1)).toBe(long.elements.length - 1);
    vi.stubGlobal("Intl", { Segmenter: undefined });
    try {
      const l = sample("現在の就業規則");
      expect(pick(l, 43)).toEqual([4, 5]);
      expect(wordEdge(l, 5, -1)).toBe(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
