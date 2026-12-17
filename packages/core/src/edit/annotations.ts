// 注釈の位置（§12.5）：後ろに続くものを送るとき、注釈（リンクの範囲・記入欄・書き込み）も、字と一緒に送る。
//
// 注釈は、ページの内容とは別に、辞書の項目で場所を持つ。行だけを送ると、リンクの範囲や枠が元の場所に残る。
// 場所を表す項目が分かっている種類の注釈は、その項目を同じだけずらせば、外観（/AP。/Rect に合わせて描かれる）ごと
// 動く。分からない種類・辞書を置き換えられない注釈は、動かせない（流れを止める）。

import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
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
  /**
   * /QuadPoints（§12.5.6.5・§12.5.6.10）：範囲を作る四角（x y を4つずつ。ユーザー空間）。なければ・8 の倍数で
   * なければ null（範囲は /Rect）
   */
  readonly quads: readonly (readonly number[])[] | null;
  /**
   * 見た目・働きの同じ注釈を見分ける文字列：種類と、リンクなら行き先（/A・/Dest）、ほかは色（/C）。行をまたぐ
   * リンクは、行ごとの注釈が、同じ行き先を持つ
   */
  readonly style: string;
  /**
   * 線だけを描く種類（Line・PolyLine・Polygon・Ink）の線（x y の並び。Polygon は閉じる）と、線の太さ（/BS の /W）。
   * /Rect は線を囲む四角で、中の大半は何も描かれない。ほかの種類は null
   */
  readonly strokes: { readonly paths: readonly (readonly number[])[]; readonly width: number } | null;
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

/** 線だけを描く種類の注釈の線（PlacedAnnotation の strokes）。項目が読めなければ null（/Rect で見る） */
function strokesOf(doc: PdfDocument, annot: PdfDict, subtype: string): PlacedAnnotation["strokes"] {
  let paths: number[][] | null = null;
  if (subtype === "Line") paths = [pairs(doc, annot.get("L"))].filter((x): x is number[] => x !== null && x.length === 4);
  else if (subtype === "PolyLine" || subtype === "Polygon") {
    const v = pairs(doc, annot.get("Vertices"));
    paths = v && v.length >= 4 ? [subtype === "Polygon" ? [...v, v[0]!, v[1]!] : v] : null;
  } else if (subtype === "Ink") paths = lists(doc, annot.get("InkList"));
  if (!paths || paths.length === 0) return null;
  const bs = doc.resolve(annot.get("BS"));
  const w = bs instanceof PdfDict ? doc.resolve(bs.get("W")) : undefined;
  return { paths, width: typeof w === "number" && w >= 0 ? w : 1 };
}

/** 値を、比べられる文字列に（参照は辿る。depth より深い所は、参照の番号・種類だけ） */
function canonical(doc: PdfDocument, o: PdfObject | undefined, depth: number): string {
  if (o === undefined) return "-";
  if (o instanceof PdfRef && depth <= 0) return `R${o.num}.${o.gen}`;
  const v = doc.resolve(o);
  if (v === null || v === undefined) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof PdfName) return `/${v.name}`;
  if (v instanceof PdfString) return `(${Array.from(v.bytes).join(",")})`;
  if (Array.isArray(v)) return depth <= 0 ? "[…]" : `[${v.map((x) => canonical(doc, x, depth - 1)).join(" ")}]`;
  if (v instanceof PdfDict) return depth <= 0 ? "<<…>>" : `<<${[...v.map.keys()].sort().map((k) => `/${k} ${canonical(doc, v.map.get(k), depth - 1)}`).join(" ")}>>`;
  return "stream";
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
    const flat = annot.get("QuadPoints") === undefined ? null : pairs(doc, annot.get("QuadPoints"));
    const quads = flat && flat.length > 0 && flat.length % 8 === 0 ? Array.from({ length: flat.length / 8 }, (_, q) => flat.slice(8 * q, 8 * q + 8)) : null;
    const style = `${subtype} ${subtype === "Link" ? `${canonical(doc, annot.get("A"), 4)} ${canonical(doc, annot.get("Dest"), 4)}` : canonical(doc, annot.get("C"), 2)}`;
    out.push({ ref: item instanceof PdfRef ? item : null, subtype, box, movable, visible, drawn, quads, style, strokes: strokesOf(doc, annot, subtype) });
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

/**
 * 注釈の辞書を、範囲を quads（四角ごとに、x y を4つ。ユーザー空間）に替えたもの。/Rect は、四角のすべてを囲む矩形に、
 * 元の余白（元の /Rect − 元の /QuadPoints を囲む矩形。辺ごとに、外でも内でも）を足したもの：作った側の決めた関係を
 * 変えない（/Rect が四角より狭い注釈を、囲むように直すと、四角を無視していた表示が、変わる。打って消せば、元の数）。/QuadPoints は、四角が2つ以上か、
 * 前からあるときに書く。リンク（§12.5.6.5：/QuadPoints は任意）の四角が1つで、/Rect と同じ矩形なら、書かない
 * （行をまたいだリンクが1行に戻ったとき、元の辞書に戻る）。数は 10 億分の 1 の位に丸める。
 * 外観（/AP）は、/Rect に合わせて伸び縮みして描かれる（§12.5.5 の算法 8.1）：外観を持つ注釈の余白は、四角と同じ
 * 割合で伸び縮みさせる（外観の中の、四角に当たる所が、新しい四角に重なる）
 */
export function reshapedAnnotation(doc: PdfDocument, annot: PdfDict, quads: readonly (readonly number[])[]): PdfDict {
  const round = (v: number) => Math.round(v * 1e9) / 1e9 + 0;
  const bounds = (flat: readonly number[]): [number, number, number, number] => {
    const xs = flat.filter((_, i) => i % 2 === 0);
    const ys = flat.filter((_, i) => i % 2 === 1);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  const flat = quads.flatMap((q) => q.map(round));
  const box = bounds(flat);
  // 元の余白：/Rect − 元の四角を囲む矩形（辺ごと）
  const rect = pairs(doc, annot.get("Rect"));
  const old = annot.get("QuadPoints") === undefined ? null : pairs(doc, annot.get("QuadPoints"));
  if (rect && rect.length === 4 && old && old.length >= 8) {
    const [was, inner] = [bounds(rect), bounds(old)];
    const drawn = annot.get("AP") !== undefined;
    const ratio = [0, 1].map((axis) => (drawn && inner[axis + 2]! - inner[axis]! > 0 ? (box[axis + 2]! - box[axis]!) / (inner[axis + 2]! - inner[axis]!) : 1));
    const margins = [0, 1, 2, 3].map((k) => (was[k]! - inner[k]!) * ratio[k % 2]!);
    for (let k = 0; k < 4; k++) box[k] = round(box[k]! + margins[k]!);
  }
  const map = new Map(annot.map);
  map.set("Rect", box);
  const type = doc.resolve(annot.get("Subtype"));
  const corners = new Set(quads.length === 1 ? [0, 2, 4, 6].map((k) => `${flat[k]} ${flat[k + 1]}`) : []);
  const redundant = type instanceof PdfName && type.name === "Link" && quads.length === 1 && [`${box[0]} ${box[1]}`, `${box[2]} ${box[1]}`, `${box[2]} ${box[3]}`, `${box[0]} ${box[3]}`].every((c) => corners.has(c));
  if (redundant) map.delete("QuadPoints");
  else if (annot.get("QuadPoints") !== undefined || quads.length > 1) map.set("QuadPoints", flat);
  return new PdfDict(map);
}

/** 外観を、四角から作り直せる注釈の種類（§12.5.6.10：文字に付ける注釈） */
export const REDRAWN_KINDS: ReadonlySet<string> = new Set(["Highlight", "Underline", "StrikeOut", "Squiggly"]);

/**
 * 文字に付ける注釈（§12.5.6.10：蛍光ペン・下線・取り消し線・波線）の辞書を、範囲を quads に替え、外観（/AP の /N）を、
 * その四角で作り直したもの（範囲は reshapedAnnotation のもの）。四角が2つ以上の外観は、伸び縮みさせても新しい四角に
 * 重ならない（#34）。外観は、表示ソフトが /AP のないときに描くものと同じ作り（pdf.js の作り方に合わせる）：
 *   - 蛍光ペン：四角ごとに、/C の色で塗る（/CA の不透明度で、下の字に乗算する）。
 *   - 下線：四角の下の辺から、線の太さ（/BS /W、なければ 1）の 1.3 倍の内側に、下の辺と同じ向きの線。
 *   - 取り消し線：四角の左右の辺の中ほどを結ぶ線。
 *   - 波線：四角の下の辺に沿って、高さの 1/6 の幅で上下する折れ線。
 * 色と不透明度は、元の外観が1つの色（DeviceGray・RGB・CMYK）で描いていたなら、その色（paint：/C と違う色で描いた
 * 外観も、同じ見た目のまま）。なければ /C と /CA。
 * 外観の BBox は /Rect と同じ：ページの上に、そのまま描かれる。色が読めなければ null。points は、描いた図形の頂点
 * （ユーザー空間。書き戻しの確かめに使う）
 */
export function redrawnAnnotation(doc: PdfDocument, annot: PdfDict, quads: readonly (readonly number[])[], paint0?: { readonly values: readonly number[]; readonly alpha: number }): { readonly dict: PdfDict; readonly points: readonly number[]; readonly fill: boolean } | null {
  const kind = doc.resolve(annot.get("Subtype"));
  if (!(kind instanceof PdfName) || !REDRAWN_KINDS.has(kind.name)) return null;
  const listed = doc.resolve(annot.get("C"));
  const color = paint0 ? [...paint0.values] : Array.isArray(listed) ? listed.map((x) => doc.resolve(x)) : null;
  const paint = color?.length === 3 ? "rg" : color?.length === 1 ? "g" : color?.length === 4 ? "k" : null;
  if (!color || !paint || !color.every((v): v is number => typeof v === "number" && v >= 0 && v <= 1)) return null;
  const opacity = doc.resolve(annot.get("CA"));
  const alpha = paint0 ? paint0.alpha : typeof opacity === "number" && opacity >= 0 && opacity <= 1 ? opacity : 1;
  const border = doc.resolve(annot.get("BS"));
  const w = border instanceof PdfDict ? doc.resolve(border.get("W")) : undefined;
  const width = typeof w === "number" && w > 0 ? w : 1;
  const out = reshapedAnnotation(doc, annot, quads);
  const rect = out.get("Rect") as number[];
  const round = (v: number) => Math.round(v * 1e9) / 1e9 + 0;
  const num = (v: number) => {
    const s = round(v).toFixed(9).replace(/\.?0+$/, "");
    return s === "-0" ? "0" : s;
  };
  const fill = kind.name === "Highlight";
  /** 四角ごとの折れ線（頂点。/QuadPoints の頂点の順は、左上・右上・左下・右下）と、閉じるか */
  const paths = quads.map((q): { points: number[]; closed: boolean } => {
    const [tl, tr, bl, br] = [0, 2, 4, 6].map((k) => [q[k]!, q[k + 1]!] as const) as [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]];
    if (fill) return { points: [...tl, ...tr, ...br, ...bl], closed: true };
    // 下の辺から上の辺への向き（単位）と、四角の高さ
    const [ux, uy] = [tl[0] - bl[0], tl[1] - bl[1]];
    const height = Math.hypot(ux, uy) || 1;
    const [nx, ny] = [ux / height, uy / height];
    if (kind.name === "Underline") {
      const lift = 1.3 * width;
      return { points: [bl[0] + nx * lift, bl[1] + ny * lift, br[0] + nx * lift, br[1] + ny * lift], closed: false };
    }
    if (kind.name === "StrikeOut") return { points: [(tl[0] + bl[0]) / 2, (tl[1] + bl[1]) / 2, (tr[0] + br[0]) / 2, (tr[1] + br[1]) / 2], closed: false };
    // 波線：下の辺に沿って、高さの 1/6 ずつ進み、下の辺と、その 1/6 上を交互に通る
    const step = height / 6;
    const [ex, ey] = [br[0] - bl[0], br[1] - bl[1]];
    const length = Math.hypot(ex, ey);
    const [dx, dy] = length > 0 ? [ex / length, ey / length] : [1, 0];
    const points: number[] = [];
    const count = Math.max(1, Math.ceil(length / step));
    for (let k = 0; k <= count; k++) {
      const along = Math.min(length, k * step);
      const up = k % 2 === 1 ? step : 0;
      points.push(bl[0] + dx * along + nx * up, bl[1] + dy * along + ny * up);
    }
    return { points, closed: false };
  });
  const path = paths.map(({ points, closed }) => points.map((v, k) => (k % 2 === 0 ? num(v) : `${num(v)} ${k === 1 ? "m" : "l"}`)).join(" ") + (closed ? " h" : "")).join("\n");
  const content = fill ? `/R0 gs ${color.map(num).join(" ")} ${paint}\n${path}\nf\n` : `/R0 gs ${color.map(num).join(" ")} ${paint.toUpperCase()} ${num(width)} w\n${path}\nS\n`;
  const state = new Map<string, PdfObject>([["Type", new PdfName("ExtGState")], [fill ? "ca" : "CA", alpha]]);
  if (fill) state.set("BM", new PdfName("Multiply"));
  const form = new PdfDict(new Map<string, PdfObject>([
    ["Type", new PdfName("XObject")],
    ["Subtype", new PdfName("Form")],
    ["BBox", [...rect]],
    ["Resources", new PdfDict(new Map([["ExtGState", new PdfDict(new Map([["R0", new PdfDict(state)]]))]]))],
  ]));
  const ref = doc.createObject(new PdfStream(form, new TextEncoder().encode(content), 0));
  const map = new Map(out.map);
  map.set("AP", new PdfDict(new Map([["N", ref]])));
  return { dict: new PdfDict(map), points: paths.flatMap((x) => x.points.map(round)), fill };
}
