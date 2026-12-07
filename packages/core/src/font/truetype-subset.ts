// TrueType の部分集合：選んだ字（Unicode）の字形だけを持つフォントを作る（OpenType 仕様 1.9）。同梱の似た書体を、
// 要る字の分だけ配るのに使う（1回の補完で書体のファイルを丸ごと読まない：docs/decisions.md 2026-12-07）。
//
// 字形はバイト列のまま写す（複合字形の部品は、部品の字形も入れて番号を付け直す）。可変フォントは、字形ごとのずれ
// （gvar）を字形ごとに写し、送り幅のずれ（HVAR）は、ずれの表をそのまま残して字形の番号の対応表（DeltaSetIndexMap）
// だけを作り直す。軸と書体全体のずれ（fvar・avar・STAT・MVAR）はそのまま。だから、部分集合の字形の輪郭と送り幅は、
// どの軸の位置でも元のフォントと同じ（test/subset.gate.test.ts）。
// 持たないもの：字の並べ方の表（GSUB・GPOS・GDEF・BASE・kern）、ヒンティング（fpgm・prep・cvt・cvar・gasp・hdmx・
// LTSH・VDMX。字形の命令は残るが、表示にも似た書体の計算にも使わない）、縦書き（vhea・vmtx）、署名（DSIG）。
// post は名前を持たない形式 3、cmap は Unicode の表を1つ（BMP の外があれば形式 12）。
import { Bytes, FontFormatError } from "./binary";
import { parseSfnt, type Sfnt } from "./sfnt";
import { Writer, encodeCmap, glyphData, writeSfnt } from "./truetype-write";

/** 写す表（中身は変えない） */
const KEEP = ["OS/2", "name", "fvar", "avar", "STAT", "MVAR"];
/** 字形の輪郭と送り幅を読むのに要る表だけ（軸）。似た書体を分けて配る部分は、これだけを持つ（部分ごとに写すと大きい） */
export const OUTLINE_TABLES = ["fvar", "avar"];

/** 複合字形の部品の記録の印（glyf） */
const ARG_WORDS = 0x0001;
const HAVE_SCALE = 0x0008;
const MORE = 0x0020;
const XY_SCALE = 0x0040;
const TWO_BY_TWO = 0x0080;

/**
 * フォント data（TrueType の字形のもの）から、字 codepoints（Unicode）の字形だけを持つフォントを作る。フォントに
 * ない字は入れない。返すのは、作ったフォントと、入れた字
 */
export function subsetTrueType(
  data: Uint8Array,
  codepoints: Iterable<number>,
  options: {
    /** 写す表（既定は OS/2・name・fvar・avar・STAT・MVAR。OUTLINE_TABLES なら、輪郭と送り幅に要るものだけ） */
    readonly keep?: readonly string[];
    /** 読んだもの（同じフォントから続けて作るとき） */
    readonly sfnt?: Sfnt;
  } = {},
): { readonly data: Uint8Array; readonly codepoints: readonly number[] } {
  const sfnt = options.sfnt ?? parseSfnt(data);
  for (const tag of ["glyf", "loca", "head", "hhea", "hmtx", "maxp"]) if (!sfnt.table(tag)) throw new FontFormatError(`subset: no ${tag}`);
  const cmap = sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 10) ?? sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 1) ?? sfnt.cmaps.find((c) => c.platform === 0);
  if (!cmap) throw new FontFormatError("subset: no Unicode cmap");
  const entries: [number, number][] = [...new Set(codepoints)]
    .sort((a, b) => a - b)
    .map((cp): [number, number] => [cp, cmap.glyph(cp)])
    .filter(([, g]) => g > 0 && g < sfnt.numGlyphs);

  // 入れる字形：.notdef・字の字形と、複合字形の部品（たどって）
  const keep = new Set<number>();
  const queue = [0, ...entries.map(([, g]) => g)];
  while (queue.length > 0) {
    const g = queue.pop()!;
    if (keep.has(g)) continue;
    keep.add(g);
    for (const c of components(glyphData(sfnt, g))) if (!keep.has(c.glyph)) queue.push(c.glyph);
  }
  const old = [...keep].sort((a, b) => a - b);
  const renumber = new Map(old.map((g, i) => [g, i]));
  const n = old.length;

  // glyf・loca（長い形式）
  const glyf = new Writer();
  const loca = new Writer();
  for (const g of old) {
    loca.u32(glyf.length);
    const bytes = glyphData(sfnt, g).slice();
    for (const c of components(bytes)) new DataView(bytes.buffer).setUint16(c.at, renumber.get(c.glyph)!);
    glyf.data(bytes);
    if (glyf.length % 2) glyf.u8(0);
  }
  loca.u32(glyf.length);

  // hmtx：すべて送り幅と左の余白の組で
  const hhea = sfnt.table("hhea")!.slice();
  const metrics = new Bytes(sfnt.table("hmtx")!, "hmtx");
  const long = new Bytes(hhea, "hhea").u16(34);
  const hmtx = new Writer();
  for (const g of old) {
    hmtx.u16(sfnt.advance(g) ?? 0);
    hmtx.i16(g < long ? metrics.i16(g * 4 + 2) : metrics.i16(long * 4 + (g - long) * 2));
  }
  new DataView(hhea.buffer).setUint16(34, n);

  const head = sfnt.table("head")!.slice();
  new DataView(head.buffer).setInt16(50, 1);
  const maxp = sfnt.table("maxp")!.slice();
  new DataView(maxp.buffer).setUint16(4, n);

  const tables = new Map<string, Uint8Array>([
    ["head", head],
    ["hhea", hhea],
    ["maxp", maxp],
    ["hmtx", hmtx.done()],
    ["loca", loca.done()],
    ["glyf", glyf.done()],
    ["cmap", unicodeCmap(entries.map(([cp, g]) => [cp, renumber.get(g)!]))],
  ]);
  const post = options.keep === OUTLINE_TABLES ? null : sfnt.table("post");
  if (post && post.length >= 32) {
    const p = post.slice(0, 32);
    new DataView(p.buffer).setUint32(0, 0x00030000);
    tables.set("post", p);
  }
  for (const tag of options.keep ?? KEEP) {
    const t = sfnt.table(tag);
    if (t) tables.set(tag, t);
  }
  const gvar = sfnt.table("gvar");
  if (gvar) tables.set("gvar", subsetGvar(gvar, old));
  const hvar = sfnt.table("HVAR");
  if (hvar) tables.set("HVAR", subsetHvar(hvar, old));
  return { data: writeSfnt(data, tables), codepoints: entries.map(([cp]) => cp) };
}

/** 複合字形の部品：部品の字形の番号と、その番号の書いてある位置（字形のバイト列の中）。単純な字形なら空 */
function components(glyph: Uint8Array): { glyph: number; at: number }[] {
  if (glyph.length < 10) return [];
  const b = new Bytes(glyph, "glyf");
  if (b.i16(0) >= 0) return [];
  const out: { glyph: number; at: number }[] = [];
  let p = 10;
  for (;;) {
    const flags = b.u16(p);
    out.push({ glyph: b.u16(p + 2), at: p + 2 });
    p += 4 + (flags & ARG_WORDS ? 4 : 2) + (flags & HAVE_SCALE ? 2 : flags & XY_SCALE ? 4 : flags & TWO_BY_TWO ? 8 : 0);
    if (!(flags & MORE)) return out;
  }
}

/** Unicode の cmap を1つ：BMP の中だけなら (3,1)、外があれば (3,10) の形式 12 */
function unicodeCmap(entries: readonly (readonly [number, number])[]): Uint8Array {
  const wide = entries.some(([cp]) => cp > 0xfffe);
  const sub = encodeCmap(entries, 0);
  const w = new Writer();
  w.u16(0);
  w.u16(1);
  w.u16(3);
  w.u16(wide ? 10 : 1);
  w.u32(12);
  w.data(sub);
  return w.done();
}

/** gvar：共有の組はそのまま、字形ごとのずれのデータを、入れる字形の順に写す（位置は長い形式） */
function subsetGvar(gvar: Uint8Array, old: readonly number[]): Uint8Array {
  const b = new Bytes(gvar, "gvar");
  const axisCount = b.u16(4);
  const sharedCount = b.u16(6);
  const sharedAt = b.u32(8);
  const glyphCount = b.u16(12);
  const longOffsets = (b.u16(14) & 1) !== 0;
  const arrayAt = b.u32(16);
  const offset = (i: number) => (longOffsets ? b.u32(20 + i * 4) : b.u16(20 + i * 2) * 2);
  const shared = gvar.subarray(sharedAt, sharedAt + sharedCount * axisCount * 2);
  const n = old.length;
  const sharedOffset = 20 + (n + 1) * 4;
  const dataOffset = sharedOffset + shared.length + (shared.length % 4 ? 4 - (shared.length % 4) : 0);
  const data = new Writer();
  const offsets: number[] = [];
  for (const g of old) {
    offsets.push(data.length);
    if (g < glyphCount) {
      const from = arrayAt + offset(g);
      const to = arrayAt + offset(g + 1);
      if (to > from) data.data(gvar.subarray(from, to));
    }
    if (data.length % 2) data.u8(0);
  }
  offsets.push(data.length);
  const w = new Writer();
  w.u16(1);
  w.u16(0);
  w.u16(axisCount);
  w.u16(sharedCount);
  w.u32(sharedOffset);
  w.u16(n);
  w.u16(1); // 長い形式の位置
  w.u32(dataOffset);
  for (const o of offsets) w.u32(o);
  w.data(shared);
  while (w.length < dataOffset) w.u8(0);
  w.data(data.done());
  return w.done();
}

/**
 * HVAR：ずれの表（ItemVariationStore）は元のまま残し、送り幅の対応表（DeltaSetIndexMap）を、入れる字形の順に
 * 作り直して後ろに足す（元の字形の番号が指していた [outer, inner] を、新しい番号に）。左右の余白の対応表は持たない
 */
function subsetHvar(hvar: Uint8Array, old: readonly number[]): Uint8Array {
  const b = new Bytes(hvar, "HVAR");
  const mapAt = b.u32(8);
  const entry = (gid: number): number => {
    if (mapAt === 0) return gid; // 対応表がなければ、outer 0・inner は字形の番号
    const format = b.u8(mapAt);
    const entryFormat = b.u8(mapAt + 1);
    const count = format === 0 ? b.u16(mapAt + 2) : b.u32(mapAt + 2);
    const at = mapAt + (format === 0 ? 4 : 6);
    const size = ((entryFormat & 0x30) >> 4) + 1;
    const innerBits = (entryFormat & 0x0f) + 1;
    if (count === 0) return gid;
    const k = Math.min(gid, count - 1);
    let e = 0;
    for (let i = 0; i < size; i++) e = e * 256 + b.u8(at + k * size + i);
    const [outer, inner] = [Math.floor(e / 2 ** innerBits), e % 2 ** innerBits];
    if (outer > 0xffff || inner > 0xffff) throw new FontFormatError("HVAR: an index too large to rewrite");
    return outer * 0x10000 + inner;
  };
  const base = hvar.length + (hvar.length % 4 ? 4 - (hvar.length % 4) : 0);
  const w = new Writer();
  w.data(hvar);
  while (w.length < base) w.u8(0);
  w.u8(1); // 形式 1（数は 32 ビット）
  w.u8(0x3f); // 項目は 4 バイト・inner は 16 ビット
  w.u32(old.length);
  for (const g of old) w.u32(entry(g));
  const out = w.done();
  const view = new DataView(out.buffer);
  view.setUint32(8, base);
  view.setUint32(12, 0);
  view.setUint32(16, 0);
  return out;
}
