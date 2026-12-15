// 送りが同じ数字の置換：数字の置き場所を決めている元の微小な字間を保つ。
import { expect, it } from "vitest";
import { changePdfSelection, DocumentEditor, lineText, PdfDocument } from "../src";
import { open } from "./helpers/edit";

const content = "BT /F2 10 Tf 100 700 Td [(year 201) 2 (6) -3 (end)] TJ ET";
const ink = (e: DocumentEditor) => e.page(0).text.chars.map(c => c.matrix.map(x => Math.round(x * 1e6)));
const replace = (e: DocumentEditor, from: number, to: number, text: string) =>
  changePdfSelection(e.page(0), { from: { line: 0, index: from }, to: { line: 0, index: to }, text });

for (const entry of ["selection", "line"] as const) {
  it(`keeps the positions on both sides of an equal-advance digit (${entry})`, () => {
    const doc = open(content);
    const prior = ink(doc);
    const result = entry === "selection" ? replace(doc, 5, 9, "2018") : doc.page(0).replace(0, { from: 5, to: 9, text: "2018" });
    expect(result.changed).toBe(true);
    expect(lineText(doc.page(0).lines[0]!)).toBe("year 2018end");
    expect(ink(doc)).toEqual(prior);
    const saved = new DocumentEditor(PdfDocument.load(doc.doc.rewrite()));
    expect(ink(saved)).toEqual(prior);
    expect(doc.undo()).toBe(true);
    expect(lineText(doc.page(0).lines[0]!)).toBe("year 2016end");
    expect(doc.redo()).toBe(true);
    expect(ink(doc)).toEqual(prior);
  });
}

it("retains the same digit positions after further changes to the line", () => {
  const doc = open(content);
  const prior = ink(doc);
  expect(replace(doc, 8, 9, "7").changed).toBe(true);
  expect(replace(doc, 8, 9, "9").changed).toBe(true);
  expect(replace(doc, 12, 12, "s").changed).toBe(true);
  expect(lineText(doc.page(0).lines[0]!)).toBe("year 2019ends");
  expect(ink(doc).slice(0, prior.length)).toEqual(prior);
});

it("does not hold the following text in place when inserting a digit", () => {
  const doc = open(content);
  const prior = ink(doc);
  expect(replace(doc, 8, 8, "7").changed).toBe(true);
  expect(lineText(doc.page(0).lines[0]!)).toBe("year 20176end");
  expect(ink(doc)[10]![4]! - prior[9]![4]!).toBeGreaterThan(5e6);
});


it("keeps the old word spacing and line breaks of a paragraph", () => {
  const doc = open("BT /F2 10 Tf 100 600 Td [(A ) -40 (6) -40 (de) -60 (f)] TJ 0 -12 Td (small sample) Tj 0 -12 Td (ii) Tj ET");
  const prior = ink(doc);
  expect(replace(doc, 2, 3, "8").changed).toBe(true);
  const read = new DocumentEditor(PdfDocument.load(doc.doc.rewrite()));
  expect(ink(read)).toEqual(prior);
  expect(read.page(0).lines.map(lineText)).toEqual(["A 8def", "small sample", "ii"]);
});

it("still reflows the following letters after a change to the kerning pair", () => {
  const doc = open("BT /F2 10 Tf 100 600 Td [(aaa) 50 (V) 40 (bbb)] TJ ET");
  const prior = ink(doc);
  expect(replace(doc, 3, 4, "A").changed).toBe(true);
  expect(ink(doc)[4]![4]).toBeGreaterThan(prior[4]![4]!);
});

it("does not borrow another digit's position when replacing a gap", () => {
  const doc = open("BT /F2 10 Tf 100 600 Td [(a6) -410 (1b)] TJ ET");
  const page = doc.page(0);
  expect(page.lines[0]!.elements[2]!.kind).toBe("gap");
  const prior = ink(doc);
  expect(page.replace(0, { from: 2, to: 3, text: "8" }).changed).toBe(true);
  expect(ink(doc)[3]![4]).toBeGreaterThan(prior[2]![4]!);
});

it("moves the following digit when the replacement is genuinely wider", () => {
  const doc = open("BT /F2 10 Tf 100 600 Td (666) Tj ET", {
    11: `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 900 700] /FontMatrix [0.001 0 0 0.001 0 0]
      /FirstChar 54 /LastChar 56 /Widths [600 0 900] /CharProcs << /six 12 0 R /eight 13 0 R >>
      /Encoding << /Type /Encoding /Differences [54 /six 56 /eight] >> /Resources << >> >>`,
    12: ["", "600 0 0 0 550 700 d1 0 0 550 700 re f"],
    13: ["", "900 0 0 0 850 700 d1 0 0 850 700 re f"],
  });
  const prior = ink(doc);
  expect(replace(doc, 1, 2, "8").changed).toBe(true);
  expect(lineText(doc.page(0).lines[0]!)).toBe("686");
  expect(ink(doc)[2]![4]! - prior[2]![4]!).toBe(3e6);
});
