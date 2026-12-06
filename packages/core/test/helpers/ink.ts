// 描いた画（P6）のインクの範囲と、字形を塗る内容。描画の比べ合わせ（gate）で使う。
import { readFileSync } from "node:fs";
import type { GlyphOutline } from "../../src";

export interface Image {
  readonly width: number;
  readonly height: number;
  /** RGB を並べたもの */
  readonly pixels: Uint8Array;
}

export function readPpm(path: string): Image {
  const data = readFileSync(path);
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(data.subarray(0, 40).toString("latin1"))!;
  const [width, height, at] = [Number(m[1]), Number(m[2]), m[0].length];
  return { width, height, pixels: data.subarray(at, at + width * height * 3) };
}

/** 範囲 [x0, x1) × [y0, y1) の中のインク（暗い画素）の上下左右の端（範囲の中の座標）。インクがなければ null */
export function inkBoxIn(image: Image, x0 = 0, y0 = 0, x1 = image.width, y1 = image.height): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  for (let y = Math.max(0, y0); y < Math.min(image.height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(image.width, x1); x++) {
      if (image.pixels[(y * image.width + x) * 3]! >= 128) continue;
      const [px, py] = [x - x0, y - y0];
      box = box ? [Math.min(box[0], px), Math.min(box[1], py), Math.max(box[2], px), Math.max(box[3], py)] : [px, py, px, py];
    }
  }
  return box;
}

/** P6 の画像のインクの範囲。インクがなければ null */
export function inkBox(path: string): [number, number, number, number] | null {
  return inkBoxIn(readPpm(path));
}

/** 字形を塗る内容（size の大きさで、原点 (ox, oy)） */
export function fillGlyph(glyph: GlyphOutline, size: number, ox: number, oy: number): string {
  const k = size / glyph.em;
  const X = (x: number) => (ox + x * k).toFixed(4);
  const Y = (y: number) => (oy + y * k).toFixed(4);
  let ops = "";
  let [cx, cy] = [0, 0];
  for (const g of glyph.path) {
    if (g.op === "move") ops += `${ops ? "h " : ""}${X(g.x)} ${Y(g.y)} m `;
    else if (g.op === "line") ops += `${X(g.x)} ${Y(g.y)} l `;
    else if (g.op === "quad") ops += `${X(cx + (2 / 3) * (g.x1 - cx))} ${Y(cy + (2 / 3) * (g.y1 - cy))} ${X(g.x + (2 / 3) * (g.x1 - g.x))} ${Y(g.y + (2 / 3) * (g.y1 - g.y))} ${X(g.x)} ${Y(g.y)} c `;
    else ops += `${X(g.x1)} ${Y(g.y1)} ${X(g.x2)} ${Y(g.y2)} ${X(g.x)} ${Y(g.y)} c `;
    [cx, cy] = [g.x, g.y];
  }
  return ops ? `${ops}h f` : "";
}
