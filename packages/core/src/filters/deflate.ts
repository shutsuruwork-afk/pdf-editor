// Flate の圧縮（RFC 1950 の zlib 形式・RFC 1951、ISO 32000-2 §7.4.4）。展開は inflate.ts。
// LZ77（32KiB の窓、ハッシュ連鎖、1つ先まで見てから一致を決める）で繰り返しを見つけ、ブロックごとに
// 動的ハフマン・固定ハフマン・無圧縮のうち、いちばん短くなるものを選んで書く。

const WINDOW = 32768;
const WMASK = WINDOW - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
const HASH_BITS = 15;
const HASH_MASK = (1 << HASH_BITS) - 1;
/** 一致を探すときに辿る候補の数の上限（速さと圧縮率の釣り合い） */
const MAX_CHAIN = 128;
/** 速い圧縮（deflate の fast）で、一致を探す候補の数 */
const FAST_CHAIN = 8;
/** この長さ以上の一致が見つかったら、次の位置からの一致は探さない */
const GOOD_MATCH = 32;
/** 1ブロックの記号の数 */
const BLOCK_SYMBOLS = 16384;

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** 一致の長さ（3〜258）→ 長さの符号の番号（0〜28。記号は 257 + 番号） */
const LEN_CODE = (() => {
  const t = new Uint8Array(MAX_MATCH + 1);
  for (let c = 0; c < 29; c++) {
    const end = c === 28 ? MAX_MATCH : LEN_BASE[c + 1]! - 1;
    for (let l = LEN_BASE[c]!; l <= end; l++) t[l] = c;
  }
  t[MAX_MATCH] = 28; // 258 は専用の符号（227〜257 の範囲には入れない）
  return t;
})();

function distCode(d: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid]! <= d) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const FIXED_LIT = (() => {
  const l = new Uint8Array(288);
  l.fill(8, 0, 144);
  l.fill(9, 144, 256);
  l.fill(7, 256, 280);
  l.fill(8, 280, 288);
  return l;
})();
const FIXED_DIST = new Uint8Array(30).fill(5);

class BitWriter {
  private buf = new Uint8Array(1 << 16);
  length = 0;
  private bitBuf = 0;
  private bitCnt = 0;

  private push(b: number): void {
    if (this.length === this.buf.length) {
      const next = new Uint8Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.length++] = b;
  }

  /** n ビット（16 以下）を、下位のビットから書く */
  bits(value: number, n: number): void {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += n;
    while (this.bitCnt >= 8) {
      this.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }

  /** バイトの境目まで 0 で埋める */
  align(): void {
    if (this.bitCnt > 0) this.bits(0, 8 - this.bitCnt);
  }

  byte(b: number): void {
    this.push(b);
  }

  /** 次に書くビットの、ブロックの先頭からの位置合わせに要るビット数 */
  get pendingBits(): number {
    return this.bitCnt;
  }

  toBytes(): Uint8Array {
    this.align();
    return this.buf.slice(0, this.length);
  }
}

/**
 * 記号の頻度から、最大 maxBits ビットのハフマン符号の長さを作る（使わない記号は 0）。
 * 使う記号が1つ以下でも、長さ1の符号を2つ作って完全な符号にする（zlib と同じ。不完全な符号を拒む展開器がある）。
 */
export function codeLengths(freq: ArrayLike<number>, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used: number[] = [];
  for (let s = 0; s < n; s++) if (freq[s]! > 0) used.push(s);
  if (used.length <= 1) {
    const a = used[0] ?? 0;
    lengths[a] = 1;
    lengths[a === 0 ? 1 : 0] = 1;
    return lengths;
  }
  // 頻度の小さい順に並べ、2つの待ち行列で木を作る（葉の列と、作った節の列。どちらも重さの昇順になる）
  used.sort((x, y) => freq[x]! - freq[y]! || x - y);
  const m = used.length;
  const weight = new Float64Array(2 * m);
  const parent = new Int32Array(2 * m).fill(-1);
  for (let i = 0; i < m; i++) weight[i] = freq[used[i]!]!;
  let leaf = 0;
  let node = m;
  let next = m;
  const take = () => (leaf < m && (node >= next || weight[leaf]! <= weight[node]!) ? leaf++ : node++);
  while (next < 2 * m - 1) {
    const a = take();
    const b = take();
    weight[next] = weight[a]! + weight[b]!;
    parent[a] = next;
    parent[b] = next;
    next++;
  }
  // 葉の深さ（根は 2m-2）
  const depth = new Int32Array(2 * m);
  for (let i = 2 * m - 3; i >= 0; i--) depth[i] = depth[parent[i]!]! + 1;
  const count = new Int32Array(Math.max(maxBits, 32) + 1);
  for (let i = 0; i < m; i++) count[Math.min(depth[i]!, 32)]!++;
  // 長すぎる符号を maxBits に縮め、クラフトの不等式が成り立つまで調整する（miniz と同じ方法）
  for (let i = maxBits + 1; i < count.length; i++) {
    count[maxBits]! += count[i]!;
    count[i] = 0;
  }
  let total = 0;
  for (let i = maxBits; i > 0; i--) total += count[i]! << (maxBits - i);
  while (total !== 1 << maxBits) {
    count[maxBits]!--;
    for (let i = maxBits - 1; i > 0; i--) {
      if (count[i]! > 0) {
        count[i]!--;
        count[i + 1]! += 2;
        break;
      }
    }
    total--;
  }
  // 頻度の小さい記号から、長い符号を割り当てる
  let k = 0;
  for (let len = maxBits; len > 0; len--) {
    for (let c = count[len]!; c > 0; c--) lengths[used[k++]!] = len;
  }
  return lengths;
}

/** 符号の長さから、書き出し用の符号（下位ビットから書くので、ビットを反転したもの）を作る（RFC 1951 §3.2.2） */
function codes(lengths: Uint8Array): Uint16Array {
  const count = new Uint16Array(16);
  for (const l of lengths) count[l]!++;
  count[0] = 0;
  const next = new Uint16Array(16);
  let code = 0;
  for (let len = 1; len < 16; len++) {
    code = (code + count[len - 1]!) << 1;
    next[len] = code;
  }
  const out = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s]!;
    if (len === 0) continue;
    let c = next[len]!++;
    let r = 0;
    for (let i = 0; i < len; i++) {
      r = (r << 1) | (c & 1);
      c >>= 1;
    }
    out[s] = r;
  }
  return out;
}

/** 符号の長さの列を、繰り返しの記号（16・17・18）でまとめる（RFC 1951 §3.2.7）。[記号, 追加ビットの値] の列。 */
function runLengths(lengths: Uint8Array): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < lengths.length; ) {
    const l = lengths[i]!;
    let run = 1;
    while (i + run < lengths.length && lengths[i + run] === l) run++;
    if (l === 0) {
      let left = run;
      while (left >= 11) {
        const r = Math.min(left, 138);
        out.push([18, r - 11]);
        left -= r;
      }
      if (left >= 3) {
        out.push([17, left - 3]);
        left = 0;
      }
      for (; left > 0; left--) out.push([0, 0]);
    } else {
      out.push([l, 0]);
      let left = run - 1;
      while (left >= 3) {
        const r = Math.min(left, 6);
        out.push([16, r - 3]);
        left -= r;
      }
      for (; left > 0; left--) out.push([l, 0]);
    }
    i += run;
  }
  return out;
}

const CL_EXTRA = (sym: number) => (sym === 16 ? 2 : sym === 17 ? 3 : sym === 18 ? 7 : 0);

class Deflater {
  readonly out = new BitWriter();
  /** 記号：0〜255 は文字、それ以外は一致の長さ（dist が 0 でないとき） */
  private readonly lit = new Uint16Array(BLOCK_SYMBOLS);
  private readonly dist = new Uint16Array(BLOCK_SYMBOLS);
  private count = 0;
  /** 今のブロックが元のデータのどこから始まるか（無圧縮で書くときに使う） */
  private blockStart = 0;

  constructor(private readonly data: Uint8Array) {}

  literal(b: number, at: number): void {
    this.lit[this.count] = b;
    this.dist[this.count++] = 0;
    if (this.count === BLOCK_SYMBOLS) this.flush(false, at + 1);
  }

  match(length: number, distance: number, at: number): void {
    this.lit[this.count] = length;
    this.dist[this.count++] = distance;
    if (this.count === BLOCK_SYMBOLS) this.flush(false, at + length);
  }

  /** ここまでの記号を1つのブロックとして書く。end は、このブロックが表す元のデータの終わり。 */
  flush(final: boolean, end: number): void {
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    let extraBits = 0;
    for (let i = 0; i < this.count; i++) {
      const d = this.dist[i]!;
      if (d === 0) litFreq[this.lit[i]!]!++;
      else {
        const lc = LEN_CODE[this.lit[i]!]!;
        const dc = distCode(d);
        litFreq[257 + lc]!++;
        distFreq[dc]!++;
        extraBits += LEN_EXTRA[lc]! + DIST_EXTRA[dc]!;
      }
    }
    litFreq[256] = 1; // ブロックの終わり

    const litLen = codeLengths(litFreq, 15);
    const distLen = codeLengths(distFreq, 15);
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const all = new Uint8Array(hlit + hdist);
    all.set(litLen.subarray(0, hlit));
    all.set(distLen.subarray(0, hdist), hlit);
    const rle = runLengths(all);
    const clFreq = new Uint32Array(19);
    for (const [sym] of rle) clFreq[sym]!++;
    const clLen = codeLengths(clFreq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]!] === 0) hclen--;

    const cost = (lits: Uint8Array, dists: Uint8Array) => {
      let bits = extraBits;
      for (let s = 0; s < 286; s++) bits += litFreq[s]! * lits[s]!;
      for (let s = 0; s < 30; s++) bits += distFreq[s]! * dists[s]!;
      return bits;
    };
    let dynamicBits = 3 + 14 + 3 * hclen + cost(litLen, distLen);
    for (const [sym] of rle) dynamicBits += clLen[sym]! + CL_EXTRA(sym);
    const fixedBits = 3 + cost(FIXED_LIT, FIXED_DIST);
    const rawLength = end - this.blockStart;
    // 無圧縮は 65535 バイトずつの塊：塊ごとに見出し3ビット＋バイト境界までの埋め＋長さ4バイト
    const chunks = Math.max(1, Math.ceil(rawLength / 65535));
    const storedBits = 3 + ((8 - ((this.out.pendingBits + 3) % 8)) % 8) + 8 * (chunks - 1) + 32 * chunks + 8 * rawLength;

    const w = this.out;
    if (storedBits <= fixedBits && storedBits <= dynamicBits) {
      // 無圧縮：65535 バイトずつ
      let at = this.blockStart;
      do {
        const n = Math.min(65535, end - at);
        w.bits(final && at + n === end ? 1 : 0, 1);
        w.bits(0, 2);
        w.align();
        w.byte(n & 0xff);
        w.byte(n >> 8);
        w.byte(~n & 0xff);
        w.byte((~n >> 8) & 0xff);
        for (let i = 0; i < n; i++) w.byte(this.data[at + i]!);
        at += n;
      } while (at < end);
    } else if (fixedBits <= dynamicBits) {
      w.bits(final ? 1 : 0, 1);
      w.bits(1, 2);
      this.writeSymbols(codes(FIXED_LIT), FIXED_LIT, codes(FIXED_DIST), FIXED_DIST);
    } else {
      w.bits(final ? 1 : 0, 1);
      w.bits(2, 2);
      w.bits(hlit - 257, 5);
      w.bits(hdist - 1, 5);
      w.bits(hclen - 4, 4);
      for (let i = 0; i < hclen; i++) w.bits(clLen[CL_ORDER[i]!]!, 3);
      const clCodes = codes(clLen);
      for (const [sym, extra] of rle) {
        w.bits(clCodes[sym]!, clLen[sym]!);
        const eb = CL_EXTRA(sym);
        if (eb > 0) w.bits(extra, eb);
      }
      this.writeSymbols(codes(litLen), litLen, codes(distLen), distLen);
    }
    this.count = 0;
    this.blockStart = end;
  }

  private writeSymbols(litCodes: Uint16Array, litLen: Uint8Array, distCodes: Uint16Array, distLen: Uint8Array): void {
    const w = this.out;
    for (let i = 0; i < this.count; i++) {
      const d = this.dist[i]!;
      if (d === 0) {
        const s = this.lit[i]!;
        w.bits(litCodes[s]!, litLen[s]!);
        continue;
      }
      const length = this.lit[i]!;
      const lc = LEN_CODE[length]!;
      w.bits(litCodes[257 + lc]!, litLen[257 + lc]!);
      if (LEN_EXTRA[lc]! > 0) w.bits(length - LEN_BASE[lc]!, LEN_EXTRA[lc]!);
      const dc = distCode(d);
      w.bits(distCodes[dc]!, distLen[dc]!);
      if (DIST_EXTRA[dc]! > 0) w.bits(d - DIST_BASE[dc]!, DIST_EXTRA[dc]!);
    }
    w.bits(litCodes[256]!, litLen[256]!);
  }
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 5552); // 桁あふれする前に剰余をとる
    for (; i < end; i++) {
      a += data[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * データを Flate（zlib 形式）で圧縮する。fast：候補を少しだけ探し、一致を1つ先と比べない（zlib の level 1 の考え方。
 * 数倍速く、少し大きくなる）。編集のたびに作り直すコンテンツに使う（字を打つたびに待たせない）
 */
export function deflate(data: Uint8Array, options: { readonly fast?: boolean } = {}): Uint8Array {
  const chainLimit = options.fast ? FAST_CHAIN : MAX_CHAIN;
  const n = data.length;
  const d = new Deflater(data);
  if (n === 0) return finish(d, data, n);
  // 部分配列は先頭と長さを合わせる。比較だけなので、バイト順や2バイトの整列には依存しない。
  const view = new DataView(data.buffer, data.byteOffset, n);
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const prev = new Int32Array(WINDOW).fill(-1);
  const hash = (i: number) => ((data[i]! << 10) ^ (data[i + 1]! << 5) ^ data[i + 2]!) & HASH_MASK;
  const insert = (i: number) => {
    if (i + MIN_MATCH > n) return;
    const h = hash(i);
    prev[i & WMASK] = head[h]!;
    head[h] = i;
  };
  let matchLen = 0;
  let matchDist = 0;
  /** i から始まる、atLeast より長い最長の一致を matchLen・matchDist に入れる（なければ 0）。i はまだ登録していないこと。 */
  const longest = (i: number, atLeast: number): void => {
    let bestLen = atLeast;
    let bestDist = 0;
    matchLen = 0;
    matchDist = 0;
    if (i + MIN_MATCH > n) return;
    const max = Math.min(MAX_MATCH, n - i);
    // 最長の一致を更新するには、先頭2バイトと、今の長さの境をまたぐ2バイトが
    // どちらも等しいことが必要。bestLen は2以上。末尾まで届くなら、それ以上は伸びない。
    if (max <= bestLen) return;
    const first = view.getUint16(i);
    let last = view.getUint16(i + bestLen - 1);
    let p = head[hash(i)]!;
    for (let chain = chainLimit; p >= 0 && i - p <= WINDOW && chain > 0; chain--) {
      if (view.getUint16(p + bestLen - 1) === last && view.getUint16(p) === first) {
        // 境の2バイトが等しくても間は未確認。先頭2バイトに続けて、全部を比べる。
        let len = 2;
        while (len < max && data[p + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = i - p;
          if (len === max) break;
          last = view.getUint16(i + len - 1);
        }
      }
      const q = prev[p & WMASK]!;
      if (q >= p) break; // 窓を一周して古い候補に上書きされた
      p = q;
    }
    if (bestDist !== 0) {
      matchLen = bestLen;
      matchDist = bestDist;
    }
  };

  if (options.fast) {
    // 見つけた一致をそのまま使う（1つ先と比べない）
    let i = 0;
    while (i < n) {
      longest(i, MIN_MATCH - 1);
      insert(i);
      if (matchLen >= MIN_MATCH) {
        d.match(matchLen, matchDist, i);
        for (let k = i + 1; k < i + matchLen; k++) insert(k);
        i += matchLen;
      } else {
        d.literal(data[i]!, i);
        i++;
      }
    }
    return finish(d, data, n);
  }

  // 一致は1つ先の位置からの一致と比べ、長いほうを使う（zlib の遅延評価と同じ考え方）
  let prevLen = 0;
  let prevDist = 0;
  let pending = false;
  let i = 0;
  while (i < n) {
    if (prevLen >= GOOD_MATCH) matchLen = matchDist = 0;
    else longest(i, Math.max(prevLen, MIN_MATCH - 1));
    const len = matchLen;
    const dist = matchDist;
    insert(i);
    if (prevLen >= MIN_MATCH && len <= prevLen) {
      d.match(prevLen, prevDist, i - 1);
      for (let k = i + 1; k < i - 1 + prevLen; k++) insert(k);
      i = i - 1 + prevLen;
      prevLen = 0;
      pending = false;
    } else {
      if (pending) d.literal(data[i - 1]!, i - 1);
      prevLen = len;
      prevDist = dist;
      pending = true;
      i++;
    }
  }
  if (pending) d.literal(data[n - 1]!, n - 1);
  return finish(d, data, n);
}

/** 最後のブロックを書き、zlib の頭と終わり（Adler-32）を付ける */
function finish(d: Deflater, data: Uint8Array, n: number): Uint8Array {
  d.flush(true, n);
  const body = d.out.toBytes();
  const out = new Uint8Array(body.length + 6);
  out[0] = 0x78; // 窓 32KiB の Deflate
  out[1] = 0x9c; // 辞書なし（(0x78 << 8 | 0x9c) は 31 の倍数）
  out.set(body, 2);
  const sum = adler32(data);
  out[out.length - 4] = sum >>> 24;
  out[out.length - 3] = (sum >>> 16) & 0xff;
  out[out.length - 2] = (sum >>> 8) & 0xff;
  out[out.length - 1] = sum & 0xff;
  return out;
}
