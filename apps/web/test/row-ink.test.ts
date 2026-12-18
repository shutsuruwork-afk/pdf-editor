import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DocumentEditor, PdfDocument, type EditableLine, type PathSegment, type ViewChar } from "@pdf-editor/core";
import type { PageView } from "../src/edit/client";
import { lineQuad } from "../src/edit/lines";
import { paintRow, prepareRow, rowInk } from "../src/edit/row-ink";
import { surface, textOnly } from "../src/edit/text-only";
import type { PageGeometry } from "../src/view/PdfView";
import { makePdf } from "./helpers/app";

function page(extra = "", entry = "", before = "") {
  return new DocumentEditor(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 80] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> ${entry} >>`,
    { dict: "", stream: `${before} BT /F 10 Tf 10 40 Td (AB) Tj ET\n${extra}` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Annot /Subtype /Text /Rect [32 38 36 42] /Contents (a) >>",
  ]))).page(0);
}

it("excludes a white occluder, a clipping path and an annotation even on white paper", () => {
  expect(textOnly(page())).toBe(true);
  expect(surface(page())).toBe("single");
  expect(surface(page("1 g 21 38 20 12 re f"))).toBe("obstructed");
  expect(surface(page("1 g BT /F 14 Tf 24 36 Td (C) Tj ET"))).toBe("obstructed");
  expect(surface(page("1 1 1 rg BT /F 14 Tf 24 40 Td (C) Tj ET"))).toBe("obstructed");
  expect(surface(page("", "", "0 0 24 80 re W n"))).toBe("obstructed");
  expect(surface(page("1 g 21 2 20 12 re f"))).toBeUndefined();
  expect(surface(page("", "", "1 g 21 38 20 12 re f 0 g"))).toBeUndefined();
  expect(textOnly(page("1 g 32 38 20 12 re f"))).toBe(false);
  expect(textOnly(page("", "", "0 0 32 80 re W n"))).toBe(false);
  expect(textOnly(page("", "/Annots [6 0 R]"))).toBe(false);
});

it("checks the order of a foreground figure on the affected line, not on the first line only", () => {
  const second = "BT /F 10 Tf 10 16 Td (CD) Tj ET";
  const mask = "1 g 25 14 10 12 re f 0 g";
  const before = page(mask + " " + second);
  const after = page(second + " " + mask);
  expect(before.lines).toHaveLength(2);
  expect(surface(before, [1])).toBeUndefined();
  expect(surface(after, [0])).toBeUndefined();
  expect(surface(after, [1])).toBe("obstructed");
  expect(surface(page("0 0 24 24 re W n " + second), [1])).toBe("obstructed");
  expect(surface(after, [0, 1])).toBe("obstructed");
  expect(surface({ get text() { throw new Error("bad reader"); } } as unknown as ReturnType<typeof page>)).toBe("obstructed");
});

const path = (u: number): PathSegment[] => [
  { op: "move", x: 0, y: 0 }, { op: "line", x: u, y: 0 },
  { op: "curve", x1: u, y1: 0.4, x2: u * 2 / 3, y2: 0.6, x: 0, y: 0.6 },
];
const paths = [path(0.7), path(0.4), path(0.3)];

function view(seq: number[], change: Partial<ViewChar> = {}, outlines = paths): PageView {
  const line = {
    elements: seq.map(() => ({ kind: "cell", text: "A" })), line: { size: 10 }, direction: [1, 0],
    normal: [0, -1], baseline: -40, ascent: 8, descent: 2, stops: [...seq, 0].map((_, i) => 10 + i * 10),
  } as unknown as EditableLine;
  return {
    surface: "single", lines: [line],
    cellChars: (_: number, i: number): ViewChar[] => [{
      text: "A", matrix: [10, 0, 0, 10, 10 + i * 10, 40], fill: { space: "DeviceGray", values: [0], resource: null },
      outline: seq[i]!, fillAlpha: 1, hidden: false, renderMode: 0, ...change,
    }],
    outline: (ch: ViewChar) => outlines[ch.outline],
  } as unknown as PageView;
}

/** at：インクの画素（first は帯の左上の1つだけ。second・last は、左上の黒い字の画素に加えて、2つ目・最後の画素） */
function canvas(ink: number, at: "first" | "second" | "last" = "first") {
  const ctx = {
    fillRect: vi.fn(), translate: vi.fn(), scale: vi.fn(), save: vi.fn(), restore: vi.fn(), setTransform: vi.fn(), transform: vi.fn(), fill: vi.fn(), resetTransform: vi.fn(), drawImage: vi.fn(),
    beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), putImageData: vi.fn(),
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      const pixels = new Uint32Array(w * h).fill(0xffffffff);
      pixels[0] = at === "first" ? ink : 0xff000000;
      if (at !== "first") pixels[at === "last" ? w * h - 1 : 1] = ink;
      return { data: new Uint8ClampedArray(pixels.buffer) };
    },
  };
  // 画面の大きさは画素と少し違う（ブラウザが伸び縮みさせる）：映しは、ページの画と同じ大きさの面に描いて重ねる
  const target = { width: 100, height: 80, getBoundingClientRect: () => ({ width: 100.25, height: 80.25 }), getContext: vi.fn(() => ctx) };
  return { ctx, target: target as unknown as HTMLCanvasElement };
}

function fixture(ink = 0xff000000, at: "first" | "second" | "last" = "first") {
  const source = canvas(ink, at).target;
  const geometry: PageGeometry = { canvas: () => source, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  const before = view([0, 1]);
  const quad = lineQuad(before.lines[0]!);
  prepareRow(before, 0, geometry);
  const after = view([0, 0, 1]);
  return { source, quad, geometry, after, preview: (v = after) => rowInk(v, 0, quad, geometry) };
}

const quadTo = vi.fn();
beforeEach(() => {
  vi.stubGlobal("window", { devicePixelRatio: 1 });
  vi.stubGlobal("Path2D", class { moveTo = vi.fn(); lineTo = vi.fn(); quadraticCurveTo = quadTo; closePath = vi.fn(); bezierCurveTo = vi.fn(); });
  vi.stubGlobal("document", { createElement: () => canvas(0xff000000).target });
});
afterEach(() => { vi.unstubAllGlobals(); });

it("paints precisely the supplied glyphs on an opaque surface only after matching the entire source", () => {
  const { preview } = fixture();
  const ink = preview()!;
  expect(ink).not.toBeNull();
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  expect(target.getContext).toHaveBeenCalledWith("2d", { alpha: false, willReadFrequently: true });
  expect(ctx.translate.mock.calls).toEqual([[10, 40], [0, 0], [16, 0], [32, 0]]);
  expect(ctx.scale.mock.calls).toEqual([[1, -1], [10 / 16, 10 / 16], [16, -16], [16, -16], [16, -16]]);
  expect(ctx.fill).toHaveBeenCalledTimes(3);
  expect(paintRow(target, preview()!)).toBe(true);
  expect(ctx.fill).toHaveBeenCalledTimes(3);
  expect(paintRow(target, preview(view([0, 1, 1]))!)).toBe(true);
  expect(ctx.fill).toHaveBeenCalledTimes(6);
  expect(quadTo).toHaveBeenCalled();
  expect(preview(view([0]))).not.toBeNull();
  expect(fixture(0xff000001, "last").preview()).toBeNull();
  vi.stubGlobal("document", { createElement: () => canvas(0xffffffff).target });
  expect(fixture(0xffffffff).preview()).toBeNull();
});

it("shows only the band and its ring when the page picture is not scaled on screen, copying their pixels from a surface of the page's size", () => {
  const source = { ...canvas(0xff000000).target, getBoundingClientRect: () => ({ width: 100, height: 80 }) } as HTMLCanvasElement;
  const geometry: PageGeometry = { canvas: () => source, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  const before = view([0, 1]);
  expect(prepareRow(before, 0, geometry)).toBe(true);
  const ink = rowInk(view([0, 0, 1]), 0, lineQuad(before.lines[0]!), geometry)!;
  expect(ink).not.toBeNull();
  const { x, y, w, h } = ink.basis.box;
  // 帯のまわり2画素（画の端で切る）
  const x0 = Math.max(0, x - 2), y0 = Math.max(0, y - 2);
  const band = { x: x0, y: y0, w: Math.min(100, x + w + 2) - x0, h: Math.min(80, y + h + 2) - y0 };
  expect(ink.band).toEqual(band);
  expect(band.h).toBe(h + 4);
  expect(ink.place).toEqual({ left: x0 - x, top: -2, width: band.w, height: band.h });
  // 描くのは画面に置かない面（ページの画と同じ大きさ）。見せる面は帯とまわりの大きさで、画素の値を写す
  const work = canvas(0);
  vi.stubGlobal("document", { createElement: () => work.target });
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  expect(work.ctx.fill).toHaveBeenCalledTimes(3);
  expect(ctx.fill).not.toHaveBeenCalled();
  expect([target.width, target.height]).toEqual([band.w, band.h]);
  expect(ctx.putImageData).toHaveBeenCalledWith(expect.anything(), 0, 0);
});

it("does not reuse a proof for the next page, another line, resolution, grid, quad or revision", () => {
  const { after, geometry, quad } = fixture();
  expect(rowInk(after, 0, quad, { ...geometry, canvas: () => canvas(0xff000000).target })).toBeNull();
  expect(rowInk(after, 0, quad, { ...geometry, rendered: 2 })).toBeNull();
  expect(rowInk(after, 1, quad, geometry)).toBeNull();
  expect(rowInk(after, 0, quad, { ...geometry, toView: [1, 0, 0, -1, 1, 80] })).toBeNull();
  expect(rowInk(after, 0, quad.slice(1), geometry)).toBeNull();
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  expect(rowInk(after, 0, quad, geometry)).toBeNull();
});

it("recognizes a proportional row without rounding the real pen positions", () => {
  const variable = (seq: number[], xs: number[]) => {
    const row = view(seq);
    return { ...row, cellChars: (_: number, i: number) => {
      const ch = row.cellChars(0, i)![0]!;
      return [{ ...ch, matrix: [10, 0, 0, 10, xs[i], 40] }];
    } } as unknown as PageView;
  };
  const { geometry, quad } = fixture();
  prepareRow(variable([0, 1], [10, 17.6875]), 0, geometry);
  const ink = rowInk(variable([0, 0, 1], [10, 17.6875, 25.375]), 0, quad, geometry)!;
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  expect(ctx.translate.mock.calls).toEqual([[10, 40], [0, 0], [12.3, 0], [24.6, 0]]);
  expect(rowInk(variable([0, 0, 1], [10, 17.6875, 17]), 0, quad, geometry)).toBeNull();
  expect(rowInk(variable([0, 0, 1], [10, 17.6875, 32]), 0, quad, geometry)).toBeNull();
});

it("moves the runway and its two-pixel clearance with each quarter turn, never with a shear", () => {
  const { geometry, quad, after } = fixture();
  const turns: PageGeometry["toView"][] = [[0, 1, 1, 0, 0, 0], [-1, 0, 0, 1, 100, 0], [0, -1, -1, 0, 100, 80]];
  for (const toView of turns) {
    const rotated = { ...geometry, toView };
    prepareRow(view([0, 1]), 0, rotated);
    const ink = rowInk(after, 0, quad, rotated);
    expect(ink).not.toBeNull();
    expect(ink!.area.width > ink!.area.height).toBe(toView[0] !== 0);
  }
  const skewed: PageGeometry = { ...geometry, toView: [1, 0, 0.05, -1, 0, 80] };
  prepareRow(view([0, 1]), 0, skewed);
  expect(rowInk(after, 0, quad, skewed)).toBeNull();
});

it("does not turn a change of shape, letter order, unknown glyph, opacity or color into a simple insertion", () => {
  const { preview } = fixture();
  for (const edit of [[0, 1], [1, 0, 0], [0, 2, 1], [0, 1, 0, 1], []]) expect(preview(view(edit))).toBeNull();
  expect(preview(view([0, 1, 0], {}, [path(0.7), path(0.4)]))).toBeNull();
  for (const ch of [{ hidden: true }, { fillAlpha: 0.8 }, { renderMode: 2 }, { fill: { space: "DeviceGray", values: [0.4], resource: null } }]) {
    expect(preview(view([0, 1, 0], ch))).toBeNull();
  }
});

it("fails closed on a canvas which cannot be created, queried or painted", () => {
  const { preview } = fixture();
  const ink = preview()!;
  const fail = () => { throw new Error("no context"); };
  expect(paintRow({ getContext: fail } as unknown as HTMLCanvasElement, ink)).toBe(false);
  vi.stubGlobal("document", { createElement: fail });
  expect(fixture().preview()).toBeNull();
});

it("needs a single-line page on both sides to take several versions without an edit quad", () => {
  const { after, geometry, quad } = fixture();
  const many = { ...after, surface: "text" } as unknown as PageView;
  expect(rowInk(after, 0, null, geometry)).not.toBeNull();
  expect(rowInk(many, 0, null, geometry)).toBeNull();
  expect(rowInk(many, 0, quad, geometry)).not.toBeNull();
  prepareRow({ ...view([0, 1]), surface: "text" } as unknown as PageView, 0, geometry);
  expect(rowInk(after, 0, null, geometry)).toBeNull();
});

it("does not lose a foreground letter behind an unrelated drawing or a colored ground behind the removed ink", () => {
  const letter = "1 g BT /F 14 Tf 24 40 Td (C) Tj ET";
  expect(surface(page("1 g 10 2 10 2 re f " + letter), [0])).toBe("obstructed");
  expect(surface(page("1 G BT /F 14 Tf 1 Tr 24 35 Td (C) Tj ET"), [0])).toBe("obstructed");
  expect(surface(page("1 g BT /F 14 Tf 4 Tr 24 35 Td (C) Tj ET"), [0])).toBe("obstructed");
  expect(surface(page(letter, "", "1 g 10 2 10 2 re f 0 g"), [0])).toBe("obstructed");
  // 字の後ろの色の地：行の字を除いた画（下地）がなければ確かめない（behind）。字の後に描いた地は手前
  expect(surface(page("", "", "0.6 g 10 39 8 4 re f 0 g"), [0])).toBe("behind");
  expect(surface(page("0.6 g 10 39 8 4 re f 0 g"), [0])).toBe("obstructed");
  expect(surface(page("", "", "0.6 g 10 2 8 4 re f 0 g"), [0])).toBeUndefined();
});

it("takes a ground behind the line only for opaque letters in the normal blend, with nothing drawn later over the line", () => {
  const ground = "0.6 g 10 39 8 4 re f 0 g";
  const gs = (state: string) => `/ExtGState << /G << ${state} >> >>`;
  const withState = (state: string) => new DocumentEditor(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 80] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> ${gs(state)} >> >>`,
    { dict: "", stream: `${ground} /G gs BT /F 10 Tf 10 40 Td (AB) Tj ET` },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]))).page(0);
  expect(surface(withState("/BM /Normal"), [0])).toBe("behind");
  expect(surface(withState("/BM /Multiply"), [0])).toBe("obstructed");
  expect(surface(withState("/ca 0.5"), [0])).toBe("obstructed");
  // 後から描いた字が行に掛かる（下地では、その字が行の字の下になる）
  expect(surface(page("BT /F 10 Tf 14 41 Td (C) Tj ET", "", ground), [0])).toBe("obstructed");
});

it("proves a line with a ground behind it only on its backdrop, and paints the band from the backdrop", () => {
  const source = canvas(0xff000000).target;
  const geometry: PageGeometry = { canvas: () => source, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  const behind = (seq: number[]) => ({ ...view(seq), surface: "behind" }) as unknown as PageView;
  const quad = lineQuad(behind([0, 1]).lines[0]!);
  expect(prepareRow(behind([0, 1]), 0, geometry)).toBe(false);
  expect(prepareRow(behind([0, 1]), 0, geometry, canvas(0xff000000).target)).toBe(true);
  const ink = rowInk(behind([0, 0, 1]), 0, quad, geometry)!;
  expect(ink).not.toBeNull();
  const backdrop = ink.basis.backdrop!;
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  expect(ctx.fillRect).not.toHaveBeenCalled();
  const { x, y, w, h } = ink.basis.box;
  expect(ctx.drawImage).toHaveBeenCalledWith(backdrop, x, y, w, h, x, y, w, h);
  // 下地は帯の中だけに写す（copy は描く画の外も消す：帯のまわりに写したページの画素を残す）
  expect(ctx.rect).toHaveBeenCalledWith(x, y, w, h);
  expect(ctx.clip).toHaveBeenCalled();
  // 大きさの違う下地・字だけの紙面の下地は使わない
  expect(prepareRow(behind([0, 1]), 0, geometry, { ...canvas(0xff000000).target, width: 50 } as HTMLCanvasElement)).toBe(false);
  expect(prepareRow(view([0, 1]), 0, geometry, canvas(0xff000000).target)).toBe(false);
});

it("lets a line cut by the edge of the page reach past that edge only", () => {
  // 基準線 75（画の上端から 5 画素）、大きさ 10 の字の上は画の外へ出る
  const at = (baseline: number) => {
    const v = view([0, 1]);
    return { ...v, lines: [{ ...v.lines[0]!, baseline: -baseline }], cellChars: (l: number, i: number) => v.cellChars(l, i)!.map((c) => ({ ...c, matrix: [10, 0, 0, 10, 10 + i * 10, baseline] })) } as unknown as PageView;
  };
  const source = canvas(0xff000000).target;
  const geometry: PageGeometry = { canvas: () => source, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  expect(prepareRow(at(78), 0, geometry)).toBe(true);
  expect(prepareRow(at(40), 0, geometry)).toBe(true);
});

it("keeps the page's own pixels left of the change when only they could not be matched, and waits when the change reaches them", () => {
  // 帯の左端の画素だけが合わない（隣の行のインクの端など）：変わり始める字より2画素手前までは、ページの画のまま
  const { preview, source } = fixture(0xff000001, "second");
  const ink = preview()!;
  expect(ink).not.toBeNull();
  expect(ink.keep).toBe(10 + 10 - 2);
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  expect(ctx.drawImage).toHaveBeenCalledWith(source, ink.basis.box.x, ink.basis.box.y, ink.keep - ink.basis.box.x, ink.basis.box.h, ink.basis.box.x, ink.basis.box.y, ink.keep - ink.basis.box.x, ink.basis.box.h);
  // 合わない画素が、変わる所（帯の右端）にあれば、描かずに待つ
  expect(fixture(0xff000001, "last").preview()).toBeNull();
  // 全部合えば、帯をすべて描く
  const exact = fixture().preview()!;
  expect(exact.keep).toBe(exact.basis.box.x);
});

it("proves the band only across the glyph outlines, not the whole line box", () => {
  const ink = fixture().preview()!;
  // 輪郭は基準線から 0〜0.6 em（字の大きさ 10 で 6）。上下に2画素ずつと、画素の境目への丸め（行の枠なら 14 より高い）
  expect(ink.basis.box.h).toBeLessThanOrEqual(6 + 4 + 1);
});

it("does not prove a row whose start or size has a fraction (the rewritten PDF may add the positions differently)", () => {
  const shifted = (seq: number[], start: number, size = 10) => {
    const row = view(seq);
    return { ...row, cellChars: (_: number, i: number) => {
      const ch = row.cellChars(0, i)![0]!;
      return [{ ...ch, matrix: [size, 0, 0, size, start + i * 10, 40] }];
    } } as unknown as PageView;
  };
  const { geometry, quad } = fixture();
  for (const [start, size] of [[15.166, 10], [10, 9.5]] as const) {
    prepareRow(shifted([0, 1], start, size), 0, geometry);
    expect(rowInk(shifted([0, 0, 1], start, size), 0, quad, geometry)).toBeNull();
  }
  prepareRow(shifted([0, 1], 10.5), 0, geometry);
  expect(rowInk(shifted([0, 0, 1], 10.5), 0, quad, geometry)).not.toBeNull();
});

it("moves each glyph by the advances summed as pdf.js does, not by its page position minus a fractional line start", () => {
  // 字幅 722・488・556（1000 単位）、大きさ 10、行頭 15.166：core は 行頭＋(字幅×0.001×大きさ) の和、pdf.js は 字幅×(大きさ×0.001) の和
  const widths = [722, 488, 556];
  const proportional = (count: number) => {
    const row = view(widths.slice(0, count).map(() => 0));
    const xs: number[] = [];
    let pen = 0;
    for (const w of widths.slice(0, count)) {
      xs.push(15.166 + pen);
      pen += w * 0.001 * 10;
    }
    const line = { ...row.lines[0]!, elements: widths.slice(0, count).map((w) => ({ kind: "cell", text: "A", advance: w * 0.001 * 10 })) } as unknown as EditableLine;
    return { ...row, lines: [line], cellChars: (_: number, i: number) => [{ ...row.cellChars(0, i)![0]!, matrix: [10, 0, 0, 10, xs[i]!, 40] as ViewChar["matrix"] }] } as unknown as PageView;
  };
  const source = canvas(0xff000000).target;
  const geometry: PageGeometry = { canvas: () => source, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  const before = proportional(2);
  prepareRow(before, 0, geometry);
  const ink = rowInk(proportional(3), 0, lineQuad(before.lines[0]!), geometry)!;
  expect(ink).not.toBeNull();
  const { ctx, target } = canvas(0);
  expect(paintRow(target, ink)).toBe(true);
  const scale = 10 / 16;
  expect(ctx.translate.mock.calls).toEqual([[15.166, 40], [0, 0], [722 * (10 * 0.001) / scale, 0], [(722 * (10 * 0.001) + 488 * (10 * 0.001)) / scale, 0]]);
  // 字間・送りの調整がある（字の位置が送りの和に戻らない）行は、行頭が 0.5 の倍数でなければ使わない
  const kerned = proportional(2);
  const shifted = { ...kerned, cellChars: (_: number, i: number) => [{ ...kerned.cellChars(0, i)![0]!, matrix: [10, 0, 0, 10, 15.166 + i * 7.5, 40] as ViewChar["matrix"] }] } as unknown as PageView;
  prepareRow(shifted, 0, geometry);
  expect(rowInk(shifted, 0, lineQuad(shifted.lines[0]!), geometry)).toBeNull();
});

it("places a row of one command as pdf.js adds it from the run's start, TJ numbers and widths, also when a centred line moves back", () => {
  // 大きさ 17.9328、Td の和 15.166：1つの TJ に、字・語の間の数 -250・字。core の写しの置き方（run・order・kerns）
  const fs = 17.9328;
  const widths = [722, 488, 556];
  const run = { textMatrix: null, lineOffset: [15.166, 40], opening: true, start: [0, 0], fontSize: fs, charSpacing: 0, wordSpacing: 0, hScale: 1, rise: 0, quadratic: false } as const;
  /** count 字の行：字の前の数（kerns）と、行の始まりを戻す長さ back（中央ぞろえで足した字の半分）。足した字は見本の字（run がない） */
  const row = (count: number, back = 0, lead = [[], [-250], []] as number[][], typed = 0) => {
    const base = view([0]);
    const chars: ViewChar[] = [];
    const elements: unknown[] = [];
    let pen = 0;
    for (let i = 0; i < count; i++) {
      for (const n of lead[i] ?? []) pen += (-n / 1000) * fs;
      const ch = { ...base.cellChars(0, 0)![0]!, outline: i === 2 ? 0 : i, matrix: [fs, 0, 0, fs, pen + 15.166 - back, 40] as ViewChar["matrix"] };
      chars.push(i < count - typed ? { ...ch, run, order: i, kerns: lead[i] ?? [] } : ch);
      if (i && lead[i]?.length) elements.push({ kind: "gap", start: 0, width: 1 });
      elements.push({ kind: "cell", text: "A", advance: widths[i]! * 0.001 * fs, chars: [] });
      pen += widths[i]! * 0.001 * fs;
    }
    const cells = elements.map((e) => ((e as { kind: string }).kind === "cell" ? [chars.shift()!] : []));
    const line = { ...base.lines[0]!, elements } as unknown as EditableLine;
    return { ...base, lines: [line], cellChars: (_: number, i: number) => cells[i] } as unknown as PageView;
  };
  const source = canvas(0xff000000).target;
  const geometry: PageGeometry = { canvas: () => source, rendered: 1, toView: [1, 0, 0, -1, 0, 80] };
  const before = row(2);
  quadTo.mockClear();
  prepareRow(before, 0, geometry);
  // 3次の書体（run.quadratic が false）の字形は、制御点が2次のように一致しても3次で描く（pdf.js と同じ）
  expect(quadTo).not.toHaveBeenCalled();
  const quad = lineQuad(before.lines[0]!);
  const at = (kern: number[][]) => {
    const xs: number[] = [];
    let x = 0;
    widths.forEach((w, i) => {
      for (const n of kern[i] ?? []) x += (-1 * n * fs) / 1000;
      xs.push(x);
      x += w * (fs * 0.001);
    });
    return xs;
  };
  const translations = (ink: ReturnType<typeof rowInk>) => {
    const { ctx, target } = canvas(0);
    expect(paintRow(target, ink!)).toBe(true);
    return ctx.translate.mock.calls;
  };
  // worker の答え：書き直しが、行の始まりを戻す数 278（足した字の幅の半分）を最初の字の前に書いた
  const half = (556 * 0.001 * fs) / 2;
  const answer = rowInk(row(3, 0, [[278], [-250], []]), 0, quad, geometry);
  expect(answer).not.toBeNull();
  expect(translations(answer)).toEqual([[15.166, 40], ...at([[278], [-250], []]).map((x) => [x, 0])]);
  // 予測の行（字を動かしただけで、数は前のまま。足した字には数がない）：書き直しが書く数（editedAdjustment）で置く
  const predicted = rowInk(row(3, half, [[], [-250], []], 1), 0, quad, geometry);
  expect(predicted).not.toBeNull();
  expect(translations(predicted)).toEqual(translations(answer));
  // 小数4桁より細かい数は、書き直すと丸められる：これまでの置き方（大きさが整数でない行は使わない）
  expect(rowInk(row(3, 0, [[278], [-250.00001], []]), 0, quad, geometry)).toBeNull();
  // 命令の途中から始まる行・区間の2つ目の命令の行も、これまでの置き方
  const later = row(3, 0, [[278], [-250], []]);
  const off = (change: Partial<ViewChar>) => ({ ...later, cellChars: (l: number, i: number) => later.cellChars(l, i)!.map((c) => (c.run ? { ...c, ...change } : c)) }) as unknown as PageView;
  expect(rowInk(off({ run: { ...run, opening: false } }), 0, quad, geometry)).toBeNull();
  expect(rowInk(off({ order: 3 }), 0, quad, geometry)).toBeNull();
});
