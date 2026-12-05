// CFF のプログラムに字形を書き足す（Phase 3：元のフォントにない字の補完）。Adobe Technical Note #5176。
//
// 前からあるものは変えない：グリフの charstring、グローバル・ローカルのサブルーチン、Name・String の INDEX、
// Top DICT・Private DICT・Font DICT の項目（位置を指す数のほか）、組み込みのエンコーディングは、バイト列のまま写す。
// 書き直すのは、位置を指す数（いつも5バイトの整数で書く）と、文字集合（charset。形式 0）と FDSelect（形式 3）。
// 書き足す字形は、取り寄せ元でサブルーチンを展開した charstring（type2.ts）に、足す先の幅の基準で幅の数を付けたもの。
// ヒントはそのまま。ほかの字を重ねる字形（endchar の seac）と、単位（FontMatrix）の違うフォントからは写さない。
// ほかの形式の字形（outline.ts の GlyphOutline。TrueType の2次曲線）は、3次の曲線で書く（座標は整数に丸める。ヒントなし）。

import { Bytes, FontFormatError } from "./binary";
import { STANDARD_STRINGS } from "./data/cff";
import { parseCff, type Cff } from "./cff";
import { reversePath, scaleOutline, toCubic, type2Charstring, type GlyphOutline } from "./outline";
import { runType2 } from "./type2";

const STANDARD = STANDARD_STRINGS.trim().split(/\s+/);

/** 書き足す字形 */
export type CffGlyphToAdd = (
  | {
      /** 取り寄せ元の CFF と、そのグリフ番号：サブルーチンを展開した charstring を写す（ヒントも） */
      readonly source: Cff;
      readonly gid: number;
    }
  | {
      /** 形式によらない字形（TrueType など、ほかの形式のフォントから）：3次の曲線にし、単位を合わせて書く（座標は整数に丸める） */
      readonly outline: GlyphOutline;
    }
) & {
  /** 名前で引くフォント：グリフ名（文字集合に足す。ほかのグリフと同じ名前にしない） */
  readonly name?: string;
  /** CID-keyed のフォント：CID */
  readonly cid?: number;
};

export interface AppendedCffGlyphs {
  readonly data: Uint8Array;
  /** 書き足した字形のグリフ番号（CffGlyphToAdd の順） */
  readonly gids: readonly number[];
  /** その送り幅（グリフの単位） */
  readonly advances: readonly number[];
}

interface DictEntry {
  readonly op: number;
  /** 演算数と演算子のバイト列 */
  readonly raw: Uint8Array;
  readonly values: readonly number[];
}

/** DICT を項目ごとに（バイト列のまま）読む */
function dictEntries(bytes: Uint8Array): DictEntry[] {
  const b = new Bytes(bytes, "CFF DICT");
  const out: DictEntry[] = [];
  let start = 0;
  let values: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const v = b.u8(i);
    if (v <= 21) {
      const op = v === 12 ? 1200 + b.u8(i + 1) : v;
      i += v === 12 ? 2 : 1;
      out.push({ op, raw: bytes.subarray(start, i), values });
      values = [];
      start = i;
    } else if (v === 28) {
      values.push(b.i16(i + 1));
      i += 3;
    } else if (v === 29) {
      values.push(b.u32(i + 1) | 0);
      i += 5;
    } else if (v === 30) {
      // 実数（4ビットずつ、f で終わる）：値は位置を指す数にしか使わないので、読み飛ばす
      i++;
      for (;;) {
        const byte = b.u8(i++);
        if (byte >> 4 === 0xf || (byte & 0xf) === 0xf) break;
      }
      values.push(Number.NaN);
    } else if (v >= 32 && v <= 246) {
      values.push(v - 139);
      i++;
    } else if (v >= 247 && v <= 250) {
      values.push((v - 247) * 256 + b.u8(i + 1) + 108);
      i += 2;
    } else if (v >= 251 && v <= 254) {
      values.push(-(v - 251) * 256 - b.u8(i + 1) - 108);
      i += 2;
    } else b.fail(`DICT: reserved byte ${v}`);
  }
  return out;
}

const int5 = (v: number) => [29, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
const opBytes = (op: number) => (op >= 1200 ? [12, op - 1200] : [op]);

/** DICT を書く：overrides の演算子は5バイトの整数で、ほかは元のバイト列のまま */
function writeDict(entries: readonly DictEntry[], overrides: ReadonlyMap<number, readonly number[]>): Uint8Array {
  const out: number[] = [];
  for (const e of entries) {
    const o = overrides.get(e.op);
    if (o) out.push(...o.flatMap(int5), ...opBytes(e.op));
    else out.push(...e.raw);
  }
  return Uint8Array.from(out);
}

function readIndex(b: Bytes, at: number): { items: Uint8Array[]; end: number } {
  const count = b.u16(at);
  if (count === 0) return { items: [], end: at + 2 };
  const size = b.u8(at + 2);
  if (size < 1 || size > 4) b.fail(`INDEX at ${at}: offset size ${size}`);
  const base = at + 3 + (count + 1) * size - 1;
  const offsets = Array.from({ length: count + 1 }, (_, i) => b.uint(at + 3 + i * size, size));
  const items = offsets.slice(0, -1).map((from, i) => {
    const to = offsets[i + 1]!;
    if (from < 1 || to < from) b.fail(`INDEX at ${at}: offsets ${from} to ${to}`);
    return b.slice(base + from, to - from);
  });
  return { items, end: base + offsets[count]! };
}

function writeIndex(items: readonly Uint8Array[]): Uint8Array {
  if (items.length === 0) return Uint8Array.of(0, 0);
  const total = items.reduce((n, it) => n + it.length, 0) + 1;
  const size = total < 0x100 ? 1 : total < 0x10000 ? 2 : total < 0x1000000 ? 3 : 4;
  const out = new Uint8Array(3 + (items.length + 1) * size + total - 1);
  out[0] = items.length >> 8;
  out[1] = items.length & 0xff;
  out[2] = size;
  let offset = 1;
  const put = (i: number, v: number) => {
    for (let k = 0; k < size; k++) out[3 + i * size + k] = (v >>> (8 * (size - 1 - k))) & 0xff;
  };
  let at = 3 + (items.length + 1) * size;
  items.forEach((it, i) => {
    put(i, offset);
    out.set(it, at);
    at += it.length;
    offset += it.length;
  });
  put(items.length, offset);
  return out;
}

/** Type 2 の数（§3.2）：整数は短い形、ほかは 16.16 の固定小数 */
function type2Number(v: number): number[] {
  if (Number.isInteger(v)) {
    if (v >= -107 && v <= 107) return [v + 139];
    if (v >= 108 && v <= 1131) return [((v - 108) >> 8) + 247, (v - 108) & 0xff];
    if (v >= -1131 && v <= -108) return [((-v - 108) >> 8) + 251, (-v - 108) & 0xff];
    if (v >= -32768 && v <= 32767) return [28, (v >> 8) & 0xff, v & 0xff];
  }
  const f = Math.round(v * 65536) | 0;
  return [255, (f >>> 24) & 0xff, (f >>> 16) & 0xff, (f >>> 8) & 0xff, f & 0xff];
}

/** 組み込みのエンコーディング（§12）の長さ */
function encodingLength(b: Bytes, at: number): number {
  const format = b.u8(at);
  let n = (format & 0x7f) === 0 ? 2 + b.u8(at + 1) : (format & 0x7f) === 1 ? 2 + 2 * b.u8(at + 1) : b.fail(`encoding format ${format & 0x7f}`);
  if (format & 0x80) n += 1 + 3 * b.u8(at + n);
  return n;
}

const op = { charset: 15, encoding: 16, charStrings: 17, private: 18, subrs: 19, fdArray: 1236, fdSelect: 1237 } as const;

/** Private DICT と、その後ろのローカルのサブルーチン（Subrs は Private DICT の終わりの位置） */
function privateBlock(b: Bytes, entry: readonly number[] | undefined): { dict: Uint8Array; subrs: Uint8Array[] | null } {
  if (!entry || entry.length < 2) return { dict: new Uint8Array(0), subrs: null };
  const [size, offset] = entry as [number, number];
  const raw = b.slice(offset, size);
  const entries = dictEntries(raw);
  const subrsAt = entries.find((e) => e.op === op.subrs)?.values[0];
  const subrs = subrsAt === undefined ? null : readIndex(b, offset + subrsAt).items;
  if (subrs === null) return { dict: raw, subrs: null };
  // Subrs の位置を5バイトで書いた大きさ = Private DICT の大きさ（サブルーチンをすぐ後ろに置く）
  const sized = writeDict(entries, new Map([[op.subrs, [0]]]));
  return { dict: writeDict(entries, new Map([[op.subrs, [sized.length]]])), subrs };
}

/**
 * CFF のプログラム（data）に字形を書き足した、新しいプログラムを返す。書けないとき（ほかの字を重ねる字形・単位の違う
 * フォント・壊れた表など）は FontFormatError。
 */
export function appendCffGlyphs(data: Uint8Array, glyphs: readonly CffGlyphToAdd[]): AppendedCffGlyphs {
  const target = parseCff(data);
  const b = new Bytes(data, "CFF");
  const headerSize = b.u8(2);
  const names = readIndex(b, headerSize);
  const tops = readIndex(b, names.end);
  const strings = readIndex(b, tops.end);
  const gsubrs = readIndex(b, strings.end);
  if (names.items.length !== 1 || tops.items.length !== 1) throw new FontFormatError("CFF: only fonts with one font are extended");
  const top = dictEntries(tops.items[0]!);
  // 文字集合の項目がない（既定の ISOAdobe）フォントには、書き直す文字集合の項目を足す
  if (!top.some((e) => e.op === op.charset)) top.push({ op: op.charset, raw: new Uint8Array(0), values: [0] });
  const get = (o: number) => top.find((e) => e.op === o)?.values;
  const cidKeyed = target.ros !== null;
  const charStringsAt = get(op.charStrings)?.[0];
  if (charStringsAt === undefined) throw new FontFormatError("CFF: no CharStrings");
  const charStrings = readIndex(b, charStringsAt).items;
  const n = charStrings.length;

  // 文字集合（SID か CID）
  const stringList = strings.items.map((s) => String.fromCharCode(...s));
  const sidOf = new Map<string, number>();
  STANDARD.forEach((s, i) => sidOf.has(s) || sidOf.set(s, i));
  stringList.forEach((s, i) => sidOf.has(s) || sidOf.set(s, STANDARD.length + i));
  const charset: number[] = cidKeyed ? [...target.cids!] : target.glyphNames!.map((name) => sidOf.get(name) ?? 0);
  if (charset.length !== n) throw new FontFormatError("CFF: the charset does not cover every glyph");

  // 書き足す charstring
  const newStrings: string[] = [];
  const added: Uint8Array[] = [];
  const advances: number[] = [];
  const fds: number[] = [];
  const sameMatrix = (a: readonly number[], c: readonly number[]) => a.length === c.length && a.every((v, i) => Math.abs(v - c[i]!) <= 1e-9);
  // 書き足す字形は Font DICT 0 に（CID-keyed）：単位はその FontMatrix
  const fd = 0;
  const tp = target.privates[fd] ?? { defaultWidthX: 0, nominalWidthX: 0, localSubrs: [] };
  const matrix = target.fontMatrices[fd] ?? target.fontMatrix;
  for (const g of glyphs) {
    let advance: number;
    let body: Uint8Array;
    if ("source" in g) {
      if (!sameMatrix(g.source.fontMatrices[g.source.fdOf(g.gid)] ?? g.source.fontMatrix, matrix)) throw new FontFormatError("CFF: the source font has other units (FontMatrix)");
      const p = g.source.privates[g.source.fdOf(g.gid)] ?? { localSubrs: [], defaultWidthX: 0, nominalWidthX: 0 };
      const cs = g.source.charStrings[g.gid];
      if (!cs) throw new FontFormatError(`CFF: no glyph ${g.gid} in the source`);
      const run = runType2(cs, { localSubrs: p.localSubrs, globalSubrs: g.source.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX });
      if (run.seac) throw new FontFormatError("CFF: the glyph is made of two other glyphs (seac)");
      advance = run.width;
      body = run.flat;
    } else {
      if (!(matrix[0]! > 0 && matrix[1] === 0 && matrix[2] === 0 && matrix[4] === 0 && matrix[5] === 0 && Math.abs(matrix[0]! - matrix[3]!) <= 1e-12 * matrix[0]!)) {
        throw new FontFormatError("CFF: the font matrix is not a plain scale");
      }
      const scaled = scaleOutline(g.outline, 1 / matrix[0]!);
      advance = Math.round(scaled.advance);
      if (!(advance >= 0 && advance <= 32767)) throw new FontFormatError("CFF: the advance is out of range");
      body = type2Charstring(toCubic(scaled.clockwise ? reversePath(scaled.path) : scaled.path));
    }
    const width = advance === tp.defaultWidthX ? [] : type2Number(advance - tp.nominalWidthX);
    added.push(Uint8Array.from([...width, ...body]));
    advances.push(advance);
    fds.push(fd);
    if (cidKeyed) {
      if (g.cid === undefined || !Number.isInteger(g.cid) || g.cid < 1 || g.cid > 0xffff || charset.includes(g.cid)) throw new FontFormatError("CFF: the new glyph needs a free CID");
      charset.push(g.cid);
    } else {
      const name = g.name;
      if (!name || target.glyphNames!.includes(name) || newStrings.includes(name) || !/^[\x21-\x7e]{1,63}$/.test(name)) throw new FontFormatError("CFF: the new glyph needs a new name");
      let sid = sidOf.get(name);
      if (sid === undefined) {
        sid = STANDARD.length + stringList.length + newStrings.length;
        newStrings.push(name);
      }
      charset.push(sid);
    }
  }
  const total = n + added.length;
  if (total > 0xffff) throw new FontFormatError("CFF: too many glyphs");

  // 書く部品
  const stringIndex = writeIndex([...strings.items, ...newStrings.map((s) => Uint8Array.from(s, (c) => c.charCodeAt(0)))]);
  const gsubrIndex = writeIndex(gsubrs.items);
  const charsetBytes = Uint8Array.from([0, ...charset.slice(1).flatMap((v) => [v >> 8, v & 0xff])]);
  const encodingAt = get(op.encoding)?.[0];
  const encodingBytes = !cidKeyed && encodingAt !== undefined && encodingAt > 1 ? b.slice(encodingAt, encodingLength(b, encodingAt)) : null;
  let fdSelectBytes: Uint8Array | null = null;
  if (cidKeyed) {
    // 形式 3：同じ Font DICT の続きを1つの範囲に
    const ranges: [number, number][] = [];
    for (let gid = 0; gid < total; gid++) {
      const fd = gid < n ? target.fdOf(gid) : fds[gid - n]!;
      if (ranges.length === 0 || ranges[ranges.length - 1]![1] !== fd) ranges.push([gid, fd]);
    }
    fdSelectBytes = Uint8Array.from([3, ranges.length >> 8, ranges.length & 0xff, ...ranges.flatMap(([gid, fd]) => [gid >> 8, gid & 0xff, fd]), total >> 8, total & 0xff]);
  }
  const charStringIndex = writeIndex([...charStrings, ...added]);
  // Private DICT（名前で引くフォントは1つ、CID-keyed は Font DICT ごと）
  let fontDicts: DictEntry[][] = [];
  let privates: { dict: Uint8Array; subrs: Uint8Array[] | null }[];
  if (cidKeyed) {
    const fdArrayAt = get(op.fdArray)?.[0];
    if (fdArrayAt === undefined) throw new FontFormatError("CFF: no FDArray");
    fontDicts = readIndex(b, fdArrayAt).items.map((it) => dictEntries(it));
    privates = fontDicts.map((d) => privateBlock(b, d.find((e) => e.op === op.private)?.values));
  } else privates = [privateBlock(b, get(op.private))];

  // 位置を決める：Top DICT と Font DICT の位置の数は5バイトなので、大きさは中身によらない
  // 書き直す位置の項目（定義ずみのエンコーディングの番号、CID-keyed の Top DICT の Private はそのまま）
  const rewritten = (o: number) =>
    o === op.charset || o === op.charStrings || (o === op.encoding && encodingBytes !== null) || (cidKeyed ? o === op.fdArray || o === op.fdSelect : o === op.private);
  const topOverrides = (value: (o: number) => number[]) => writeDict(top, new Map(top.filter((e) => rewritten(e.op)).map((e) => [e.op, value(e.op)] as const)));
  const topSize = writeIndex([topOverrides((o) => (o === op.private ? [0, 0] : [0]))]).length;
  const fontDictBytes = (offsets: number[]) => fontDicts.map((d, i) => writeDict(d, d.some((e) => e.op === op.private) ? new Map([[op.private, [privates[i]!.dict.length, offsets[i]!]]]) : new Map()));
  const fdArraySize = cidKeyed ? writeIndex(fontDictBytes(fontDicts.map(() => 0))).length : 0;

  const header = data.subarray(0, headerSize);
  const nameIndex = writeIndex(names.items);
  let at = header.length + nameIndex.length + topSize + stringIndex.length + gsubrIndex.length;
  const charsetAt = at;
  at += charsetBytes.length;
  const newEncodingAt = encodingBytes ? at : encodingAt;
  if (encodingBytes) at += encodingBytes.length;
  const fdSelectAt = at;
  if (fdSelectBytes) at += fdSelectBytes.length;
  const charStringsNewAt = at;
  at += charStringIndex.length;
  const fdArrayNewAt = at;
  at += fdArraySize;
  const privateAt: number[] = [];
  for (const p of privates) {
    privateAt.push(at);
    at += p.dict.length + (p.subrs ? writeIndex(p.subrs).length : 0);
  }

  const offsetOf = (o: number): number[] =>
    o === op.charset ? [charsetAt] : o === op.encoding ? [newEncodingAt!] : o === op.charStrings ? [charStringsNewAt] : o === op.fdArray ? [fdArrayNewAt] : o === op.fdSelect ? [fdSelectAt] : [privates[0]!.dict.length, privateAt[0]!];
  const parts: Uint8Array[] = [header, nameIndex, writeIndex([topOverrides(offsetOf)]), stringIndex, gsubrIndex, charsetBytes];
  if (encodingBytes) parts.push(encodingBytes);
  if (fdSelectBytes) parts.push(fdSelectBytes);
  parts.push(charStringIndex);
  if (cidKeyed) parts.push(writeIndex(fontDictBytes(privateAt)));
  for (const p of privates) {
    parts.push(p.dict);
    if (p.subrs) parts.push(writeIndex(p.subrs));
  }
  const out = new Uint8Array(parts.reduce((k, p) => k + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  if (o !== at) throw new FontFormatError("CFF: layout does not add up");
  return { data: out, gids: glyphs.map((_, i) => n + i), advances };
}
