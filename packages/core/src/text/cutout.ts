// 画像の、何も描かれない所（§8.9.6.3 の /Mask・§11.6.5.2 の /SMask で、抜いてある・透明な所）。判子の画像などは、透明な
// 余白が本文の上まで広がっていることがある：画像の範囲（PageImage.box）だけを見ると、余白も「何かがある所」になる。

import type { PdfDocument } from "../document";
import { PdfDict, PdfStream } from "../objects";

/** 画像を抜くもの（PageImage.cutout） */
export interface Cutout {
  /** 抜き方を持つ画像（/SMask か /Mask のストリーム） */
  readonly mask: PdfStream;
  /** /Mask（1 の所を描かない）。false なら /SMask（値が不透明度） */
  readonly stencil: boolean;
  /** 単位の正方形を紙面に移す行列の、a・b・c・d（位置は、画像の範囲から決まる） */
  readonly axes: readonly [number, number, number, number];
}

/** 描く所のある升目（1辺は step 画素） */
interface Cells {
  readonly step: number;
  readonly across: number;
  readonly down: number;
  readonly width: number;
  readonly height: number;
  readonly drawn: Uint8Array;
}

/** 升目の数（縦・横のどちらも、これ以下） */
const CELLS = 512;
/** これより大きなマスクは読まない（抜いていないものとして扱う） */
const MAX_SAMPLES = 1 << 26;
/** 見えないとみなす不透明度（スキャンした判子の余白には、ごく薄い汚れが残る） */
const FAINT = 0.03;

/** 画像の辞書 image を抜くもの。なければ null */
export function cutoutOf(doc: PdfDocument, image: PdfDict, ctm: readonly number[]): Cutout | null {
  const axes = [ctm[0]!, ctm[1]!, ctm[2]!, ctm[3]!] as const;
  const soft = doc.resolve(image.get("SMask"));
  // /SMask があれば、/Mask は見ない（§11.6.5.2）
  if (soft instanceof PdfStream) return { mask: soft, stencil: false, axes };
  const hard = doc.resolve(image.get("Mask"));
  return hard instanceof PdfStream ? { mask: hard, stencil: true, axes } : null;
}

/** マスクごとの升目（読めないマスクは null）。1字打つたびに、展開し直さない */
const known = new WeakMap<PdfStream, Cells | null>();

function cellsOf(doc: PdfDocument, cutout: Cutout): Cells | null {
  const { mask } = cutout;
  let cells = known.get(mask);
  if (cells === undefined) known.set(mask, (cells = read(doc, cutout)));
  return cells;
}

function read(doc: PdfDocument, { mask, stencil }: Cutout): Cells | null {
  const [width, height, given] = ["Width", "Height", "BitsPerComponent"].map((k) => doc.resolve(mask.dict.get(k)));
  const bits = stencil ? 1 : given;
  if (typeof width !== "number" || typeof height !== "number" || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > MAX_SAMPLES) return null;
  if (bits !== 1 && bits !== 2 && bits !== 4 && bits !== 8) return null;
  let data: Uint8Array;
  try {
    data = doc.decodeStream(mask);
  } catch {
    return null; // DCT・JPX・CCITT・JBIG2 など、展開しない形式
  }
  const row = Math.ceil((width * bits) / 8);
  if (data.length < row * height) return null;
  const decode = doc.resolve(mask.dict.get("Decode"));
  const ends = Array.isArray(decode) ? decode.map((x) => doc.resolve(x)) : [0, 1];
  const [low, high] = ends;
  if (typeof low !== "number" || typeof high !== "number") return null;
  // 値ごとに、描くか
  const top = (1 << bits) - 1;
  const shows = Uint8Array.from({ length: top + 1 }, (_, v) => {
    const value = low + (v / top) * (high - low);
    return (stencil ? value < 0.5 : value > FAINT) ? 1 : 0;
  });
  const step = Math.ceil(Math.max(width, height) / CELLS);
  const [across, down] = [Math.ceil(width / step), Math.ceil(height / step)];
  const drawn = new Uint8Array(across * down);
  for (let y = 0; y < height; y++) {
    const line = Math.floor(y / step) * across;
    for (let x = 0; x < width; x++) {
      const at = x * bits;
      const v = bits === 8 ? data[y * row + x]! : (data[y * row + (at >> 3)]! >> (8 - bits - (at & 7))) & top;
      if (shows[v]) drawn[line + Math.floor(x / step)] = 1;
    }
  }
  return { step, across, down, width, height, drawn };
}

/**
 * 画像（範囲 box。抜くもの cutout）が、紙面の範囲 area に何も描かないと分かるか。分からない（抜いていない・マスクを読めない）
 * なら false
 */
export function drawsNothing(doc: PdfDocument, cutout: Cutout | null | undefined, box: readonly number[], area: readonly number[]): boolean {
  if (!cutout) return false;
  const [a, b, c, d] = cutout.axes;
  const det = a * d - b * c;
  if (!(Math.abs(det) > 1e-9)) return false;
  const cells = cellsOf(doc, cutout);
  if (!cells) return false;
  const [e, f] = [box[0]! - Math.min(0, a, c, a + c), box[1]! - Math.min(0, b, d, b + d)];
  // area を画像の升目に移す。画像の上の端が、単位の正方形の 1（§8.9.3）
  const [us, vs]: [number[], number[]] = [[], []];
  for (const x of [area[0]! - e, area[2]! - e]) {
    for (const y of [area[1]! - f, area[3]! - f]) {
      us.push(((d * x - c * y) / det) * (cells.width / cells.step));
      vs.push((1 - (a * y - b * x) / det) * (cells.height / cells.step));
    }
  }
  // 升目の境目での丸めの分、1つ広く見る
  const [x0, x1] = [Math.max(0, Math.floor(Math.min(...us)) - 1), Math.min(cells.across - 1, Math.floor(Math.max(...us)) + 1)];
  const [y0, y1] = [Math.max(0, Math.floor(Math.min(...vs)) - 1), Math.min(cells.down - 1, Math.floor(Math.max(...vs)) + 1)];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (cells.drawn[y * cells.across + x]) return false;
  return true;
}
