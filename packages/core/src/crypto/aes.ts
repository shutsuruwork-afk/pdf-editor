// AES（FIPS 197）の128・256ビット鍵と CBC モード。PDF の AESV2・AESV3 と Algorithm 2.B に使う。

const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
(() => {
  // GF(2^8) の乗法逆元とアフィン変換から S-box を作る
  const rotl8 = (x: number, s: number) => ((x << s) | (x >> (8 - s))) & 0xff;
  let p = 1;
  let q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09;
    SBOX[p] = q ^ rotl8(q, 1) ^ rotl8(q, 2) ^ rotl8(q, 3) ^ rotl8(q, 4) ^ 0x63;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]!] = i;
})();

function xtime(x: number): number {
  return ((x << 1) ^ (x & 0x80 ? 0x1b : 0)) & 0xff;
}
function mul(a: number, b: number): number {
  let r = 0;
  while (b) {
    if (b & 1) r ^= a;
    a = xtime(a);
    b >>= 1;
  }
  return r;
}

/** 鍵を展開した結果（ラウンド鍵の並び） */
export interface AesKey {
  rounds: number;
  w: Uint8Array;
}

export function expandKey(key: Uint8Array): AesKey {
  const nk = key.length / 4;
  if (nk !== 4 && nk !== 6 && nk !== 8) throw new Error(`invalid AES key length ${key.length}`);
  const rounds = nk + 6;
  const w = new Uint8Array(16 * (rounds + 1));
  w.set(key);
  let rcon = 1;
  for (let i = nk; i < 4 * (rounds + 1); i++) {
    let t = new Uint8Array(w.subarray((i - 1) * 4, i * 4));
    if (i % nk === 0) {
      t = Uint8Array.of(SBOX[t[1]!]! ^ rcon, SBOX[t[2]!]!, SBOX[t[3]!]!, SBOX[t[0]!]!);
      rcon = xtime(rcon);
    } else if (nk > 6 && i % nk === 4) {
      t = t.map((x) => SBOX[x]!);
    }
    for (let k = 0; k < 4; k++) w[i * 4 + k] = w[(i - nk) * 4 + k]! ^ t[k]!;
  }
  return { rounds, w };
}

// 表引きによる実装（各ラウンドを32ビット語4つで計算する）。状態は列ごとのビッグエンディアン語。
const TE = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)] as const;
const TD = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)] as const;
for (let x = 0; x < 256; x++) {
  const s = SBOX[x]!;
  const s2 = xtime(s);
  const s3 = s2 ^ s;
  TE[0][x] = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
  TE[1][x] = ((s3 << 24) | (s2 << 16) | (s << 8) | s) >>> 0;
  TE[2][x] = ((s << 24) | (s3 << 16) | (s2 << 8) | s) >>> 0;
  TE[3][x] = ((s << 24) | (s << 16) | (s3 << 8) | s2) >>> 0;
  const i = INV_SBOX[x]!;
  const [i9, ib, id, ie] = [mul(i, 9), mul(i, 11), mul(i, 13), mul(i, 14)];
  TD[0][x] = ((ie << 24) | (i9 << 16) | (id << 8) | ib) >>> 0;
  TD[1][x] = ((ib << 24) | (ie << 16) | (i9 << 8) | id) >>> 0;
  TD[2][x] = ((id << 24) | (ib << 16) | (ie << 8) | i9) >>> 0;
  TD[3][x] = ((i9 << 24) | (id << 16) | (ib << 8) | ie) >>> 0;
}

/** 暗号化用と復号用（等価逆暗号）のラウンド鍵（語の並び） */
interface Schedule {
  rounds: number;
  enc: Uint32Array;
  dec: Uint32Array;
}

function schedule(key: Uint8Array): Schedule {
  const { rounds, w } = expandKey(key);
  const n = 4 * (rounds + 1);
  const enc = new Uint32Array(n);
  for (let i = 0; i < n; i++) enc[i] = ((w[4 * i]! << 24) | (w[4 * i + 1]! << 16) | (w[4 * i + 2]! << 8) | w[4 * i + 3]!) >>> 0;
  // 復号用：ラウンドの順を逆にし、最初と最後以外に InvMixColumns をかける
  const dec = new Uint32Array(n);
  for (let r = 0; r <= rounds; r++) {
    for (let c = 0; c < 4; c++) {
      const v = enc[4 * (rounds - r) + c]!;
      dec[4 * r + c] =
        r === 0 || r === rounds
          ? v
          : (TD[0][SBOX[v >>> 24]!]! ^ TD[1][SBOX[(v >>> 16) & 255]!]! ^ TD[2][SBOX[(v >>> 8) & 255]!]! ^ TD[3][SBOX[v & 255]!]!) >>> 0;
    }
  }
  return { rounds, enc, dec };
}

function encryptWords(k: Schedule, s: Uint32Array): void {
  const rk = k.enc;
  let s0 = s[0]! ^ rk[0]!, s1 = s[1]! ^ rk[1]!, s2 = s[2]! ^ rk[2]!, s3 = s[3]! ^ rk[3]!;
  let i = 4;
  for (let r = 1; r < k.rounds; r++, i += 4) {
    const t0 = TE[0][s0 >>> 24]! ^ TE[1][(s1 >>> 16) & 255]! ^ TE[2][(s2 >>> 8) & 255]! ^ TE[3][s3 & 255]! ^ rk[i]!;
    const t1 = TE[0][s1 >>> 24]! ^ TE[1][(s2 >>> 16) & 255]! ^ TE[2][(s3 >>> 8) & 255]! ^ TE[3][s0 & 255]! ^ rk[i + 1]!;
    const t2 = TE[0][s2 >>> 24]! ^ TE[1][(s3 >>> 16) & 255]! ^ TE[2][(s0 >>> 8) & 255]! ^ TE[3][s1 & 255]! ^ rk[i + 2]!;
    const t3 = TE[0][s3 >>> 24]! ^ TE[1][(s0 >>> 16) & 255]! ^ TE[2][(s1 >>> 8) & 255]! ^ TE[3][s2 & 255]! ^ rk[i + 3]!;
    s0 = t0; s1 = t1; s2 = t2; s3 = t3;
  }
  const f = (a: number, b: number, c: number, d: number, key: number) =>
    ((SBOX[a >>> 24]! << 24) | (SBOX[(b >>> 16) & 255]! << 16) | (SBOX[(c >>> 8) & 255]! << 8) | SBOX[d & 255]!) ^ key;
  s[0] = f(s0, s1, s2, s3, rk[i]!);
  s[1] = f(s1, s2, s3, s0, rk[i + 1]!);
  s[2] = f(s2, s3, s0, s1, rk[i + 2]!);
  s[3] = f(s3, s0, s1, s2, rk[i + 3]!);
}

function decryptWords(k: Schedule, s: Uint32Array): void {
  const rk = k.dec;
  let s0 = s[0]! ^ rk[0]!, s1 = s[1]! ^ rk[1]!, s2 = s[2]! ^ rk[2]!, s3 = s[3]! ^ rk[3]!;
  let i = 4;
  for (let r = 1; r < k.rounds; r++, i += 4) {
    const t0 = TD[0][s0 >>> 24]! ^ TD[1][(s3 >>> 16) & 255]! ^ TD[2][(s2 >>> 8) & 255]! ^ TD[3][s1 & 255]! ^ rk[i]!;
    const t1 = TD[0][s1 >>> 24]! ^ TD[1][(s0 >>> 16) & 255]! ^ TD[2][(s3 >>> 8) & 255]! ^ TD[3][s2 & 255]! ^ rk[i + 1]!;
    const t2 = TD[0][s2 >>> 24]! ^ TD[1][(s1 >>> 16) & 255]! ^ TD[2][(s0 >>> 8) & 255]! ^ TD[3][s3 & 255]! ^ rk[i + 2]!;
    const t3 = TD[0][s3 >>> 24]! ^ TD[1][(s2 >>> 16) & 255]! ^ TD[2][(s1 >>> 8) & 255]! ^ TD[3][s0 & 255]! ^ rk[i + 3]!;
    s0 = t0; s1 = t1; s2 = t2; s3 = t3;
  }
  const f = (a: number, b: number, c: number, d: number, key: number) =>
    ((INV_SBOX[a >>> 24]! << 24) | (INV_SBOX[(b >>> 16) & 255]! << 16) | (INV_SBOX[(c >>> 8) & 255]! << 8) | INV_SBOX[d & 255]!) ^ key;
  s[0] = f(s0, s3, s2, s1, rk[i]!);
  s[1] = f(s1, s0, s3, s2, rk[i + 1]!);
  s[2] = f(s2, s1, s0, s3, rk[i + 2]!);
  s[3] = f(s3, s2, s1, s0, rk[i + 3]!);
}

function readWords(src: Uint8Array, off: number, dst: Uint32Array): void {
  for (let c = 0; c < 4; c++) {
    const p = off + 4 * c;
    dst[c] = ((src[p]! << 24) | (src[p + 1]! << 16) | (src[p + 2]! << 8) | src[p + 3]!) >>> 0;
  }
}

function writeWords(src: Uint32Array, dst: Uint8Array, off: number): void {
  for (let c = 0; c < 4; c++) {
    const v = src[c]!;
    const p = off + 4 * c;
    dst[p] = v >>> 24;
    dst[p + 1] = (v >>> 16) & 255;
    dst[p + 2] = (v >>> 8) & 255;
    dst[p + 3] = v & 255;
  }
}

/** 1ブロックの暗号化（試験用）。 */
export function encryptBlock(key: AesKey, block: Uint8Array): Uint8Array {
  const k = scheduleFromExpanded(key);
  const s = new Uint32Array(4);
  readWords(block, 0, s);
  encryptWords(k, s);
  const out = new Uint8Array(16);
  writeWords(s, out, 0);
  return out;
}

/** 1ブロックの復号（試験用）。 */
export function decryptBlock(key: AesKey, block: Uint8Array): Uint8Array {
  const k = scheduleFromExpanded(key);
  const s = new Uint32Array(4);
  readWords(block, 0, s);
  decryptWords(k, s);
  const out = new Uint8Array(16);
  writeWords(s, out, 0);
  return out;
}

function scheduleFromExpanded(key: AesKey): Schedule {
  return schedule(key.w.subarray(0, (key.rounds - 6) * 4));
}

/** CBC 暗号化。pad が true なら PKCS#5 の詰め物を付ける。 */
export function cbcEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array, pad: boolean): Uint8Array {
  const k = schedule(key);
  const n = pad ? 16 - (data.length % 16) : 0;
  if (!pad && data.length % 16 !== 0) throw new Error("data length must be a multiple of 16");
  const out = new Uint8Array(data.length + n);
  out.set(data);
  out.fill(n, data.length);
  const s = new Uint32Array(4);
  const prev = new Uint32Array(4);
  readWords(iv, 0, prev);
  for (let off = 0; off < out.length; off += 16) {
    readWords(out, off, s);
    for (let c = 0; c < 4; c++) s[c] = s[c]! ^ prev[c]!;
    encryptWords(k, s);
    writeWords(s, out, off);
    prev.set(s);
  }
  return out;
}

/** CBC 復号。unpad が true なら PKCS#5 の詰め物を（正しければ）取り除く。端数のバイトは捨てる。 */
export function cbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array, unpad: boolean): Uint8Array {
  const k = schedule(key);
  const len = data.length - (data.length % 16);
  const out = new Uint8Array(len);
  const s = new Uint32Array(4);
  const prev = new Uint32Array(4);
  const cur = new Uint32Array(4);
  readWords(iv, 0, prev);
  for (let off = 0; off < len; off += 16) {
    readWords(data, off, cur);
    s.set(cur);
    decryptWords(k, s);
    for (let c = 0; c < 4; c++) s[c] = s[c]! ^ prev[c]!;
    writeWords(s, out, off);
    prev.set(cur);
  }
  if (unpad && len > 0) {
    const n = out[len - 1]!;
    if (n >= 1 && n <= 16 && out.subarray(len - n).every((b) => b === n)) return out.subarray(0, len - n);
  }
  return out;
}
