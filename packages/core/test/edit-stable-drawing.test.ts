import { expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfRef, PdfStream, TextExtractor, parseContent } from "../src";
import { editingReader, pageProgram } from "../src/content/program";
import { jointShifts, type JointFlow, type JointTier } from "../src/edit/flow";
import { pageGraphics, readGraphics } from "../src/edit/graphics";
import { enc } from "./helpers/build";
import { build } from "./helpers/edit";

it("後ろの文字だけ変わった図形の範囲と、後ろの Q で動かせなくなった図形を読み分ける", () => {
  const doc = PdfDocument.load(build(""));
  const reader = editingReader(new TextExtractor(doc));
  const page = doc.getPages()[0]!.dict;
  const art = Array.from({ length: 60 }, (_, i) => `${i} 2 4 20 re f\n`).join("");
  const text = "BT /F1 12 Tf (Text) Tj ET";
  let first;
  for (const [i, body] of [
    art + text, art + text.replace("Text", "A new string"), art + text + " Q",
    "q " + art + "Q " + text, "q 2 0 0 1 20 15 cm " + art + "Q " + text, art + text,
  ].entries()) {
    const bytes = enc(body);
    doc.setObject(new PdfRef(4, 0), new PdfStream(new PdfDict(), bytes, 0));
    const extracted = reader.page(page);
    const got = pageGraphics(reader, extracted, pageProgram(reader, bytes));
    const plain = new TextExtractor(doc).page(page);
    expect(got).toStrictEqual(readGraphics(plain, parseContent(bytes), 0));
    if (i === 0) first = got.carriers;
    if (i === 1) expect(got.carriers).toBe(first);
    if (i === 2) expect(got.carriers.every((c) => !c.movable)).toBe(true);
  }
});

it("同じ部品が複数の層から見えるとき、送りの最大値と初めの境目を保つ", () => {
  const tier = (bottom: number, up: number, level: number): JointTier => ({
    floor: -Infinity, props: [], slack: -Infinity, up, down: Infinity, bottom,
    lines: [1], shapes: [2], images: [3], annotations: [4], stretched: [{ shape: 5, level }],
  });
  for (const bottom of [100, 70, 160]) {
    const f: JointFlow = {
      cut: 100, bottom, own: [], limit: Infinity, stop: "page", limitOf: null,
      tiers: [tier(110, 17, 30), tier(120, 4, 45)],
    };
    const out = jointShifts([f])!;
    const shift = Math.max(bottom - 100, -4);
    for (const [i, map] of [out.lines, out.shapes, out.images, out.annotations].entries()) {
      expect([...map]).toEqual(shift ? [[i + 1, shift]] : []);
    }
    expect([...out.stretched]).toEqual(shift ? [[5, { level: 30, by: shift }]] : []);
  }
});
