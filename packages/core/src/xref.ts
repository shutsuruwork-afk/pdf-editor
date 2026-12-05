// 相互参照（xref）の読み込み（ISO 32000-2 §7.5.4・§7.5.5・§7.5.8）。

import { PdfSyntaxError } from "./errors";
import { decodeStreamData } from "./filters";
import { Lexer } from "./lexer";
import { PdfDict, PdfStream, type PdfObject } from "./objects";
import { Parser, indexOfBytes } from "./parser";

export type XrefEntry =
  | { type: 0 }
  | { type: 1; offset: number; gen: number }
  | { type: 2; stream: number; index: number };

export interface XrefSection {
  /** この節に書かれた項目（オブジェクト番号 → 項目） */
  entries: Map<number, XrefEntry>;
  /** 表形式なら trailer 辞書、ストリーム形式ならストリーム辞書 */
  trailer: PdfDict;
  /** 表形式か、ストリーム形式か */
  kind: "table" | "stream";
}

const STARTXREF = Uint8Array.from("startxref", (c) => c.charCodeAt(0));
/** これより大きいオブジェクト番号を示す xref は壊れているとみなす（多くの実装の整数の上限） */
const MAX_OBJECT_NUMBER = 2 ** 31 - 1;

/** ファイル末尾側の startxref が指す位置。見つからなければ null。 */
export function findStartxref(data: Uint8Array): number | null {
  let at = -1;
  for (let i = indexOfBytes(data, STARTXREF, 0); i >= 0; i = indexOfBytes(data, STARTXREF, i + 1)) at = i;
  if (at < 0) return null;
  const t = new Lexer(data, at + STARTXREF.length).next();
  return t.type === "number" && t.integer && t.value >= 0 ? t.value : null;
}

/** offset から1つの xref 節（表またはストリーム）を読む。 */
export function readXrefSection(data: Uint8Array, offset: number): XrefSection {
  const lexer = new Lexer(data, offset);
  const save = lexer.pos;
  const t = lexer.next();
  if (t.type === "keyword" && t.value === "xref") return readTable(data, lexer);
  lexer.pos = save;
  return readStream(data, offset);
}

function readTable(data: Uint8Array, lexer: Lexer): XrefSection {
  const entries = new Map<number, XrefEntry>();
  for (;;) {
    const t = lexer.next();
    if (t.type === "keyword" && t.value === "trailer") break;
    const c = lexer.next();
    if (
      t.type !== "number" || !t.integer || t.value < 0 || c.type !== "number" || !c.integer || c.value < 0 ||
      t.value + c.value - 1 > MAX_OBJECT_NUMBER
    ) {
      throw new PdfSyntaxError("invalid xref subsection header", lexer.pos);
    }
    let start = t.value;
    for (let i = 0; i < c.value; i++) {
      const o = lexer.next();
      const g = lexer.next();
      const k = lexer.next();
      if (o.type !== "number" || g.type !== "number" || k.type !== "keyword" || (k.value !== "n" && k.value !== "f")) {
        throw new PdfSyntaxError("invalid xref entry", lexer.pos);
      }
      // よくある誤り：0番の空き項目なのに小節が1から始まっている
      if (i === 0 && start === 1 && k.value === "f" && o.value === 0 && g.value === 65535) start = 0;
      const num = start + i;
      if (entries.has(num)) continue;
      entries.set(num, k.value === "n" ? { type: 1, offset: o.value, gen: g.value } : { type: 0 });
    }
  }
  const trailer = new Parser(data, lexer.pos).parseObject();
  if (!(trailer instanceof PdfDict)) throw new PdfSyntaxError("trailer is not a dictionary", lexer.pos);
  return { entries, trailer, kind: "table" };
}

function intArray(v: PdfObject | undefined): number[] | null {
  if (!Array.isArray(v)) return null;
  const out: number[] = [];
  for (const x of v) {
    if (typeof x !== "number" || !Number.isInteger(x) || x < 0) return null;
    out.push(x);
  }
  return out;
}

function readStream(data: Uint8Array, offset: number): XrefSection {
  const obj = new Parser(data, offset).parseIndirectObject();
  if (!(obj.value instanceof PdfStream)) throw new PdfSyntaxError("xref is neither a table nor a stream", offset);
  const dict = obj.value.dict;
  const w = intArray(dict.get("W"));
  if (!w || w.length < 3 || w.some((x) => x > 8)) throw new PdfSyntaxError("invalid /W in xref stream", offset);
  const width = w[0]! + w[1]! + w[2]!;
  if (width === 0) throw new PdfSyntaxError("invalid /W in xref stream", offset);
  const size = dict.get("Size");
  const index = intArray(dict.get("Index")) ?? (typeof size === "number" ? [0, size] : null);
  if (!index || index.length % 2 !== 0) throw new PdfSyntaxError("invalid /Index in xref stream", offset);
  for (let i = 0; i < index.length; i += 2) {
    if (index[i]! + index[i + 1]! - 1 > MAX_OBJECT_NUMBER) throw new PdfSyntaxError("invalid /Index in xref stream", offset);
  }
  // xref ストリーム自身は暗号化されない（§7.6.3）。/Length も直接値でなければならない。
  const rows = decodeStreamData(dict, obj.value.raw);

  const field = (pos: number, n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + rows[pos + i]!;
    return v;
  };
  const entries = new Map<number, XrefEntry>();
  let pos = 0;
  for (let s = 0; s < index.length; s += 2) {
    const first = index[s]!;
    const count = index[s + 1]!;
    for (let i = 0; i < count; i++, pos += width) {
      // データが /Index の項目数に足りない：xref ストリームが壊れている（qpdf・pdf.js と同じく、使わずに組み立て直す）
      if (pos + width > rows.length) throw new PdfSyntaxError("xref stream data is shorter than its /Index", offset);
      const num = first + i;
      const type = w[0] === 0 ? 1 : field(pos, w[0]!);
      const f2 = field(pos + w[0]!, w[1]!);
      const f3 = field(pos + w[0]! + w[1]!, w[2]!);
      if (entries.has(num)) continue;
      if (type === 0) entries.set(num, { type: 0 });
      else if (type === 1) entries.set(num, { type: 1, offset: f2, gen: f3 });
      else if (type === 2) entries.set(num, { type: 2, stream: f2, index: f3 });
      // それ以外の種類は null オブジェクトへの参照として扱う（項目を作らない）
    }
  }
  return { entries, trailer: dict, kind: "stream" };
}


