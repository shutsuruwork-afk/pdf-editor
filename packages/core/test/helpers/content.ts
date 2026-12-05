// 命令の列を比べるための、書き出しに頼らない表現。
import { PdfDict, PdfName, PdfString, type ContentOp, type PdfObject } from "../../src";

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export function objectKey(o: PdfObject): string {
  if (o === null) return "null";
  if (typeof o === "boolean" || typeof o === "number") return String(o);
  if (o instanceof PdfName) return `/${JSON.stringify(o.name)}`;
  if (o instanceof PdfString) return `${o.hex ? "<" : "("}${hex(o.bytes)}`;
  if (Array.isArray(o)) return `[${o.map(objectKey).join(" ")}]`;
  if (o instanceof PdfDict) return `<<${[...o.map].map(([k, v]) => `${JSON.stringify(k)}:${objectKey(v)}`).join(" ")}>>`;
  return "?";
}

/**
 * 書き出して読み直したものと比べる表現。書き出しは、辞書から長さが決まらないインライン画像に正しい長さ /L を書き、
 * 合わない /Length（/L と同じキーの略さない形）は除くので、インライン画像の辞書の /L と /Length は除く（データそのものは比べる）。
 */
export function writtenKey(op: ContentOp): string {
  if (op.operator !== "BI" || !(op.operands[0] instanceof PdfDict)) return opKey(op);
  const dict = new PdfDict(new Map(op.operands[0].map));
  dict.map.delete("L");
  dict.map.delete("Length");
  return opKey({ ...op, operands: [dict] });
}

export function opKey(op: ContentOp): string {
  const data = op.data === undefined ? "" : ` data:${hex(op.data)}`;
  return `${op.operands.map(objectKey).join(" ")} ${JSON.stringify(op.operator)}${data}`;
}

// ---- 独立した実装（qpdf、test/tools/content_ops.py）と突き合わせるための正規形 ----

const fixed = (n: number) => {
  if (Math.abs(n) >= 1e15) return "big";
  const s = n.toFixed(6);
  return s === "-0.000000" ? "0.000000" : s;
};
const latin1Hex = (s: string) => Array.from(s, (c) => (c.charCodeAt(0) & 0xff).toString(16).padStart(2, "0")).join("");

export function canonicalObject(o: PdfObject): string {
  if (o === null) return "null";
  if (typeof o === "boolean") return o ? "true" : "false";
  if (typeof o === "number") return fixed(o);
  if (o instanceof PdfName) return `/${latin1Hex(o.name)}`;
  if (o instanceof PdfString) return `(${hex(o.bytes)})`;
  if (Array.isArray(o)) return `[${o.map(canonicalObject).join(",")}]`;
  if (o instanceof PdfDict) {
    const items = [...o.map].filter(([, v]) => v !== null).map(([k, v]) => [`/${latin1Hex(k)}`, canonicalObject(v)]);
    items.sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : 1));
    return `<<${items.map(([k, v]) => `${k}=${v}`).join(",")}>>`;
  }
  return "?";
}

export function canonicalOp(op: ContentOp, sha1: (b: Uint8Array) => string): string {
  if (op.operator === "BI") {
    // 終わりの空白をデータに含めるかは実装ごとに違うので、除いて比べる
    let data = op.data ?? new Uint8Array(0);
    let n = data.length;
    while (n > 0 && [0, 9, 10, 12, 13, 32].includes(data[n - 1]!)) n--;
    data = data.subarray(0, n);
    return `BI(${sha1(data)})`;
  }
  return `${op.operator}(${op.operands.map(canonicalObject).join(",")})`;
}
