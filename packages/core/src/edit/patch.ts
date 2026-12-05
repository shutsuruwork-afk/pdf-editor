// 描画命令への書き戻し：文字を描く命令（Tj・TJ・'・"）だけを、その場で書き換える。
//
// 考え方（§9.4）：行の行列（Tlm）を置く命令（BT・Td・TD・Tm・T*・'・"）から次のそれまでの間、ペンは文字を描く
// 命令をまたいで進み続ける。この「区間」の中では、どの字の位置も「行の行列からのペンの変位」1つで決まる。
// そこで、字を置きたいペンの位置を与えて、区間の中の命令を TJ の数（ペンの送り）で書き直す：
//   - 区間の中で最初に変わる命令から、区間の終わりまでを書き直す。変えない字は元のペンの位置に置く。
//   - 区間の外は、行の行列で位置が決まり、ペンに依らないので、1バイトも変えない。
//   - 文字を描く命令のほかは（書体・色・印つきコンテンツ・図形など）すべて元のまま。書き直した字は、元の命令と
//     同じグラフィックス状態・同じ描画順・同じ印の中に描かれる。
// ペンの送りは、抽出（src/text/extract.ts）と同じ式で計算する。書き直す前と同じ計算になる字は、位置が1ビットも
// 変わらない。

import type { ContentOp } from "../content/parse";
import { PdfError } from "../errors";
import type { FontGlyph } from "../font/font";
import { isDelimiter, isWhitespace } from "../lexer";
import { PdfString, type PdfObject } from "../objects";
import { adjustAdvance, glyphAdvance, type TextChar, type TextRun } from "../text/extract";
import { formatNumber, formatString } from "../writer";
import { codeBytes } from "./encode";

/** 編集できない・書き戻せないときの例外 */
export class EditError extends PdfError {
  override name = "EditError";
}

/** 命令の中に置く1字 */
export interface PlacedGlyph {
  /** 文字列に書くバイト列（1つのコード） */
  readonly bytes: Uint8Array;
  readonly glyph: FontGlyph;
  /** 描く前のペンの座標（run.matrix の空間） */
  readonly pen: readonly [number, number];
  /**
   * 編集した行の字か。編集した行の字の間の数は、小数4桁（字の大きさの 1000 万分の 1）に丸める。
   * 変えない字（同じ命令にいる、ほかの行の字）は、元の位置を丸めずに再現する。
   */
  readonly edited: boolean;
}

/** 命令の実行ごとの、新しい字の並び（描く順） */
export type RunPatches = ReadonlyMap<TextRun, readonly PlacedGlyph[]>;

type Item = Uint8Array | number;

/** 元の字を、そのままの位置に置く */
export function originalGlyphs(run: TextRun, chars: readonly TextChar[]): PlacedGlyph[] {
  const out: PlacedGlyph[] = [];
  for (let i = run.first; i < run.first + run.count; i++) {
    const c = chars[i]!;
    out.push({ bytes: codeBytes(c.glyph.code, c.glyph.length), glyph: c.glyph, pen: c.pen, edited: false });
  }
  return out;
}

/**
 * コンテンツ（ページの内容か、1つのフォーム）を書き直したバイト列を返す。
 * @param data コンテンツ（展開したもの）
 * @param ops data の命令の列（parseContent）
 * @param runs このコンテンツの1回の実行の、文字を描く命令の実行（実行した順）
 * @param chars ページの字（run.first・run.count が指すもの）
 * @param patches 書き換える実行と、その新しい字の並び
 * @param options.verbatim false にすると、書き直しても同じになる命令も、元のバイトを残さずに書き直す
 *   （書き出しそのものを確かめるためのもの。既定は true）
 */
export function patchContent(
  data: Uint8Array,
  ops: readonly ContentOp[],
  runs: readonly TextRun[],
  chars: readonly TextChar[],
  patches: RunPatches,
  options: { verbatim?: boolean } = {},
): Uint8Array {
  const verbatim = options.verbatim ?? true;
  const segments = new Map<number, TextRun[]>();
  for (const run of runs) {
    const list = segments.get(run.segment);
    if (list) list.push(run);
    else segments.set(run.segment, [run]);
  }
  const replacements: { start: number; end: number; bytes: Uint8Array }[] = [];
  for (const list of segments.values()) {
    const first = list.findIndex((r) => patches.has(r));
    if (first < 0) continue;
    let pen: readonly [number, number] = list[first]!.start;
    for (let i = first; i < list.length; i++) {
      const run = list[i]!;
      const op = ops[run.op];
      if (!op || !SHOW.has(op.operator)) throw new EditError(`operation ${run.op} is not a text-showing operator`);
      const patch = patches.get(run);
      if (!patch && verbatim && pen[0] === run.start[0] && pen[1] === run.start[1]) {
        // 変えない命令で、始まりのペンも元のまま：何もしない
        pen = run.end;
        continue;
      }
      const { items, end } = place(run, patch ?? originalGlyphs(run, chars), pen);
      if (verbatim && sameItems(items, originalItems(op))) {
        // 元の命令と同じ字・同じ数になった：元のバイトのまま残す。ペンは、元の命令が送った分（終わりの数も含む）だけ進む
        pen = pen[0] === run.start[0] && pen[1] === run.start[1] ? run.end : [pen[0] + (run.end[0] - run.start[0]), pen[1] + (run.end[1] - run.start[1])];
        continue;
      }
      pen = end;
      replacements.push({ start: op.start, end: op.end, bytes: write(op, items) });
    }
  }
  return splice(data, replacements);
}

const SHOW = new Set(["Tj", "TJ", "'", '"']);

/** 字を、与えたペンの位置に置く TJ の要素の並び（文字列と数）と、終わりのペン */
function place(run: TextRun, glyphs: readonly PlacedGlyph[], start: readonly [number, number]): { items: Item[]; end: [number, number] } {
  const vertical = run.font.vertical;
  const axis: 0 | 1 = vertical ? 1 : 0;
  // TJ の数 1000 あたりのペンの送り（符号は逆）
  const unit = vertical ? run.fontSize : run.fontSize * run.hScale;
  // 大きさ 0 の字：TJ の数でペンを送れず、こちらの計算では数に意味がない（表示するソフトが別の大きさで描くなら、
  // 数を落とすと位置が変わる）。書き直さない
  if (!(Math.abs(unit) > 0) || !Number.isFinite(unit)) throw new EditError("text of zero size cannot be rewritten");
  const pen: [number, number] = [start[0], start[1]];
  const items: Item[] = [];
  for (const g of glyphs) {
    const other = vertical ? 0 : 1;
    const target = g.pen[axis];
    const along = target - pen[axis];
    const cross = Math.abs(g.pen[other] - pen[other]);
    if (!(cross <= 1e-9 * Math.max(1, Math.abs(g.pen[other])))) throw new EditError("a glyph cannot be moved off its baseline within a text-showing operator");
    const n = adjustment(along, target, pen[axis], unit, g.edited, (v) => adjustAdvance(v, vertical, run.fontSize, run.hScale)[axis]);
    if (n !== 0) {
      items.push(n);
      const [tx, ty] = adjustAdvance(n, vertical, run.fontSize, run.hScale);
      pen[0] += tx;
      pen[1] += ty;
    }
    const last = items[items.length - 1];
    if (last instanceof Uint8Array) items[items.length - 1] = concat(last, g.bytes);
    else items.push(g.bytes);
    const [tx, ty] = glyphAdvance(g.glyph, run.font, run.fontSize, run.charSpacing, run.wordSpacing, run.hScale);
    pen[0] += tx;
    pen[1] += ty;
  }
  return { items, end: pen };
}

/** ペンを along だけ送って target に置くための TJ の数。要らなければ 0 */
function adjustment(along: number, target: number, current: number, unit: number, edited: boolean, advance: (n: number) => number): number {
  if (along === 0) return 0;
  const exact = (-along * 1000) / unit;
  if (!Number.isFinite(exact)) throw new EditError("text of zero size cannot be repositioned");
  const rounded = Math.round(exact * 1e4) / 1e4 + 0;
  if (edited) return rounded;
  // 変えない字：丸めた数で元の位置に（計算の誤差の範囲で）戻るなら、それを使う（元の命令の数がそのまま出る）。
  // 戻らなければ、丸めない数
  const tolerance = 1e-11 * Math.max(1, Math.abs(target));
  if (Math.abs(along) <= tolerance) return 0;
  if (Math.abs(current + advance(rounded) - target) <= tolerance) return rounded;
  return Number(formatNumber(exact));
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** 元の命令の要素（文字列と数）。続く文字列はつなぎ、0 の数は除く（place の出す形） */
function originalItems(op: ContentOp): Item[] | null {
  const a = op.operands;
  let raw: readonly PdfObject[];
  if (op.operator === "TJ") {
    if (!Array.isArray(a[0])) return null;
    raw = a[0];
  } else {
    const s = a[op.operator === '"' ? 2 : 0];
    raw = s === undefined ? [] : [s];
  }
  const out: Item[] = [];
  for (const x of raw) {
    if (typeof x === "number") {
      if (x !== 0) out.push(x);
    } else if (x instanceof PdfString) {
      if (x.bytes.length === 0) continue;
      const last = out[out.length - 1];
      if (last instanceof Uint8Array) out[out.length - 1] = concat(last, x.bytes);
      else out.push(x.bytes);
    } else return null; // 文字列でも数でもない要素（読むときは無視する）：書き直して除く
  }
  // 終わりの数は、区間の次の命令の字の位置にだけ効く。place は次の命令の側で送るので、ここでは比べない
  while (typeof out[out.length - 1] === "number") out.pop();
  return out;
}

function sameItems(a: readonly Item[], b: readonly Item[] | null): boolean {
  if (!b || a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    if (typeof x === "number" || typeof y === "number") return x === y;
    return x.length === y.length && x.every((v, k) => v === y[k]);
  });
}

/** 命令を書く。' と " は、行を送る部分（T*。" は語間・字間も）を先に書く */
function write(op: ContentOp, items: readonly Item[]): Uint8Array {
  const hex = firstString(op)?.hex ?? false;
  let text = "";
  if (op.operator === "'") text = "T*";
  else if (op.operator === '"') {
    const [aw, ac] = op.operands;
    if (typeof aw === "number") text += `${formatNumber(aw)} Tw `;
    if (typeof ac === "number") text += `${formatNumber(ac)} Tc `;
    text += "T*";
  }
  const parts: Uint8Array[] = [];
  const put = (s: string) => parts.push(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  if (text) put(items.length > 0 ? `${text} ` : text);
  if (items.length === 1 && items[0] instanceof Uint8Array) {
    parts.push(formatString(items[0], hex));
    put(" Tj");
  } else if (items.length > 0) {
    put("[");
    for (const item of items) {
      if (typeof item === "number") put(formatNumber(item));
      else parts.push(formatString(item, hex));
    }
    put("] TJ");
  }
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function firstString(op: ContentOp): PdfString | null {
  for (const x of op.operands) {
    if (x instanceof PdfString) return x;
    if (Array.isArray(x)) for (const y of x) if (y instanceof PdfString) return y;
  }
  return null;
}

/** data の範囲を置き換える。置き換えの前後が、隣の字句とつながらないようにする */
function splice(data: Uint8Array, replacements: { start: number; end: number; bytes: Uint8Array }[]): Uint8Array {
  if (replacements.length === 0) return data;
  replacements.sort((a, b) => a.start - b.start);
  const parts: Uint8Array[] = [];
  let at = 0;
  const regular = (c: number | undefined) => c !== undefined && !isWhitespace(c) && !isDelimiter(c);
  const SPACE = Uint8Array.of(0x20);
  for (const r of replacements) {
    if (r.start < at) throw new EditError("operations to rewrite overlap");
    parts.push(data.subarray(at, r.start));
    const before = r.start > 0 ? data[r.start - 1] : undefined;
    const after = data[r.end];
    if (r.bytes.length === 0) {
      // 命令を消す：前後の字句がつながらないように、空白を1つ残す
      if (regular(before) && regular(after)) parts.push(SPACE);
    } else {
      if (regular(before) && regular(r.bytes[0])) parts.push(SPACE);
      parts.push(r.bytes);
      if (regular(r.bytes[r.bytes.length - 1]) && regular(after)) parts.push(SPACE);
    }
    at = r.end;
  }
  parts.push(data.subarray(at));
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
