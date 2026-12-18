// ページの写し（view.ts）：別の流れへ送る、ページの字・行・段落のただのデータ。写しで答える問い合わせが、PageEditor と
// 同じ答えになり、詰めた字形の輪郭が、元の輪郭に戻ること
import { describe, expect, it } from "vitest";
import { OutlineTable, VIEW_LINE_KEYS, caretPalette, caretRoom, lineText, locateLine, nearestStop, neighbourLine, pageView, paragraphIndex, sameViewLine, textSpacePath, unpackOutline, withoutChars, type Vector } from "../src";
import { HELVETICA, contentOf, edit, lineOf, open } from "./helpers/edit";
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
    expect(embedded.every((i) => byChar.get(i)!.run!.quadratic)).toBe(true);
    expect(new Set(embedded.map((i) => byChar.get(i)!.outline)).size).toBe(2);
    const outlines = new Map(view.outlines);
    expect(outlines.size).toBe(view.outlines.length);
    for (const [i, v] of byChar) {
      const c = page.text.chars[i]!;
      const path = textSpacePath(c.font, c.glyph, "glyf");
      if (!path) expect(v.outline).toBe(-1);
      else expect(unpackOutline(outlines.get(v.outline)!)).toEqual(path);
      expect(v).toMatchObject({ text: c.text, matrix: c.matrix, renderMode: c.renderMode, fillAlpha: c.fillAlpha, hidden: c.hidden });
      // 字形の曲線の次数：埋め込んだ TrueType は2次
      expect(v.run!.quadratic).toBe(!!c.font.trueType);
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

  it("tells when a character past the room only moves the line's last words to the head of the next line, as the edit itself does", () => {
    // 始まりぞろえの段落。いちばん長い行に1字越えて足すと、終わりの語が次の行（短い）の頭へ移るだけ：wrap は段落の行の
    // 終わりの限りで、移った後の次の行はその内。次の行も送る（さらに次の行が変わる）所・後ろに行のない所では、wrap はない
    const c = "BT /F2 10 Tf 100 600 Td (aaa bbb ccc ddd eee) Tj 0 -12 Td (fff ggg) Tj 0 -12 Td (hhh iii jjj kkk) Tj 0 -12 Td (lll) Tj ET";
    const res = "<< /Font << /F2 11 0 R >> >>";
    const adv = (556 / 1000) * 10;
    const seen: string[] = [];
    const lines = open(c, { 11: HELVETICA }, res).page(0).lines.length;
    for (let l = 0; l < lines; l++) {
      for (const where of ["start", "end"] as const) {
        const e = open(c, { 11: HELVETICA }, res);
        const p = e.page(0);
        const at = { line: l, index: where === "start" ? 0 : p.lines[l]!.elements.length };
        const room = caretRoom(p, at, e.encoders, "a", adv)!;
        const fit = Math.floor(room.limit / adv + 1e-9);
        const label = `line ${l} at the ${where}: room ${JSON.stringify(room)}`;
        const before = p.lines.map(lineText);
        e.page(0).edit(at, at, "a".repeat(fit + 1));
        const after = e.page(0).lines;
        const moved = !!after[l + 1] && before[l + 1] !== undefined && after.length === before.length && after.every((x, j) => j === l || j === l + 1 || lineText(x) === before[j]) && lineText(after[l + 1]!).trimEnd().endsWith(before[l + 1]!.trim()) && lineText(after[l + 1]!) !== before[l + 1];
        expect(room.wrap !== undefined, label).toBe(moved);
        if (room.wrap === undefined) continue;
        seen.push(`${l} ${where}`);
        const next = after[l + 1]!;
        expect(next.stops[next.elements.length]!, label).toBeLessThanOrEqual(room.wrap + 1e-6);
      }
    }
    expect(seen).toEqual(["0 start", "0 end"]);
  });

  it("tells when a character past the room would be refused, as the edit itself decides", () => {
    // 幅を1字越えると行が増える段落：下が空いていれば足せる。ページの下の端（1行だけの段落は、ページの反対側の
    // 余白までが幅）なら、編集は断られる
    // （refused "room"）。見本の full は、その編集の答えと同じ（画面は、断られる字を先に映さない）
    const paraResources = "<< /Font << /F2 11 0 R >> >>";
    const adv = (556 / 1000) * 10;
    const stack = (y: number) => `BT /F2 10 Tf 100 ${y} Td (aaa bbb ccc) Tj 0 -12 Td (ddd eee fff) Tj 0 -12 Td (ggg hhh iii) Tj ET`;
    const seen: Record<string, boolean[]> = {};
    for (const [name, c] of [["free", stack(600)], ["bottom", stack(30)], ["alone at the bottom", `BT /F2 10 Tf 100 4 Td (${"aaa bbb ccc ".repeat(6).trim()}) Tj ET`]] as const) {
      const lines = open(c, { 11: HELVETICA }, paraResources).page(0).lines.length;
      for (let l = 0; l < lines; l++) {
        for (const where of ["start", "end"] as const) {
          const e = open(c, { 11: HELVETICA }, paraResources);
          const p = e.page(0);
          const at = { line: l, index: where === "start" ? 0 : p.lines[l]!.elements.length };
          const room = caretRoom(p, at, e.encoders, "a", adv)!;
          const fit = Math.floor(room.limit / adv + 1e-9);
          const label = `${name}: line ${l} at the ${where}: room ${JSON.stringify(room)}`;
          expect(fit, label).toBeLessThan(32);
          const before = p.lines.map(lineText);
          // 幅までは、断られない
          if (fit >= 1) expect(open(c, { 11: HELVETICA }, paraResources).page(0).edit(at, at, "a".repeat(fit)), label).toMatchObject({ changed: true });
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
    // 下が空いていれば、どこに打っても断られない。下の端の段落は、行が増える所で断られる（上の行の頭は、終わりの語が
    // 次の行へ移るだけで、行は増えない）
    expect(seen["free"]).toEqual([false, false, false, false, false, false]);
    expect(seen["bottom"]).toEqual([false, true, false, true, true, true]);
    expect(seen["alone at the bottom"]).toEqual([true, true]);
  });

  it("gives no room past where a growing line would enter a form field, as the edit itself decides (#35)", () => {
    // 見出し「Name:」の右に入力欄。行が伸びるだけで折り返さなくても、欄に入る字は断られる：その手前までが幅で、1字
    // 越えると断られる（画面は、断られる字を先に映さない）
    const objects = {
      30: "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /Rect [120 696 270 712] /AP << /N 31 0 R >> >>",
      31: ["/Type /XObject /Subtype /Form /BBox [0 0 150 16]", "0 G 0.5 0 0 149.5 15.5 re S"] as [string, string],
    };
    const form = () => open("BT /F1 12 Tf 72 700 Td (Name:) Tj ET", objects, undefined, "30 0 R");
    const e = form();
    const adv = (556 / 1000) * 12;
    const at = { line: 0, index: "Name:".length };
    const room = caretRoom(e.page(0), at, e.encoders, "a", adv)!;
    const fit = Math.floor(room.limit / adv + 1e-9);
    expect(room.full).toBe(true);
    expect(fit).toBeLessThan(32);
    if (fit >= 1) expect(form().page(0).edit(at, at, "a".repeat(fit))).toMatchObject({ changed: true });
    expect(form().page(0).edit(at, at, "a".repeat(fit + 1))).toMatchObject({ changed: false, refused: "room" });
  });

  it("reports whether erasing one character stays on the line (room.erase), as the edit itself decides", () => {
    const res = "<< /Font << /F1 11 0 R >> >>";
    const adv = (556 / 1000) * 10;
    // 1. 次の行の頭の語（"da"）が、1字消して空く幅より狭くても、core は後ろから引き上げない：erase は "start"
    const stay = "BT /F1 10 Tf 100 700 Td (aaaa bbbb cccc) Tj 0 -12 Td (da eeee ffff gggg hhhh iiii) Tj 0 -12 Td (jjjj kkkk) Tj ET";
    {
      const e = open(stay, { 11: HELVETICA }, res);
      const p = e.page(0);
      const at = { line: 0, index: p.lines[0]!.elements.length };
      const room = caretRoom(p, at, e.encoders, "a", adv)!;
      expect(room.erase).toBe("start");
      const before = p.lines.slice(1).map(lineText);
      const r = e.page(0).erase(at, -1);
      expect(r.changed).toBe(true);
      expect(e.page(0).lines.slice(1).map(lineText)).toEqual(before);
    }
    // 2. 1字消すと次の行の頭の語（"i"）が前の行へ移る：erase は false
    const pull = "BT /F1 10 Tf 100 700 Td (WWWW WWWW) Tj 0 -12 Td (i WWWW WWW) Tj ET";
    {
      const e = open(pull, { 11: HELVETICA }, res);
      const p = e.page(0);
      const at = { line: 0, index: p.lines[0]!.elements.length };
      const room = caretRoom(p, at, e.encoders, "a", adv)!;
      expect(room.erase).toBe(false);
      const before = p.lines.slice(1).map(lineText);
      const r = e.page(0).erase(at, -1);
      expect(r.changed).toBe(true);
      expect(e.page(0).lines.slice(1).map(lineText)).not.toEqual(before);
    }
    // 3. 両端ぞろえの行（両端を揃えて語の間を広げる）・中央・右寄せ・行頭や空白の後ろ（undefined）
    const justified = "BT /F2 10 Tf 100 700 Td [(aaaa)-1000(bbbb)-1000(cccc)] TJ 0 -12 Td [(dddd)-1000(eeee)-1000(ffff)] TJ 0 -12 Td (gggg hhhh) Tj ET";
    {
      const e = open(justified);
      const p = e.page(0);
      const at = { line: 0, index: p.lines[0]!.elements.length };
      const room = caretRoom(p, at, e.encoders, "a", 6)!;
      expect(room.erase).toBe("justify");
      const before = p.lines.slice(1).map(lineText);
      expect(e.page(0).erase(at, -1).changed).toBe(true);
      expect(e.page(0).lines.slice(1).map(lineText)).toEqual(before);
      expect(caretRoom(open(justified).page(0), { line: 0, index: 0 }, e.encoders, "a", 6)!.erase).toBeUndefined();
      expect(caretRoom(open(justified).page(0), { line: 0, index: 5 }, e.encoders, "a", 6)!.erase).toBeUndefined();
    }
    for (const [label, x0, second, dx, expected] of [
      ["center", 280, "dd eeee ff", 12, "center"],
      ["end", 400, "dd eeee fff", 18, "end"],
    ] as const) {
      const aligned = `BT /F2 10 Tf ${x0} 700 Td (aaaa bbbb cccc) Tj ${dx} -12 Td (${second}) Tj ET`;
      const e = open(aligned);
      const p = e.page(0);
      const at = { line: 0, index: p.lines[0]!.elements.length };
      const room = caretRoom(p, at, e.encoders, "a", 6)!;
      expect(room.erase, label).toBe(expected);
      const before = p.lines.slice(1).map(lineText);
      expect(e.page(0).erase(at, -1).changed, label).toBe(true);
      expect(e.page(0).lines.slice(1).map(lineText), label).toEqual(before);
    }
    // 4. 外観を作り直せない注釈を動かすため、消す編集が断られる（decor）：erase は false
    const linkObjects = {
      30: "<< /Type /Annot /Subtype /Link /Rect [100 685.5 244 708] /QuadPoints [220 708 244 708 220 697.5 244 697.5 100 696 124 696 100 685.5 124 685.5] /Border [0 0 0] /A << /S /URI /URI (https://example.com) >> /AP << /N 31 0 R >> >>",
      31: ["/Type /XObject /Subtype /Form /BBox [100 685.5 244 708]", "1 0 0 rg 220 698 24 0.5 re f 100 686 24 0.5 re f"] as [string, string],
    };
    const linkContent = "BT /F2 10 Tf 100 700 Td (aaaa bbbb cccc dddd eeee) Tj 0 -12 Td (ffff gggg hhhh iiii) Tj ET";
    {
      const e = open(linkContent, linkObjects, undefined, "30 0 R");
      const p = e.page(0);
      const at = { line: 0, index: "aaaa bbbb".length };
      const room = caretRoom(p, at, e.encoders, "a", 6)!;
      expect(room.erase).toBe(false);
      expect(e.page(0).erase(at, -1)).toMatchObject({ changed: false, refused: "decor" });
    }
  });
});

// 写しの字の置き方（ViewRun・kerns）：書き直しが書いた数を、読んだまま渡す（画面が pdf.js と同じ足し方で字を置く）
describe("how a view char was placed", () => {
  const resources = "<< /Font << /F1 11 0 R >> >>";
  const objects = { 11: HELVETICA };
  const widths: Record<string, number> = { A: 667, B: 667, C: 722 };
  const charsOf = (view: ReturnType<typeof pageView>, line = 0) => view.cells.find(([l]) => l === line)![1].flat();

  it("gives the Tm, the sum of the Td moves, and the TJ numbers before each glyph as written", () => {
    const page = open("BT /F1 12 Tf 1 0 0 1 50 60 Tm 10 20 Td 5.5 0 Td [(AB) -250.5 (C) 120 -30 (D)] TJ ET", objects, resources).page(0);
    const chars = page.lines.flatMap((_, l) => charsOf(pageView(page), l));
    expect(chars.map((c) => c.text).join("")).toBe("ABCD");
    const run = chars[0]!.run!;
    expect(run).toEqual({ textMatrix: [1, 0, 0, 1, 50, 60], lineOffset: [15.5, 20], opening: true, start: [0, 0], fontSize: 12, charSpacing: 0, wordSpacing: 0, hScale: 1, rise: 0, quadratic: false });
    expect(chars.every((c) => c.run === run)).toBe(true);
    expect(chars.map((c) => c.order)).toEqual([0, 1, 2, 3]);
    expect(chars.map((c) => c.kerns)).toEqual([[], [], [-250.5], [120, -30]]);
    expect(structuredClone(chars)).toEqual(chars);
  });

  it("marks the later commands of the same line matrix as not opening", () => {
    const page = open("BT /F1 12 Tf 100 700 Td (AB) Tj (CD) Tj 0 -14 Td (EF) Tj ET", objects, resources).page(0);
    const view = pageView(page);
    const runs = view.lines.flatMap((_, l) => charsOf(view, l)).map((c) => [c.text, c.run!.opening, c.run!.textMatrix, c.run!.lineOffset, c.run!.start[0]]);
    expect(runs).toEqual([
      ["A", true, null, [100, 700], 0],
      ["B", true, null, [100, 700], 0],
      ["C", false, null, [100, 700], expect.closeTo((667 + 667) * 0.012, 9)],
      ["D", false, null, [100, 700], expect.closeTo((667 + 667) * 0.012, 9)],
      ["E", true, null, [100, 686], 0],
      ["F", true, null, [100, 686], 0],
    ]);
  });

  it("after an edit, gives the numbers the rewrite wrote (the pen shift of a centred line)", () => {
    const editor = open("BT /F1 12 Tf 100 700 Td (ABBA) Tj ET", objects, resources);
    expect(edit(editor, "ABBA", "BB", "BBC", 0, "center").changed).toBe(true);
    const content = contentOf(editor);
    const written = /\[([^\]]*)\] TJ/.exec(content);
    expect(written, content).not.toBeNull();
    // 書き直しは、行の始まりを字幅の半分だけ戻す数を、最初の字の前に書いた
    const numbers = [...written![1]!.matchAll(/(?<![\w(])-?\d+(\.\d+)?(?![\w)])/g)].map((m) => Number(m[0]));
    expect(numbers.length).toBeGreaterThan(0);
    const chars = charsOf(pageView(editor.page(0)));
    expect(chars.map((c) => c.text).join("")).toBe("ABBCA");
    expect(chars.flatMap((c) => c.kerns!)).toEqual(numbers);
    expect(chars[0]!.kerns![0]).toBe(numbers[0]);
    // pdf.js の足し方（行の始まり＋書いた数と字幅を順に足す）で、写しの字の原点に（計算の端数の範囲で）戻る
    let x = 0;
    for (const [k, c] of chars.entries()) {
      for (const n of c.kerns!) x += (-1 * n * 12) / 1000;
      expect(c.run).toBe(chars[0]!.run);
      expect(c.order).toBe(k);
      expect(c.run!.lineOffset[0] + x).toBeCloseTo(c.matrix[4], 9);
      x += widths[c.text]! * (12 * 0.001);
    }
  });
});
