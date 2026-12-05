// 埋め込まれたフォントのプログラムに、あるグリフの字形が実在するか。
// 編集で新しく書く字は、元のフォントに字形があるものに限る（なければ .notdef の四角や空白が出る）。部分集合の
// フォント（ほとんどのPDF）は、文書で使った字の字形しか持たない。使わなかったグリフは、表から消すものと、
// 番号は残して字形だけ空にするものがあるので、字形の中身まで見る。

import { Bytes, FontFormatError } from "./binary";
import type { Cff } from "./cff";
import type { Sfnt } from "./sfnt";
import { CHARSTRING_KEY, decrypt, type Type1Program } from "./type1";

/**
 * - present：字形があり、描くものがある
 * - empty：グリフはあるが、何も描かない（空白の字ならこれが正しい。ほかの字なら、部分集合で字形を抜かれたもの）
 * - missing：グリフがない（.notdef になる）
 * - external：プログラムが埋め込まれていない。表示するソフトが代わりの書体で描く
 * - unknown：分からない（プログラムを読めない など）
 */
export type GlyphPresence = "present" | "empty" | "missing" | "external" | "unknown";

// ---- TrueType（glyf・loca） ----------------------------------------------------

/** グリフ番号 → 字形の有無。glyf・loca のないフォント（CFF の OpenType）は null */
export function glyfPresence(sfnt: Sfnt): ((gid: number) => GlyphPresence) | null {
  const cached = glyfCache.get(sfnt);
  if (cached !== undefined) return cached;
  const loca = sfnt.table("loca");
  const glyf = sfnt.table("glyf");
  const head = sfnt.table("head");
  let out: ((gid: number) => GlyphPresence) | null = null;
  if (loca && glyf && head && head.length >= 52) {
    const long = ((head[50]! << 8) | head[51]!) === 1;
    const l = new Bytes(loca, "TrueType loca");
    const g = new Bytes(glyf, "TrueType glyf");
    const count = Math.floor(loca.length / (long ? 4 : 2)) - 1;
    const offset = (i: number) => (long ? l.u32(i * 4) : l.u16(i * 2) * 2);
    out = (gid) => {
      if (!Number.isInteger(gid) || gid <= 0 || gid >= Math.min(count, sfnt.numGlyphs)) return "missing";
      try {
        const from = offset(gid);
        const to = offset(gid + 1);
        if (to <= from) return "empty";
        if (from + 10 > glyf.length) return "unknown";
        // 輪郭の数：0 は空（見出しだけのグリフ）、負は合成グリフ
        return g.i16(from) === 0 ? "empty" : "present";
      } catch (e) {
        if (!(e instanceof FontFormatError)) throw e;
        return "unknown";
      }
    };
  }
  glyfCache.set(sfnt, out);
  return out;
}

const glyfCache = new WeakMap<Sfnt, ((gid: number) => GlyphPresence) | null>();

// ---- CFF（Type 2 の charstring） -----------------------------------------------

/** グリフ番号 → 字形の有無 */
export function cffPresence(cff: Cff): (gid: number) => GlyphPresence {
  const cached = cffCache.get(cff);
  if (cached) return cached;
  const known = new Map<number, GlyphPresence>();
  const out = (gid: number): GlyphPresence => {
    if (!Number.isInteger(gid) || gid <= 0 || gid >= cff.charStrings.length) return "missing";
    let p = known.get(gid);
    if (p === undefined) {
      p = type2Draws(cff.charStrings[gid]!) ? "present" : "empty";
      known.set(gid, p);
    }
    return p;
  };
  cffCache.set(cff, out);
  return out;
}

const cffCache = new WeakMap<Cff, (gid: number) => GlyphPresence>();

/**
 * Type 2 の charstring（Adobe Technical Note #5177）が何かを描くか。線・曲線の命令か、サブルーチンの呼び出し
 * （中で描くとみなす）か、ヒントの命令（ヒントをつけるのは字形のあるグリフ）があれば描く。
 * 幅だけ・移動だけで終わるものは描かない。endchar に 4 つ以上の引数があれば、ほかの字形の合成（seac と同じ）。
 */
export function type2Draws(cs: Uint8Array): boolean {
  let stack = 0;
  for (let i = 0; i < cs.length; ) {
    const b = cs[i]!;
    if (b >= 32 || b === 28) {
      // 数（§3.2）
      i += b === 28 ? 3 : b < 247 ? 1 : b < 255 ? 2 : 5;
      stack++;
      continue;
    }
    if (b === 12) {
      const e = cs[i + 1];
      // flex・hflex・hflex1・flex1 は曲線
      if (e !== undefined && e >= 34 && e <= 37) return true;
      i += 2;
      stack = 0;
      continue;
    }
    switch (b) {
      case 5: // rlineto
      case 6: // hlineto
      case 7: // vlineto
      case 8: // rrcurveto
      case 10: // callsubr
      case 24: // rcurveline
      case 25: // rlinecurve
      case 26: // vvcurveto
      case 27: // hhcurveto
      case 29: // callgsubr
      case 30: // vhcurveto
      case 31: // hvcurveto
      case 1: // hstem
      case 3: // vstem
      case 18: // hstemhm
      case 19: // hintmask
      case 20: // cntrmask
      case 23: // vstemhm
        return true;
      case 14: // endchar
        return stack >= 4;
      default:
        // rmoveto・hmoveto・vmoveto・return など
        i += 1;
        stack = 0;
    }
  }
  return false;
}

// ---- Type 1 --------------------------------------------------------------------

/** グリフ名 → 字形の有無 */
export function type1Presence(program: Type1Program): (name: string) => GlyphPresence {
  const cached = type1Cache.get(program);
  if (cached) return cached;
  const known = new Map<string, GlyphPresence>();
  const out = (name: string): GlyphPresence => {
    let p = known.get(name);
    if (p === undefined) {
      const cs = name === ".notdef" ? undefined : program.charStrings.get(name);
      p = cs === undefined ? "missing" : type1Draws(cs, program.lenIV) ? "present" : "empty";
      known.set(name, p);
    }
    return p;
  };
  type1Cache.set(program, out);
  return out;
}

const type1Cache = new WeakMap<Type1Program, (name: string) => GlyphPresence>();

/**
 * Type 1 の charstring（Adobe Type 1 Font Format §6）が何かを描くか。暗号を解き（lenIV が負なら平文）、
 * 線・曲線・サブルーチンの呼び出し・seac（ほかの字形の合成）があれば描く。
 */
export function type1Draws(encrypted: Uint8Array, lenIV: number): boolean {
  const cs = lenIV >= 0 ? decrypt(encrypted, CHARSTRING_KEY).subarray(lenIV) : encrypted;
  for (let i = 0; i < cs.length; ) {
    const b = cs[i]!;
    if (b >= 32) {
      i += b < 247 ? 1 : b < 255 ? 2 : 5;
      continue;
    }
    if (b === 12) {
      if (cs[i + 1] === 6) return true; // seac
      i += 2;
      continue;
    }
    switch (b) {
      case 5: // rlineto
      case 6: // hlineto
      case 7: // vlineto
      case 8: // rrcurveto
      case 10: // callsubr
      case 30: // vhcurveto
      case 31: // hvcurveto
        return true;
      case 14: // endchar
        return false;
      default:
        i += 1;
    }
  }
  return false;
}
