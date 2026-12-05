// 単純なフィルタ（ISO 32000-2 §7.4.2・§7.4.3・§7.4.4.2・§7.4.5）。

import { PdfFilterError } from "../errors";
import { isWhitespace } from "../lexer";

class Output {
  buf = new Uint8Array(1024);
  len = 0;
  constructor(private readonly max: number) {}
  push(b: number): void {
    if (this.len === this.buf.length) this.grow(1);
    this.buf[this.len++] = b;
  }
  pushAll(bytes: Uint8Array): void {
    if (this.len + bytes.length > this.buf.length) this.grow(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }
  private grow(n: number): void {
    const need = this.len + n;
    if (need > this.max) throw new PdfFilterError(`decoded data exceeds ${this.max} bytes`);
    const next = new Uint8Array(Math.min(Math.max(need, this.buf.length * 2), this.max));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }
  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function hexValue(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

// どのフィルタも寛容に読む。形式に合わないデータ（読み方が実装ごとに違う）に当たったら notes に書く。
// 終わりの印がなくデータが尽きただけなら書かない（どの実装も、そこまでを同じに読む）。

export function asciiHexDecode(data: Uint8Array, max: number, notes?: string[]): Uint8Array {
  const out = new Output(max);
  let high = -1;
  let invalid = false;
  for (const c of data) {
    if (c === 0x3e) break; // '>' で終わり
    const v = hexValue(c);
    if (v < 0) {
      // 空白は無視する。ほかの字は誤り（§7.4.2）：飛ばして続ける
      if (!isWhitespace(c)) invalid = true;
      continue;
    }
    if (high < 0) high = v;
    else {
      out.push(high * 16 + v);
      high = -1;
    }
  }
  if (high >= 0) out.push(high * 16);
  if (invalid) notes?.push("ASCIIHexDecode: invalid character");
  return out.result();
}

export function ascii85Decode(data: Uint8Array, max: number, notes?: string[]): Uint8Array {
  const out = new Output(max);
  const group: number[] = [];
  let invalid = false;
  const flush = (n: number) => {
    // n 文字のグループ（n < 5 なら 'u' で埋める）から n-1 バイトを出す
    let v = 0;
    for (let i = 0; i < 5; i++) v = v * 85 + (i < n ? group[i]! : 84);
    for (let i = 0; i < n - 1; i++) out.push(Math.floor(v / 256 ** (3 - i)) & 0xff);
  };
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!;
    if (c === 0x7e) break; // '~>' で終わり
    if (isWhitespace(c)) continue;
    if (c === 0x7a && group.length === 0) {
      out.pushAll(new Uint8Array(4)); // 'z' は 0 が4つ
      continue;
    }
    if (c < 0x21 || c > 0x75) {
      // 範囲外の文字（グループの途中の 'z' も）は誤り（§7.4.3）：飛ばして続ける
      invalid = true;
      continue;
    }
    group.push(c - 0x21);
    if (group.length === 5) {
      // 2^32 − 1 を超えるグループは誤り
      if (group.reduce((v, x) => v * 85 + x, 0) > 0xffffffff) invalid = true;
      flush(5);
      group.length = 0;
    }
  }
  if (group.length > 1) flush(group.length);
  else if (group.length === 1) invalid = true; // 1字だけのグループは誤り
  if (invalid) notes?.push("ASCII85Decode: invalid data");
  return out.result();
}

export function runLengthDecode(data: Uint8Array, max: number): Uint8Array {
  const out = new Output(max);
  let i = 0;
  while (i < data.length) {
    const n = data[i++]!;
    if (n === 128) break;
    if (n < 128) {
      const end = Math.min(i + n + 1, data.length);
      out.pushAll(data.subarray(i, end));
      i = end;
    } else {
      if (i >= data.length) break;
      const b = data[i++]!;
      for (let k = 0; k < 257 - n; k++) out.push(b);
    }
  }
  return out.result();
}

export function lzwDecode(data: Uint8Array, earlyChange: number, max: number, notes?: string[]): Uint8Array {
  const out = new Output(max);
  let dict: Uint8Array[] = [];
  const reset = () => {
    dict = [];
    for (let i = 0; i < 256; i++) dict.push(Uint8Array.of(i));
    dict.push(new Uint8Array(0), new Uint8Array(0)); // 256: clear, 257: EOD
  };
  reset();
  let codeLen = 9;
  let prev: Uint8Array | null = null;
  let buf = 0;
  let cnt = 0;
  let pos = 0;
  for (;;) {
    while (cnt < codeLen) {
      if (pos >= data.length) return out.result();
      buf = ((buf << 8) | data[pos++]!) >>> 0;
      cnt += 8;
    }
    cnt -= codeLen;
    const code = (buf >>> cnt) & ((1 << codeLen) - 1);
    buf &= (1 << cnt) - 1;
    if (code === 256) {
      reset();
      codeLen = 9;
      prev = null;
      continue;
    }
    if (code === 257) break;
    let entry: Uint8Array;
    if (code < dict.length) entry = dict[code]!;
    else if (code === dict.length && prev) {
      entry = new Uint8Array(prev.length + 1);
      entry.set(prev);
      entry[prev.length] = prev[0]!;
    } else {
      // 不正な符号：ここまでの出力を使う
      notes?.push("LZWDecode: invalid code");
      break;
    }
    out.pushAll(entry);
    if (prev && dict.length < 4096) {
      const added = new Uint8Array(prev.length + 1);
      added.set(prev);
      added[prev.length] = entry[0]!;
      dict.push(added);
    }
    prev = entry;
    if (dict.length + earlyChange >= 1 << codeLen && codeLen < 12) codeLen++;
  }
  return out.result();
}
