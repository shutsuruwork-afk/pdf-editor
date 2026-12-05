// フォントのプログラム（TrueType・CFF など）のバイナリを読むための小物。範囲の外を読むと PdfError。

import { PdfError } from "../errors";

export class FontFormatError extends PdfError {
  override name = "FontFormatError";
}

/** ビッグエンディアンの読み取り。位置は呼ぶ側が渡す（表は互いに参照しあうため、順に読むとは限らない）。 */
export class Bytes {
  constructor(
    readonly data: Uint8Array,
    /** 何を読んでいるか（誤りの説明に使う） */
    private readonly what: string,
  ) {}

  get length(): number {
    return this.data.length;
  }

  private check(at: number, n: number): void {
    if (!Number.isInteger(at) || at < 0 || at + n > this.data.length) {
      throw new FontFormatError(`${this.what}: reading ${n} bytes at ${at} beyond the end (${this.data.length})`);
    }
  }

  u8(at: number): number {
    this.check(at, 1);
    return this.data[at]!;
  }

  u16(at: number): number {
    this.check(at, 2);
    return (this.data[at]! << 8) | this.data[at + 1]!;
  }

  i16(at: number): number {
    const v = this.u16(at);
    return v >= 0x8000 ? v - 0x10000 : v;
  }

  u24(at: number): number {
    this.check(at, 3);
    return (this.data[at]! << 16) | (this.data[at + 1]! << 8) | this.data[at + 2]!;
  }

  u32(at: number): number {
    this.check(at, 4);
    return ((this.data[at]! << 24) | (this.data[at + 1]! << 16) | (this.data[at + 2]! << 8) | this.data[at + 3]!) >>> 0;
  }

  /** n バイト（1〜4）の符号なし整数（CFF の Offset） */
  uint(at: number, n: number): number {
    switch (n) {
      case 1: return this.u8(at);
      case 2: return this.u16(at);
      case 3: return this.u24(at);
      case 4: return this.u32(at);
      default: throw new FontFormatError(`${this.what}: offset size ${n}`);
    }
  }

  tag(at: number): string {
    this.check(at, 4);
    return String.fromCharCode(...this.data.subarray(at, at + 4));
  }

  slice(at: number, n: number): Uint8Array {
    this.check(at, n);
    return this.data.subarray(at, at + n);
  }

  fail(message: string): never {
    throw new FontFormatError(`${this.what}: ${message}`);
  }
}
