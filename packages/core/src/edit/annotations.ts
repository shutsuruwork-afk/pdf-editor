// 注釈の位置（§12.5）：後ろに続くものを送るとき、注釈（リンクの範囲・記入欄・書き込み）も、字と一緒に送る。
//
// 注釈は、ページの内容とは別に、辞書の項目で場所を持つ。行だけを送ると、リンクの範囲や枠が元の場所に残る。
// 場所を表す項目が分かっている種類の注釈は、その項目を同じだけずらせば、外観（/AP。/Rect に合わせて描かれる）ごと
// 動く。分からない種類・辞書を置き換えられない注釈は、動かせない（流れを止める）。

import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfRef, type PdfObject } from "../objects";
import type { Box } from "../text/extract";

export interface PlacedAnnotation {
  /** 注釈の辞書の参照（/Annots に直接置かれた辞書は null：置き換えられない） */
  readonly ref: PdfRef | null;
  readonly subtype: string;
  /** /Rect（ユーザー空間） */
  readonly box: Box;
  /** 場所を表す項目を同じだけずらして、動かせるか */
  readonly movable: boolean;
  /** 画面に出るか（Hidden・NoView でない）。出ない注釈は、流れを決めない（流れの中にあれば、一緒に送る） */
  readonly visible: boolean;
  /** 外観（/AP）を持つか：範囲に、何かを描く。持たない注釈（リンクなど）の範囲は、字の周りに余白を取った「場所」 */
  readonly drawn: boolean;
}

/**
 * 場所を /Rect と、下の項目だけで表す種類（§12.5.6）。ここにない種類（ページに付く印・透かしなど）と、
 * 知らない種類は、動かさない
 */
const MOVABLE = new Set([
  "Link", "Text", "FreeText", "Line", "Square", "Circle", "Polygon", "PolyLine", "Highlight", "Underline", "Squiggly", "StrikeOut",
  "Caret", "Stamp", "Ink", "FileAttachment", "Sound", "Movie", "Screen", "Widget", "Redact",
]);
/** 座標（x y の並び）を持つ項目。InkList・Path は、並びの並び */
const FLAT = ["QuadPoints", "L", "Vertices", "CL"];
const NESTED = ["InkList", "Path"];

/** x y の並びなら、その数。そうでなければ null */
function pairs(doc: PdfDocument, o: PdfObject | undefined): number[] | null {
  const v = doc.resolve(o);
  if (!Array.isArray(v) || v.length % 2 !== 0) return null;
  const n = v.map((x) => doc.resolve(x));
  return n.every((x) => typeof x === "number" && Number.isFinite(x)) ? (n as number[]) : null;
}

function lists(doc: PdfDocument, o: PdfObject | undefined): number[][] | null {
  const v = doc.resolve(o);
  if (!Array.isArray(v)) return null;
  const out = v.map((x) => pairs(doc, x));
  return out.every((x) => x !== null) ? (out as number[][]) : null;
}

/** ページの注釈（/Annots の順。ポップアップの窓と、範囲のない注釈を除く）。同じ辞書は一度だけ */
export function pageAnnotations(doc: PdfDocument, page: PdfDict): PlacedAnnotation[] {
  const annots = doc.resolve(page.get("Annots"));
  if (!Array.isArray(annots)) return [];
  const out: PlacedAnnotation[] = [];
  const seen = new Set<string>();
  for (const item of annots) {
    const annot = doc.resolve(item);
    if (!(annot instanceof PdfDict)) continue;
    if (item instanceof PdfRef) {
      const key = `${item.num} ${item.gen}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const type = doc.resolve(annot.get("Subtype"));
    const subtype = type instanceof PdfName ? type.name : "";
    // ポップアップ（§12.5.6.14）の範囲は、開いた窓の場所：ページの内容ではない
    if (subtype === "Popup") continue;
    const rect = pairs(doc, annot.get("Rect"));
    if (!rect || rect.length !== 4) continue;
    const box: Box = [Math.min(rect[0]!, rect[2]!), Math.min(rect[1]!, rect[3]!), Math.max(rect[0]!, rect[2]!), Math.max(rect[1]!, rect[3]!)];
    if (!(box[2] > box[0] && box[3] > box[1])) continue;
    const flags = doc.resolve(annot.get("F"));
    const visible = !(typeof flags === "number" && (flags & (2 | 32)) !== 0);
    const movable =
      item instanceof PdfRef &&
      MOVABLE.has(subtype) &&
      FLAT.every((k) => annot.get(k) === undefined || pairs(doc, annot.get(k)) !== null) &&
      NESTED.every((k) => annot.get(k) === undefined || lists(doc, annot.get(k)) !== null);
    const drawn = doc.resolve(annot.get("AP")) instanceof PdfDict;
    out.push({ ref: item instanceof PdfRef ? item : null, subtype, box, movable, visible, drawn });
  }
  return out;
}

/**
 * 注釈の辞書を、(dx, dy) だけずらしたもの（場所を表す項目だけを替えた写し。pageAnnotations が movable としたもの）。
 * 数は 10 億分の 1 の位に丸める：送って戻したとき、足して引いた誤差（最後の桁）が残らず、元の数に戻る
 */
export function shiftedAnnotation(doc: PdfDocument, annot: PdfDict, dx: number, dy: number): PdfDict {
  const move = (n: readonly number[]): number[] => n.map((v, i) => Math.round((v + (i % 2 === 0 ? dx : dy)) * 1e9) / 1e9);
  const map = new Map(annot.map);
  const rect = pairs(doc, annot.get("Rect"));
  if (rect) map.set("Rect", move(rect));
  for (const k of FLAT) {
    const n = annot.get(k) === undefined ? null : pairs(doc, annot.get(k));
    if (n) map.set(k, move(n));
  }
  for (const k of NESTED) {
    const n = annot.get(k) === undefined ? null : lists(doc, annot.get(k));
    if (n) map.set(k, n.map(move));
  }
  return new PdfDict(map);
}
