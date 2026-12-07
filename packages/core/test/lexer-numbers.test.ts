// 字句の数の読み方：速い道（文字列を作らずに読む）が、前の読み方（文字列にして parseFloat）と、値・整数か・読み終えた
// 位置まで同じであること。壊れた数・指数・長い数・続く字句も
import { describe, expect, it } from "vitest";
import { Lexer } from "../src/lexer";
import { rng } from "./helpers/random";

/** 前の読み方（lexer.ts の readNumber の、速い道を足す前のもの） */
function reference(d: Uint8Array, start: number): { value: number; integer: boolean; pos: number } {
  let pos = start;
  while (pos < d.length) {
    const c = d[pos]!;
    if ((c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e) pos++;
    else break;
  }
  let exponent = false;
  if (d[pos] === 0x65 || d[pos] === 0x45) {
    let p = pos + 1;
    if (d[p] === 0x2b || d[p] === 0x2d) p++;
    if (d[p] !== undefined && d[p]! >= 0x30 && d[p]! <= 0x39) {
      while (d[p] !== undefined && d[p]! >= 0x30 && d[p]! <= 0x39) p++;
      pos = p;
      exponent = true;
    }
  }
  let text = String.fromCharCode(...d.subarray(start, pos));
  text = text.replace(/^([+-])[+-]+/, "$1");
  const e = text.search(/[eE]/);
  const mantissa = e < 0 ? text : text.slice(0, e);
  const value = e >= 0 && /^[+-]?(\d+\.?\d*|\.\d+)$/.test(mantissa) ? Number(text) : Number.parseFloat(mantissa);
  return { value: Number.isFinite(value) ? value : 0, integer: !text.includes(".") && !exponent, pos };
}

const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

function check(s: string): void {
  const d = enc(s);
  const lx = new Lexer(d);
  const tok = lx.next();
  const want = reference(d, 0);
  expect(tok.type, s).toBe("number");
  if (tok.type !== "number") return;
  expect(Object.is(tok.value, want.value), `${s}: ${tok.value} / ${want.value}`).toBe(true);
  expect(tok.integer, s).toBe(want.integer);
  expect(lx.pos, s).toBe(want.pos);
}

describe("reading numbers", () => {
  it("reads every kind of number as before", () => {
    const fixed = ["0", "-0", "+0", "-0.0", "5.", "-5.", ".5", "-.5", "+.5", ".", "-", "+", "-.", "007", "1.5", "123.456", "0.1", "0.3", "-0.000001",
      "999999999999999", "9999999999999999", "1234567890123456789", "0.1234567890123456789012", "1.0000000000000000000000001", "3.14159265358979",
      "1e2", "1.5E-3", "1e", "1e+", "1-2e3", "--5", "+-5", "1.2.3", "1..2", "5-", "5+3", "12 34", "1.5 Tf", "2(x)", "3/F1", "4[", "0.5]", "-1e400", "1e-400"];
    for (const s of fixed) check(s);
  });

  it("reads random digit strings as before", () => {
    const rand = rng(20261207);
    const alphabet = "0123456789.-+eE ";
    for (let k = 0; k < 20000; k++) {
      const n = 1 + Math.floor(rand() * 24);
      let s = "";
      for (let i = 0; i < n; i++) s += alphabet[Math.floor(rand() * (k % 3 === 0 ? alphabet.length : 11))];
      s = s.replace(/^[ eE]+/, "");
      if (s === "" || !/^[0-9.+-]/.test(s)) continue;
      check(s);
    }
    // ふつうの小数（作成ソフトが書く形）：桁数と小数点の位置を変えて
    for (let k = 0; k < 20000; k++) {
      const digits = 1 + Math.floor(rand() * 18);
      let s = "";
      for (let i = 0; i < digits; i++) s += String(Math.floor(rand() * 10));
      const point = Math.floor(rand() * (digits + 1));
      s = s.slice(0, point) + (rand() < 0.8 ? "." : "") + s.slice(point);
      check((rand() < 0.3 ? "-" : "") + s);
    }
  });
});
