// SHA-256・SHA-384・SHA-512（FIPS 180-4）。R5・R6 の鍵の導出（Algorithm 2.A・2.B）に使う。
// 定数は「素数の平方根・立方根の小数部」を BigInt の整数根で正確に求める（手で写す誤りを避ける）。

function iroot(n: bigint, k: bigint): bigint {
  // n の k 乗根の床（ニュートン法）
  let x = 1n << (BigInt(n.toString(2).length) / k + 1n);
  for (;;) {
    const y = ((k - 1n) * x + n / x ** (k - 1n)) / k;
    if (y >= x) return x;
    x = y;
  }
}

const PRIMES: number[] = [];
for (let n = 2; PRIMES.length < 80; n++) if (PRIMES.every((p) => n % p !== 0)) PRIMES.push(n);

/** 素数 p の k 乗根の小数部の先頭 bits ビット */
function frac(p: number, k: bigint, bits: bigint): bigint {
  return iroot(BigInt(p) << (bits * k), k) & ((1n << bits) - 1n);
}

const K256 = Uint32Array.from(PRIMES.slice(0, 64), (p) => Number(frac(p, 3n, 32n)));
const H256 = Uint32Array.from(PRIMES.slice(0, 8), (p) => Number(frac(p, 2n, 32n)));
const split = (v: bigint): [number, number] => [Number(v >> 32n), Number(v & 0xffffffffn)];
const K512 = PRIMES.map((p) => split(frac(p, 3n, 64n)));
const H512 = PRIMES.slice(0, 8).map((p) => split(frac(p, 2n, 64n)));
const H384 = PRIMES.slice(8, 16).map((p) => split(frac(p, 2n, 64n)));

function pad(data: Uint8Array, block: number, lenBytes: number): Uint8Array {
  const total = Math.ceil((data.length + 1 + lenBytes) / block) * block;
  const out = new Uint8Array(total);
  out.set(data);
  out[data.length] = 0x80;
  const view = new DataView(out.buffer);
  const bits = data.length * 8;
  view.setUint32(total - 4, bits >>> 0);
  view.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  return out;
}

export function sha256(data: Uint8Array): Uint8Array {
  const p = pad(data, 64, 8);
  const view = new DataView(p.buffer);
  const h = H256.slice();
  const w = new Uint32Array(64);
  for (let off = 0; off < p.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!, y = w[i - 2]!;
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as unknown as number[];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e! >>> 6) | (e! << 26)) ^ ((e! >>> 11) | (e! << 21)) ^ ((e! >>> 25) | (e! << 7));
      const ch = (e! & f!) ^ (~e! & g!);
      const t1 = (hh! + S1 + ch + K256[i]! + w[i]!) | 0;
      const S0 = ((a! >>> 2) | (a! << 30)) ^ ((a! >>> 13) | (a! << 19)) ^ ((a! >>> 22) | (a! << 10));
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const t2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d! + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = h[0]! + a!; h[1] = h[1]! + b!; h[2] = h[2]! + c!; h[3] = h[3]! + d!;
    h[4] = h[4]! + e!; h[5] = h[5]! + f!; h[6] = h[6]! + g!; h[7] = h[7]! + hh!;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  h.forEach((v, i) => ov.setUint32(i * 4, v));
  return out;
}

// 64ビット値は上位・下位の32ビット2つに分けて扱う。内側のループでは配列を作らない。
const K512H = Int32Array.from(K512, (x) => x[0]);
const K512L = Int32Array.from(K512, (x) => x[1]);

// n < 32 の右回転の上位・下位
const rH = (h: number, l: number, n: number) => (h >>> n) | (l << (32 - n));
const rL = (h: number, l: number, n: number) => (l >>> n) | (h << (32 - n));

function sha512core(data: Uint8Array, init: [number, number][], outLen: number): Uint8Array {
  const p = pad(data, 128, 16);
  const view = new DataView(p.buffer);
  const H = new Int32Array(16);
  init.forEach(([h, l], i) => {
    H[2 * i] = h;
    H[2 * i + 1] = l;
  });
  const WH = new Int32Array(80);
  const WL = new Int32Array(80);
  for (let off = 0; off < p.length; off += 128) {
    for (let i = 0; i < 16; i++) {
      WH[i] = view.getInt32(off + i * 8);
      WL[i] = view.getInt32(off + i * 8 + 4);
    }
    for (let i = 16; i < 80; i++) {
      // σ0 = rotr1 ^ rotr8 ^ shr7、σ1 = rotr19 ^ rotr61 ^ shr6（rotr61 は上下を入れ替えて rotr29）
      const xh = WH[i - 15]!, xl = WL[i - 15]!;
      const s0h = rH(xh, xl, 1) ^ rH(xh, xl, 8) ^ (xh >>> 7);
      const s0l = rL(xh, xl, 1) ^ rL(xh, xl, 8) ^ ((xl >>> 7) | (xh << 25));
      const yh = WH[i - 2]!, yl = WL[i - 2]!;
      const s1h = rH(yh, yl, 19) ^ rH(yl, yh, 29) ^ (yh >>> 6);
      const s1l = rL(yh, yl, 19) ^ rL(yl, yh, 29) ^ ((yl >>> 6) | (yh << 26));
      const lo = (WL[i - 16]! >>> 0) + (s0l >>> 0) + (WL[i - 7]! >>> 0) + (s1l >>> 0);
      WH[i] = (WH[i - 16]! + s0h + WH[i - 7]! + s1h + Math.floor(lo / 4294967296)) | 0;
      WL[i] = lo | 0;
    }
    let ah = H[0]!, al = H[1]!, bh = H[2]!, bl = H[3]!, ch = H[4]!, cl = H[5]!, dh = H[6]!, dl = H[7]!;
    let eh = H[8]!, el = H[9]!, fh = H[10]!, fl = H[11]!, gh = H[12]!, gl = H[13]!, hh = H[14]!, hl = H[15]!;
    for (let i = 0; i < 80; i++) {
      // Σ1 = rotr14 ^ rotr18 ^ rotr41（= 上下入れ替えて rotr9）
      const S1h = rH(eh, el, 14) ^ rH(eh, el, 18) ^ rH(el, eh, 9);
      const S1l = rL(eh, el, 14) ^ rL(eh, el, 18) ^ rL(el, eh, 9);
      const chh = (eh & fh) ^ (~eh & gh);
      const chl = (el & fl) ^ (~el & gl);
      const t1l = (hl >>> 0) + (S1l >>> 0) + (chl >>> 0) + (K512L[i]! >>> 0) + (WL[i]! >>> 0);
      const t1h = (hh + S1h + chh + K512H[i]! + WH[i]! + Math.floor(t1l / 4294967296)) | 0;
      // Σ0 = rotr28 ^ rotr34 ^ rotr39（34・39 は上下を入れ替えて 2・7）
      const S0h = rH(ah, al, 28) ^ rH(al, ah, 2) ^ rH(al, ah, 7);
      const S0l = rL(ah, al, 28) ^ rL(al, ah, 2) ^ rL(al, ah, 7);
      const majh = (ah & bh) ^ (ah & ch) ^ (bh & ch);
      const majl = (al & bl) ^ (al & cl) ^ (bl & cl);
      const t2l = (S0l >>> 0) + (majl >>> 0);
      const t2h = (S0h + majh + Math.floor(t2l / 4294967296)) | 0;
      hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
      const el2 = (dl >>> 0) + (t1l >>> 0);
      eh = (dh + t1h + Math.floor(el2 / 4294967296)) | 0;
      el = el2 | 0;
      dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
      const al2 = (t1l >>> 0) + (t2l >>> 0);
      ah = (t1h + t2h + Math.floor(al2 / 4294967296)) | 0;
      al = al2 | 0;
    }
    const vals = [ah, al, bh, bl, ch, cl, dh, dl, eh, el, fh, fl, gh, gl, hh, hl];
    for (let i = 0; i < 16; i += 2) {
      const lo = (H[i + 1]! >>> 0) + (vals[i + 1]! >>> 0);
      H[i] = (H[i]! + vals[i]! + Math.floor(lo / 4294967296)) | 0;
      H[i + 1] = lo | 0;
    }
  }
  const out = new Uint8Array(64);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) ov.setInt32(i * 4, H[i]!);
  return out.slice(0, outLen);
}

export const sha512 = (data: Uint8Array) => sha512core(data, H512, 64);
export const sha384 = (data: Uint8Array) => sha512core(data, H384, 48);
