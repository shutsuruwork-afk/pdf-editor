// 注釈の位置（§12.5）：後ろに続くものを送るとき、注釈（リンクの範囲・記入欄・書き込み）も、字と一緒に送る。
//
// 注釈は、ページの内容とは別に、辞書の項目で場所を持つ。行だけを送ると、リンクの範囲や枠が元の場所に残る。
// 場所を表す項目が分かっている種類の注釈は、その項目を同じだけずらせば、外観（/AP。/Rect に合わせて描かれる）ごと
// 動く。分からない種類・辞書を置き換えられない注釈は、動かせない（流れを止める）。

import type { PdfDocument } from "../document";
import { parseContent, writeContent, type ContentOp } from "../content/parse";
import { PAINT } from "../content/program";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
import type { Box } from "../text/extract";

export interface PlacedAnnotation {
  /** 注釈の辞書の参照（/Annots に直接置かれた辞書は null：置き換えられない） */
  readonly ref: PdfRef | null;
  /** /Annots の並びの中の番号（ページごとの写しを作るときに、並びから外す・残すのに使う） */
  readonly item: number;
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
  for (const [at, item] of annots.entries()) {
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
    out.push({ ref: item instanceof PdfRef ? item : null, item: at, subtype, box, movable, visible, drawn, quads, style, strokes: strokesOf(doc, annot, subtype) });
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

/** 作り直した外観の、描く単位（塗る・線を引く命令1つ）：頂点と制御点を囲む矩形（ユーザー空間）・塗るか・線を引くか・線の太さの半分 */
export interface RedrawnBlock {
  readonly box: Box;
  readonly fill: boolean;
  readonly stroke: boolean;
  readonly half: number;
}

/** 行列（a b c d e f。点は [x y 1] × 行列） */
type Affine = readonly [number, number, number, number, number, number];
const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];
/** a のあとに b */
const then = (a: Affine, b: Affine): Affine => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const apply = (m: Affine, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
const invert = (m: Affine): Affine => {
  const det = m[0] * m[3] - m[1] * m[2];
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};
/** 傾き・回転のない行列（矩形が矩形に移る）で、つぶれない */
const upright = (m: Affine) => m[1] === 0 && m[2] === 0 && m[0] !== 0 && m[3] !== 0;

/** 経路の命令（§8.5.2）の座標の数 */
const PATH_ARGS: Readonly<Record<string, number>> = { m: 2, l: 2, c: 6, v: 4, y: 4, h: 0, re: 4 };
const FILLS = new Set(["f", "F", "f*", "B", "B*", "b", "b*"]);
const STROKES = new Set(["S", "s", "B", "B*", "b", "b*"]);
/** 外観の中で、そのまま写してよい状態の命令（色・線の形・不透明度。パターンの色は、パターンの空間が動かないので除く） */
const STATES = new Set(["w", "J", "j", "M", "d", "ri", "i", "gs", "rg", "RG", "g", "G", "k", "K", "cs", "CS", "sc", "SC", "scn", "SCN"]);

/**
 * 文字に付ける注釈（§12.5.6.10）の辞書を、範囲を quads に替え、外観（/AP の /N）を、元の描き方のまま新しい四角に
 * 合わせて作り直したもの（#34・#55）。四角が2つ以上の外観は、伸び縮みさせても新しい四角に重ならない。
 *
 * 元の外観は、四角ごとに描く単位（経路と、塗る・線を引く命令）を持つ作りのときだけ作り直す：
 *   - 外観は、フォームが1つか、状態の命令とフォーム1つの Do だけのフォームを重ねたもの（傾き・回転のない行列）。
 *     いちばん内のフォームは、状態の命令（色・線の形・不透明度）と、経路と、塗る・線を引く命令だけ。
 *   - 描く単位は、どれも元の四角1つの高さの帯に入る（2つの行をまたいで1つの輪郭で塗る外観は、作り直さない）。
 * 新しい四角ごとに、元の四角が同じなら、その描く単位をそのまま。違えば、手本（高さのいちばん近い元の四角。同じなら
 * 前のもの）の描く単位を移す：縦は四角の下の辺から、横は、四角の中ほどより左の点は左の辺から、右の点は右の辺から
 * の隔たりを保つ（端の丸み・はみ出し・線の高さ・太さが元のまま）。高さが違えば、隔たりを高さの比で伸び縮みさせる。
 * /Rect は、描いたものを囲む矩形（線の太さを含む）。どのフォームの BBox も、それを囲む。作り直せなければ null
 */
export function redrawnAnnotation(doc: PdfDocument, annot: PdfDict, quads: readonly (readonly number[])[]): { readonly dict: PdfDict; readonly blocks: readonly RedrawnBlock[]; readonly rect: Box } | null {
  const kind = doc.resolve(annot.get("Subtype"));
  if (!(kind instanceof PdfName) || !REDRAWN_KINDS.has(kind.name)) return null;
  const ap = doc.resolve(annot.get("AP"));
  const normal = ap instanceof PdfDict ? ap.get("N") : undefined;
  const top = doc.resolve(normal);
  const rect0 = pairs(doc, annot.get("Rect"));
  const flat = pairs(doc, annot.get("QuadPoints"));
  if (!(top instanceof PdfStream) || !rect0 || rect0.length !== 4 || !flat || flat.length % 8 !== 0 || flat.length === 0) return null;
  /** 四角の矩形（x0 x1 y0 y1）。辺が軸にそろわなければ null */
  const square = (q: readonly number[]): [number, number, number, number] | null => {
    const xs = [q[0]!, q[2]!, q[4]!, q[6]!];
    const ys = [q[1]!, q[3]!, q[5]!, q[7]!];
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const tol = 1e-6 * Math.max(1, ...xs.map(Math.abs), ...ys.map(Math.abs));
    const on = (v: number, a: number, b: number) => Math.abs(v - a) <= tol || Math.abs(v - b) <= tol;
    return xs.every((v) => on(v, x0, x1)) && ys.every((v) => on(v, y0, y1)) && x1 > x0 && y1 > y0 ? [x0, x1, y0, y1] : null;
  };
  const olds = Array.from({ length: flat.length / 8 }, (_, k) => square(flat.slice(8 * k, 8 * k + 8)));
  const news = quads.map(square);
  if (olds.some((x) => !x) || news.some((x) => !x)) return null;
  const was = olds as [number, number, number, number][];
  const now = news as [number, number, number, number][];

  // フォームの重なり：外へ向かって、フォームの行列と Do の所の cm を重ねる
  const matrixOf = (form: PdfStream): Affine | null => {
    const m = form.dict.get("Matrix") === undefined ? IDENTITY : pairs(doc, form.dict.get("Matrix"));
    return m && m.length === 6 ? (m as unknown as Affine) : null;
  };
  const boxOf = (form: PdfStream) => {
    const b = pairs(doc, form.dict.get("BBox"));
    return b && b.length === 4 ? b : null;
  };
  // §12.5.5 の算法 8.1：外観の BBox を行列で移した矩形を、/Rect に合わせる
  const m0 = matrixOf(top);
  const b0 = boxOf(top);
  if (!m0 || !b0 || !upright(m0)) return null;
  const corners = [apply(m0, b0[0]!, b0[1]!), apply(m0, b0[2]!, b0[3]!)];
  const [bx0, bx1, by0, by1] = [Math.min(corners[0]![0], corners[1]![0]), Math.max(corners[0]![0], corners[1]![0]), Math.min(corners[0]![1], corners[1]![1]), Math.max(corners[0]![1], corners[1]![1])];
  const [rx0, ry0, rx1, ry1] = [Math.min(rect0[0]!, rect0[2]!), Math.min(rect0[1]!, rect0[3]!), Math.max(rect0[0]!, rect0[2]!), Math.max(rect0[1]!, rect0[3]!)];
  if (!(bx1 > bx0 && by1 > by0)) return null;
  const sx = (rx1 - rx0) / (bx1 - bx0);
  const sy = (ry1 - ry0) / (by1 - by0);
  const fit: Affine = [sx, 0, 0, sy, rx0 - sx * bx0, ry0 - sy * by0];
  const chain: { form: PdfStream; ops: ContentOp[]; inner: Affine; name: string | null; resources: PdfDict | null }[] = [];
  let form: PdfStream = top;
  let total: Affine = then(m0, fit);
  for (let depth = 0; ; depth++) {
    if (depth > 4) return null;
    let ops: ContentOp[];
    try {
      ops = parseContent(doc.decodeStream(form));
    } catch {
      return null;
    }
    const does = ops.filter((o) => o.operator === "Do");
    if (does.length === 0) {
      chain.push({ form, ops, inner: total, name: null, resources: null });
      break;
    }
    // 状態の命令と、フォーム1つの Do だけ
    if (does.length !== 1 || !ops.every((o) => ["q", "Q", "gs", "cm", "Do"].includes(o.operator))) return null;
    let cm: Affine = IDENTITY;
    for (const o of ops) {
      if (o.operator === "Do") break;
      if (o.operator === "cm") {
        const n = o.operands.map((x) => doc.resolve(x));
        if (n.length !== 6 || !n.every((x) => typeof x === "number")) return null;
        cm = then(n as unknown as Affine, cm);
      }
    }
    const name = does[0]!.operands[0];
    const resources = doc.resolve(form.dict.get("Resources"));
    const xobjects = resources instanceof PdfDict ? doc.resolve(resources.get("XObject")) : null;
    const child = name instanceof PdfName && xobjects instanceof PdfDict ? doc.resolve(xobjects.get(name.name)) : null;
    if (!(child instanceof PdfStream) || !(resources instanceof PdfDict)) return null;
    const subtype = doc.resolve(child.dict.get("Subtype"));
    const inner = matrixOf(child);
    if (!(subtype instanceof PdfName) || subtype.name !== "Form" || !inner || !upright(cm) || !upright(inner)) return null;
    chain.push({ form, ops, inner: total, name: (name as PdfName).name, resources });
    total = then(then(inner, cm), total);
    form = child;
  }
  const leaf = chain[chain.length - 1]!;
  if (!upright(total)) return null;
  const back = invert(total);

  // いちばん内のフォームを、描く単位に分ける
  interface Unit { readonly state: ContentOp[]; readonly path: ContentOp[]; readonly paint: ContentOp; readonly width: number; box: [number, number, number, number] }
  const prefix: ContentOp[] = [];
  const units: Unit[] = [];
  let state: ContentOp[] = [];
  let path: ContentOp[] = [];
  let width = 1;
  for (const o of leaf.ops) {
    const n = o.operands.map((x) => doc.resolve(x));
    if (STATES.has(o.operator)) {
      if (path.length > 0) return null;
      // パターンの色（名前のある scn）は、パターンの空間がフォームに付くので、描く単位を動かすと模様がずれる
      if ((o.operator === "scn" || o.operator === "SCN") && n.some((x) => x instanceof PdfName)) return null;
      if (o.operator === "w" && typeof n[0] === "number") width = n[0];
      (units.length === 0 ? prefix : state).push(o);
      continue;
    }
    if (o.operator in PATH_ARGS) {
      if (n.length !== PATH_ARGS[o.operator] || !n.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
      path.push(o);
      continue;
    }
    if (PAINT.has(o.operator) && path.length > 0) {
      // 部分（m・re から）ごとに、同じ命令で描く単位に分ける（離れた部分を1つの命令で描いた外観も、四角ごとに）。
      // 塗りの部分どうしが重なると、分けて塗ったときの塗り方（偶奇・非零）が変わる：重なる部分は分けない
      const parts: ContentOp[][] = [];
      for (const p of path) {
        if (p.operator === "m" || p.operator === "re" || parts.length === 0) parts.push([]);
        parts[parts.length - 1]!.push(p);
      }
      const made = parts.map((part) => {
        const pts: number[] = [];
        for (const p of part) {
          const v = p.operands.map((x) => doc.resolve(x) as number);
          if (p.operator === "re") pts.push(...apply(total, v[0]!, v[1]!), ...apply(total, v[0]! + v[2]!, v[1]! + v[3]!));
          else for (let k = 0; k + 1 < v.length; k += 2) pts.push(...apply(total, v[k]!, v[k + 1]!));
        }
        const xs = pts.filter((_, k) => k % 2 === 0);
        const ys = pts.filter((_, k) => k % 2 === 1);
        return { path: part, box: [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)] as [number, number, number, number] };
      });
      const meets = (a: readonly number[], b: readonly number[]) => a[0]! < b[1]! && b[0]! < a[1]! && a[2]! < b[3]! && b[2]! < a[3]!;
      const apart = made.every((a, i) => made.every((b, j) => i === j || !meets(a.box, b.box)));
      const groups = apart ? made : [{ path, box: made.reduce((u, x) => [Math.min(u[0], x.box[0]), Math.max(u[1], x.box[1]), Math.min(u[2], x.box[2]), Math.max(u[3], x.box[3])] as [number, number, number, number], made[0]!.box) }];
      groups.forEach((g, i) => units.push({ state: i === 0 ? state : [], path: g.path, paint: o, width: width * Math.max(Math.abs(total[0]), Math.abs(total[3])), box: g.box }));
      [state, path] = [[], []];
      continue;
    }
    return null;
  }
  if (path.length > 0 || state.length > 0 || units.length === 0) return null;
  // 描く単位を、元の四角に割り当てる：高さの帯の重なりがいちばん大きい四角。2つの四角の帯に大きくかかる単位
  // （2つの行を1つの輪郭で塗る）は、作り直さない
  const owners = was.map((): Unit[] => []);
  for (const u of units) {
    // （線は、太さの半分まで外も、その単位の描くもの）
    const half = STROKES.has(u.paint.operator) ? u.width / 2 : 0;
    const overlap = was.map((q) => Math.min(u.box[3] + half, q[3]) - Math.max(u.box[2] - half, q[2]));
    const best = overlap.indexOf(Math.max(...overlap));
    const q = was[best]!;
    if (!(overlap[best]! > 0) || u.box[1] < q[0] || u.box[0] > q[1] || u.box[3] - u.box[2] > 1.5 * (q[3] - q[2])) return null;
    if (overlap.some((v, k) => k !== best && v > 0.25 * Math.min(q[3] - q[2], was[k]![3] - was[k]![2]))) return null;
    owners[best]!.push(u);
  }
  const models = was.map((q, k) => k).filter((k) => owners[k]!.length > 0);
  // 新しい四角ごとの描く単位
  const round = (v: number) => Math.round(v * 1e6) / 1e6 + 0;
  const written: ContentOp[] = [...prefix];
  const blocks: RedrawnBlock[] = [];
  const near = (a: readonly number[], b: readonly number[]) => a.every((v, k) => Math.abs(v - b[k]!) <= 1e-6 * Math.max(1, Math.abs(v)));
  now.forEach((r, i) => {
    const same = was.findIndex((q, k) => owners[k]!.length > 0 && near(q, r));
    const t = same >= 0 ? same : models.reduce((best, k) => {
      const [d, e] = [Math.abs(was[k]![3] - was[k]![2] - (r[3] - r[2])), Math.abs(was[best]![3] - was[best]![2] - (r[3] - r[2]))];
      return d < e - 1e-9 || (Math.abs(d - e) <= 1e-9 && Math.abs(k - i) < Math.abs(best - i)) ? k : best;
    }, models[0]!);
    const q = was[t]!;
    const k = (r[3] - r[2]) / (q[3] - q[2]);
    const middle = (q[0] + q[1]) / 2;
    const move = (x: number, y: number): [number, number] => (same >= 0 ? [x, y] : [x < middle ? r[0] + (x - q[0]) * k : r[1] + (x - q[1]) * k, r[2] + (y - q[2]) * k]);
    for (const u of owners[t]!) {
      written.push(...u.state);
      const pts: number[] = [];
      for (const p of u.path) {
        const v = p.operands.map((x) => doc.resolve(x) as number);
        let out: number[];
        if (p.operator === "re") {
          const [a, b] = [move(...apply(total, v[0]!, v[1]!)), move(...apply(total, v[0]! + v[2]!, v[1]! + v[3]!))];
          const [la, lb] = [apply(back, ...a), apply(back, ...b)];
          out = [round(la[0]), round(la[1]), round(lb[0] - la[0]), round(lb[1] - la[1])];
          pts.push(...apply(total, out[0]!, out[1]!), ...apply(total, out[0]! + out[2]!, out[1]! + out[3]!));
        } else {
          out = [];
          for (let j = 0; j + 1 < v.length; j += 2) {
            const l = apply(back, ...move(...apply(total, v[j]!, v[j + 1]!)));
            out.push(round(l[0]), round(l[1]));
            pts.push(...apply(total, round(l[0]), round(l[1])));
          }
        }
        written.push({ operator: p.operator, operands: out, start: 0, end: 0 });
      }
      written.push(u.paint);
      const xs = pts.filter((_, j) => j % 2 === 0);
      const ys = pts.filter((_, j) => j % 2 === 1);
      blocks.push({ box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], fill: FILLS.has(u.paint.operator), stroke: STROKES.has(u.paint.operator), half: STROKES.has(u.paint.operator) ? u.width / 2 : 0 });
    }
  });
  // 描いたものを囲む矩形（線の太さを含む）が、/Rect と、どのフォームの BBox にもなる
  const rect: Box = [Math.min(...blocks.map((b) => b.box[0] - b.half)), Math.min(...blocks.map((b) => b.box[1] - b.half)), Math.max(...blocks.map((b) => b.box[2] + b.half)), Math.max(...blocks.map((b) => b.box[3] + b.half))].map(round) as unknown as Box;
  /** フォームの空間（そのフォームの内容の空間 → ユーザー空間の行列 m）での、rect を囲む矩形 */
  const boxIn = (m: Affine) => {
    const inv = invert(m);
    const [a, b] = [apply(inv, rect[0], rect[1]), apply(inv, rect[2], rect[3])];
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])].map(round);
  };
  const copy = (f: PdfStream, box: number[], extra: [string, PdfObject][], data: Uint8Array) => {
    const map = new Map(f.dict.map);
    for (const key of ["Filter", "DecodeParms", "Length", "DL"]) map.delete(key);
    map.set("BBox", box);
    for (const [key, value] of extra) map.set(key, value);
    return doc.createObject(new PdfStream(new PdfDict(map), data, 0));
  };
  // いちばん外のフォームの行列に、算法 8.1 の合わせ（fit）を畳み込む：BBox を行列で移した矩形が /Rect と同じになり、
  // 合わせは何もしない。どのフォームの中身の空間も、ユーザー空間へは元と同じ行列で移る
  const folded = (level: number): [string, PdfObject][] => (level === 0 ? [["Matrix", [...chain[0]!.inner].map(round)]] : []);
  const last = chain.length - 1;
  let ref = copy(leaf.form, boxIn(total), folded(last), writeContent(written));
  for (let level = last - 1; level >= 0; level--) {
    const outer = chain[level]!;
    const listed = doc.resolve(outer.resources!.get("XObject"));
    const xobjects = new PdfDict(new Map(listed instanceof PdfDict ? listed.map : []));
    xobjects.map.set(outer.name!, ref);
    const resources = new PdfDict(new Map(outer.resources!.map));
    resources.map.set("XObject", xobjects);
    ref = copy(outer.form, boxIn(outer.inner), [["Resources", resources], ...folded(level)], writeContent(outer.ops));
  }
  const map = new Map(reshapedAnnotation(doc, annot, quads).map);
  map.set("Rect", [...rect]);
  map.set("AP", new PdfDict(new Map([["N", ref]])));
  return { dict: new PdfDict(map), blocks, rect };
}
