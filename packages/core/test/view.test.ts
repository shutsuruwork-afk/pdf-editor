// ページの写し（view.ts）：別の流れへ送る、ページの字・行・段落のただのデータ。写しで答える問い合わせが、PageEditor と
// 同じ答えになり、詰めた字形の輪郭が、元の輪郭に戻ること
import { describe, expect, it } from "vitest";
import { OutlineTable, VIEW_LINE_KEYS, caretPalette, caretRoom, lineText, locateLine, nearestStop, neighbourLine, pageView, paragraphIndex, sameViewLine, textSpacePath, unpackOutline, withoutChars, type Vector } from "../src";
import { HELVETICA, lineOf, open } from "./helpers/edit";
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

  it("gives the caret's glyphs and advances, and how far the line grows before it reflows", () => {
    const editor = open(content, objects, resources);
    const page = editor.page(0);
    const line = lineOf(page, "ABBA");
    const view = pageView(page, undefined, new OutlineTable());
    const table = new OutlineTable();
    const palette = caretPalette(page, line, page.lines[line]!.elements.length, table, editor.encoders)!;
    // 書体で書ける字だけ（この書体は A と B）。送りは字幅 × 字の大きさ、字形はページの字と同じ輪郭
    expect(palette.chars.map(([t]) => t).sort()).toEqual(["A", "B"]);
    const a = palette.chars.find(([t]) => t === "A")![1];
    expect(a.advance).toBeCloseTo((667 / 1000) * 12, 9);
    const first = page.text.chars[page.lines[line]!.line.chars[0]!]!;
    expect(a.matrix.slice(0, 4)).toEqual(first.matrix.slice(0, 4));
    expect(unpackOutline(new Map(palette.outlines).get(a.outline)!)).toEqual(textSpacePath(first.font, first.glyph, "glyf"));
    expect(view.lines.length).toBeGreaterThan(0);
    // 折り返さない幅は、実際の編集と合う：その幅まで打っても、ほかの行は変わらない。1字多く打つと変わる（上限の
    // 32 字まで入るなら、確かめない）
    const two = "BT /F1 12 Tf 100 700 Td [(AB) -500 (BA)] TJ 0 -14 Td (AB) Tj 0 -14 Td [(BA) -500 (AB) -500 (BB)] TJ ET";
    for (const [c, text, where] of [[content, "ABBA", "end"], [content, "ABBA", "start"], [two, "AB BA", "start"], [two, "AB BA", "end"], [two, "AB", "end"]] as const) {
      const e = open(c, objects, resources);
      const p = e.page(0);
      const l = lineOf(p, text);
      const index = where === "start" ? 0 : p.lines[l]!.elements.length;
      const pal = caretPalette(p, l, index, new OutlineTable(), e.encoders)!;
      const adv = pal.chars.find(([t]) => t === "A")![1].advance;
      const room = pal.room!;
      const others = (q: typeof p, skip: number) => q.lines.filter((_, i) => i !== skip).map(lineText);
      const typed = (k: number) => {
        const f = open(c, objects, resources);
        const at = { line: l, index };
        f.page(0).edit(at, at, "A".repeat(k));
        const after = f.page(0);
        return { others: others(after, after.lines.findIndex((x) => lineText(x).includes("A".repeat(k) + (where === "start" ? text.slice(0, 1) : "")) || lineText(x).startsWith(text + "A".repeat(k)))), count: after.lines.length };
      };
      const fit = Math.floor(room.limit / adv + 1e-9);
      const label = `${text} at the ${where}: room ${JSON.stringify(room)}`;
      if (fit >= 1) expect(typed(fit), label).toEqual({ others: others(p, l), count: p.lines.length });
      if (fit < 32) expect(typed(fit + 1), label).not.toEqual({ others: others(p, l), count: p.lines.length });
    }
    // 組み直す段落（標準の書体：字形は送らないが、幅の決め方は同じ）。いちばん長い行の頭に足すと、終わりの語が次の行へ
    // 移る（幅 0）。最後の行の頭には、いちばん長い行に届くまで足せる（その先は、終わりの語が次の行へ）
    const para = "BT /F2 10 Tf 100 600 Td (aaa bbb ccc) Tj 0 -12 Td (ddd eee fff) Tj 0 -12 Td (ggg hhh) Tj ET";
    const paraResources = "<< /Font << /F2 11 0 R >> >>";
    for (const [text, where] of [["aaa bbb ccc", "start"], ["ggg hhh", "start"]] as const) {
      const e = open(para, { 11: HELVETICA }, paraResources);
      const p = e.page(0);
      const l = lineOf(p, text);
      const index = where === "start" ? 0 : p.lines[l]!.elements.length;
      const adv = (556 / 1000) * 10;
      const room = caretRoom(p, { line: l, index }, e.encoders, "a", adv)!;
      const fit = Math.floor(room.limit / adv + 1e-9);
      expect(fit, `${text} at the ${where}`).toBeLessThan(32);
      const typed = (k: number) => {
        const f = open(para, { 11: HELVETICA }, paraResources);
        f.page(0).edit({ line: l, index }, { line: l, index }, "a".repeat(k));
        return f.page(0).lines.filter((_, i) => i !== l).map(lineText);
      };
      const before = p.lines.filter((_, i) => i !== l).map(lineText);
      if (fit >= 1) expect(typed(fit)).toEqual(before);
      expect(typed(fit + 1)).not.toEqual(before);
    }
  });

  it("tells when a character past the room would be refused, as the edit itself decides", () => {
    // 幅を1字越えると行が増える段落：下が空いていれば足せる。ページの下の端（1行だけの段落は、ページの反対側の
    // 余白までが幅）でも、足した行は、続きのページへ行く。続きのページを足せないページ（ページ木の中の場所が
    // 読めない：/Parent がない）では、編集は断られる
    // （refused "room"）。見本の full は、その編集の答えと同じ（画面は、断られる字を先に映さない）
    const paraResources = "<< /Font << /F2 11 0 R >> >>";
    const adv = (556 / 1000) * 10;
    const stack = (y: number) => `BT /F2 10 Tf 100 ${y} Td (aaa bbb ccc) Tj 0 -12 Td (ddd eee fff) Tj 0 -12 Td (ggg hhh iii) Tj ET`;
    const seen: Record<string, boolean[]> = {};
    const alone = `BT /F2 10 Tf 100 4 Td (${"aaa bbb ccc ".repeat(6).trim()}) Tj ET`;
    const cases = [["free", stack(600), true], ["bottom", stack(30), true], ["alone at the bottom", alone, true], ["bottom, no page to add", stack(30), false], ["alone at the bottom, no page to add", alone, false]] as const;
    for (const [name, c, parent] of cases) {
      const lines = open(c, { 11: HELVETICA }, paraResources, parent).page(0).lines.length;
      for (let l = 0; l < lines; l++) {
        for (const where of ["start", "end"] as const) {
          const e = open(c, { 11: HELVETICA }, paraResources, parent);
          const p = e.page(0);
          const at = { line: l, index: where === "start" ? 0 : p.lines[l]!.elements.length };
          const room = caretRoom(p, at, e.encoders, "a", adv)!;
          const fit = Math.floor(room.limit / adv + 1e-9);
          const label = `${name}: line ${l} at the ${where}: room ${JSON.stringify(room)}`;
          expect(fit, label).toBeLessThan(32);
          const before = p.lines.map(lineText);
          // 幅までは、断られない
          if (fit >= 1) expect(open(c, { 11: HELVETICA }, paraResources, parent).page(0).edit(at, at, "a".repeat(fit)), label).toMatchObject({ changed: true });
          const r = e.page(0).edit(at, at, "a".repeat(fit + 1));
          expect(room.full ?? false, label).toBe(r.refused === "room");
          if (room.full) {
            expect(r, label).toMatchObject({ changed: false, refused: "room" });
            expect(e.page(0).lines.map(lineText), label).toEqual(before);
            expect(e.canUndo, label).toBe(false);
          } else expect(r, label).toMatchObject({ changed: true });
          (seen[name] ??= []).push(room.full ?? false);
        }
      }
    }
    // 下が空いていれば、どこに打っても断られない。下の端の段落も、断られない（足した行は、続きのページへ）
    expect(seen["free"]).toEqual([false, false, false, false, false, false]);
    expect(seen["bottom"]).toEqual([false, false, false, false, false, false]);
    expect(seen["alone at the bottom"]).toEqual([false, false]);
    // 続きのページを足せないページの、下の端の段落は、行が増える所で断られる（上の行の頭は、終わりの語が次の行へ
    // 移るだけで、行は増えない）
    expect(seen["bottom, no page to add"]).toEqual([false, true, false, true, true, true]);
    expect(seen["alone at the bottom, no page to add"]).toEqual([true, true]);
  });

  it("stops before a line that cannot wrap would leave the page, as the edit itself decides", () => {
    // 折り返せない行：切れ目のない1語（段落として組むが、語は割れない）と、行の中だけを書き換える行（次の行が
    // 0.5° 傾いた段落は、組み直せない）。伸びた行の字がページ（幅 600）の外へ出る編集は、断られる（refused "room"、
    // outside・grown）：見本の幅は、その手前まで（画面は、断られる字を先に映さない）
    const paraResources = "<< /Font << /F2 11 0 R >> >>";
    const adv = (556 / 1000) * 10;
    const [c, s] = [Math.cos(Math.PI / 360), Math.sin(Math.PI / 360)];
    const word = `BT /F2 10 Tf 100 700 Td (${"a".repeat(80)}) Tj ET`;
    const tilted = `BT /F2 10 Tf 1 0 0 1 400 700 Tm (aaaa bbbb cccc dddd eeee) Tj ${c} ${s} ${-s} ${c} 400 688 Tm (gggg hhhh) Tj ET`;
    for (const [name, content, fits] of [["a word", word, 9], ["a line edited in place", tilted, 14]] as const) {
      for (const where of ["start", "end"] as const) {
        const e = open(content, { 11: HELVETICA }, paraResources);
        const p = e.page(0);
        const at = { line: 0, index: where === "start" ? 0 : p.lines[0]!.elements.length };
        const room = caretRoom(p, at, e.encoders, "a", adv)!;
        const label = `${name} at the ${where}: room ${JSON.stringify(room)}`;
        expect([Math.floor(room.limit / adv + 1e-9), room.full], label).toEqual([fits, true]);
        const before = p.lines.map(lineText);
        expect(open(content, { 11: HELVETICA }, paraResources).page(0).edit(at, at, "a".repeat(fits)), label).toMatchObject({ changed: true });
        expect(e.page(0).edit(at, at, "a".repeat(fits + 1)), label).toMatchObject({ changed: false, refused: "room", outside: true, grown: true });
        expect([e.page(0).lines.map(lineText), e.canUndo], label).toEqual([before, false]);
      }
    }
    // 矩形でない切り抜きの中の1行：そのままなら、段落として組める（何も足さない計画に、差し支えはない）。頭に字を
    // 足すと、行の字が動く：切り抜きの中に収まるかを確かめられない（組み直せない：clip）ので、編集は、行の中の編集に
    // 替わり、行が、その場で伸びる。見本の幅も、同じ道で決める：ページの外へ出る手前まで（14 字）で、次の字は断られる
    // （前は、足して初めて組み直せなくなる行を、折り返す行として見本を作り、断られる字を先に映していた：issue1453）
    const windowed = `q 390 690 m 600 690 l 600 704 l 390 706 l h W n BT /F2 10 Tf 400 700 Td (aaaa bbbb cccc dddd eeee) Tj ET Q`;
    const e = open(windowed, { 11: HELVETICA }, paraResources);
    const p = e.page(0);
    const at = { line: 0, index: 0 };
    const room = caretRoom(p, at, e.encoders, "a", adv)!;
    expect([Math.floor(room.limit / adv + 1e-9), room.anchor, room.full], JSON.stringify(room)).toEqual([14, "start", true]);
    expect(open(windowed, { 11: HELVETICA }, paraResources).page(0).edit(at, at, "a".repeat(14))).toMatchObject({ changed: true });
    expect(e.page(0).edit(at, at, "a".repeat(15))).toMatchObject({ changed: false, refused: "room", outside: true, grown: true });
  });
});
