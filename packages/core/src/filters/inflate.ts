// Flate（zlib / deflate）の展開（RFC 1950・RFC 1951、ISO 32000-2 §7.4.4）。
// 壊れた・途中で切れたデータは、そこまでに展開できた分を返す。符号は表で一度に引く（前の、1ビットずつ読む実装と
// 同じ結果になることを、壊れたデータも含めて gate が確かめる：test/inflate.fuzz.gate.test.ts）。

import { PdfFilterError } from "../errors";

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** 展開後の大きさの既定の上限（圧縮爆弾への備え）。 */
export const DEFAULT_MAX_OUTPUT = 256 * 1024 * 1024;

/**
 * 符号の表：読む向き（下位のビットから）の bits ビットで引く。値は (記号 << 4) | 符号の長さ、0 は符号でない。
 * bits は最も長い符号の長さ（符号がなければ 0）。1ビットずつ読む方式（puff）と同じ符号を、一度に引く
 */
interface Table {
  readonly entries: Uint32Array;
  readonly bits: number;
}

class EndOfInput {}
class BadData {}

function buildTable(lengths: ArrayLike<number>, n: number): Table {
  const count = new Uint16Array(16);
  for (let s = 0; s < n; s++) count[lengths[s]!]!++;
  let left = 1;
  for (let len = 1; len < 16; len++) {
    left = (left << 1) - count[len]!;
    if (left < 0) throw new BadData(); // 過剰な符号
  }
  count[0] = 0;
  let bits = 0;
  for (let len = 15; len > 0; len--) {
    if (count[len]) {
      bits = len;
      break;
    }
  }
  // 正準の符号（RFC 1951 §3.2.2）：短い符号から、同じ長さでは記号の順に
  const next = new Uint16Array(16);
  for (let len = 1, code = 0; len < 16; len++) {
    code = (code + count[len - 1]!) << 1;
    next[len] = code;
  }
  const size = 1 << bits;
  const entries = new Uint32Array(size);
  for (let s = 0; s < n; s++) {
    const len = lengths[s]!;
    if (len === 0) continue;
    const code = next[len]!++;
    let reversed = 0;
    for (let i = 0; i < len; i++) reversed |= ((code >> i) & 1) << (len - 1 - i);
    for (let k = reversed; k < size; k += 1 << len) entries[k] = (s << 4) | len;
  }
  return { entries, bits };
}

const FIXED_LEN = (() => {
  const l = new Uint8Array(288);
  l.fill(8, 0, 144);
  l.fill(9, 144, 256);
  l.fill(7, 256, 280);
  l.fill(8, 280, 288);
  return buildTable(l, 288);
})();
const FIXED_DIST = buildTable(new Uint8Array(30).fill(5), 30);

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

  /**
   * 記号を1つ読む。1ビットずつ読む方式と同じに終わる：残りのビットの中で符号が決まらなければ（データの終わり）
   * EndOfInput、15 ビット読んでも符号でなければ BadData
   */
  private decode(t: Table): number {
    const input = this.input;
    while (this.bitCnt < t.bits && this.pos < input.length) {
      this.bitBuf |= input[this.pos++]! << this.bitCnt;
      this.bitCnt += 8;
    }
    const e = t.bits ? t.entries[this.bitBuf & ((1 << t.bits) - 1)]! : 0;
    const len = e & 15;
    if (e !== 0 && len <= this.bitCnt) {
      this.bitBuf >>>= len;
      this.bitCnt -= len;
      return e >>> 4;
    }
    // 符号が決まらない：その符号の長さぶんのビットが残っていないか、どの符号でもない（15 ビット読めれば形式に
    // 合わない、読めなければデータの終わり）
    if (e === 0 && this.bitCnt + (input.length - this.pos) * 8 >= 15) throw new BadData();
    throw new EndOfInput();
  }

  private stored(): void {
    // バイト境界に揃える：先読みした丸ごとのバイトは入力に戻し、半端なビットは捨てる
    this.pos -= this.bitCnt >> 3;
    this.bitBuf = 0;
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

  /**
   * 1つの区切りの記号を読む。入力が十分に残っている間（8 バイト以上：1組の長さと距離を読み切れる）は、状態を局所の
   * 変数に持って一度に引く速い道。残りが少なくなったら、1つずつ確かめる道（codesNearEnd）で続ける。速い道では
   * データの終わりに当たらないので、符号でないビット列は、どちらの道でも「形式に合わない」になる
   */
  private codes(lencode: Table, distcode: Table): void {
    const input = this.input;
    const lt = lencode.entries;
    const lmask = (1 << lencode.bits) - 1;
    const dt = distcode.entries;
    const dmask = (1 << distcode.bits) - 1;
    let buf = this.bitBuf;
    let cnt = this.bitCnt;
    let pos = this.pos;
    let out = this.out;
    let n = this.outLen;
    const save = () => {
      this.bitBuf = buf;
      this.bitCnt = cnt;
      this.pos = pos;
      this.outLen = n;
    };
    for (;;) {
      if (input.length - pos < 8) {
        save();
        this.codesNearEnd(lencode, distcode);
        return;
      }
      while (cnt <= 24) {
        buf |= input[pos++]! << cnt;
        cnt += 8;
      }
      let e = lt[buf & lmask]!;
      if (e === 0) {
        save();
        throw new BadData();
      }
      let len = e & 15;
      buf >>>= len;
      cnt -= len;
      let sym = e >>> 4;
      if (sym < 256) {
        if (n >= out.length) {
          this.outLen = n;
          this.reserve(1);
          out = this.out;
        }
        out[n++] = sym;
        continue;
      }
      if (sym === 256) {
        save();
        return;
      }
      sym -= 257;
      if (sym >= 29) {
        save();
        throw new BadData();
      }
      let x = LEN_EXTRA[sym]!;
      const length = LEN_BASE[sym]! + (buf & ((1 << x) - 1));
      buf >>>= x;
      cnt -= x;
      while (cnt <= 24) {
        buf |= input[pos++]! << cnt;
        cnt += 8;
      }
      e = dt[buf & dmask]!;
      if (e === 0) {
        save();
        throw new BadData();
      }
      len = e & 15;
      buf >>>= len;
      cnt -= len;
      const ds = e >>> 4;
      if (ds >= 30) {
        save();
        throw new BadData();
      }
      x = DIST_EXTRA[ds]!;
      // RFC 1951 §3.2.5：距離は符号が最長 15 ビット、追加分が最長 13 ビット。
      // 表を引く前に詰めた 25〜32 ビットでは足りないことがある。残りは少なくとも
      // 10 ビットなので、先に確かめた 8 バイトのうちもう 1 バイトで必ず足りる。
      if (cnt < x) {
        buf |= input[pos++]! << cnt;
        cnt += 8;
      }
      const dist = DIST_BASE[ds]! + (buf & ((1 << x) - 1));
      buf >>>= x;
      cnt -= x;
      if (dist > n) {
        save();
        throw new BadData();
      }
      if (n + length > out.length) {
        this.outLen = n;
        this.reserve(length);
        out = this.out;
      }
      if (dist >= length) out.copyWithin(n, n - dist, n - dist + length);
      else for (let k = 0; k < length; k++) out[n + k] = out[n - dist + k]!;
      n += length;
    }
  }

  /** 入力の終わりの近く：1つずつ確かめながら読む（データの終わりに当たれば、そこまで） */
  private codesNearEnd(lencode: Table, distcode: Table): void {
    for (;;) {
      let sym = this.decode(lencode);
      if (sym < 256) {
        if (this.outLen >= this.out.length) this.reserve(1);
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
        const at = this.outLen;
        if (dist >= len) o.copyWithin(at, at - dist, at - dist + len);
        else for (let k = 0; k < len; k++) o[at + k] = o[at - dist + k]!;
        this.outLen = at + len;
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
    const clcode = buildTable(lengths, 19);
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
    const lencode = buildTable(lengths.subarray(0, nlen), nlen);
    const distcode = buildTable(lengths.subarray(nlen, nlen + ndist), ndist);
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
export function inflate(input: Uint8Array, maxOutput = DEFAULT_MAX_OUTPUT, notes?: string[]): Uint8Array {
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
