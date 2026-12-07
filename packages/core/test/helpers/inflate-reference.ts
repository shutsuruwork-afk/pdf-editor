// 検査用の手本：表を使わない Flate の展開（1ビットずつ符号を読む。src/filters/inflate.ts の前の実装を、そのまま残した
// もの）。新しい実装が、壊れた・途中で切れたデータでも同じ結果（出力と「形式に合わない」の印）を返すことを確かめる。

import { PdfFilterError } from "../../src/errors";

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** 展開後の大きさの既定の上限（圧縮爆弾への備え）。 */
const DEFAULT_MAX_OUTPUT = 256 * 1024 * 1024;

interface Huffman {
  count: Uint16Array;
  symbol: Uint16Array;
}

class EndOfInput {}
class BadData {}

function buildHuffman(lengths: ArrayLike<number>, n: number): Huffman {
  const count = new Uint16Array(16);
  const symbol = new Uint16Array(n);
  for (let s = 0; s < n; s++) count[lengths[s]!]!++;
  let left = 1;
  for (let len = 1; len < 16; len++) {
    left = (left << 1) - count[len]!;
    if (left < 0) throw new BadData(); // 過剰な符号
  }
  const offs = new Uint16Array(16);
  for (let len = 1; len < 15; len++) offs[len + 1] = offs[len]! + count[len]!;
  for (let s = 0; s < n; s++) {
    const l = lengths[s]!;
    if (l !== 0) symbol[offs[l]!++] = s;
  }
  count[0] = 0;
  return { count, symbol };
}

const FIXED_LEN = (() => {
  const l = new Uint8Array(288);
  l.fill(8, 0, 144);
  l.fill(9, 144, 256);
  l.fill(7, 256, 280);
  l.fill(8, 280, 288);
  return buildHuffman(l, 288);
})();
const FIXED_DIST = buildHuffman(new Uint8Array(30).fill(5), 30);

class Inflater {
  private bitBuf = 0;
  private bitCnt = 0;
  out: Uint8Array;
  outLen = 0;
  /** 形式に合わないデータに当たって止まった */
  invalid = false;

  constructor(
    private readonly input: Uint8Array,
    private pos: number,
    private readonly maxOutput: number,
  ) {
    this.out = new Uint8Array(Math.min(Math.max(input.length * 4, 1024), maxOutput));
  }

  private bits(n: number): number {
    let v = this.bitBuf;
    while (this.bitCnt < n) {
      if (this.pos >= this.input.length) throw new EndOfInput();
      v |= this.input[this.pos++]! << this.bitCnt;
      this.bitCnt += 8;
    }
    this.bitBuf = v >>> n;
    this.bitCnt -= n;
    return v & ((1 << n) - 1);
  }

  private reserve(n: number): void {
    const need = this.outLen + n;
    if (need <= this.out.length) return;
    if (need > this.maxOutput) throw new PdfFilterError(`inflated data exceeds ${this.maxOutput} bytes`);
    const next = new Uint8Array(Math.min(Math.max(need, this.out.length * 2), this.maxOutput));
    next.set(this.out.subarray(0, this.outLen));
    this.out = next;
  }

  private decode(h: Huffman): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len < 16; len++) {
      code |= this.bits(1);
      const count = h.count[len]!;
      if (code - count < first) return h.symbol[index + (code - first)]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new BadData();
  }

  private stored(): void {
    this.bitBuf = 0; // バイト境界に揃える（残りは常に8ビット未満）
    this.bitCnt = 0;
    if (this.pos + 4 > this.input.length) throw new EndOfInput();
    const i = this.input;
    const len = i[this.pos]! | (i[this.pos + 1]! << 8);
    const nlen = i[this.pos + 2]! | (i[this.pos + 3]! << 8);
    this.pos += 4;
    if (len !== (~nlen & 0xffff)) throw new BadData();
    const avail = Math.min(len, i.length - this.pos);
    this.reserve(avail);
    this.out.set(i.subarray(this.pos, this.pos + avail), this.outLen);
    this.outLen += avail;
    this.pos += avail;
    if (avail < len) throw new EndOfInput();
  }

  private codes(lencode: Huffman, distcode: Huffman): void {
    for (;;) {
      let sym = this.decode(lencode);
      if (sym < 256) {
        this.reserve(1);
        this.out[this.outLen++] = sym;
      } else if (sym === 256) {
        return;
      } else {
        sym -= 257;
        if (sym >= 29) throw new BadData();
        const len = LEN_BASE[sym]! + this.bits(LEN_EXTRA[sym]!);
        const ds = this.decode(distcode);
        if (ds >= 30) throw new BadData();
        const dist = DIST_BASE[ds]! + this.bits(DIST_EXTRA[ds]!);
        if (dist > this.outLen) throw new BadData();
        this.reserve(len);
        const o = this.out;
        let from = this.outLen - dist;
        for (let k = 0; k < len; k++) o[this.outLen++] = o[from++]!;
      }
    }
  }

  private dynamic(): void {
    const nlen = this.bits(5) + 257;
    const ndist = this.bits(5) + 1;
    const ncode = this.bits(4) + 4;
    if (nlen > 286 || ndist > 30) throw new BadData();
    const lengths = new Uint8Array(320);
    for (let i = 0; i < ncode; i++) lengths[CL_ORDER[i]!] = this.bits(3);
    const clcode = buildHuffman(lengths, 19);
    lengths.fill(0);
    let index = 0;
    while (index < nlen + ndist) {
      const sym = this.decode(clcode);
      if (sym < 16) {
        lengths[index++] = sym;
        continue;
      }
      let len = 0;
      let rep: number;
      if (sym === 16) {
        if (index === 0) throw new BadData();
        len = lengths[index - 1]!;
        rep = 3 + this.bits(2);
      } else if (sym === 17) {
        rep = 3 + this.bits(3);
      } else {
        rep = 11 + this.bits(7);
      }
      if (index + rep > nlen + ndist) throw new BadData();
      lengths.fill(len, index, index + rep);
      index += rep;
    }
    if (lengths[256] === 0) throw new BadData();
    const lencode = buildHuffman(lengths.subarray(0, nlen), nlen);
    const distcode = buildHuffman(lengths.subarray(nlen, nlen + ndist), ndist);
    this.codes(lencode, distcode);
  }

  run(): void {
    try {
      let last: number;
      do {
        last = this.bits(1);
        const type = this.bits(2);
        if (type === 0) this.stored();
        else if (type === 1) this.codes(FIXED_LEN, FIXED_DIST);
        else if (type === 2) this.dynamic();
        else throw new BadData();
      } while (!last);
    } catch (e) {
      // 途中で切れた・壊れたデータ：ここまでの出力を使う（寛容に読む）。
      if (!(e instanceof EndOfInput || e instanceof BadData)) throw e;
      // 壊れたデータの読み方は実装ごとに違う（切れただけなら、どの実装もここまでを同じに読む）
      if (e instanceof BadData) this.invalid = true;
    }
  }
}

/**
 * zlib 形式（先頭2バイトのヘッダーあり）または生の deflate を展開する。形式に合わないデータに当たったら
 * （そこまでの出力を返し）notes に書く。
 */
export function referenceInflate(input: Uint8Array, maxOutput = DEFAULT_MAX_OUTPUT, notes?: string[]): Uint8Array {
  let start = 0;
  if (input.length >= 2) {
    const cmf = input[0]!;
    const flg = input[1]!;
    if ((cmf & 0x0f) === 8 && ((cmf << 8) | flg) % 31 === 0) start = flg & 0x20 ? 6 : 2;
  }
  // ヘッダーがない：生の deflate として読む（読まない実装もある）
  if (start === 0 && input.length > 0) notes?.push("FlateDecode: no zlib header");
  const inf = new Inflater(input, start, maxOutput);
  inf.run();
  if (inf.invalid) notes?.push("FlateDecode: invalid data");
  return inf.out.slice(0, inf.outLen);
}
