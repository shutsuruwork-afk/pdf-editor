// コンテンツストリーム（§7.8.2）を描画命令の列にする。壊れた入力でも例外を投げず、読めるところまで読む。
// 各命令は元のバイト列での範囲を持つ。直した命令だけを書き換え、ほかは元のバイトのまま残すため。

import { isDelimiter, isWhitespace, Lexer, type Token } from "../lexer";
import { PdfDict, PdfName, PdfString, type PdfObject } from "../objects";
import { ByteWriter, formatName, writeObject } from "../writer";

/** 描画命令：被演算子と演算子（§7.8.2）。 */
export interface ContentOp {
  /** 演算子（例："Tj"）。インライン画像（BI … ID … EI）は "BI" で、辞書が operands[0]、データが data。 */
  readonly operator: string;
  readonly operands: PdfObject[];
  /** 元のバイト列での範囲：最初の被演算子の始まりから、演算子（インライン画像は EI）の終わりまで */
  readonly start: number;
  readonly end: number;
  /** インライン画像のデータ（フィルタはかかったまま）。ID のない壊れたインライン画像では undefined。 */
  readonly data?: Uint8Array;
}

/** 演算子（Annex A）。インライン画像の終わりを探すときに、続きが命令の列らしいかを見るのに使う。 */
export const OPERATORS = new Set([
  "b", "b*", "B", "B*", "BDC", "BI", "BMC", "BT", "BX", "c", "cm", "CS", "cs", "d", "d0", "d1", "Do", "DP", "EI",
  "EMC", "ET", "EX", "f", "F", "f*", "G", "g", "gs", "h", "i", "ID", "j", "J", "K", "k", "l", "m", "M", "MP", "n",
  "q", "Q", "re", "RG", "rg", "ri", "s", "S", "SC", "sc", "SCN", "scn", "sh", "T*", "Tc", "Td", "TD", "Tf", "Tj",
  "TJ", "TL", "Tm", "Tr", "Ts", "Tw", "Tz", "v", "w", "W", "W*", "y", "'", '"',
]);

const MAX_DEPTH = 256;
const E = 0x45;
const I = 0x49;

/** コンテンツストリーム（展開したもの）を命令の列にする。 */
export function parseContent(data: Uint8Array): ContentOp[] {
  return appendContent(data, 0, []);
}

/** 命令の切れ目（被演算子なし）から読み、ふたたび切れ目に来た所でだけ中断できる。 */
export function appendContent(data: Uint8Array, from: number, ops: ContentOp[], stop?: (pos: number) => boolean): ContentOp[] {
  const lx = new Lexer(data, from);
  let operands: PdfObject[] = [];
  let start = -1;
  for (;;) {
    lx.skipWhitespace();
    const at = lx.pos;
    const tok = lx.next();
    if (tok.type === "eof") break; // 演算子のない被演算子は捨てる
    if (tok.type === "keyword" && !isValueKeyword(tok.value)) {
      if (start < 0) start = at;
      if (tok.value === "BI") {
        // BI の前の被演算子は、どの命令にも属さない
        ops.push(readInlineImage(lx, at));
      } else {
        ops.push({ operator: tok.value, operands, start, end: lx.pos });
      }
      if (stop?.(lx.pos)) break;
      operands = [];
      start = -1;
      continue;
    }
    const value = readValue(lx, tok, 0);
    if (value === undefined) continue; // 場違いな ] >> { } は読み飛ばす
    if (start < 0) start = at;
    operands.push(value);
  }
  return ops;
}

function isValueKeyword(k: string): boolean {
  return k === "true" || k === "false" || k === "null";
}

/**
 * 被演算子を1つ読む。コンテンツストリームに間接参照はないので、「1 0 R」は数として読む（R は知らない演算子）。
 * 配列・辞書の中に演算子が現れたら、閉じ忘れとしてそこで閉じ、演算子は外側で読む。値にならないものは undefined。
 */
function readValue(lx: Lexer, tok: Token, depth: number): PdfObject | undefined {
  switch (tok.type) {
    case "number":
      return tok.value;
    case "name":
      return new PdfName(tok.value);
    case "string":
      return new PdfString(tok.bytes, tok.hex);
    case "keyword":
      return tok.value === "true" ? true : tok.value === "false" ? false : null;
    case "delim":
      if (depth >= MAX_DEPTH) return undefined;
      if (tok.value === "[") return readArray(lx, depth + 1);
      if (tok.value === "<<") return readDict(lx, depth + 1);
      return undefined;
    case "eof":
      return undefined;
  }
}

function readArray(lx: Lexer, depth: number): PdfObject[] {
  const out: PdfObject[] = [];
  for (;;) {
    lx.skipWhitespace();
    const at = lx.pos;
    const tok = lx.next();
    if (tok.type === "eof") return out;
    if (tok.type === "delim" && tok.value === "]") return out;
    if (isOperator(tok)) continue;
    const v = readValue(lx, tok, depth);
    if (v !== undefined) out.push(v);
  }
}

function readDict(lx: Lexer, depth: number): PdfDict {
  const dict = new PdfDict();
  for (;;) {
    lx.skipWhitespace();
    const at = lx.pos;
    const tok = lx.next();
    if (tok.type === "eof") return dict;
    if (tok.type === "delim" && tok.value === ">>") return dict;
    if (isOperator(tok)) continue;
    if (tok.type !== "name") {
      readValue(lx, tok, depth); // キーが名前でない：値ごと読み捨てる
      continue;
    }
    lx.skipWhitespace();
    const valueAt = lx.pos;
    const valueTok = lx.next();
    if (valueTok.type === "eof") return dict;
    if ((valueTok.type === "delim" && valueTok.value === ">>") || isOperator(valueTok)) {
      lx.pos = valueAt; // 値のないキー
      continue;
    }
    const v = readValue(lx, valueTok, depth);
    if (v !== undefined && v !== null) dict.map.set(tok.value, v);
  }
}

/**
 * 配列・辞書の中の演算子は読み飛ばし、閉じる記号（なければ終わり）まで読み続ける。pdf.js・poppler と同じ読み方で、
 * "[(a) 0 Tc -250 (b)] TJ" のように配列の中に演算子を書くファイルを、見えるとおりに読む。
 */
function isOperator(tok: Token): boolean {
  return tok.type === "keyword" && !isValueKeyword(tok.value);
}

// ---- インライン画像（§8.9.7） ----------------------------------------------

/** BI を読んだ直後から、ID までの辞書と、EI までのデータを読む。 */
function readInlineImage(lx: Lexer, start: number): ContentOp {
  const d = lx.data;
  const dict = new PdfDict();
  let sawId = false;
  for (;;) {
    lx.skipWhitespace();
    const at = lx.pos;
    const tok = lx.next();
    if (tok.type === "eof") break;
    if (tok.type === "keyword" && tok.value === "ID") {
      sawId = true;
      break;
    }
    if (tok.type === "keyword" && !isValueKeyword(tok.value)) {
      // ID のないまま次の命令が来た：画像はなかったことにして、その命令から読み直す
      lx.pos = at;
      return { operator: "BI", operands: [dict], start, end: at };
    }
    if (tok.type !== "name") {
      readValue(lx, tok, 0);
      continue;
    }
    lx.skipWhitespace();
    const valueAt = lx.pos;
    const valueTok = lx.next();
    if (valueTok.type === "keyword" && !isValueKeyword(valueTok.value)) {
      lx.pos = valueAt;
      continue;
    }
    const v = readValue(lx, valueTok, 0);
    if (v !== undefined && v !== null) dict.map.set(tok.value, v);
  }
  if (!sawId) return { operator: "BI", operands: [dict], start, end: d.length };

  // ID の後の空白1つの次からがデータ
  let dataStart = lx.pos;
  if (dataStart < d.length && isWhitespace(d[dataStart]!)) dataStart++;
  const found = findEI(d, dataStart, dict);
  if (!found) {
    lx.pos = d.length;
    return { operator: "BI", operands: [dict], start, end: d.length, data: d.subarray(dataStart) };
  }
  lx.pos = found.ei + 2;
  return { operator: "BI", operands: [dict], start, end: found.ei + 2, data: d.subarray(dataStart, found.dataEnd) };
}

/** 辞書の値を、略記（§8.9.7 表 92・93）と正式な名前のどちらでも引く。 */
function inlineValue(dict: PdfDict, short: string, long: string): PdfObject | undefined {
  return dict.get(short) ?? dict.get(long);
}

function filters(dict: PdfDict): string[] {
  const f = inlineValue(dict, "F", "Filter");
  const list = Array.isArray(f) ? f : f === undefined ? [] : [f];
  return list.map((x) => (x instanceof PdfName ? x.name : ""));
}

/** データの長さが決まっているとき（/L、または無圧縮で大きさが分かるとき）、その長さ。分からなければ undefined。 */
function knownLength(dict: PdfDict): number | undefined {
  const l = inlineValue(dict, "L", "Length");
  if (typeof l === "number" && Number.isInteger(l) && l >= 0) return l;
  if (filters(dict).length > 0) return undefined;
  const w = inlineValue(dict, "W", "Width");
  const h = inlineValue(dict, "H", "Height");
  if (typeof w !== "number" || typeof h !== "number" || !(w > 0) || !(h > 0)) return undefined;
  const mask = inlineValue(dict, "IM", "ImageMask") === true;
  const bpcValue = inlineValue(dict, "BPC", "BitsPerComponent");
  const bpc = mask ? 1 : typeof bpcValue === "number" ? bpcValue : undefined;
  const comps = mask ? 1 : components(inlineValue(dict, "CS", "ColorSpace"));
  if (bpc === undefined || comps === undefined) return undefined;
  return Math.ceil((w * comps * bpc) / 8) * h;
}

function components(cs: PdfObject | undefined): number | undefined {
  const name = cs instanceof PdfName ? cs.name : Array.isArray(cs) && cs[0] instanceof PdfName ? cs[0].name : undefined;
  if (name === "G" || name === "DeviceGray" || name === "CalGray") return 1;
  if (name === "RGB" || name === "DeviceRGB" || name === "CalRGB" || name === "Lab") return 3;
  if (name === "CMYK" || name === "DeviceCMYK") return 4;
  if (name === "I" || name === "Indexed") return 1;
  return undefined;
}

/** p から空白を飛ばした位置に、区切られた EI があればその位置。 */
function eiAt(d: Uint8Array, p: number): number {
  while (p < d.length && isWhitespace(d[p]!)) p++;
  if (d[p] !== E || d[p + 1] !== I) return -1;
  const after = d[p + 2];
  return after === undefined || isWhitespace(after) || isDelimiter(after) ? p : -1;
}

/** データの後の EI の位置（E の位置）と、データの終わり。見つからなければ null。 */
function findEI(d: Uint8Array, dataStart: number, dict: PdfDict): { ei: number; dataEnd: number } | null {
  // 1. 長さが分かっている
  const n = knownLength(dict);
  if (n !== undefined && dataStart + n <= d.length) {
    const ei = eiAt(d, dataStart + n);
    if (ei >= 0) return { ei, dataEnd: dataStart + n };
  }
  // 2. ASCII のフィルタは、データの終わりに印（> または ~>）がある
  const first = filters(dict)[0];
  const mark = first === "AHx" || first === "ASCIIHexDecode" ? ">" : first === "A85" || first === "ASCII85Decode" ? "~>" : "";
  if (mark) {
    for (let i = dataStart; i < d.length; i++) {
      if (d[i] !== mark.charCodeAt(0) || (mark.length === 2 && d[i + 1] !== 0x3e)) continue;
      const ei = eiAt(d, i + mark.length);
      if (ei >= 0) return { ei, dataEnd: i + mark.length };
      break;
    }
  }
  // 3. 前後を空白で区切られ、続きが命令の列らしい EI。なければ、前に空白のない EI も認める
  for (const needSpace of [true, false]) {
    for (let i = dataStart; i + 1 < d.length; i++) {
      if (d[i] !== E || d[i + 1] !== I) continue;
      const spaced = i > dataStart && isWhitespace(d[i - 1]!);
      if (needSpace && i > dataStart && !spaced) continue;
      const after = d[i + 2];
      if (after !== undefined && !isWhitespace(after) && !isDelimiter(after)) continue;
      if (looksLikeContent(d, i + 2)) return { ei: i, dataEnd: spaced ? i - 1 : i };
    }
  }
  return null;
}

const LOOKAHEAD = 256;

/**
 * p からの続きが、命令の列らしいか。字句の頭が ASCII で、演算子は知っているものだけ。
 * 見るのは、次に現れる EI のバイトの手前まで（最大 LOOKAHEAD バイト）。その先は別の EI の候補なので判断に使わない。
 * こうすると判断が本当のデータの終わりより後ろに依存しないので、命令の範囲だけを読み直しても同じ結果になる。
 * ID（次のインライン画像のデータが続く）・コメント・見る範囲の端まで来れば、その先は問わない。
 */
function looksLikeContent(d: Uint8Array, p: number): boolean {
  let end = Math.min(d.length, p + LOOKAHEAD);
  for (let i = p; i + 1 < end; i++) {
    if (d[i] === E && d[i + 1] === I) {
      end = i;
      break;
    }
  }
  const lx = new Lexer(d.subarray(0, end), p);
  for (let n = 0; n < 16; n++) {
    while (lx.pos < end && isWhitespace(d[lx.pos]!)) lx.pos++;
    if (lx.pos >= end) return true;
    const c = d[lx.pos]!;
    if (c === 0x25) return true;
    if (c > 0x7e || c < 0x20) return false;
    const tok = lx.next();
    if (lx.pos >= end) return true; // 見る範囲の端で切れた字句は問わない
    if (tok.type !== "keyword" || isValueKeyword(tok.value)) continue;
    if (!OPERATORS.has(tok.value)) return false;
    if (tok.value === "ID") return true;
  }
  return true;
}

// ---- 書き出し -------------------------------------------------------------

/** 命令の列を、コンテンツストリームのバイト列にする（1命令1行）。 */
export function writeContent(ops: readonly ContentOp[]): Uint8Array {
  const w = new ByteWriter();
  for (const op of ops) {
    if (op.operator === "BI") {
      w.bytes(inlineImage(op));
      continue;
    }
    for (const x of op.operands) {
      writeObject(w, x);
      w.separator();
    }
    w.text(op.operator).text("\n");
  }
  return w.toBytes();
}

/**
 * インライン画像を書く。辞書からデータの長さが決まらないとき（フィルタがある・大きさと合わないなど）は、
 * 終わりを EI を探して決めることになり、データの中の EI と取り違えうるので、データの長さ /L（PDF 2.0）を足す。
 */
function inlineImage(op: ContentOp): Uint8Array {
  let dict = op.operands[0] instanceof PdfDict ? op.operands[0] : new PdfDict();
  if (op.data !== undefined && knownLength(dict) !== op.data.length) {
    dict = new PdfDict(new Map(dict.map));
    dict.map.delete("Length");
    dict.map.set("L", op.data.length);
  }
  const w = new ByteWriter();
  w.text("BI");
  for (const [k, v] of dict.map) {
    w.separator().text(formatName(k)).text(" ");
    writeObject(w, v);
  }
  if (op.data === undefined) return w.text("\n").toBytes();
  return w.separator().text("ID ").bytes(op.data).text("\nEI\n").toBytes();
}
