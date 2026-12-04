// オブジェクトの構文解析（ISO 32000-2 §7.3）

import { PdfSyntaxError } from "./errors";
import { Lexer, isWhitespace, type Token } from "./lexer";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "./objects";

export { PdfSyntaxError } from "./errors";

/** 入れ子の上限。悪意ある入力でスタックを使い切らないため。 */
export const MAX_DEPTH = 256;

export interface ParserOptions {
  /** ストリームの /Length が間接参照のときに値を求める。 */
  resolveLength?: (ref: PdfRef) => number | undefined;
}

export interface IndirectObject {
  num: number;
  gen: number;
  value: PdfObject;
}

const ENDSTREAM = Uint8Array.from("endstream", (c) => c.charCodeAt(0));

/** ファイルの構造を表すキーワード。配列・辞書の途中でこれが来たら、その配列・辞書は閉じ忘れとみなす。 */
const STRUCTURAL = new Set(["obj", "endobj", "stream", "endstream", "xref", "trailer", "startxref"]);

export function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0]!;
  for (let i = hay.indexOf(first, from); i >= 0 && i + needle.length <= hay.length; i = hay.indexOf(first, i + 1)) {
    let k = 1;
    while (k < needle.length && hay[i + k] === needle[k]) k++;
    if (k === needle.length) return i;
  }
  return -1;
}

export class Parser {
  readonly lexer: Lexer;

  constructor(
    data: Uint8Array,
    pos = 0,
    private readonly options: ParserOptions = {},
  ) {
    this.lexer = new Lexer(data, pos);
  }

  parseObject(): PdfObject {
    return this.parseFrom(this.lexer.next(), 0);
  }

  /** 「n g obj … endobj」を読む（§7.3.10）。辞書の後に stream があればストリームとして読む。 */
  parseIndirectObject(): IndirectObject {
    const start = this.lexer.pos;
    const n = this.lexer.next();
    const g = this.lexer.next();
    const k = this.lexer.next();
    if (
      n.type !== "number" || !n.integer || n.value < 0 ||
      g.type !== "number" || !g.integer || g.value < 0 ||
      k.type !== "keyword" || k.value !== "obj"
    ) {
      throw new PdfSyntaxError("expected indirect object header", start);
    }
    // 中身のない「n g obj endobj」は null として読む（qpdf・pdf.js と同じ）
    if (this.peekKeyword("endobj")) return { num: n.value, gen: g.value, value: null };
    let value = this.parseObject();
    if (value instanceof PdfDict && this.peekKeyword("stream")) value = this.readStream(value);
    this.peekKeyword("endobj"); // endobj は欠けていても受け入れる
    return { num: n.value, gen: g.value, value };
  }

  /** 次の字句が指定のキーワードなら読み進めて true、そうでなければ位置を戻して false。 */
  private peekKeyword(word: string): boolean {
    const saved = this.lexer.pos;
    const t = this.lexer.next();
    if (t.type === "keyword" && t.value === word) return true;
    this.lexer.pos = saved;
    return false;
  }

  private keywordAt(pos: number, word: Uint8Array): boolean {
    const d = this.lexer.data;
    while (pos < d.length && isWhitespace(d[pos]!)) pos++;
    for (let i = 0; i < word.length; i++) if (d[pos + i] !== word[i]) return false;
    return true;
  }

  /** "stream" の直後から読む（§7.3.8.1）。/Length が誤っていれば endstream を探す。 */
  private readStream(dict: PdfDict): PdfStream {
    const d = this.lexer.data;
    let p = this.lexer.pos;
    if (d[p] === 0x0d) p++;
    if (d[p] === 0x0a) p++;
    const start = p;
    let end = -1;
    const length = this.lengthOf(dict.get("Length"));
    if (length !== undefined && start + length <= d.length && this.keywordAt(start + length, ENDSTREAM)) {
      end = start + length;
    } else {
      const k = indexOfBytes(d, ENDSTREAM, start);
      end = k < 0 ? d.length : k;
      if (end > start && d[end - 1] === 0x0a) end--;
      if (end > start && d[end - 1] === 0x0d) end--;
    }
    this.lexer.pos = end;
    this.lexer.skipWhitespace();
    if (this.keywordAt(this.lexer.pos, ENDSTREAM)) this.lexer.pos += ENDSTREAM.length;
    return new PdfStream(dict, d.subarray(start, end), start);
  }

  private lengthOf(v: PdfObject | undefined): number | undefined {
    if (v instanceof PdfRef) v = this.options.resolveLength?.(v);
    return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
  }

  private parseFrom(tok: Token, depth: number): PdfObject {
    if (depth > MAX_DEPTH) throw new PdfSyntaxError("nesting too deep", this.lexer.pos);
    switch (tok.type) {
      case "number":
        return tok.integer && tok.value >= 0 ? this.maybeRef(tok.value) : tok.value;
      case "name":
        return new PdfName(tok.value);
      case "string":
        return new PdfString(tok.bytes, tok.hex);
      case "delim":
        if (tok.value === "[") return this.parseArray(depth);
        if (tok.value === "<<") return this.parseDict(depth);
        throw new PdfSyntaxError(`unexpected '${tok.value}'`, this.lexer.pos);
      case "keyword":
        if (tok.value === "true") return true;
        if (tok.value === "false") return false;
        if (tok.value === "null") return null;
        throw new PdfSyntaxError(`unexpected keyword '${tok.value}'`, this.lexer.pos);
      case "eof":
        throw new PdfSyntaxError("unexpected end of data", this.lexer.pos);
    }
  }

  /** 「n g R」なら参照、そうでなければ整数として先読みを戻す。 */
  private maybeRef(num: number): PdfObject {
    const saved = this.lexer.pos;
    const gen = this.lexer.next();
    if (gen.type === "number" && gen.integer && gen.value >= 0) {
      const r = this.lexer.next();
      if (r.type === "keyword" && r.value === "R") return new PdfRef(num, gen.value);
    }
    this.lexer.pos = saved;
    return num;
  }

  /**
   * 配列・辞書（inside）の中で読んだ字句のうち、値にならないものの扱い。
   * - 構造のキーワード・外側を閉じる記号（配列の中の >>）："close"。位置を戻し、閉じ忘れとして終える。
   * - true・false・null 以外の知らないキーワード、場違いな記号（辞書の中の ]、{ }）："skip"。読み飛ばす。
   * - それ以外："value"。
   */
  private strayToken(tok: Token, start: number, inside: "array" | "dict"): "close" | "skip" | "value" {
    if (tok.type === "keyword") {
      if (tok.value === "true" || tok.value === "false" || tok.value === "null") return "value";
      if (!STRUCTURAL.has(tok.value)) return "skip";
    } else if (tok.type === "delim") {
      if (tok.value === "[" || tok.value === "<<") return "value";
      if (!(inside === "array" && tok.value === ">>")) return "skip";
    } else {
      return "value";
    }
    this.lexer.pos = start;
    return "close";
  }

  private parseArray(depth: number): PdfObject[] {
    const out: PdfObject[] = [];
    for (;;) {
      const start = this.lexer.pos;
      const tok = this.lexer.next();
      if (tok.type === "delim" && tok.value === "]") return out;
      if (tok.type === "eof") throw new PdfSyntaxError("unterminated array", this.lexer.pos);
      const kind = this.strayToken(tok, start, "array");
      if (kind === "close") return out;
      if (kind === "skip") continue;
      out.push(this.parseFrom(tok, depth + 1));
    }
  }

  private parseDict(depth: number): PdfDict {
    const dict = new PdfDict();
    for (;;) {
      const start = this.lexer.pos;
      const tok = this.lexer.next();
      if (tok.type === "delim" && tok.value === ">>") return dict;
      if (tok.type === "eof") throw new PdfSyntaxError("unterminated dictionary", this.lexer.pos);
      if (tok.type !== "name") {
        // キーが名前でない壊れた辞書：知らないキーワードは読み飛ばし、それ以外はその値を読み捨てて続行する。
        // 例：/FontName /AASGAA+Arial,Unicode MS（名前に空白が混ざっている）
        const kind = this.strayToken(tok, start, "dict");
        if (kind === "close") return dict;
        if (kind === "value") this.parseFrom(tok, depth + 1);
        continue;
      }
      const valueStart = this.lexer.pos;
      const valueTok = this.lexer.next();
      // 値のないキー：null（＝項目なし、§7.3.7）として捨てる
      if (valueTok.type === "delim" && valueTok.value === ">>") return dict;
      const kind = this.strayToken(valueTok, valueStart, "dict");
      if (kind === "close") return dict;
      if (kind === "skip") continue; // 値が知らないキーワード：項目ごと捨てる
      const value = this.parseFrom(valueTok, depth + 1);
      // 値が null のキーは「存在しない」と同じ（§7.3.7）
      if (value !== null) dict.map.set(tok.value, value);
    }
  }
}

export function parseObject(data: Uint8Array, pos = 0): PdfObject {
  return new Parser(data, pos).parseObject();
}
