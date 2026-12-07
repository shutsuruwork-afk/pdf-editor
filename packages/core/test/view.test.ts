// ページの写し（view.ts）：別の流れへ送る、ページの字・行・段落のただのデータ。写しで答える問い合わせが、PageEditor と
// 同じ答えになり、詰めた字形の輪郭が、元の輪郭に戻ること
import { describe, expect, it } from "vitest";
import { OutlineTable, VIEW_LINE_KEYS, locateLine, nearestStop, neighbourLine, pageView, paragraphIndex, sameViewLine, textSpacePath, unpackOutline, withoutChars, type Vector } from "../src";
import { HELVETICA, open } from "./helpers/edit";
import { empty, font as trueTypeFont, simple, square } from "./helpers/truetype";

const str = (b: Uint8Array) => String.fromCharCode(...b);

describe("page views", () => {
  const A = simple([square(10, 0, 600, 700)]);
  const B = simple([square(20, 0, 560, 700), square(100, 100, 200, 200)]);
  const objects = {
    10: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 66 /Widths [667 667] /Encoding /WinAnsiEncoding /FontDescriptor 12 0 R >>",
    11: HELVETICA,
    12: "<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 14 0 R >>",
    14: ["", str(trueTypeFont({ glyphs: [empty, A, B], advances: [500, 667, 667], cmap: [[3, 1, { 65: 1, 66: 2 }]], post: [".notdef", "A", "B"] }))] as [string, string],
  };
  const content = "BT /F1 12 Tf 100 700 Td (ABBA) Tj 0 -14 Td (BA AB) Tj ET BT /F2 10 Tf 100 600 Td (Other paragraph) Tj ET";
  const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";

  it("packs each glyph outline once and unpacks it to the same path", () => {
    const page = open(content, objects, resources).page(0);
    const view = pageView(page);
    // 同じ書体の同じ字形は、1つの輪郭
    // 要素ごとの字：ページの字と同じ並び
    const byChar = new Map<number, (typeof view.cells)[number][1][number][number]>();
    for (const [l, cells] of view.cells) page.lines[l]!.elements.forEach((e, k) => (e.kind === "cell" ? e.chars : []).forEach((c, j) => byChar.set(c, cells[k]![j]!)));
    expect(view.cells.map(([l]) => l)).toEqual([...page.lines.keys()]);
    const embedded = page.text.chars.flatMap((c, i) => (c.font.trueType && c.text !== " " && byChar.has(i) ? [i] : []));
    expect(embedded.length).toBe(8);
    expect(new Set(embedded.map((i) => byChar.get(i)!.outline)).size).toBe(2);
    const outlines = new Map(view.outlines);
    expect(outlines.size).toBe(view.outlines.length);
    for (const [i, v] of byChar) {
      const c = page.text.chars[i]!;
      const path = textSpacePath(c.font, c.glyph, "glyf");
      if (!path) expect(v.outline).toBe(-1);
      else expect(unpackOutline(outlines.get(v.outline)!)).toEqual(path);
      expect(v).toMatchObject({ text: c.text, matrix: c.matrix, renderMode: c.renderMode, fillAlpha: c.fillAlpha, hidden: c.hidden });
    }
    // 行は、字の番号を外したもの
    view.lines.forEach((l, i) => {
      expect(l).toEqual(withoutChars(page.lines[i]!));
      expect(l.line.chars).toEqual([]);
      expect(l.elements.every((e) => e.kind === "gap" || e.chars.length === 0)).toBe(true);
    });
    // 構造化複製で送れる（関数・書体のオブジェクトを含まない）
    expect(structuredClone(view)).toEqual(view);
  });

  it("sends each outline once per table, and only the chars of the lines asked for", () => {
    const page = open(content, objects, resources).page(0);
    const table = new OutlineTable();
    const first = pageView(page, [0], table);
    expect(first.cells.map(([l]) => l)).toEqual([0]);
    const ids = new Set(first.outlines.map(([id]) => id));
    expect(ids.size).toBeGreaterThan(0);
    // 同じ表から作る次の写しは、もう送った輪郭を入れない（番号は同じ）
    const again = pageView(page, undefined, table);
    expect(again.outlines.some(([id]) => ids.has(id))).toBe(false);
    for (const [l, cells] of again.cells)
      page.lines[l]!.elements.forEach((e, k) => (e.kind === "cell" ? e.chars : []).forEach((c, j) => expect(cells[k]![j]!.outline).toBe(table.id(page.text.chars[c]!.font, page.text.chars[c]!.glyph))));
  });

  it("tells unchanged lines apart from changed ones, comparing every field", () => {
    const e = open(content, objects, resources);
    const before = pageView(e.page(0));
    // 同じ行は同じ
    before.lines.forEach((l) => expect(sameViewLine(l, structuredClone(l))).toBe(true));
    // 比べる項目が、行の項目のすべて（項目が増えたら、sameViewLine も直す）
    const line = e.page(0).lines[0]!;
    const cell = line.elements.find((x) => x.kind === "cell")!;
    expect(Object.keys(line).sort()).toEqual([...VIEW_LINE_KEYS.line].sort());
    expect(Object.keys(line.line).sort()).toEqual([...VIEW_LINE_KEYS.textLine].sort());
    expect(Object.keys(cell).sort()).toEqual([...VIEW_LINE_KEYS.cell].sort());
    // 1つの項目でも違えば、違う
    const l = before.lines[0]!;
    const c = l.elements[0]!;
    expect(sameViewLine(l, { ...l, baseline: l.baseline + 0.001 })).toBe(false);
    expect(sameViewLine(l, { ...l, line: { ...l.line, size: l.line.size + 1 } })).toBe(false);
    expect(sameViewLine(l, { ...l, elements: [{ ...c, start: c.start + 0.5 }, ...l.elements.slice(1)] })).toBe(false);
    expect(sameViewLine(l, { ...l, elements: [c.kind === "cell" ? { ...c, text: "Z" } : c, ...l.elements.slice(1)] })).toBe(false);
    // 編集すると、編集した行は変わり、ほかの行はそのまま
    const target = e.page(0).lines.findIndex((x) => x.line.text === "ABBA");
    const edited = e.page(0).replace(target, { from: 0, to: 0, text: "A" });
    expect(edited.changed).toBe(true);
    const after = pageView(e.page(0));
    expect(after.lines.map((x) => before.lines.some((y) => sameViewLine(x, y)))).toEqual(after.lines.map((x) => x.line.text !== "AABBA"));
  });

  it("answers point and caret queries the same as the page editor", () => {
    const page = open(content, objects, resources).page(0);
    const view = pageView(page);
    const points: Vector[] = [];
    for (let x = 90; x <= 230; x += 7) for (let y = 590; y <= 712; y += 3) points.push([x, y]);
    for (const p of points) {
      for (const reach of [0, 2, Infinity]) expect(locateLine(view.lines, p, reach)).toEqual(page.locate(p, reach));
      view.lines.forEach((l, i) => expect(nearestStop(l, p)).toBe(page.nearestStop(i, p)));
    }
    view.lines.forEach((l, i) => {
      for (const step of [1, -1] as const) for (const s of [90, 120, 200]) expect(neighbourLine(view.lines, i, step, s)).toEqual(page.neighbour(i, step, s));
      expect(paragraphIndex(view.paragraphs, i)).toBe(page.paragraphOf(i));
    });
  });
});
