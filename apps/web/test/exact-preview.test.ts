import { expect, it } from "vitest";
import { paperPreview, type EchoDrawing } from "../src/edit/echo";
import type { RowInk } from "../src/edit/row-ink";

it("does not present an approximate drawing even with no other preview", () => {
  expect(paperPreview(null)).toBeNull();
  const vector = { texts: [], glyphs: [{}], steps: [] } as unknown as EchoDrawing;
  expect(paperPreview(vector)).toBeNull();
  expect(paperPreview({ ...vector, ground: {} as HTMLCanvasElement })).toBeNull();
  expect(paperPreview({ ...vector, steps: [{}] } as unknown as EchoDrawing)).toBeNull();
});

it("keeps the verified row and the separate explicit missing-character stand-in", () => {
  const row = { row: {}, area: {} } as RowInk;
  const temporary = { texts: [{ text: "字" }] } as unknown as EchoDrawing;
  expect(paperPreview(row)).toBe(row);
  expect(paperPreview(temporary)).toBe(temporary);
});
