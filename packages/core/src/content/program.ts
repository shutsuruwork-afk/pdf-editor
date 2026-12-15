// 1回の解釈で使う入力は、必ずその時点のストリームを展開して連結したバイト列。
// 編集器が同じ内容を抽出・図形の追跡・書き戻しで読むので、直近の1ページ分だけ、
// バイトを照らし合わせて字句解析を共有する。命令の実行や資源の解決は別。
import { isWhitespace } from "../lexer";
import { parseContent, type ContentOp } from "./parse";

interface Program {
  readonly bytes: Uint8Array;
  readonly ops: ContentOp[];
  /** 先頭から、状態を持たない数値だけの命令。BI は EI の判定に後続のバイトも使うので含めない。 */
  readonly prefix: number;
}

const programs = new WeakMap<object, Program | null>();

/** 編集器だけで使う。文書を越えて命令や展開後のバイトを持たない。 */
export function editingReader<T extends object>(owner: T): T {
  programs.set(owner, null);
  return owner;
}

export function pageProgram(owner: object, data: Uint8Array): ContentOp[] {
  const previous = programs.get(owner);
  if (previous === undefined) return parseContent(data);
  if (data.length > 1_048_576) {
    programs.set(owner, null);
    return parseContent(data);
  }
  let offset = 0;
  let count = 0;
  if (previous) {
    const { bytes, ops, prefix } = previous;
    let end = 0;
    const n = Math.min(bytes.length, data.length);
    while (end < n && bytes[end] === data[end]) end++;
    if (end === bytes.length && end === data.length) return ops;
    // 先頭の演算子と、その直後の空白まで一致した所だけ。そこで被演算子も字句解析の状態も空。
    // 元の命令の終わりそのものでは足りない（例：f → f*）。
    while (count < prefix && ops[count]!.end < end) count++;
    while (count > 0 && !isWhitespace(data[ops[count - 1]!.end]!)) count--;
    if (count) offset = ops[count - 1]!.end;
  }
  // インライン画像のデータも参照するので、解析するのは所有している写し。
  const bytes = new Uint8Array(data);
  const tail = parseContent(bytes.subarray(offset));
  if (!previous || !count) {
    remember(owner, bytes, tail, 0);
    return tail;
  }
  const ops = previous.ops.slice(0, count);
  for (const op of tail) ops.push({ ...op, start: offset + op.start, end: offset + op.end });
  remember(owner, bytes, ops, count);
  return ops;
}

function remember(owner: object, bytes: Uint8Array, ops: ContentOp[], prefix: number): void {
  if (ops.length > 65_536) {
    programs.set(owner, null);
    return;
  }
  while (prefix < ops.length && ops[prefix]!.operator !== "BI" && ops[prefix]!.operands.every((x) => typeof x === "number")) prefix++;
  programs.set(owner, { bytes, ops, prefix });
}

export function tracked(owner: object): boolean {
  return programs.get(owner) != null;
}

/** §8.5。経路の構成・描画（W・W* は描画ではない）。 */
export const PATH = new Set(["m", "l", "c", "v", "y", "h", "re"]);
export const PAINT = new Set(["n", "S", "s", "f", "F", "f*", "B", "B*", "b", "b*"]);
