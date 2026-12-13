import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { deflate } from "../filters";
import { PdfDict, PdfName, PdfStream, type PdfObject, type PdfRef } from "../objects";
import { formatNumber } from "../writer";
import type { AddBox, AddColor, AddPoint, AdditionFailure, PageAddition } from "./types";

export class CannotAdd extends PdfError {
  constructor(readonly reason: AdditionFailure["reason"], message: string) {
    super(message);
  }
}

export function check(ok: unknown, message: string, reason: AdditionFailure["reason"] = "input"): asserts ok {
  if (!ok) throw new CannotAdd(reason, message);
}

export const dict = (entries: Record<string, PdfObject>): PdfDict => new PdfDict(new Map(Object.entries(entries)));
export const name = (s: string): PdfName => new PdfName(s);
export const numbers = (ns: readonly number[]): string => ns.map(formatNumber).join(" ");

export function stream(doc: PdfDocument, props: Record<string, PdfObject>, data: string | Uint8Array, flate = false): PdfRef {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const d = dict(props);
  if (flate) d.map.set("Filter", name("FlateDecode"));
  return doc.createObject(new PdfStream(d, flate ? deflate(bytes) : bytes, 0));
}

export interface Mark {
  bounds: AddBox;
  commands: string;
  resources?: PdfDict;
}

/** 自分の資源辞書とクリップを持つ。元のページや別の印の名前を借りない（§8.10）。 */
export function form(doc: PdfDocument, mark: Mark): PdfRef {
  // Splash はクリップの右端が画素境界に一致すると、外の 1 列にも被覆率を付ける。
  // 座標と /BBox は変えず、描ける範囲を短辺の 2^-20 だけ内側から近似する。
  const [x, y, u, v] = mark.bounds;
  const e = Math.min(u - x, v - y) * 2 ** -20;
  const clip = numbers([x + e, y + e, u - x - 2 * e, v - y - 2 * e]) + " re W n\n";
  return stream(doc, {
    Type: name("XObject"), Subtype: name("Form"), BBox: [...mark.bounds], Resources: mark.resources ?? new PdfDict(),
  }, "q\n" + clip + mark.commands + "\nQ\n");
}

export function rgb(c: AddColor = [0, 0, 0]): number[] {
  check(Array.isArray(c) && c.length === 3 && [...c].every(n => Number.isFinite(n) && n >= 0 && n <= 1),
    "色は 0〜1 の RGB で指定してください。");
  return [...c];
}

export function point(p: AddPoint): void {
  check(Array.isArray(p) && p.length === 2 && [...p].every(Number.isFinite), "座標を 2 つの数で指定してください。");
}

export function positive(n: number): void {
  check(Number.isFinite(n) && n > 0, "大きさには正の数が必要です。");
}

/** §8.5。丸い端と継ぎ目だけなら、中心線の外接矩形を線幅の半分広げれば収まる。 */
export function strokes(paths: readonly (readonly AddPoint[])[], width: number, color?: AddColor): Mark {
  positive(width);
  check(Array.isArray(paths) && paths.length, "ペンの軌跡がありません。");
  const ops = [numbers(rgb(color)) + " RG", numbers([width]) + " w 1 J 1 j [] 0 d"];
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (const path of paths) {
    check(Array.isArray(path) && path.length, "空の軌跡です。");
    for (const [i, p] of path.entries()) {
      point(p);
      const [x, y] = p;
      left = Math.min(left, x);
      right = Math.max(right, x);
      bottom = Math.min(bottom, y);
      top = Math.max(top, y);
      ops.push(numbers(p) + (i ? " l" : " m"));
    }
    if (path.length === 1) ops.push(numbers(path[0]!) + " l"); // クリックは丸い点
    ops.push("S");
  }
  const r = width / 2;
  return { bounds: [left - r, bottom - r, right + r, top + r], commands: ops.join("\n") };
}

export interface Painted {
  kind: PageAddition["kind"];
  mark: Mark;
}
