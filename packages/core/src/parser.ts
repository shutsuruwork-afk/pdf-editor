// オブジェクトの構文解析（ISO 32000-2 §7.3）

import { Lexer, type Token } from "./lexer";
import { PdfDict, PdfName, PdfRef, PdfString, type PdfObject } from "./objects";

export class PdfSyntaxError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(`${message} (offset ${offset})`);
  }
}

/** 入れ子の上限。悪意ある入力でスタックを使い切らないため。 */
export const MAX_DEPTH = 256;

export class Parser {
  readonly lexer: Lexer;

  constructor(data: Uint8Array, pos = 0) {
    this.lexer = new Lexer(data, pos);
  }

  parseObject(): PdfObject {
    return this.parseFrom(this.lexer.next(), 0);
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

  private parseArray(depth: number): PdfObject[] {
    const out: PdfObject[] = [];
    for (;;) {
      const tok = this.lexer.next();
      if (tok.type === "delim" && tok.value === "]") return out;
      if (tok.type === "eof") throw new PdfSyntaxError("unterminated array", this.lexer.pos);
      out.push(this.parseFrom(tok, depth + 1));
    }
  }

  private parseDict(depth: number): PdfDict {
    const dict = new PdfDict();
    for (;;) {
      const tok = this.lexer.next();
      if (tok.type === "delim" && tok.value === ">>") return dict;
      if (tok.type === "eof") throw new PdfSyntaxError("unterminated dictionary", this.lexer.pos);
      if (tok.type !== "name") {
        // キーが名前でない壊れた辞書：その値を読み捨てて続行する。
        this.parseFrom(tok, depth + 1);
        continue;
      }
      const valueTok = this.lexer.next();
      if (valueTok.type === "delim" && valueTok.value === ">>") {
        dict.map.set(tok.value, null); // 値のないキー
        return dict;
      }
      const value = this.parseFrom(valueTok, depth + 1);
      // 値が null のキーは「存在しない」と同じ（§7.3.7）
      if (value !== null) dict.map.set(tok.value, value);
    }
  }
}

export function parseObject(data: Uint8Array, pos = 0): PdfObject {
  return new Parser(data, pos).parseObject();
}
