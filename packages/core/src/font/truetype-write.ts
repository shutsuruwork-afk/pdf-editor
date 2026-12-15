// TrueType のプログラムに字形を書き足す（Phase 3：元のフォントにない字の補完）。OpenType 仕様 1.9 の glyf・loca・hmtx・
// hhea・maxp・post・cmap・head と、あれば縦書きの vhea・vmtx。
//
// 前からある字のデータは変えない：glyf の前からの字形のバイト列、loca の前からの位置、hmtx・vmtx の前からの送り幅と余白は
// そのまま（loca の形式が短いものから長いものに変わるときも、値は同じ）。書き足した字形は末尾に置く。
// 書き足す字形からは、字形を整える命令（ヒンティング）を除く：命令は取り寄せ元のフォントの関数表（fpgm）・値の表（cvt）を
// 前提にしているため。PDF の表示（pdf.js・poppler）はヒンティングを使わないので、描画は変わらない。
// 字形ごとの表のうち、書き足さないもの（hdmx・LTSH）と、中身を変えると無効になる署名（DSIG）は除く（どれも任意の表で、
// 表示には使われない）。cmap は、対応を足す表だけを書き直し（引ける対応は前と同じ）、ほかの表はバイト列のまま残す
// （後ろに続くバイト列ごと）。

import { Bytes, FontFormatError } from "./binary";
import { MAC_GLYPH_NAMES } from "./data/truetype";
import { QUADRATIC_TOLERANCE, reversePath, scaleOutline, toQuadratic, toTrueTypeContours, type GlyphOutline } from "./outline";
import { longLoca, parseSfnt, type Sfnt } from "./sfnt";

const MAC_NAMES = MAC_GLYPH_NAMES.trim().split(/\s+/);

/** 書き足す字形 */
export type GlyphToAdd = (
  | {
      /** 取り寄せ元のフォント（TrueType の字形を持つもの）と、そのグリフ番号：字形のバイト列を写す（命令は除く） */
      readonly source: Sfnt;
      readonly gid: number;
    }
  | {
      /** 形式によらない字形（CFF など、ほかの形式のフォントから）：2次の曲線に近づけ、単位を合わせて書く */
      readonly outline: GlyphOutline;
    }
  | {
      /** 原本と観測から一通りに定まった格納点。そのまま書き、中点を整数にし直さない。 */
      readonly instance: FixedTrueTypeGlyph;
    }
) & {
  /** post に書くグリフ名（post が名前を持つ形式のとき）。なければ書かない */
  readonly name?: string;
  /** cmap に足す対応：どの表（platform・encoding）の、どのコードか。表がなければ作る */
  readonly codes?: readonly { readonly platform: number; readonly encoding: number; readonly code: number }[];
};

export interface AppendedGlyphs {
  readonly data: Uint8Array;
  /** 書き足した字形の、新しいフォントでのグリフ番号（GlyphToAdd の順） */
  readonly gids: readonly number[];
  /** その送り幅（新しいフォントの単位） */
  readonly advances: readonly number[];
  /** 新しいフォントの unitsPerEm */
  readonly unitsPerEm: number;
}

// ---- 字形の読み書き -------------------------------------------------------------

export interface Point {
  x: number;
  y: number;
  on: boolean;
}

export interface Component {
  /** 取り寄せ元でのグリフ番号 */
  readonly glyph: number;
  readonly flags: number;
  readonly arg1: number;
  readonly arg2: number;
  /** 変換の値（F2Dot14 をそのまま 16 ビットで。0・1・2・4 個） */
  readonly transform: readonly number[];
}

export type Outline =
  | { readonly kind: "empty" }
  | { readonly kind: "simple"; readonly contours: readonly (readonly Point[])[]; readonly bbox: readonly number[]; readonly overlap: boolean }
  | { readonly kind: "composite"; readonly components: readonly Component[]; readonly bbox: readonly number[] };

export interface FixedTrueTypeGlyph {
  readonly outline: Extract<Outline, { kind: "simple" }>;
  readonly advance: number;
  readonly lsb: number;
  readonly unitsPerEm: number;
}

// 合成グリフの印（§ glyf）
const ARG_1_AND_2_ARE_WORDS = 0x0001;
const ARGS_ARE_XY_VALUES = 0x0002;
const WE_HAVE_A_SCALE = 0x0008;
const MORE_COMPONENTS = 0x0020;
const WE_HAVE_AN_X_AND_Y_SCALE = 0x0040;
const WE_HAVE_A_TWO_BY_TWO = 0x0080;
const WE_HAVE_INSTRUCTIONS = 0x0100;

export function glyphData(sfnt: Sfnt, gid: number): Uint8Array {
  const loca = sfnt.table("loca");
  const glyf = sfnt.table("glyf");
  const head = sfnt.table("head");
  if (!loca || !glyf || !head || head.length < 54) throw new FontFormatError("TrueType: no glyf, loca or head");
  const long = longLoca(sfnt);
  const l = new Bytes(loca, "TrueType loca");
  const count = Math.floor(loca.length / (long ? 4 : 2)) - 1;
  if (!Number.isInteger(gid) || gid < 0 || gid >= Math.min(count, sfnt.numGlyphs)) throw new FontFormatError(`TrueType: no glyph ${gid}`);
  const offset = (i: number) => (long ? l.u32(i * 4) : l.u16(i * 2) * 2);
  const from = offset(gid);
  const to = offset(gid + 1);
  if (to < from || to > glyf.length) throw new FontFormatError(`TrueType: glyph ${gid} lies outside glyf`);
  return glyf.subarray(from, to);
}

/** TrueType の字形を読む（命令は読み飛ばす）。書き足しの確かめにも使う */
export function trueTypeOutline(sfnt: Sfnt, gid: number): Outline {
  const data = glyphData(sfnt, gid);
  if (data.length === 0) return { kind: "empty" };
  const b = new Bytes(data, `TrueType glyph ${gid}`);
  const contours = b.i16(0);
  const bbox = [b.i16(2), b.i16(4), b.i16(6), b.i16(8)];
  if (contours < 0) {
    const components: Component[] = [];
    let at = 10;
    for (;;) {
      const flags = b.u16(at);
      const glyph = b.u16(at + 2);
      at += 4;
      const words = (flags & ARG_1_AND_2_ARE_WORDS) !== 0;
      const xy = (flags & ARGS_ARE_XY_VALUES) !== 0;
      let arg1: number;
      let arg2: number;
      if (words) {
        [arg1, arg2] = xy ? [b.i16(at), b.i16(at + 2)] : [b.u16(at), b.u16(at + 2)];
        at += 4;
      } else {
        const s8 = (v: number) => (v > 127 ? v - 256 : v);
        [arg1, arg2] = xy ? [s8(b.u8(at)), s8(b.u8(at + 1))] : [b.u8(at), b.u8(at + 1)];
        at += 2;
      }
      const n = flags & WE_HAVE_A_SCALE ? 1 : flags & WE_HAVE_AN_X_AND_Y_SCALE ? 2 : flags & WE_HAVE_A_TWO_BY_TWO ? 4 : 0;
      const transform = Array.from({ length: n }, (_, i) => b.u16(at + i * 2));
      at += n * 2;
      components.push({ glyph, flags, arg1, arg2, transform });
      if (!(flags & MORE_COMPONENTS)) break;
      if (components.length > 1024) b.fail("too many components");
    }
    return { kind: "composite", components, bbox };
  }
  // 輪郭が 0 個（見出しだけのグリフ）：何も描かない
  if (contours === 0) return { kind: "empty" };
  const ends = Array.from({ length: contours }, (_, i) => b.u16(10 + i * 2));
  const count = contours === 0 ? 0 : ends[contours - 1]! + 1;
  if (ends.some((e, i) => i > 0 && e <= ends[i - 1]!)) b.fail("contour ends are not increasing");
  let at = 10 + contours * 2;
  at += 2 + b.u16(at); // 命令は読み飛ばす
  const flags: number[] = [];
  while (flags.length < count) {
    const f = b.u8(at++);
    flags.push(f);
    if (f & 0x08) {
      const repeat = b.u8(at++);
      for (let i = 0; i < repeat && flags.length < count; i++) flags.push(f);
    }
  }
  const coords = (short: number, same: number) => {
    const out: number[] = [];
    let v = 0;
    for (const f of flags) {
      if (f & short) v += f & same ? b.u8(at++) : -b.u8(at++);
      else if (!(f & same)) {
        v += b.i16(at);
        at += 2;
      }
      out.push(v);
    }
    return out;
  };
  const xs = coords(0x02, 0x10);
  const ys = coords(0x04, 0x20);
  const points = flags.map((f, i): Point => ({ x: xs[i]!, y: ys[i]!, on: (f & 0x01) !== 0 }));
  return {
    kind: "simple",
    contours: ends.map((end, i) => points.slice(i === 0 ? 0 : ends[i - 1]! + 1, end + 1)),
    bbox,
    overlap: (flags[0]! & 0x40) !== 0,
  };
}

export class Writer {
  private bytes: number[] = [];
  u8(v: number) {
    this.bytes.push(v & 0xff);
  }
  u16(v: number) {
    this.bytes.push((v >> 8) & 0xff, v & 0xff);
  }
  i16(v: number) {
    this.u16(v < 0 ? v + 0x10000 : v);
  }
  u32(v: number) {
    this.bytes.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  }
  data(d: ArrayLike<number>) {
    for (let i = 0; i < d.length; i++) this.bytes.push(d[i]!);
  }
  get length() {
    return this.bytes.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

const fits16 = (v: number) => v >= -32768 && v <= 32767;

/** 字形を書く（命令なし）。scale はフォントの単位の倍率、gidOf は合成グリフの部品の番号の付け替え */
function writeOutline(o: Outline, scale: number, gidOf: (gid: number) => number): { data: Uint8Array; bbox: readonly number[] | null } {
  if (o.kind === "empty") return { data: new Uint8Array(0), bbox: null };
  const s = (v: number) => (scale === 1 ? v : Math.round(v * scale));
  const w = new Writer();
  if (o.kind === "composite") {
    const bbox = o.bbox.map(s);
    w.i16(-1);
    for (const v of bbox) w.i16(v);
    o.components.forEach((c, i) => {
      const xy = (c.flags & ARGS_ARE_XY_VALUES) !== 0;
      const [a1, a2] = xy ? [s(c.arg1), s(c.arg2)] : [c.arg1, c.arg2];
      if (xy && (!fits16(a1) || !fits16(a2))) throw new FontFormatError("TrueType: component offset out of range");
      const words = xy ? a1 < -128 || a1 > 127 || a2 < -128 || a2 > 127 : a1 > 255 || a2 > 255;
      let flags = c.flags & ~(WE_HAVE_INSTRUCTIONS | MORE_COMPONENTS | ARG_1_AND_2_ARE_WORDS);
      if (words) flags |= ARG_1_AND_2_ARE_WORDS;
      if (i < o.components.length - 1) flags |= MORE_COMPONENTS;
      w.u16(flags);
      w.u16(gidOf(c.glyph));
      if (words) {
        if (xy) {
          w.i16(a1);
          w.i16(a2);
        } else {
          w.u16(a1);
          w.u16(a2);
        }
      } else {
        w.u8(a1);
        w.u8(a2);
      }
      for (const t of c.transform) w.u16(t);
    });
    return { data: pad(w.done()), bbox };
  }
  const points = o.contours.flat().map((p) => ({ x: s(p.x), y: s(p.y), on: p.on }));
  if (!points.every((p) => fits16(p.x) && fits16(p.y))) throw new FontFormatError("TrueType: coordinate out of range");
  const bbox =
    scale === 1 || points.length === 0
      ? o.bbox
      : [Math.min(...points.map((p) => p.x)), Math.min(...points.map((p) => p.y)), Math.max(...points.map((p) => p.x)), Math.max(...points.map((p) => p.y))];
  w.i16(o.contours.length);
  for (const v of bbox) w.i16(v);
  let end = -1;
  for (const c of o.contours) w.u16((end += c.length));
  w.u16(0); // 命令なし
  const flags: number[] = [];
  const xs = new Writer();
  const ys = new Writer();
  let px = 0;
  let py = 0;
  points.forEach((p, i) => {
    let f = p.on ? 0x01 : 0;
    if (i === 0 && o.overlap) f |= 0x40;
    const dx = p.x - px;
    const dy = p.y - py;
    if (dx === 0) f |= 0x10;
    else if (Math.abs(dx) <= 255) {
      f |= 0x02 | (dx > 0 ? 0x10 : 0);
      xs.u8(Math.abs(dx));
    } else xs.i16(dx);
    if (dy === 0) f |= 0x20;
    else if (Math.abs(dy) <= 255) {
      f |= 0x04 | (dy > 0 ? 0x20 : 0);
      ys.u8(Math.abs(dy));
    } else ys.i16(dy);
    flags.push(f);
    [px, py] = [p.x, p.y];
  });
  for (const f of flags) w.u8(f);
  w.data(xs.done());
  w.data(ys.done());
  return { data: pad(w.done()), bbox };
}

/**
 * 形式によらない字形を、単位 em の TrueType の字形に：3次の曲線は2次に近づけ（許容は QUADRATIC_TOLERANCE em）、
 * 座標を整数に丸める。左の余白は字形の左端（ずれのない字形）
 */
function foreignOutline(g: GlyphOutline, em: number): { outline: Outline; advance: number } {
  const scaled = scaleOutline(g, em);
  const advance = Math.round(scaled.advance);
  if (!(advance >= 0 && advance <= 0xffff)) throw new FontFormatError("TrueType: the advance is out of range");
  const path = scaled.clockwise ? scaled.path : reversePath(scaled.path);
  const contours = toTrueTypeContours(toQuadratic(path, QUADRATIC_TOLERANCE * em)).filter((c) => c.length >= 2);
  if (contours.length === 0) return { outline: { kind: "empty" }, advance };
  const all = contours.flat();
  if (!all.every((p) => fits16(p.x) && fits16(p.y))) throw new FontFormatError("TrueType: coordinate out of range");
  const bbox = [Math.min(...all.map((p) => p.x)), Math.min(...all.map((p) => p.y)), Math.max(...all.map((p) => p.x)), Math.max(...all.map((p) => p.y))];
  return { outline: { kind: "simple", contours, bbox, overlap: false }, advance };
}

/** 長さを偶数に（短い loca は位置を 2 で割って持つ） */
function pad(d: Uint8Array): Uint8Array {
  if (d.length % 2 === 0) return d;
  const out = new Uint8Array(d.length + 1);
  out.set(d);
  return out;
}

// ---- フォント全体 ---------------------------------------------------------------

/**
 * TrueType のプログラム（data）に字形を書き足した、新しいプログラムを返す。合成グリフの部品も一緒に書き足す。
 * 書けないとき（TrueType の字形を持たない・表が壊れている など）は FontFormatError。
 */
export function appendTrueTypeGlyphs(data: Uint8Array, glyphs: readonly GlyphToAdd[]): AppendedGlyphs {
  const target = parseSfnt(data);
  if (new Bytes(data, "TrueType").tag(0) === "ttcf") throw new FontFormatError("TrueType: collections are not extended");
  const head = target.table("head");
  const loca = target.table("loca");
  const glyf = target.table("glyf");
  const maxp = target.table("maxp");
  const hhea = target.table("hhea");
  const hmtx = target.table("hmtx");
  if (!head || head.length < 54 || !loca || !glyf || !maxp || maxp.length < 6 || !hhea || hhea.length < 36 || !hmtx) {
    throw new FontFormatError("TrueType: glyf, loca, head, maxp, hhea or hmtx is missing");
  }
  const n = new Bytes(maxp, "TrueType maxp").u16(4);
  const isLong = longLoca(target);
  const lb = new Bytes(loca, "TrueType loca");
  if (loca.length < (n + 1) * (isLong ? 4 : 2)) throw new FontFormatError("TrueType: loca is shorter than the glyphs");
  const offsets = Array.from({ length: n + 1 }, (_, i) => (isLong ? lb.u32(i * 4) : lb.u16(i * 2) * 2));
  const glyfEnd = offsets[n]!;
  if (glyfEnd > glyf.length || offsets.some((o, i) => i > 0 && o < offsets[i - 1]!)) throw new FontFormatError("TrueType: loca does not fit glyf");

  // 書き足す字形（部品を含む）を、取り寄せ元ごとに番号を振る。部品は、それを使う字形より前に。
  // 形式によらない字形（source が null）は、足す先の単位の輪郭にして（scale 1）、送り幅も足す先の単位で持つ
  const unitsPerEm = target.unitsPerEm;
  const added: { source: Sfnt | null; gid: number; outline: Outline; advance?: number; lsb?: number }[] = [];
  const newGid = new Map<Sfnt, Map<number, number>>();
  const add = (source: Sfnt, gid: number, depth: number): number => {
    const known = newGid.get(source)?.get(gid);
    if (known !== undefined) return known;
    if (depth > 16) throw new FontFormatError("TrueType: components nested too deeply");
    const outline = trueTypeOutline(source, gid);
    if (outline.kind === "composite") for (const c of outline.components) add(source, c.glyph, depth + 1);
    const g = n + added.length;
    added.push({ source, gid, outline });
    (newGid.get(source) ?? newGid.set(source, new Map()).get(source)!).set(gid, g);
    return g;
  };
  const gids = glyphs.map((g) => {
    if ("source" in g) return add(g.source, g.gid, 0);
    if ("instance" in g) {
      const { outline, advance, lsb, unitsPerEm: sourceEm } = g.instance;
      if (sourceEm !== unitsPerEm || !Number.isInteger(advance) || advance < 0 || advance > 0xffff || !fits16(lsb)) {
        throw new FontFormatError("TrueType: invalid metrics in fixed variable glyph");
      }
      added.push({ source: null, gid: -1, outline, advance, lsb });
    } else added.push({ source: null, gid: -1, ...foreignOutline(g.outline, unitsPerEm) });
    return n + added.length - 1;
  });
  const total = n + added.length;
  if (total > 0xffff) throw new FontFormatError("TrueType: too many glyphs");

  const written = added.map((a) => {
    if (!a.source) {
      const out = writeOutline(a.outline, 1, () => 0);
      return { ...out, advance: a.advance!, lsb: a.lsb ?? (out.bbox ? out.bbox[0]! : 0) };
    }
    const scale = unitsPerEm / a.source.unitsPerEm;
    const map = newGid.get(a.source)!;
    const out = writeOutline(a.outline, scale, (gid) => map.get(gid)!);
    const advance = Math.max(0, Math.round((a.source.advance(a.gid) ?? 0) * scale));
    const hm = a.source.table("hmtx");
    const nh = new Bytes(a.source.table("hhea") ?? new Uint8Array(36), "TrueType hhea").u16(34);
    let lsb = out.bbox ? out.bbox[0]! : 0;
    if (hm && nh > 0) {
      const at = a.gid < nh ? a.gid * 4 + 2 : nh * 4 + (a.gid - nh) * 2;
      if (at + 2 <= hm.length) lsb = Math.round(new Bytes(hm, "TrueType hmtx").i16(at) * scale);
    }
    return { ...out, advance, lsb };
  });

  // glyf・loca
  const newGlyf = new Writer();
  newGlyf.data(glyf.subarray(0, glyfEnd));
  const newOffsets = [...offsets];
  for (const w of written) {
    newGlyf.data(w.data);
    newOffsets.push(newGlyf.length);
  }
  const useLong = isLong || newGlyf.length > 0x1fffe;
  const newLoca = new Writer();
  for (const o of newOffsets) {
    if (useLong) newLoca.u32(o);
    else newLoca.u16(o / 2);
  }

  const metrics = extendMetrics(target, n, written);

  // maxp：字形の数と、輪郭・点・部品の最大
  const newMaxp = maxp.slice();
  const mv = new DataView(newMaxp.buffer);
  mv.setUint16(4, total);
  if (newMaxp.length >= 32 && mv.getUint32(0) === 0x00010000) {
    const stats = new Map<Outline, { points: number; contours: number; depth: number }>();
    const of = (a: (typeof added)[number]): { points: number; contours: number; depth: number } => {
      const known = stats.get(a.outline);
      if (known) return known;
      let r = { points: 0, contours: 0, depth: 0 };
      if (a.outline.kind === "simple") r = { points: a.outline.contours.reduce((k, c) => k + c.length, 0), contours: a.outline.contours.length, depth: 0 };
      else if (a.outline.kind === "composite") {
        for (const c of a.outline.components) {
          const part = added.find((x) => x.source === a.source && x.gid === c.glyph)!;
          const s = of(part);
          r = { points: r.points + s.points, contours: r.contours + s.contours, depth: Math.max(r.depth, s.depth + 1) };
        }
        mv.setUint16(28, Math.max(mv.getUint16(28), a.outline.components.length));
      }
      stats.set(a.outline, r);
      return r;
    };
    for (const a of added) {
      const s = of(a);
      if (a.outline.kind === "simple") {
        mv.setUint16(6, Math.max(mv.getUint16(6), s.points));
        mv.setUint16(8, Math.max(mv.getUint16(8), s.contours));
      } else if (a.outline.kind === "composite") {
        mv.setUint16(10, Math.max(mv.getUint16(10), s.points));
        mv.setUint16(12, Math.max(mv.getUint16(12), s.contours));
        mv.setUint16(30, Math.max(mv.getUint16(30), s.depth));
      }
    }
  }

  // head：字形の範囲・loca の形式
  const newHead = head.slice();
  const dv = new DataView(newHead.buffer);
  for (const w of written) {
    if (!w.bbox) continue;
    dv.setInt16(36, Math.min(dv.getInt16(36), w.bbox[0]!));
    dv.setInt16(38, Math.min(dv.getInt16(38), w.bbox[1]!));
    dv.setInt16(40, Math.max(dv.getInt16(40), w.bbox[2]!));
    dv.setInt16(42, Math.max(dv.getInt16(42), w.bbox[3]!));
  }
  dv.setInt16(50, useLong ? 1 : 0);

  const tables = new Map<string, Uint8Array>();
  for (const tag of tableTags(data)) {
    const t = target.table(tag);
    if (t) tables.set(tag, t);
  }
  for (const tag of ["hdmx", "LTSH", "DSIG"]) tables.delete(tag);
  tables.set("glyf", newGlyf.done());
  tables.set("loca", newLoca.done());
  for (const [tag, table] of metrics) tables.set(tag, table);
  tables.set("maxp", newMaxp);
  tables.set("head", newHead);
  const post = target.table("post");
  // 名前：頼まれた名前、なければ取り寄せ元の名前、それもなければ "glyph<番号>"（同じ名前の .notdef を増やさない）
  if (post) {
    const names = new Map<number, string>();
    added.forEach((a, i) => {
      const own = a.source?.glyphNames?.[a.gid];
      names.set(n + i, own && own !== ".notdef" ? own : `glyph${n + i}`);
    });
    glyphs.forEach((g, i) => g.name && names.set(gids[i]!, g.name));
    tables.set("post", extendPost(post, n, [...names], total));
  }
  const additions = glyphs.flatMap((g, i) => (g.codes ?? []).map((c) => ({ ...c, gid: gids[i]! })));
  if (additions.length > 0) tables.set("cmap", extendCmap(target.table("cmap"), target, additions));
  return { data: writeSfnt(data, tables), gids, advances: gids.map((g) => written[g - n]!.advance), unitsPerEm };
}

/**
 * hmtx・hhea（とあれば vhea・vmtx）に、書き足す字形 written（n 番から順に）の寸法を足した表。前からの字形の値は同じで、
 * すべての字形を送り幅つきにする（TrueType と、CFF の OpenType で同じ）
 */
export function extendMetrics(target: Sfnt, n: number, written: readonly { readonly advance: number; readonly lsb: number; readonly bbox: readonly number[] | null }[]): Map<string, Uint8Array> {
  // hmtx・hhea：書き足す字形には送り幅が要るので、すべての字形を送り幅つきにする（前からの値は同じ）
  const hhea = target.table("hhea");
  const hmtx = target.table("hmtx");
  if (!hhea || hhea.length < 36 || !hmtx) throw new FontFormatError("sfnt: hhea or hmtx is missing");
  const total = n + written.length;
  const hb = new Bytes(hhea, "TrueType hhea");
  const numberOfHMetrics = hb.u16(34);
  const mb = new Bytes(hmtx, "TrueType hmtx");
  if (numberOfHMetrics === 0 || hmtx.length < numberOfHMetrics * 4) throw new FontFormatError("TrueType: hmtx is cut short");
  const newHmtx = new Writer();
  const lastAdvance = mb.u16((numberOfHMetrics - 1) * 4);
  for (let g = 0; g < n; g++) {
    if (g < numberOfHMetrics) {
      newHmtx.u16(mb.u16(g * 4));
      newHmtx.i16(mb.i16(g * 4 + 2));
    } else {
      const at = numberOfHMetrics * 4 + (g - numberOfHMetrics) * 2;
      newHmtx.u16(lastAdvance);
      newHmtx.i16(at + 2 <= hmtx.length ? mb.i16(at) : 0);
    }
  }
  for (const w of written) {
    newHmtx.u16(w.advance);
    newHmtx.i16(w.lsb);
  }
  const newHhea = hhea.slice();
  const hv = new DataView(newHhea.buffer);
  hv.setUint16(34, total);
  hv.setUint16(10, Math.max(hv.getUint16(10), ...written.map((w) => w.advance)));
  for (const w of written) {
    if (!w.bbox) continue;
    hv.setInt16(12, Math.min(hv.getInt16(12), w.lsb));
    hv.setInt16(14, Math.min(hv.getInt16(14), w.advance - (w.lsb + w.bbox[2]! - w.bbox[0]!)));
    hv.setInt16(16, Math.max(hv.getInt16(16), w.lsb + w.bbox[2]! - w.bbox[0]!));
  }

  // vhea・vmtx（縦書きの寸法。あれば）：hmtx と同じに、すべての字形を寸法つきにして書き足す字形の分を足す。足す字形の
  // 送りの高さは最後の寸法と同じ、上の余白は横書きの上端（hhea の ascender）から字形の上端まで。
  // 送りが欠けた表は変えない。末尾の余白だけを省いた部分集合（issue11768_reduced）は hmtx と同じく 0 で補う。
  const vhea = target.table("vhea");
  const vmtx = target.table("vmtx");
  let newVhea: Uint8Array | null = null;
  let newVmtx: Uint8Array | null = null;
  const numberOfVMetrics = vhea && vhea.length >= 36 ? new Bytes(vhea, "TrueType vhea").u16(34) : 0;
  if (vhea && vmtx && numberOfVMetrics > 0 && numberOfVMetrics <= n && vmtx.length >= numberOfVMetrics * 4 && vmtx.length % 2 === 0) {
    const vb = new Bytes(vmtx, "TrueType vmtx");
    const w = new Writer();
    const lastHeight = vb.u16((numberOfVMetrics - 1) * 4);
    for (let g = 0; g < n; g++) {
      if (g < numberOfVMetrics) {
        w.u16(vb.u16(g * 4));
        w.i16(vb.i16(g * 4 + 2));
      } else {
        w.u16(lastHeight);
        const at = numberOfVMetrics * 4 + (g - numberOfVMetrics) * 2;
        w.i16(at + 2 <= vmtx.length ? vb.i16(at) : 0);
      }
    }
    const ascender = hb.i16(4);
    for (const x of written) {
      w.u16(lastHeight);
      w.i16(x.bbox ? Math.max(-32768, Math.min(32767, ascender - x.bbox[3]!)) : 0);
    }
    newVmtx = w.done();
    newVhea = vhea.slice();
    new DataView(newVhea.buffer).setUint16(34, total);
  }
  const out = new Map<string, Uint8Array>([
    ["hmtx", newHmtx.done()],
    ["hhea", newHhea],
  ]);
  if (newVhea && newVmtx) {
    out.set("vhea", newVhea);
    out.set("vmtx", newVmtx);
  }
  return out;

}

/** 目次にある表の名前（目次の順） */
export function tableTags(data: Uint8Array): string[] {
  const b = new Bytes(data, "TrueType");
  const count = b.u16(4);
  return Array.from({ length: count }, (_, i) => b.tag(12 + i * 16));
}

/** post に、書き足した字形の名前を足す。形式 1 は形式 2 にする（名前は同じ）。形式 3（名前なし）はそのまま */
export function extendPost(post: Uint8Array, n: number, names: readonly (readonly [number, string | undefined])[], total: number): Uint8Array {
  const b = new Bytes(post, "TrueType post");
  const version = b.u32(0);
  if (version !== 0x00010000 && version !== 0x00020000) return post;
  const indices: number[] = [];
  const strings: string[] = [];
  if (version === 0x00010000) for (let g = 0; g < n; g++) indices.push(g < MAC_NAMES.length ? g : 0);
  else {
    const count = b.u16(32);
    for (let g = 0; g < n; g++) indices.push(g < count ? b.u16(34 + g * 2) : 0);
    let at = 34 + count * 2;
    while (at < post.length) {
      const len = b.u8(at);
      if (at + 1 + len > post.length) break;
      strings.push(String.fromCharCode(...post.subarray(at + 1, at + 1 + len)));
      at += 1 + len;
    }
  }
  const byGid = new Map(names);
  for (let g = n; g < total; g++) {
    const name = byGid.get(g);
    if (!name || !/^[\x21-\x7e]{1,63}$/.test(name) || name === ".notdef") {
      indices.push(0);
      continue;
    }
    const mac = MAC_NAMES.indexOf(name);
    if (mac >= 0) indices.push(mac);
    else {
      let k = strings.indexOf(name);
      if (k < 0) k = strings.push(name) - 1;
      indices.push(258 + k);
    }
  }
  const w = new Writer();
  w.data(post.subarray(0, 32));
  w.u16(total);
  for (const i of indices) w.u16(i);
  for (const s of strings) {
    w.u8(s.length);
    w.data(Array.from(s, (c) => c.charCodeAt(0)));
  }
  const out = w.done();
  new DataView(out.buffer).setUint32(0, 0x00020000);
  return out;
}

/** cmap に対応を足す。足す表だけを書き直し（形式 0・4・12 の引ける形で）、ほかの表はバイト列のまま */
function extendCmap(
  cmap: Uint8Array | null,
  sfnt: Sfnt,
  additions: readonly { readonly platform: number; readonly encoding: number; readonly code: number; readonly gid: number }[],
): Uint8Array {
  type Record = { platform: number; encoding: number; offset: number; data: Uint8Array };
  const records: Record[] = [];
  if (cmap) {
    const b = new Bytes(cmap, "TrueType cmap");
    const count = b.u16(2);
    const offsets = Array.from({ length: count }, (_, i) => b.u32(4 + i * 8 + 4)).filter((o) => o < cmap.length);
    const ends = [...new Set([...offsets, cmap.length])].sort((x, y) => x - y);
    for (let i = 0; i < count; i++) {
      const at = 4 + i * 8;
      const offset = b.u32(at + 4);
      if (offset >= cmap.length) continue;
      const format = b.u16(offset);
      // 表の長さ：形式ごとの長さの欄、なければ次の表まで
      let length = format === 8 || format === 10 || format === 12 || format === 13 || format === 14 ? b.u32(offset + (format === 14 ? 2 : 4)) : b.u16(offset + 2);
      if (!(length > 0) || offset + length > cmap.length) length = ends.find((e) => e > offset)! - offset;
      records.push({ platform: b.u16(at), encoding: b.u16(at + 2), offset, data: cmap.subarray(offset, offset + length) });
    }
  }
  const groups = new Map<string, { platform: number; encoding: number; code: number; gid: number }[]>();
  const rewritten = new Set<Record>();
  for (const a of additions) {
    const key = `${a.platform},${a.encoding}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(a);
  }
  for (const [key, list] of groups) {
    const [platform, encoding] = key.split(",").map(Number) as [number, number];
    const existing = sfnt.cmaps.find((c) => c.platform === platform && c.encoding === encoding);
    const record = records.find((r) => r.platform === platform && r.encoding === encoding);
    const entries = new Map<number, number>(existing ? [...existing.entries()] : []);
    for (const a of list) entries.set(a.code, a.gid);
    const language = record && record.data.length >= 6 && [0, 4, 6].includes((record.data[0]! << 8) | record.data[1]!) ? (record.data[4]! << 8) | record.data[5]! : 0;
    const data = encodeCmap([...entries].sort((x, y) => x[0] - y[0]), language);
    // 同じ場所を指していた表（中身が同じ）は、どれも新しい中身にする
    if (record) {
      for (const r of records) {
        if (r.offset !== record.offset) continue;
        r.data = data;
        rewritten.add(r);
      }
    } else {
      const r = { platform, encoding, offset: -1, data };
      records.push(r);
      rewritten.add(r);
    }
  }
  records.sort((x, y) => x.platform - y.platform || x.encoding - y.encoding);
  // 書き直さない表は、元の最初の表から cmap の終わりまでのバイト列ごと、そのまま後ろに置く：長さの欄を越えて読む
  // 実装（形式 6 の数が長さより多いとき、pdf.js・poppler は続くバイト列まで読む）にも、前と同じに読めるように。
  // 新しい表・書き直した表はその前に
  const kept = records.filter((r) => !rewritten.has(r));
  const start = kept.length > 0 ? Math.min(...kept.map((r) => r.offset)) : -1;
  const region = cmap && start >= 0 ? cmap.subarray(start) : new Uint8Array(0);
  const w = new Writer();
  w.u16(0);
  w.u16(records.length);
  let offset = 4 + records.length * 8;
  const placed = new Map<Uint8Array, number>();
  for (const r of records) {
    if (kept.includes(r)) continue;
    if (!placed.has(r.data)) {
      placed.set(r.data, offset);
      offset += r.data.length;
    }
  }
  for (const r of records) {
    w.u16(r.platform);
    w.u16(r.encoding);
    w.u32(kept.includes(r) ? offset + (r.offset - start) : placed.get(r.data)!);
  }
  for (const [data] of [...placed].sort((x, y) => x[1] - y[1])) w.data(data);
  w.data(region);
  return w.done();
}

/** 対応（コード順）を cmap の表にする：コードとグリフ番号が 256 未満なら形式 0、65536 未満なら形式 4、ほかは 12 */
export function encodeCmap(entries: readonly (readonly [number, number])[], language: number): Uint8Array {
  const w = new Writer();
  const maxCode = entries.length > 0 ? entries[entries.length - 1]![0] : 0;
  if (maxCode < 256 && entries.every(([, g]) => g < 256)) {
    w.u16(0);
    w.u16(262);
    w.u16(language);
    const table = new Array<number>(256).fill(0);
    for (const [c, g] of entries) table[c] = g;
    w.data(table);
    return w.done();
  }
  if (maxCode < 0xffff) {
    // 区間：コードとグリフ番号の差が同じで、コードが続くもの。最後に 0xFFFF の区間
    const segments: [start: number, end: number, delta: number][] = [];
    for (const [c, g] of entries) {
      const last = segments[segments.length - 1];
      if (last && last[1] === c - 1 && ((c + last[2]) & 0xffff) === g) last[1] = c;
      else segments.push([c, c, (g - c) & 0xffff]);
    }
    segments.push([0xffff, 0xffff, 1]);
    const count = segments.length;
    let p = 1;
    let e = 0;
    while (p * 2 <= count) {
      p *= 2;
      e++;
    }
    w.u16(4);
    w.u16(16 + count * 8);
    w.u16(language);
    w.u16(count * 2);
    w.u16(p * 2);
    w.u16(e);
    w.u16(count * 2 - p * 2);
    for (const s of segments) w.u16(s[1]);
    w.u16(0);
    for (const s of segments) w.u16(s[0]);
    for (const s of segments) w.u16(s[2]);
    for (let i = 0; i < count; i++) w.u16(0);
    return w.done();
  }
  const groups: [start: number, end: number, gid: number][] = [];
  for (const [c, g] of entries) {
    const last = groups[groups.length - 1];
    if (last && last[1] === c - 1 && last[2] + (c - last[0]) === g) last[1] = c;
    else groups.push([c, c, g]);
  }
  w.u16(12);
  w.u16(0);
  w.u32(16 + groups.length * 12);
  w.u32(language);
  w.u32(groups.length);
  for (const g of groups) {
    w.u32(g[0]);
    w.u32(g[1]);
    w.u32(g[2]);
  }
  return w.done();
}

/** 表から sfnt を組む：目次は名前の順、表は 4 バイトにそろえ、検査和を計算する（head の checkSumAdjustment も） */
export function writeSfnt(original: Uint8Array, tables: Map<string, Uint8Array>): Uint8Array {
  const version = new Bytes(original, "TrueType").u32(0);
  const tags = [...tables.keys()].sort();
  const head = tables.get("head");
  if (head) {
    const h = head.slice();
    new DataView(h.buffer).setUint32(8, 0);
    tables.set("head", h);
  }
  const count = tags.length;
  let p = 1;
  let e = 0;
  while (p * 2 <= count) {
    p *= 2;
    e++;
  }
  const w = new Writer();
  w.u32(version);
  w.u16(count);
  w.u16(p * 16);
  w.u16(e);
  w.u16(count * 16 - p * 16);
  let offset = 12 + count * 16;
  const placed: { tag: string; data: Uint8Array; offset: number }[] = [];
  for (const tag of tags) {
    const data = tables.get(tag)!;
    placed.push({ tag, data, offset });
    offset += (data.length + 3) & ~3;
  }
  for (const t of placed) {
    w.data(Array.from(t.tag, (c) => c.charCodeAt(0)));
    w.u32(checksum(t.data));
    w.u32(t.offset);
    w.u32(t.data.length);
  }
  for (const t of placed) {
    w.data(t.data);
    for (let i = t.data.length; i % 4 !== 0; i++) w.u8(0);
  }
  const out = w.done();
  const headAt = placed.find((t) => t.tag === "head");
  if (headAt) new DataView(out.buffer).setUint32(headAt.offset + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

function checksum(d: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) {
    sum = (sum + (((d[i]! << 24) | ((d[i + 1] ?? 0) << 16) | ((d[i + 2] ?? 0) << 8) | (d[i + 3] ?? 0)) >>> 0)) >>> 0;
  }
  return sum;
}
