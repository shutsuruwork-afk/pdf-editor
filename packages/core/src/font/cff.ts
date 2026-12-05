// CFF のフォントのプログラム（Adobe Technical Note #5176）。PDF の FontFile3 の Type1C・CIDFontType0C と、
// OpenType の 'CFF ' 表。名前・Top DICT・文字集合（グリフ番号 → グリフ名、CID-keyed なら CID）・組み込みの
// エンコーディング（コード → グリフ番号）を読む。字形（CharStrings）は、命令のバイト列のまま持つ（字形の有無は presence.ts）。

import { Bytes, FontFormatError } from "./binary";
import { EXPERT_CHARSET, EXPERT_ENCODING, EXPERT_SUBSET_CHARSET, STANDARD_ENCODING, STANDARD_STRINGS } from "./data/cff";

const words = (s: string) => s.trim().split(/\s+/);
const STRINGS = words(STANDARD_STRINGS);
const PREDEFINED_CHARSETS = [
  Array.from({ length: 229 }, (_, i) => i), // ISOAdobe：SID 0〜228
  words(EXPERT_CHARSET).map(Number),
  words(EXPERT_SUBSET_CHARSET).map(Number),
];
const PREDEFINED_ENCODINGS = [words(STANDARD_ENCODING).map(Number), words(EXPERT_ENCODING).map(Number)];

export interface Cff {
  readonly name: string;
  /** CID-keyed のフォント（Top DICT に ROS がある）なら、その Registry・Ordering・Supplement */
  readonly ros: { readonly registry: string; readonly ordering: string; readonly supplement: number } | null;
  readonly numGlyphs: number;
  /** グリフ番号 → 字形の命令（Type 2 の charstring） */
  readonly charStrings: readonly Uint8Array[];
  /** グリフ番号 → グリフ名（CID-keyed では null） */
  readonly glyphNames: readonly string[] | null;
  /** グリフ番号 → CID（CID-keyed のときだけ） */
  readonly cids: readonly number[] | null;
  /** 組み込みのエンコーディング：コード → グリフ番号（CID-keyed では null） */
  readonly encoding: ReadonlyMap<number, number> | null;
  /** Top DICT の FontMatrix（なければ既定の [0.001 0 0 0.001 0 0]） */
  readonly fontMatrix: readonly number[];
  /**
   * Private DICT ごとの、グリフの単位から文字の単位（1 em = 1）への変換。CID-keyed で Font DICT が FontMatrix を
   * 持つと、それに Top DICT のもの（あれば）を続けたもの（FreeType と同じ）。ほかは fontMatrix
   */
  readonly fontMatrices: readonly (readonly number[])[];
  /** ライセンスの印（Top DICT の PostScript に書いた /FSType。OpenType の fsType を写したもの）。なければ null */
  readonly fsType: number | null;
  /** 字形の命令を実行するのに要るもの：グローバルのサブルーチン、Private DICT ごとの（CID-keyed は FDArray の順）
   * ローカルのサブルーチンと幅の基準、グリフ番号 → Private DICT の番号（FDSelect。名前で引くフォントは 0） */
  readonly globalSubrs: readonly Uint8Array[];
  readonly privates: readonly CffPrivate[];
  fdOf(gid: number): number;
  /** Top DICT の version（文字列）。なければ null */
  readonly version: string | null;
  /**
   * 書体の版の手がかり：Top DICT の数の項目（位置・CIDCount・名前などの文字列を除く）と、Private DICT のすべての項目
   * （Subrs の位置を除く。BlueValues・字の幹の太さなど、版ごとのヒントの値）。部分集合を作っても変わらない。
   * Private DICT の項目が3つ未満なら、手がかりにならないので null
   */
  readonly fingerprint: string | null;
  readonly problems: readonly string[];
}

/** 2つの変換 [a b c d e f] を続けたもの：first のあとに then */
export function concatMatrix(first: readonly number[], then: readonly number[]): number[] {
  const [fa, fb, fc, fd, fe, ff] = first as [number, number, number, number, number, number];
  const [ta, tb, tc, td, te, tf] = then as [number, number, number, number, number, number];
  return [ta * fa + tc * fb, tb * fa + td * fb, ta * fc + tc * fd, tb * fc + td * fd, ta * fe + tc * ff + te, tb * fe + td * ff + tf];
}

export interface CffPrivate {
  readonly localSubrs: readonly Uint8Array[];
  readonly defaultWidthX: number;
  readonly nominalWidthX: number;
}

type Dict = Map<number, number[]>;

const op = {
  charset: 15,
  encoding: 16,
  charStrings: 17,
  private: 18,
  fontMatrix: 1207,
  postScript: 1221,
  ros: 1230,
  version: 0,
  fdArray: 1236,
  fdSelect: 1237,
  subrs: 19,
  defaultWidthX: 20,
  nominalWidthX: 21,
} as const;

/** Private DICT（Top DICT・Font DICT の Private：[大きさ, 位置]）と、そのローカルのサブルーチン */
function readPrivate(b: Bytes, entry: number[] | undefined, problems: string[]): CffPrivate & { values?: string } {
  const none: CffPrivate = { localSubrs: [], defaultWidthX: 0, nominalWidthX: 0 };
  if (!entry || entry.length < 2) return none;
  const [size, offset] = entry as [number, number];
  try {
    const priv = readDict(new Bytes(b.slice(offset, size), "CFF Private DICT"));
    const subrsAt = priv.get(op.subrs)?.[0];
    const values = [...priv].filter(([k]) => k !== op.subrs).sort((x, y) => x[0] - y[0]);
    return {
      localSubrs: subrsAt === undefined ? [] : readIndex(b, offset + subrsAt).items,
      defaultWidthX: priv.get(op.defaultWidthX)?.[0] ?? 0,
      nominalWidthX: priv.get(op.nominalWidthX)?.[0] ?? 0,
      ...(values.length >= 3 ? { values: JSON.stringify(values) } : {}),
    };
  } catch (e) {
    if (!(e instanceof FontFormatError)) throw e;
    problems.push(`Private DICT: ${e.message}`);
    return none;
  }
}

/** FDSelect（§19）：グリフ番号 → Font DICT の番号。形式 0・3 */
function readFdSelect(b: Bytes, offset: number, numGlyphs: number): Uint8Array {
  const out = new Uint8Array(numGlyphs);
  const format = b.u8(offset);
  if (format === 0) {
    for (let gid = 0; gid < numGlyphs; gid++) out[gid] = b.u8(offset + 1 + gid);
  } else if (format === 3) {
    const ranges = b.u16(offset + 1);
    for (let r = 0; r < ranges; r++) {
      const at = offset + 3 + r * 3;
      const first = b.u16(at);
      const fd = b.u8(at + 2);
      const next = b.u16(at + 3);
      for (let gid = first; gid < Math.min(next, numGlyphs); gid++) out[gid] = fd;
    }
  } else b.fail(`FDSelect format ${format}`);
  return out;
}

export function parseCff(data: Uint8Array): Cff {
  const b = new Bytes(data, "CFF");
  const problems: string[] = [];
  const major = b.u8(0);
  if (major !== 1) b.fail(`version ${major} is not read`);
  const names = readIndex(b, b.u8(2));
  const tops = readIndex(b, names.end);
  const strings = readIndex(b, tops.end);
  if (names.items.length === 0 || tops.items.length === 0) b.fail("no font");
  if (names.items.length > 1) problems.push(`${names.items.length} fonts in one CFF; the first is read`);
  const name = latin1(names.items[0]!);
  const top = readDict(new Bytes(tops.items[0]!, "CFF Top DICT"));
  const string = (sid: number): string => {
    if (sid < STRINGS.length) return STRINGS[sid]!;
    const s = strings.items[sid - STRINGS.length];
    if (s) return latin1(s);
    problems.push(`string ${sid} is not in the String INDEX`);
    return "";
  };

  const at = top.get(op.charStrings)?.[0];
  if (at === undefined) return b.fail("no CharStrings");
  const charStrings = readIndex(b, at).items;
  const numGlyphs = charStrings.length;

  const ros = top.get(op.ros);
  const globalSubrs = readIndex(b, strings.end).items;
  const versionSid = top.get(op.version)?.[0];
  const version = versionSid === undefined ? null : string(versionSid);
  // Private DICT：名前で引くフォントは Top DICT の1つ、CID-keyed は FDArray の Font DICT ごと
  let privates: CffPrivate[] = [readPrivate(b, top.get(op.private), problems)];
  const matrix = top.get(op.fontMatrix);
  const fontMatrix = matrix && matrix.length === 6 ? matrix : [0.001, 0, 0, 0.001, 0, 0];
  let fontMatrices: (readonly number[])[] = [fontMatrix];
  let fdSelect: Uint8Array | null = null;
  if (ros) {
    try {
      const fdArray = top.get(op.fdArray)?.[0];
      const fdSelectAt = top.get(op.fdSelect)?.[0];
      if (fdArray !== undefined) {
        const fds = readIndex(b, fdArray).items.map((fd) => readDict(new Bytes(fd, "CFF Font DICT")));
        privates = fds.map((fd) => readPrivate(b, fd.get(op.private), problems));
        fontMatrices = fds.map((fd) => {
          const own = fd.get(op.fontMatrix);
          if (!own || own.length !== 6) return fontMatrix;
          return matrix && matrix.length === 6 ? concatMatrix(own, matrix) : own;
        });
      }
      if (fdSelectAt !== undefined) fdSelect = readFdSelect(b, fdSelectAt, numGlyphs);
    } catch (e) {
      if (!(e instanceof FontFormatError)) throw e;
      problems.push(`FDArray: ${e.message}`);
    }
  }
  // 版の手がかり：文字列（SID）・位置・数の項目のうち部分集合で変わるもの（CIDCount）を除いた Top DICT と、Private DICT
  const SKIP = new Set([0, 1, 2, 3, 4, 15, 16, 17, 18, 1200, 1221, 1222, 1230, 1234, 1236, 1237, 1238]);
  const topValues = [...top].filter(([k]) => !SKIP.has(k)).sort((x, y) => x[0] - y[0]);
  const privateValues = (privates as (CffPrivate & { values?: string })[]).map((p) => p.values ?? null);
  const fingerprint = privateValues.some((v) => v !== null) ? JSON.stringify([topValues, privateValues]) : null;
  const fdOf = (gid: number) => {
    const fd = fdSelect?.[gid] ?? 0;
    return fd < privates.length ? fd : 0;
  };
  const postScript = top.get(op.postScript)?.[0];
  const fs = postScript === undefined ? undefined : /\/FSType\s+(\d+)\s+def\b/.exec(string(postScript))?.[1];
  const fsType = fs !== undefined && Number(fs) <= 0xffff ? Number(fs) : null;

  // 文字集合（§13）：グリフ番号 1 からの SID（CID-keyed なら CID）。0 は .notdef
  let charset: number[];
  try {
    charset = readCharset(b, top.get(op.charset)?.[0] ?? 0, numGlyphs, ros !== undefined);
  } catch (e) {
    if (!(e instanceof FontFormatError)) throw e;
    problems.push(e.message);
    charset = [0];
  }

  if (ros) {
    return {
      name,
      ros: { registry: string(ros[0] ?? 0), ordering: string(ros[1] ?? 0), supplement: ros[2] ?? 0 },
      numGlyphs,
      charStrings,
      glyphNames: null,
      cids: charset,
      encoding: null,
      fontMatrix,
      fontMatrices,
      fsType,
      globalSubrs,
      privates,
      fdOf,
      version,
      fingerprint,
      problems,
    };
  }

  const glyphNames = charset.map((sid, gid) => (gid === 0 ? ".notdef" : string(sid)));
  let encoding = new Map<number, number>();
  try {
    encoding = readEncoding(b, top.get(op.encoding)?.[0] ?? 0, charset);
  } catch (e) {
    if (!(e instanceof FontFormatError)) throw e;
    problems.push(e.message);
  }
  return { name, ros: null, numGlyphs, charStrings, glyphNames, cids: null, encoding, fontMatrix, fontMatrices, fsType, globalSubrs, privates, fdOf, version, fingerprint, problems };
}

/** INDEX（§5）：数・オフセットの大きさ・オフセットの並び・中身 */
function readIndex(b: Bytes, at: number): { items: Uint8Array[]; end: number } {
  const count = b.u16(at);
  if (count === 0) return { items: [], end: at + 2 };
  const size = b.u8(at + 2);
  if (size < 1 || size > 4) b.fail(`INDEX at ${at}: offset size ${size}`);
  const base = at + 3 + (count + 1) * size - 1;
  const offsets = Array.from({ length: count + 1 }, (_, i) => b.uint(at + 3 + i * size, size));
  const items: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const from = offsets[i]!;
    const to = offsets[i + 1]!;
    if (from < 1 || to < from) b.fail(`INDEX at ${at}: offsets ${from} to ${to}`);
    items.push(b.slice(base + from, to - from));
  }
  return { items, end: base + offsets[count]! };
}

/** DICT（§4）：演算子 → 演算数。12 で始まる2バイトの演算子は 1200 + 2バイト目 */
export function readDict(b: Bytes): Dict {
  const out: Dict = new Map();
  let operands: number[] = [];
  let i = 0;
  while (i < b.length) {
    const v = b.u8(i);
    if (v <= 21) {
      const key = v === 12 ? 1200 + b.u8(i + 1) : v;
      i += v === 12 ? 2 : 1;
      out.set(key, operands);
      operands = [];
    } else if (v === 28) {
      operands.push(b.i16(i + 1));
      i += 3;
    } else if (v === 29) {
      operands.push(b.u32(i + 1) | 0);
      i += 5;
    } else if (v === 30) {
      const [value, next] = readReal(b, i + 1);
      operands.push(value);
      i = next;
    } else if (v >= 32 && v <= 246) {
      operands.push(v - 139);
      i++;
    } else if (v >= 247 && v <= 250) {
      operands.push((v - 247) * 256 + b.u8(i + 1) + 108);
      i += 2;
    } else if (v >= 251 && v <= 254) {
      operands.push(-(v - 251) * 256 - b.u8(i + 1) - 108);
      i += 2;
    } else {
      b.fail(`DICT: reserved byte ${v}`);
    }
  }
  return out;
}

/** 実数（§4 の表 5）：4ビットずつの数字・小数点・指数・符号。f で終わる */
function readReal(b: Bytes, at: number): [number, number] {
  let s = "";
  for (let i = at; ; i++) {
    const byte = b.u8(i);
    for (const nibble of [byte >> 4, byte & 15]) {
      if (nibble === 15) {
        const v = Number(s);
        return [Number.isFinite(v) ? v : 0, i + 1];
      }
      s += nibble <= 9 ? String(nibble) : ["", ".", "E", "E-", "", "-"][nibble - 9];
    }
  }
}

function readCharset(b: Bytes, offset: number, numGlyphs: number, cid: boolean): number[] {
  if (!cid && offset <= 2) {
    const table = PREDEFINED_CHARSETS[offset]!;
    return Array.from({ length: Math.min(numGlyphs, table.length) }, (_, gid) => table[gid]!);
  }
  const out = [0];
  const format = b.u8(offset);
  let at = offset + 1;
  if (format === 0) {
    for (let gid = 1; gid < numGlyphs; gid++, at += 2) out.push(b.u16(at));
  } else if (format === 1 || format === 2) {
    while (out.length < numGlyphs) {
      const first = b.u16(at);
      const left = format === 1 ? b.u8(at + 2) : b.u16(at + 2);
      at += format === 1 ? 3 : 4;
      for (let k = 0; k <= left && out.length < numGlyphs; k++) out.push(first + k);
    }
  } else {
    b.fail(`charset format ${format}`);
  }
  return out;
}

/** 組み込みのエンコーディング（§12）：コード → グリフ番号。後に書かれたものが勝つ */
function readEncoding(b: Bytes, offset: number, charset: readonly number[]): Map<number, number> {
  const out = new Map<number, number>();
  const bySid = new Map<number, number>();
  charset.forEach((sid, gid) => {
    if (gid > 0 && !bySid.has(sid)) bySid.set(sid, gid);
  });
  if (offset <= 1) {
    PREDEFINED_ENCODINGS[offset]!.forEach((sid, code) => {
      const gid = sid === 0 ? undefined : bySid.get(sid);
      if (gid !== undefined) out.set(code, gid);
    });
    return out;
  }
  const format = b.u8(offset);
  let at = offset + 1;
  if ((format & 0x7f) === 0) {
    const n = b.u8(at++);
    for (let gid = 1; gid <= n; gid++) out.set(b.u8(at++), gid);
  } else if ((format & 0x7f) === 1) {
    const ranges = b.u8(at++);
    let gid = 1;
    for (let r = 0; r < ranges; r++) {
      const first = b.u8(at);
      const left = b.u8(at + 1);
      at += 2;
      for (let k = 0; k <= left; k++) out.set(first + k, gid++);
    }
  } else {
    b.fail(`encoding format ${format & 0x7f}`);
  }
  if (format & 0x80) {
    // 補足：1つのグリフを、別のコードにも割り当てる
    const n = b.u8(at++);
    for (let k = 0; k < n; k++, at += 3) {
      const gid = bySid.get(b.u16(at + 1));
      if (gid !== undefined) out.set(b.u8(at), gid);
    }
  }
  return out;
}

/** 長い文字列でも引数の数の上限を越えないよう、区切って */
const latin1 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
};
