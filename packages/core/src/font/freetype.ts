// FreeType が TrueType のプログラムを開いて作る「顔」のうち、コードからグリフを選ぶのにかかわる所の写し。
// PDFium（Chrome の描画）は埋め込まれた TrueType を FreeType で開き、顔の cmap の一覧・グリフ名・選ばれている表で
// グリフを引く（src/font/viewers.ts の pdfiumGlyphs）。FreeType は表を独自の規則で受け入れたり捨てたりし、Unicode の
// 表がなければグリフ名から作る。こちらの読み取り（sfnt.ts）は壊れた表も読める分だけ読むので、それとは別に写す。
// freetype/freetype の master（2026-12-07）を読んで写した：
// - 開けるか：sfnt/ttload.c（check_table_dir・tt_face_load_font_dir）、sfnt/sfobjs.c（sfnt_load_face）、
//   truetype/ttobjs.c（tt_face_init）
// - cmap：sfnt/ttcmap.c（tt_face_build_cmaps と、形式ごとの FT_VALIDATE_DEFAULT の検査）、sfnt/sfobjs.c（sfnt_find_encoding）
// - グリフ名：sfnt/ttload.c（tt_face_load_post）、sfnt/ttpost.c（tt_face_get_ps_name）
// - 名前から作る (3,1) の表：sfnt/sfobjs.c、psnames/psmodule.c（ps_unicodes_init・ps_unicodes_char_index・ps_unicode_value）
// - 開いたときに選ぶ表：base/ftobjs.c（find_unicode_charmap）
// 確かめは test/viewers-pdfium.external.gate.test.ts（PDFium の実際の描画と突き合わせる）。

import { MAC_GLYPH_NAMES } from "./data/truetype";
import { aglUnicode } from "./glyphs";
import { readCmapSubtable, type Sfnt } from "./sfnt";

const MAC_NAMES = MAC_GLYPH_NAMES.trim().split(/\s+/);

/** FreeType の表の encoding（sfnt_find_encoding。ここで要るものだけ） */
export type FreeTypeEncoding = "unicode" | "appleRoman" | "msSymbol" | "other";

export interface FreeTypeCharmap {
  readonly platform: number;
  readonly encoding: number;
  /** cmap の形式。グリフ名から作った表は -1 */
  readonly format: number;
  readonly kind: FreeTypeEncoding;
  /** FT_Get_Char_Index（なければ 0） */
  glyph(code: number): number;
}

export interface FreeTypeFace {
  /** face->charmaps：cmap の目次の順に受け入れた表。Unicode・MS Symbol の表がなく、グリフ名があれば、名前から作った (3,1) を最後に */
  readonly charmaps: readonly FreeTypeCharmap[];
  /** FT_HAS_GLYPH_NAMES */
  readonly hasGlyphNames: boolean;
  /** 開いたときに選ばれる表（find_unicode_charmap。FT_Select_Charmap(FT_ENCODING_UNICODE) も同じ）。なければ -1 */
  readonly unicode: number;
  /** FT_Get_Name_Index：その名前の最初のグリフ（なければ 0） */
  nameIndex(name: string): number;
}

interface Table {
  readonly offset: number;
  readonly length: number;
}

/** tt_face_load_font_dir：ファイルの外を指す項目は捨て（hmtx・vmtx は切り詰める）、同じ名前は最初のもの */
function directory(sfnt: Sfnt): Map<string, Table> {
  const { data, base } = sfnt;
  const u16 = (at: number) => (data[at]! << 8) | data[at + 1]!;
  const u32 = (at: number) => ((data[at]! << 24) >>> 0) + (data[at + 1]! << 16) + (data[at + 2]! << 8) + data[at + 3]!;
  const tables = new Map<string, Table>();
  if (base + 12 > data.length) return tables;
  const count = u16(base + 4);
  for (let i = 0; i < count; i++) {
    const at = base + 12 + i * 16;
    if (at + 16 > data.length) break;
    const tag = String.fromCharCode(data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!);
    const offset = u32(at + 8);
    let length = u32(at + 12);
    if (offset > data.length) continue;
    if (length > data.length - offset) {
      if (tag !== "hmtx" && tag !== "vmtx" && tag !== "HMTX" && tag !== "VMTX") continue;
      length = (data.length - offset) & ~3;
    }
    if (!tables.has(tag)) tables.set(tag, { offset, length });
  }
  return tables;
}

/** check_table_dir：head が 0x36 バイトより短ければ開けない（同じ名前の項目もすべて見る） */
function headTooShort(sfnt: Sfnt): boolean {
  const { data, base } = sfnt;
  const count = (data[base + 4]! << 8) | data[base + 5]!;
  for (let i = 0; i < count; i++) {
    const at = base + 12 + i * 16;
    if (at + 16 > data.length) break;
    const tag = String.fromCharCode(data[at]!, data[at + 1]!, data[at + 2]!, data[at + 3]!);
    if (tag !== "head" && tag !== "bhed") continue;
    const offset = ((data[at + 8]! << 24) >>> 0) + (data[at + 9]! << 16) + (data[at + 10]! << 8) + data[at + 11]!;
    const length = ((data[at + 12]! << 24) >>> 0) + (data[at + 13]! << 16) + (data[at + 14]! << 8) + data[at + 15]!;
    if (offset > data.length || length > data.length - offset) continue;
    if (length < 0x36) return true;
  }
  return false;
}

/** FreeType が開くフォントの顔。開けない（PDFium は代わりの書体で描く）なら null */
export function freetypeFace(sfnt: Sfnt, cffNames?: readonly string[]): FreeTypeFace | null {
  const dir = directory(sfnt);
  // tt_face_lookup_table：長さ 0 の表はないのと同じ
  const bytes = (tag: string): Uint8Array | null => {
    const t = dir.get(tag);
    return t && t.length > 0 ? sfnt.data.subarray(t.offset, t.offset + t.length) : null;
  };
  if (dir.size === 0 || headTooShort(sfnt)) return null;
  const head = bytes("head");
  if (!head || head.length < 54) return null;
  const unitsPerEm = (head[18]! << 8) | head[19]!;
  if (unitsPerEm < 16 || unitsPerEm > 16384) return null;
  // hhea・hmtx（'true' の Mac のフォントは hhea がなくてよい）。glyf があって loca がなければ開けない
  const hhea = bytes("hhea");
  if (!hhea) {
    if (sfnt.version !== "true") return null;
  } else if (hhea.length < 36 || !bytes("hmtx")) return null;
  if (bytes("glyf") && !bytes("loca")) return null;

  const maxp = bytes("maxp");
  const numGlyphs = maxp && maxp.length >= 6 ? (maxp[4]! << 8) | maxp[5]! : 0;
  const names = cffNames ?? glyphNames(bytes("post"), numGlyphs);
  const charmaps = buildCharmaps(bytes("cmap"));
  if (names && !charmaps.some((c) => c.kind === "unicode" || c.kind === "msSymbol")) {
    const synthesized = unicodeFromNames(names);
    if (synthesized) charmaps.push(synthesized);
  }
  return {
    charmaps,
    hasGlyphNames: names !== null,
    unicode: findUnicodeCharmap(charmaps),
    nameIndex: (name) => {
      if (!names) return 0;
      const g = names.indexOf(name);
      return g > 0 ? g : 0;
    },
  };
}

// ---- cmap -----------------------------------------------------------------------

/** sfnt_find_encoding */
function encodingKind(platform: number, encoding: number): FreeTypeEncoding {
  if (platform === 0 || platform === 2) return "unicode";
  if (platform === 1 && encoding === 0) return "appleRoman";
  if (platform === 3) return encoding === 0 ? "msSymbol" : encoding === 1 || encoding === 10 ? "unicode" : "other";
  return "other";
}

/** tt_face_build_cmaps：目次の項目の順に、位置が 0 でなく表の中を指し、形式の検査に通るものだけ */
function buildCharmaps(cmap: Uint8Array | null): FreeTypeCharmap[] {
  const out: FreeTypeCharmap[] = [];
  if (!cmap || cmap.length < 4) return out;
  const u16 = (at: number) => (at + 2 <= cmap.length ? (cmap[at]! << 8) | cmap[at + 1]! : 0);
  const u32 = (at: number) => (at + 4 <= cmap.length ? ((cmap[at]! << 24) >>> 0) + (cmap[at + 1]! << 16) + (cmap[at + 2]! << 8) + cmap[at + 3]! : 0);
  let count = u16(2);
  for (let p = 4; count > 0 && p + 8 <= cmap.length; count--, p += 8) {
    const platform = u16(p);
    const encoding = u16(p + 2);
    const offset = u32(p + 4);
    if (!offset || offset > cmap.length - 2) continue;
    const format = u16(offset);
    if (!validSubtable(cmap, offset, format, u16, u32)) continue;
    const kind = encodingKind(platform, encoding);
    if (format === 14 || format === 8) {
      // 形式 14 は字形を引く表ではない（選べない）。形式 8 はこちらで読まない（引くと 0）
      out.push({ platform, encoding, format, kind, glyph: () => 0 });
      continue;
    }
    const sub = readCmapSubtable(cmap, offset, platform, encoding);
    out.push({ platform, encoding, format, kind, glyph: sub ? (c) => sub.glyph(c) : () => 0 });
  }
  return out;
}

/** 形式ごとの検査（FT_VALIDATE_DEFAULT で落ちるもの）。知らない形式は受け入れない */
function validSubtable(cmap: Uint8Array, o: number, format: number, u16: (at: number) => number, u32: (at: number) => number): boolean {
  const limit = cmap.length;
  const room = limit - o;
  switch (format) {
    case 0: {
      if (room < 4) return false;
      const length = u16(o + 2);
      return length <= room && length >= 262;
    }
    case 2: {
      if (room < 4) return false;
      const length = u16(o + 2);
      if (length > room || length < 6 + 512) return false;
      let maxSubs = 0;
      for (let n = 0; n < 256; n++) maxSubs = Math.max(maxSubs, u16(o + 6 + n * 2) >> 3);
      const subs = o + 518;
      const glyphIds = subs + (maxSubs + 1) * 8;
      if (glyphIds > limit) return false;
      for (let n = 0; n <= maxSubs; n++) {
        const at = subs + n * 8;
        const codeCount = u16(at + 2);
        const offset = u16(at + 6);
        if (codeCount === 0 || offset === 0) continue;
        const ids = at + 6 + offset;
        if (ids < glyphIds || ids + codeCount * 2 > o + length) return false;
      }
      return true;
    }
    case 4: {
      if (room < 4) return false;
      // 長さの欄は、表の外を指しても足りなくても、表の終わりまでとみなす
      const length = room;
      if (length < 16) return false;
      const segments = u16(o + 6) >> 1;
      if (length < 16 + segments * 8) return false;
      const ends = o + 14;
      const starts = o + 16 + segments * 2;
      const offsets = starts + segments * 4;
      const glyphIds = offsets + segments * 2;
      for (let n = 0; n < segments; n++) {
        const start = u16(starts + n * 2);
        const end = u16(ends + n * 2);
        const offset = u16(offsets + n * 2);
        if (start > end) return false;
        const last = n === segments - 1 && start === 0xffff && end === 0xffff;
        if (offset && offset !== 0xffff) {
          const ids = offsets + n * 2 + offset;
          if (!last && (ids < glyphIds || ids + (end - start + 1) * 2 > limit)) return false;
        } else if (offset === 0xffff && !last) return false;
      }
      return true;
    }
    case 6: {
      if (room < 10) return false;
      const length = u16(o + 2);
      return length <= room && length >= 10 + u16(o + 8) * 2;
    }
    case 8: {
      if (room < 16 + 8192) return false;
      const length = u32(o + 4);
      if (length > room || length < 8192 + 16) return false;
      const groups = u32(o + 12 + 8192);
      if (groups > Math.floor((limit - (o + 16 + 8192)) / 12)) return false;
      return sortedGroups(o + 16 + 8192, groups, u32);
    }
    case 10: {
      if (room < 20) return false;
      const length = u32(o + 4);
      return length <= room && length >= 20 && Math.floor((length - 20) / 2) >= u32(o + 16);
    }
    case 12:
    case 13: {
      if (room < 16) return false;
      const length = u32(o + 4);
      const groups = u32(o + 12);
      if (length > room || length < 16 || Math.floor((length - 16) / 12) < groups) return false;
      return sortedGroups(o + 16, groups, u32);
    }
    case 14: {
      if (room < 10) return false;
      const length = u32(o + 2);
      return length <= room && length >= 10 && Math.floor((length - 10) / 11) >= u32(o + 6);
    }
    default:
      return false;
  }
}

/** 形式 8・12・13 の範囲：始まりが終わりより後ろでなく、前の範囲の終わりより後ろから始まる */
function sortedGroups(at: number, count: number, u32: (at: number) => number): boolean {
  let last = 0;
  for (let n = 0; n < count; n++, at += 12) {
    const [start, end] = [u32(at), u32(at + 4)];
    if (start > end || (n > 0 && start <= last)) return false;
    last = end;
  }
  return true;
}

/** find_unicode_charmap：後ろから、UCS-4 の表を先に、なければ形式 14・15 でない Unicode の表 */
function findUnicodeCharmap(charmaps: readonly FreeTypeCharmap[]): number {
  for (let i = charmaps.length - 1; i >= 0; i--) {
    const c = charmaps[i]!;
    if (c.kind !== "unicode") continue;
    if ((c.platform === 3 && c.encoding === 10) || (c.platform === 0 && c.encoding === 4) || (c.platform === 0 && c.encoding === 6 && c.format === 13)) return i;
  }
  for (let i = charmaps.length - 1; i >= 0; i--) {
    const c = charmaps[i]!;
    if (c.kind === "unicode" && c.format !== 14 && c.format !== 15) return i;
  }
  return -1;
}

// ---- グリフ名 ----------------------------------------------------------------------

/**
 * tt_face_get_ps_name の名前（グリフ番号の順。名前のないところは ".notdef"）。FT_HAS_GLYPH_NAMES でなければ null：
 * post がない・32 バイトより短い・知らない版、または版 3
 */
function glyphNames(post: Uint8Array | null, numGlyphs: number): string[] | null {
  if (!post || post.length < 32) return null;
  const version = ((post[0]! << 24) >>> 0) + (post[1]! << 16) + (post[2]! << 8) + post[3]!;
  if (version !== 0x00010000 && version !== 0x00020000 && version !== 0x00025000) return null;
  const names = new Array<string>(numGlyphs).fill(".notdef");
  if (version === 0x00010000) {
    // 版 1 はグリフがちょうど 258 のときだけ
    if (numGlyphs === 258) for (let i = 0; i < 258; i++) names[i] = MAC_NAMES[i]!;
    return names;
  }
  // load_post_names：post のグリフの数が 0 か maxp より多ければ、名前は読まない
  const u16 = (at: number) => (post[at]! << 8) | post[at + 1]!;
  if (post.length < 34) return names;
  const count = u16(32);
  if (count === 0 || count > numGlyphs) return names;
  const rest = post.length - 34;
  if (version === 0x00025000) {
    if (count > rest || count > 258 + 128) return names;
    for (let n = 0; n < count; n++) {
      const d = post[34 + n]!;
      let index = n + (d >= 128 ? d - 256 : d);
      if (index < 0 || index > 257) index = 0;
      names[n] = MAC_NAMES[index]!;
    }
    return names;
  }
  if (count * 2 > rest) return names;
  const indices = Array.from({ length: count }, (_, n) => u16(34 + n * 2));
  const stored = Math.max(0, Math.max(...indices) - 257);
  const strings: string[] = [];
  for (let at = 34 + count * 2; at < post.length && strings.length < stored; ) {
    const len = post[at]!;
    strings.push(String.fromCharCode(...post.subarray(at + 1, Math.min(post.length, at + 1 + len))));
    at += 1 + len;
  }
  for (let n = 0; n < count; n++) {
    const index = indices[n]!;
    names[n] = index < 258 ? MAC_NAMES[index]! : (strings[index - 258] ?? "");
  }
  return names;
}

// ---- グリフ名から作る Unicode の表 -------------------------------------------------------------

const VARIANT = 0x80000000;
const baseOf = (u: number) => (u >= VARIANT ? u - VARIANT : u);

/** ps_unicode_value：uniXXXX（大文字の16進4桁ちょうど）・uXXXX〜uXXXXXX、ほかは最初の "." までをグリフ一覧で。"." の後ろがあれば変種 */
export function freetypeNameUnicode(name: string): number {
  const hex = (from: number, max: number): [number, number] => {
    let value = 0;
    let i = from;
    for (; i < from + max && i < name.length; i++) {
      const c = name.charCodeAt(i);
      const d = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : -1;
      if (d < 0) break;
      value = value * 16 + d;
    }
    return [value, i - from];
  };
  if (name.startsWith("uni")) {
    const [value, digits] = hex(3, 4);
    if (digits === 4) {
      if (name.length === 7) return value;
      if (name[7] === ".") return value + VARIANT;
    }
  }
  if (name.startsWith("u")) {
    const [value, digits] = hex(1, 6);
    if (digits >= 4) {
      if (name.length === 1 + digits) return value;
      if (name[1 + digits] === ".") return value + VARIANT;
    }
  }
  const dot = name.indexOf(".");
  const stem = dot < 0 ? name : name.slice(0, dot);
  if (stem === "") return 0;
  const u = aglUnicode(stem).codePointAt(0) ?? 0;
  return u && dot >= 0 ? u + VARIANT : u;
}

/** 名前がほかにもう1つの Unicode を表すグリフ（ft_extra_glyph_names。その Unicode の名前のグリフがなければ足す） */
const EXTRA: readonly (readonly [string, number])[] = [
  ["Delta", 0x0394], ["Omega", 0x03a9], ["fraction", 0x2215], ["hyphen", 0x00ad], ["macron", 0x02c9],
  ["mu", 0x03bc], ["periodcentered", 0x2219], ["space", 0x00a0], ["Tcommaaccent", 0x021a], ["tcommaaccent", 0x021b],
];

/** ps_unicodes_init と ps_unicodes_char_index。名前が1つも Unicode にならなければ null（表は作られない） */
function unicodeFromNames(names: readonly string[]): FreeTypeCharmap | null {
  const maps: [number, number][] = [];
  const states = new Array<number>(EXTRA.length).fill(0);
  const extraGlyphs = new Array<number>(EXTRA.length).fill(0);
  names.forEach((name, gid) => {
    if (!name) return;
    const e = EXTRA.findIndex(([n]) => n === name);
    if (e >= 0 && states[e] === 0) {
      states[e] = 1;
      extraGlyphs[e] = gid;
    }
    const u = freetypeNameUnicode(name);
    if (baseOf(u) === 0) return;
    const f = EXTRA.findIndex(([, x]) => x === u);
    if (f >= 0) states[f] = 2;
    maps.push([u, gid]);
  });
  EXTRA.forEach(([, u], e) => {
    if (states[e] === 1) maps.push([u, extraGlyphs[e]!]);
  });
  if (maps.length === 0) return null;
  // compare_uni_maps：Unicode の順、同じなら変種でないものを先に（同じものは元の順。ft_qsort は安定な並べ方とみなす）
  maps.sort((a, b) => baseOf(a[0]) - baseOf(b[0]) || a[0] - b[0]);
  const glyph = (unicode: number): number => {
    let [min, max] = [0, maps.length];
    let mid = min + ((max - min) >> 1);
    let result = -1;
    while (min < max) {
      const m = maps[mid]!;
      if (m[0] === unicode) {
        result = mid;
        break;
      }
      const base = baseOf(m[0]);
      if (base === unicode) result = mid;
      if (base < unicode) min = mid + 1;
      else max = mid;
      // 続いた区間の見込み（符号なしの引き算なので、負なら大きく外れて真ん中に戻る）
      mid = unicode >= base ? mid + (unicode - base) : Number.POSITIVE_INFINITY;
      if (mid >= max || mid < min) mid = min + ((max - min) >> 1);
    }
    return result >= 0 ? maps[result]![1] : 0;
  };
  return { platform: 3, encoding: 1, format: -1, kind: "unicode", glyph };
}
