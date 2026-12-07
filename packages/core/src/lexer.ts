// 字句解析（ISO 32000-2 §7.2）。壊れた入力でも例外ではなく寛容に読む。

import { latin1 } from "./bytes";

export type Token =
  | { type: "number"; value: number; integer: boolean }
  | { type: "name"; value: string }
  | { type: "string"; bytes: Uint8Array; hex: boolean }
  | { type: "delim"; value: "[" | "]" | "<<" | ">>" | "{" | "}" }
  | { type: "keyword"; value: string }
  | { type: "eof" };

export function isWhitespace(c: number): boolean {
  return c === 0x00 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d || c === 0x20;
}

export function isDelimiter(c: number): boolean {
  // ( ) < > [ ] { } / %
  return (
    c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b ||
    c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25
  );
}

function hexValue(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

export class Lexer {
  constructor(
    readonly data: Uint8Array,
    public pos = 0,
  ) {}

  /** 空白とコメントを読み飛ばす。 */
  skipWhitespace(): void {
    const d = this.data;
    while (this.pos < d.length) {
      const c = d[this.pos]!;
      if (isWhitespace(c)) {
        this.pos++;
      } else if (c === 0x25) {
        while (this.pos < d.length && d[this.pos] !== 0x0a && d[this.pos] !== 0x0d) this.pos++;
      } else {
        break;
      }
    }
  }

  next(): Token {
    this.skipWhitespace();
    const d = this.data;
    if (this.pos >= d.length) return { type: "eof" };
    const c = d[this.pos]!;
    switch (c) {
      case 0x5b: this.pos++; return { type: "delim", value: "[" };
      case 0x5d: this.pos++; return { type: "delim", value: "]" };
      case 0x7b: this.pos++; return { type: "delim", value: "{" };
      case 0x7d: this.pos++; return { type: "delim", value: "}" };
      case 0x2f: return this.readName();
      case 0x28: return this.readLiteralString();
      case 0x3c:
        if (d[this.pos + 1] === 0x3c) { this.pos += 2; return { type: "delim", value: "<<" }; }
        return this.readHexString();
      case 0x3e:
        if (d[this.pos + 1] === 0x3e) { this.pos += 2; return { type: "delim", value: ">>" }; }
        this.pos++; // 単独の '>' は不正。読み飛ばして続行する。
        return this.next();
      case 0x29:
        this.pos++; // 対応のない ')' も読み飛ばす。
        return this.next();
    }
    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) return this.readNumber();
    return this.readKeyword();
  }

  private readNumber(): Token {
    const d = this.data;
    const start = this.pos;
    // 速い道：符号1つまで・数字・小数点1つまでの、ふつうの数（コンテンツの被演算子のほとんど）。文字列を作らずに読む。
    // 値は下の読み方と同じ：数字が15桁まで（2^53 未満の整数）で小数点以下が22桁まで（10^k が正確）なら、
    // 整数 ÷ 10^k は、IEEE の割り算で正しく丸めた値で、parseFloat と同じになる
    let p = start;
    const negative = d[p] === 0x2d;
    if (negative || d[p] === 0x2b) p++;
    let whole = 0;
    let digits = 0;
    let fraction = -1;
    for (; p < d.length; p++) {
      const c = d[p]!;
      if (c >= 0x30 && c <= 0x39) {
        whole = whole * 10 + (c - 0x30);
        digits++;
        if (fraction >= 0) fraction++;
      } else if (c === 0x2e && fraction < 0) fraction = 0;
      else break;
    }
    const after = d[p];
    if (digits > 0 && digits <= 15 && fraction <= 22 && after !== 0x2b && after !== 0x2d && after !== 0x2e && after !== 0x65 && after !== 0x45) {
      this.pos = p;
      const magnitude = fraction > 0 ? whole / 10 ** fraction : whole;
      return { type: "number", value: negative ? -magnitude : magnitude, integer: fraction < 0 };
    }
    while (this.pos < d.length) {
      const c = d[this.pos]!;
      if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) this.pos++;
      else break;
    }
    // 指数表記（1e2・1.5E-3）。PDF にはないが書く作成ソフトがあり、pdf.js も数として読む。
    // e の後に数字（または符号と数字）が続かなければ、e は次の字句（演算子など）の始まり。
    let exponent = false;
    if (d[this.pos] === 0x65 || d[this.pos] === 0x45) {
      let p = this.pos + 1;
      if (d[p] === 0x2b || d[p] === 0x2d) p++;
      if (d[p] !== undefined && d[p]! >= 0x30 && d[p]! <= 0x39) {
        while (d[p] !== undefined && d[p]! >= 0x30 && d[p]! <= 0x39) p++;
        this.pos = p;
        exponent = true;
      }
    }
    let text = latin1(d.subarray(start, this.pos));
    // "--5" のような壊れた符号は先頭の符号だけ残す。
    text = text.replace(/^([+-])[+-]+/, "$1");
    // 指数の前が壊れている（"1-2e3" など）ときは、指数を使わない
    const e = text.search(/[eE]/);
    const mantissa = e < 0 ? text : text.slice(0, e);
    const value = e >= 0 && /^[+-]?(\d+\.?\d*|\.\d+)$/.test(mantissa) ? Number(text) : Number.parseFloat(mantissa);
    return {
      type: "number",
      value: Number.isFinite(value) ? value : 0,
      integer: !text.includes(".") && !exponent,
    };
  }

  private readName(): Token {
    const d = this.data;
    this.pos++; // '/'
    let out = "";
    while (this.pos < d.length) {
      const c = d[this.pos]!;
      if (isWhitespace(c) || isDelimiter(c)) break;
      if (c === 0x23) {
        const h = hexValue(d[this.pos + 1] ?? -1);
        const l = hexValue(d[this.pos + 2] ?? -1);
        if (h >= 0 && l >= 0) {
          out += String.fromCharCode(h * 16 + l);
          this.pos += 3;
          continue;
        }
      }
      out += String.fromCharCode(c);
      this.pos++;
    }
    // 名前はバイト列。1バイト=1文字（latin1）で保持し、情報を失わない。
    return { type: "name", value: out };
  }

  private readLiteralString(): Token {
    const d = this.data;
    this.pos++; // '('
    const out: number[] = [];
    let depth = 1;
    while (this.pos < d.length) {
      const c = d[this.pos++]!;
      if (c === 0x28) { depth++; out.push(c); continue; }
      if (c === 0x29) { if (--depth === 0) break; out.push(c); continue; }
      if (c === 0x0d) { // 改行は CR / CRLF / LF のどれでも LF に正規化（§7.3.4.2）
        if (d[this.pos] === 0x0a) this.pos++;
        out.push(0x0a);
        continue;
      }
      if (c !== 0x5c) { out.push(c); continue; }
      // エスケープ
      const e = d[this.pos++];
      if (e === undefined) break;
      switch (e) {
        case 0x6e: out.push(0x0a); break; // \n
        case 0x72: out.push(0x0d); break; // \r
        case 0x74: out.push(0x09); break; // \t
        case 0x62: out.push(0x08); break; // \b
        case 0x66: out.push(0x0c); break; // \f
        case 0x0d: if (d[this.pos] === 0x0a) this.pos++; break; // 行継続
        case 0x0a: break; // 行継続
        default:
          if (e >= 0x30 && e <= 0x37) { // \ddd（8進、最大3桁）
            let v = e - 0x30;
            for (let i = 0; i < 2; i++) {
              const o = d[this.pos];
              if (o === undefined || o < 0x30 || o > 0x37) break;
              v = v * 8 + (o - 0x30);
              this.pos++;
            }
            out.push(v & 0xff);
          } else {
            out.push(e); // \( \) \\ と未知のエスケープは文字そのもの
          }
      }
    }
    return { type: "string", bytes: Uint8Array.from(out), hex: false };
  }

  private readHexString(): Token {
    const d = this.data;
    this.pos++; // '<'
    const out: number[] = [];
    let high = -1;
    while (this.pos < d.length) {
      const c = d[this.pos++]!;
      if (c === 0x3e) break;
      const v = hexValue(c);
      if (v < 0) continue; // 空白と不正な文字は無視
      if (high < 0) high = v;
      else { out.push(high * 16 + v); high = -1; }
    }
    if (high >= 0) out.push(high * 16); // 奇数桁は末尾に0を補う
    return { type: "string", bytes: Uint8Array.from(out), hex: true };
  }

  private readKeyword(): Token {
    const d = this.data;
    const start = this.pos;
    while (this.pos < d.length) {
      const c = d[this.pos]!;
      if (isWhitespace(c) || isDelimiter(c)) break;
      this.pos++;
    }
    if (this.pos === start) this.pos++; // 進まない場合も必ず1バイト進める（無限ループ防止）
    const n = this.pos - start;
    return { type: "keyword", value: n <= 3 ? shortKeyword(d, start, n) : latin1(d.subarray(start, this.pos)) };
  }
}

/**
 * 3バイトまでの字句（演算子のほとんど：Tf・TJ・re・cm…）の文字列。同じものは同じ文字列を使う（字句ごとに文字列を
 * 作らない）。覚える数には上限を置く（壊れた・悪意のある入力で、覚えるものが際限なく増えない）
 */
const SHORT_KEYWORDS = new Map<number, string>();
const MAX_SHORT_KEYWORDS = 4096;
function shortKeyword(d: Uint8Array, start: number, n: number): string {
  let key = n;
  for (let i = 0; i < 3; i++) key = key * 256 + (i < n ? d[start + i]! : 0);
  let s = SHORT_KEYWORDS.get(key);
  if (s === undefined) {
    s = n === 1 ? String.fromCharCode(d[start]!) : n === 2 ? String.fromCharCode(d[start]!, d[start + 1]!) : String.fromCharCode(d[start]!, d[start + 1]!, d[start + 2]!);
    if (SHORT_KEYWORDS.size < MAX_SHORT_KEYWORDS) SHORT_KEYWORDS.set(key, s);
  }
  return s;
}
