// 読み取り用文字層：配置の区切りが実際の段落・行・語を変えないことを調べる。サーバーでの描画では、次の空き時間の仕事は走らない。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { EditableLine } from "@pdf-editor/core";
import { TextLayer } from "../src/edit/TextLayer";

function row(text: string): EditableLine {
  const cells = [...text];
  return {
    line: { text, rtl: false, size: 10, chars: [], gaps: [], direction: [1, 0], start: 0, end: cells.length, position: 10 },
    direction: [1, 0], normal: [0, 1], baseline: 10, ascent: 8, descent: 2, locked: null,
    stops: Array.from({ length: cells.length + 1 }, (_, i) => i),
    elements: cells.map((c, i) => ({ kind: "cell", chars: [], text: c, start: i, advance: 1, lead: 0, blank: c === " " })),
  };
}

function first(labels: string[], paragraphs: number[][]) {
  return renderToStaticMarkup(createElement(TextLayer, {
    lines: labels.map(row), paragraphs, pending: false, page: 0, a: 1, b: 0, c: 0, d: 1, e: 0, f: 0,
  }));
}

it("retains one semantic paragraph even when its rows span several internal groups", () => {
  const labels = Array.from({ length: 36 }, () => "X");
  const order = Array.from({ length: 36 }, (_, i) => 35 - i);
  const html = first(labels, [order]);
  expect(html).toContain("data-complete=");
  expect([...html.matchAll(/role="paragraph"/g)]).toHaveLength(1);
  expect([...html.matchAll(/data-text-line="(\d+)"/g)].map(m => +m[1]!)).toEqual(order);
});

it("preserves empty paragraphs and puts orphan rows after paragraphs in source order", () => {
  const html = first(["A", "B", "C", "D"], [[], [3], [1, 0]]);
  expect(html).toContain('data-text-paragraph="0"></div>');
  expect([...html.matchAll(/data-text-line="(\d+)"/g)].map(m => +m[1]!)).toEqual([3, 1, 0, 2]);
  expect([...html.matchAll(/role="paragraph"/g)]).toHaveLength(3);
});

it("keeps the original small first slice: a long input row does not pull in the next one", () => {
  const html = first(["w".repeat(500), "next"], [[0], [1]]);
  expect(html).toContain(">" + "w".repeat(500) + "<");
  expect(html).not.toContain(">next<");
  expect(html).not.toContain("data-complete=");
});

it("creates no empty accessibility wrappers for unread rows in a partially built page", () => {
  const labels = Array.from({ length: 400 }, (_, i) => "StationNumber" + i);
  const html = first(labels, labels.map((_, i) => [i]));
  expect(html).not.toContain("data-complete=");
  const groups = [...html.matchAll(/data-text-paragraph="(\d+)"/g)].map(m => m[1]);
  const lines = [...html.matchAll(/data-text-line="(\d+)"/g)].map(m => m[1]);
  expect(groups).toEqual(lines);
  expect(groups[0]).toBe("0");
  expect(groups).not.toContain("399");
});
