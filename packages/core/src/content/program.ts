// 1回の解釈で使う入力は、必ずその時点のストリームを展開して連結したバイト列。
// 編集器が同じ内容を抽出・図形の追跡・書き戻しで読むので、直近の1ページ分だけ、
// バイトを照らし合わせて字句解析を共有する。命令の実行や資源の解決は別。
import { isWhitespace } from "../lexer";
import { appendContent, parseContent, type ContentOp } from "./parse";

interface Program {
  readonly bytes: Uint8Array;
  readonly ops: ContentOp[];
  /** 先頭から、後続のバイトを参照しない命令。BI は EI の判定に後続のバイトも使うので含めない。 */
  readonly prefix: number;
  /** 最後のインライン画像より後ろ。画像データに前の版のバイト列を抱え込まない。 */
  readonly suffix: number;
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
  const ops = previous && count ? previous.ops.slice(0, count) : [];
  if (previous && previous.ops.length - count > 8) {
    // 末尾が同じバイト列でも、その初めが文字列内、配列内、コメント内などかもしれない。
    // 変更部分を必ず読み、両方が命令を読み終わった位置を見つけて初めて、そこから先を渡せる。
    const old = previous.ops;
    const delta = bytes.length - previous.bytes.length;
    let start = bytes.length;
    while (start > offset && start - delta > offset && bytes[start - 1] === previous.bytes[start - delta - 1]) start--;
    let k = Math.max(count, previous.suffix - 1);
    appendContent(bytes, offset, ops, (at) => {
      if (at < start) return false;
      while (k < old.length && old[k]!.end + delta < at) k++;
      if (k >= old.length || old[k]!.end + delta !== at) return false;
      // 同じ位置でも後続の命令オブジェクトは作り直す。同一性は先頭からの一致の証拠にしている。
      for (k++; k < old.length; k++) {
        const op = old[k]!;
        ops.push({ operator: op.operator, operands: op.operands, start: op.start + delta, end: op.end + delta });
      }
      return true;
    });
  } else appendContent(bytes, offset, ops);
  if (ops.length > 65_536) programs.set(owner, null);
  else {
    let prefix = count;
    while (prefix < ops.length && ops[prefix]!.operator !== "BI") prefix++;
    let suffix = prefix < ops.length ? ops.length : 0;
    while (suffix && ops[suffix - 1]!.operator !== "BI") suffix--;
    programs.set(owner, { bytes, ops, prefix, suffix });
  }
  return ops;
}

export function tracked(owner: object): boolean {
  return programs.get(owner) != null;
}

/** §8.5。経路の構成・描画（W・W* は描画ではない）。 */
export const PATH = new Set(["m", "l", "c", "v", "y", "h", "re"]);
export const PAINT = new Set(["n", "S", "s", "f", "F", "f*", "B", "B*", "b", "b*"]);
