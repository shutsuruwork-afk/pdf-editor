// 表示するソフトが、単純な TrueType のフォント（§9.6.5.4）のコードにどのグリフを描くか。ソフトごとに規則が違う
// （仕様の規則のあいまいなところを、それぞれの読み方で埋めている）ので、主なソフトの規則をそのまま写す：
// - poppler（Gfx8BitFont::getCodeToGIDMap と、/Encoding の読み方。24.02）
// - pdf.js（Font の TrueType の対応づけと readCmapTable。2026-12）
// 字形を書き足したら、どちらの規則でも、前からのコードが同じグリフに着き、足したコードが足したグリフに着くことを
// 確かめる（src/edit/supplement.ts）。読み取り（font.ts）はどれか1つのソフトに合わせたものではないので、これを使う。
// 例：/Encoding のある記号の書体に (3,1) の cmap を足すと、poppler は前からの字もすべて (3,1) で引くようになる。

import { encodingTable } from "./encodings";
import type { Cff } from "./cff";
import type { CMap } from "./cmap";
import { cffEncodingNames } from "./program";
import { aglUnicode, glyphUnicode } from "./glyphs";
import { freetypeFace, freetypeNameUnicode, type FreeTypeFace } from "./freetype";
import type { Sfnt } from "./sfnt";

// ---- 合成フォント（§9.7.5・§9.7.6） ---------------------------------------------------
// PDF の codespace はバイトごとの上下限。pdf.js（CMap.readCharCode）はコード全体で上下限を比べる。
// 短い方から試すので、新しい字の先頭が短いコードで切れてしまうときは書けない。poppler は
// コードから CID を引く木をたどる。長いコードの先頭を短いコードに使うのも避ける。

export function viewerCode(cmap: CMap, bytes: Uint8Array): boolean {
  // poppler の CharCodeToUnicode::addMapping は 0xffffff より大きいコードを読まない。
  // 4 バイトでも先頭が 0 ならよい。そうでなければ、ToUnicode が読める別のコードを探す。
  if (bytes.length === 4 && bytes[0] !== 0) return false;
  const c = cmap.readCode(bytes, 0);
  if (c.invalid || c.length !== bytes.length) return false;
  const number = (s: Uint8Array) => s.reduce((v, b) => v * 256 + b, 0);
  for (const r of cmap.codespace) {
    if (r.length === bytes.length) continue;
    const n = Math.min(r.length, bytes.length);
    const prefix = number(bytes.subarray(0, n));
    if (prefix >= number(r.low.subarray(0, n)) && prefix <= number(r.high.subarray(0, n))) return false;
  }
  return true;
}

export interface SimpleTrueType {
  readonly sfnt: Sfnt;
  /** フォント記述子の /Flags */
  readonly flags: number;
  /** /Encoding の名前、または /Encoding の辞書の /BaseEncoding の名前（なければ null） */
  readonly baseEncoding: string | null;
  /** /Encoding の辞書の /Differences（コード → グリフ名）。配列がなければ null */
  readonly differences: ReadonlyMap<number, string> | null;
  /** /ToUnicode（なければ null） */
  readonly toUnicode: ((code: number) => string | undefined) | null;
  /** フォントの辞書に /ToUnicode の項目があるか（読めなくても） */
  readonly toUnicodeKey?: boolean;
  /** /Encoding が辞書か */
  readonly encodingDict?: boolean;
  /** /FirstChar（なければ null） */
  readonly firstChar?: number | null;
}

const KNOWN = new Set(["MacRomanEncoding", "MacExpertEncoding", "WinAnsiEncoding"]);
const singleCodePoint = (s: string): number | undefined => {
  const p = s.codePointAt(0);
  return p !== undefined && s.length === (p > 0xffff ? 2 : 1) ? p : undefined;
};
/**
 * どちらのソフトの MacRomanEncoding も、仕様の表（Annex D）にない Mac OS Roman の 15 字を持つ（≠ ∞ ≤ ≥ ∂ ∑ ∏ π ∫ Ω √ ≈ ∆ ◊ と
 * apple）。poppler の FontEncodingTables.cc・pdf.js の encodings.js
 */
let viewerMacRoman: string[] | null = null;
const macRomanTable = (): readonly string[] => {
  if (!viewerMacRoman) {
    viewerMacRoman = [...encodingTable("MacRoman")];
    const extra: [number, string][] = [[173, "notequal"], [176, "infinity"], [178, "lessequal"], [179, "greaterequal"], [182, "partialdiff"], [183, "summation"], [184, "product"], [185, "pi"], [186, "integral"], [189, "Omega"], [195, "radical"], [197, "approxequal"], [198, "Delta"], [215, "lozenge"], [240, "apple"]];
    for (const [code, name] of extra) viewerMacRoman[code] = name;
  }
  return viewerMacRoman;
};
let macRoman: Map<string, number> | null = null;
/** 表示するソフトの MacRomanEncoding での、グリフ名のコード（なければ 0） */
export const macRomanCode = (name: string): number => {
  macRoman ??= new Map(macRomanTable().map((n, c) => [n, c] as const).filter(([n]) => n !== ""));
  return macRoman.get(name) ?? 0;
};
const postGlyph = (sfnt: Sfnt, name: string): number => Math.max(0, sfnt.glyphNames?.indexOf(name) ?? -1);
/** pdf.js の名前の Unicode（getUnicodeForGlyph：表か、"uniXXXX"・"uXXXX"〜"uXXXXXX"。"." や "_" では区切らない） */
const pdfjsUnicode = (name: string): number | undefined => {
  const a = aglUnicode(name);
  if (a) return singleCodePoint(a);
  return /^uni[0-9A-F]{4}$|^u[0-9A-F]{4,6}$/.test(name) ? singleCodePoint(glyphUnicode(name)) : undefined;
};

/**
 * 単純な OpenType（CFF、§9.6.2・§9.9）。poppler は実体が OTTO なら SplashFTFontFile::loadType1Font で、
 * pdf.js は checkAndRepair → convert → type1FontGlyphMapping で、PDFium の Type 1 は LoadGlyphMap で、いずれも
 * /Differences の名前を CFF の文字集合で引く。基本の表は同じとは限らない。とくに記号の書体で /Encoding の
 * 指定がないと、pdf.js は組み込み、poppler は Standard。PDFium は辞書が /TrueType ならそちらの規則で引く。
 * 書くための照合なので、名前が見つからないときの別名などへの振り替えは当てにしない。
 */
export function namedOpenTypeGlyphs(f: SimpleTrueType, cff: Cff, trueType: boolean): number[][] {
  const names = cff.glyphNames ?? [];
  const index = new Map<string, number>();
  names.forEach((name, gid) => { if (!index.has(name)) index.set(name, gid); });
  const standard = encodingTable("Standard");
  const explicit = f.baseEncoding && KNOWN.has(f.baseEncoding) ? popplerEncoding(f).enc : null;
  const symbolic = (f.flags & 4) !== 0;
  const builtin = symbolic ? cffEncodingNames(cff) : null;
  const map = (base: readonly string[]) => Array.from({ length: 256 }, (_, code) => index.get(f.differences?.get(code) ?? base[code] ?? "") ?? 0);
  const poppler = map(explicit ?? standard);
  const pdfjs = map(explicit ?? builtin ?? standard);
  const pdfium = trueType ? pdfiumGlyphs(f, names) : map(explicit ?? (f.encodingDict ? standard : builtin) ?? standard);
  return [poppler, pdfjs, pdfium ?? new Array<number>(256).fill(0)];
}

/** 表示するソフトが引く cmap の表（sfnt.cmaps の番号。なければ -1）と、引く値 */
export interface CmapChoice {
  readonly table: number;
  /** "unicode"：名前の Unicode、"macRoman"：名前の MacRoman のコード、"code"：コードそのまま（(3,0) は 0xF000 + コードも） */
  readonly key: "unicode" | "macRoman" | "code";
}

/** poppler の /Encoding の読み方：「エンコーディングあり」と、256 個の名前 */
function popplerEncoding(f: SimpleTrueType): { hasEncoding: boolean; usesMacRoman: boolean; enc: string[] } {
  // GfxFont.cc の Gfx8BitFont：知っている名前と、/Differences の配列があれば「エンコーディングあり」。
  // 埋め込まれた TrueType の基本の表は WinAnsiEncoding
  let hasEncoding = f.baseEncoding !== null && KNOWN.has(f.baseEncoding);
  const usesMacRoman = f.baseEncoding === "MacRomanEncoding";
  const base = hasEncoding ? (f.baseEncoding === "MacRomanEncoding" ? macRomanTable() : encodingTable(f.baseEncoding === "MacExpertEncoding" ? "MacExpert" : "WinAnsi")) : encodingTable("WinAnsi");
  const enc = [...base];
  if (f.differences) {
    hasEncoding = true;
    for (const [code, name] of f.differences) if (code >= 0 && code < 256) enc[code] = name;
  }
  return { hasEncoding, usesMacRoman, enc };
}

/** poppler が引く表（Gfx8BitFont::getCodeToGIDMap） */
export function popplerCmap(f: SimpleTrueType): CmapChoice {
  const symbolic = (f.flags & 4) !== 0;
  const { hasEncoding, usesMacRoman } = popplerEncoding(f);
  let unicode = -1;
  let mac = -1;
  let symbol = -1;
  f.sfnt.cmaps.forEach((c, i) => {
    if ((c.platform === 3 && c.encoding === 1) || c.platform === 0) unicode = i;
    else if (c.platform === 1 && c.encoding === 0) mac = i;
    else if (c.platform === 3 && c.encoding === 0) symbol = i;
  });
  const table = f.sfnt.cmaps.length > 0 ? 0 : -1;
  if (hasEncoding) {
    if (unicode >= 0) return { table: unicode, key: "unicode" };
    if (usesMacRoman && mac >= 0) return { table: mac, key: "macRoman" };
    if (symbolic && symbol >= 0) return { table: symbol, key: "code" };
    if (symbolic && mac >= 0) return { table: mac, key: "code" };
    if (mac >= 0) return { table: mac, key: "macRoman" };
    return { table, key: "code" };
  }
  if (symbol >= 0) return { table: symbol, key: "code" };
  if (mac >= 0) return { table: mac, key: "code" };
  return { table, key: "code" };
}

/** poppler の、コード 0〜255 のグリフ番号（0 は .notdef か、描かない） */
export function popplerGlyphs(f: SimpleTrueType): number[] {
  const { enc } = popplerEncoding(f);
  // コードの Unicode（ctu）：名前から、読めない名前があればコードそのまま、ToUnicode が上書き
  const missing = enc.some((n) => n && n !== ".notdef" && !aglUnicode(n));
  const ctu = (code: number): number | undefined => {
    const t = f.toUnicode?.(code);
    if (t) return t.codePointAt(0);
    const n = enc[code];
    const byName = n ? aglUnicode(n) || glyphUnicode(n) : "";
    if (byName) return byName.codePointAt(0);
    return missing && n !== ".notdef" ? code : undefined;
  };
  const choice = popplerCmap(f);
  const glyph = (code: number) => f.sfnt.cmaps[choice.table]?.glyph(code) ?? 0;
  const map = new Array<number>(256).fill(0);
  for (let i = 0; i < 256; i++) {
    const name = enc[i];
    if (choice.key === "macRoman") {
      if (!name) map[i] = -1;
      else {
        const code = macRomanCode(name);
        if (code) map[i] = glyph(code);
      }
    } else if (choice.key === "unicode") {
      const u = name ? aglUnicode(name) : "";
      const point = u ? u.codePointAt(0) : ctu(i);
      map[i] = point === undefined ? -1 : glyph(point);
    } else map[i] = glyph(i) || glyph(0xf000 + i);
  }
  // post の名前で、まだ着かないコードを
  for (let i = 0; i < 256; i++) if (map[i]! <= 0 && enc[i]) map[i] = postGlyph(f.sfnt, enc[i]!);
  return map.map((g) => Math.max(0, g));
}

/** pdf.js の「エンコーディングあり」（evaluator.js：/BaseEncoding は MacRoman・MacExpert・WinAnsi だけを数える） */
const pdfjsEncoded = (f: SimpleTrueType) => (f.baseEncoding !== null && KNOWN.has(f.baseEncoding)) || (f.differences?.size ?? 0) > 0;

/** pdf.js の readCmapTable が選ぶ表（sfnt.cmaps の番号。なければ -1）：表の並び順に見て、決まりで選ぶ（同じ種類の表は最初のもの） */
function pdfjsTable(f: SimpleTrueType): number {
  const symbolic = (f.flags & 4) !== 0;
  const hasEncoding = pdfjsEncoded(f);
  const cmaps = f.sfnt.cmaps;
  let chosen = -1;
  for (let i = 0; i < cmaps.length; i++) {
    const c = cmaps[i]!;
    const prev = chosen >= 0 ? cmaps[chosen]! : null;
    if (prev && prev.platform === c.platform && prev.encoding === c.encoding) continue;
    let use = false;
    let stop = false;
    if (c.platform === 0 && (c.encoding === 0 || c.encoding === 1 || c.encoding === 3)) use = true;
    else if (c.platform === 1 && c.encoding === 0) use = true;
    else if (c.platform === 3 && c.encoding === 1 && (hasEncoding || !prev)) [use, stop] = [true, !symbolic];
    else if (symbolic && c.platform === 3 && c.encoding === 0) {
      use = true;
      const next = cmaps[i + 1];
      stop = !next || next.platform >= c.platform;
    }
    if (use) chosen = i;
    if (stop) break;
  }
  return chosen;
}

/** pdf.js が引く表と、引く値 */
export function pdfjsCmap(f: SimpleTrueType): CmapChoice {
  const table = pdfjsTable(f);
  const c = f.sfnt.cmaps[table];
  if (c && pdfjsEncoded(f) && (f.flags & 4) === 0 && ((c.platform === 3 && c.encoding === 1) || (c.platform === 1 && c.encoding === 0))) return { table, key: c.platform === 3 ? "unicode" : "macRoman" };
  return { table, key: "code" };
}

/** pdf.js の、コード 0〜255 のグリフ番号（0 は .notdef か、描かない） */
export function pdfjsGlyphs(f: SimpleTrueType): number[] {
  const symbolic = (f.flags & 4) !== 0;
  const baseName = f.baseEncoding !== null && KNOWN.has(f.baseEncoding) ? f.baseEncoding : null;
  const differences = f.differences ?? new Map<number, string>();
  const hasEncoding = pdfjsEncoded(f);

  const cmaps = f.sfnt.cmaps;
  const index = pdfjsTable(f);
  const chosen = index >= 0 ? cmaps[index]! : null;
  // 形式 0・2・4・6・12 だけを読む
  const readable = chosen && [0, 2, 4, 6, 12].includes(chosen.format) ? chosen : null;
  const mappings = readable ? [...readable.entries()] : [];

  const map = new Map<number, number>();
  const baseEncoding = hasEncoding && (baseName === "MacRomanEncoding" || baseName === "WinAnsiEncoding") ? (baseName === "MacRomanEncoding" ? macRomanTable() : encodingTable("WinAnsi")) : [];
  const standard = encodingTable("Standard");
  const post = f.sfnt.glyphNames;
  let forcePost = false;
  const p = chosen?.platform;
  const e = chosen?.encoding;
  if (hasEncoding && !symbolic && ((p === 3 && e === 1) || (p === 1 && e === 0))) {
    const mac = macRomanTable();
    for (let code = 0; code < 256; code++) {
      const name = differences.get(code) ?? (baseEncoding.length && baseEncoding[code] !== "" ? baseEncoding[code]! : standard[code]!);
      if (!name) continue;
      let key: number | undefined = p === 3 ? pdfjsUnicode(name) : mac.indexOf(name);
      if (key === undefined && !post && f.toUnicode) {
        const t = f.toUnicode(code);
        if (t) key = t.codePointAt(0);
      }
      if (key === undefined) continue;
      const g = readable?.glyph(key) ?? 0;
      if (g) map.set(code, g);
    }
  } else if (p === 0) {
    for (const [code, g] of mappings) map.set(code, g);
    forcePost = true;
  } else if (p === 3 && e === 0) {
    for (const [code, g] of mappings) map.set(code >= 0xf000 && code <= 0xf0ff ? code & 0xff : code, g);
  } else {
    for (const [code, g] of mappings) map.set(code, g);
  }
  // post の名前で、まだ着かないコードを
  if (post && (baseEncoding.length || differences.size)) {
    for (let i = 0; i < 256; i++) {
      if (!forcePost && map.has(i)) continue;
      const name = differences.get(i) || baseEncoding[i];
      if (!name) continue;
      const g = post.indexOf(name);
      if (g > 0) map.set(i, g);
    }
  }
  return Array.from({ length: 256 }, (_, i) => map.get(i) ?? 0);
}

// ---- PDFium（Chrome） ---------------------------------------------------------------------
// core/fpdfapi/font の CPDF_TrueTypeFont（LoadGlyphMap・DetermineEncoding・DetermineCharmapType・SetGlyphIndicesFromFirstChar）、
// CPDF_Font（UseTTCharmap・UseTTCharmapUnicode）、CPDF_SimpleFont（LoadCommon・LoadPDFEncoding・LoadDifferences）。
// chromium/pdfium の main を 2026-12-07 に読んだもの。埋め込まれたフォントだけ。PDFium はフォントを FreeType で開いて
// その顔で引くので、FreeType の顔（freetype.ts）の上で写す。確かめは test/viewers-pdfium.external.gate.test.ts。
// 写していないもの：BaseFont が Symbol の TrueType（/Encoding がなければ MS Symbol の表）、PDFDocEncoding の名前。

/** PDFium の MacRoman の Unicode の表（kMacRomanEncoding）の 128〜255。Mac OS Roman と違うところ（0 や ¡ の代わりの £）もそのまま */
const PDFIUM_MAC_ROMAN_HIGH = (
  "c4 c5 c7 c9 d1 d6 dc e1 e0 e2 e4 e3 e5 e7 e9 e8 ea eb ed ec ee ef f1 f3 f2 f4 f6 f5 fa f9 fb fc 2020 b0 a2 a3 a7 2022 b6 df ae a9 2122 " +
  "b4 a8 0 c6 d8 0 b1 0 0 a5 b5 0 0 0 0 0 aa ba 0 e6 f8 bf a3 ac 0 192 0 0 ab bb 2026 20 c0 c3 d5 152 153 2013 2014 201c 201d 2018 2019 " +
  "f7 0 ff 178 2044 a4 2039 203a fb01 fb02 2021 b7 201a 201e 2030 c2 ca c1 cb c8 cd ce cf cc d3 d4 0 d2 da db d9 131 2c6 2dc af 2d8 2d9 " +
  "2da b8 2dd 2db 2c7"
)
  .split(" ")
  .map((h) => parseInt(h, 16));
/** CharCodeFromUnicodeForEncoding(kAppleRoman)：表で最初にその Unicode があるコード（なければ 0） */
const pdfiumMacCode = (unicode: number): number => {
  if (unicode >= 32 && unicode < 127) return unicode;
  const i = PDFIUM_MAC_ROMAN_HIGH.indexOf(unicode);
  return unicode !== 0 && i >= 0 ? 128 + i : 0;
};

/** UnicodeFromAdobeName：FreeType と同じ読み方で、変種の印を落とす */
const pdfiumUnicode = (name: string): number => freetypeNameUnicode(name) % 0x80000000;

/** PDFium の基本の表（FontEncoding）：Builtin は null。face は FreeType の顔（DetermineEncoding が cmap の一覧を見る） */
function pdfiumBase(f: SimpleTrueType, face: FreeTypeFace): string | null {
  // LoadCommon：記号でない書体は Standard、ほかは Builtin から
  const symbolic = (f.flags & 4) !== 0;
  let base: string | null = symbolic ? null : "Standard";
  // LoadPDFEncoding：/Encoding の名前・辞書の /BaseEncoding が知っている表ならそれ（TrueType の MacExpert は WinAnsi）。
  // 辞書で Builtin のままなら Standard
  const named = f.baseEncoding === "WinAnsiEncoding" || f.baseEncoding === "MacExpertEncoding" ? "WinAnsi" : f.baseEncoding === "MacRomanEncoding" ? "MacRoman" : null;
  if (named) base = named;
  if (f.encodingDict && base === null) base = "Standard";
  // DetermineEncoding：記号の書体の WinAnsi・MacRoman は、その表を引ける cmap がなければ、ほかの表か Builtin に
  if (symbolic && (base === "WinAnsi" || base === "MacRoman") && face.charmaps.length > 0) {
    const win = face.charmaps.some((c) => c.platform === 0 || c.platform === 3);
    const mac = face.charmaps.some((c) => c.platform === 1);
    if (base === "WinAnsi" && !win) base = mac ? "MacRoman" : null;
    else if (base === "MacRoman" && !mac) base = win ? "WinAnsi" : null;
  }
  return base;
}

/** GetAdobeCharName：/Differences の名前、なければ基本の表の名前 */
function pdfiumName(f: SimpleTrueType, base: string | null, code: number): string | null {
  const d = f.differences?.get(code);
  if (d) return d;
  if (base === null) return null;
  const table = base === "MacRoman" ? macRomanTable() : encodingTable(base as "WinAnsi" | "Standard");
  return table[code] || null;
}

/** PDFium の、コード 0〜255 のグリフ番号（0 は .notdef か、描かない）。FreeType がフォントを開けなければ null（代わりの書体で描く） */
export function pdfiumGlyphs(f: SimpleTrueType, cffNames?: readonly string[]): number[] | null {
  const face = freetypeFace(f.sfnt, cffNames);
  if (!face) return null;
  const base = pdfiumBase(f, face);
  const charmaps = face.charmaps;
  const map = new Array<number>(256).fill(0);
  // 選ばれている表（開いたときは find_unicode_charmap の表）。FT_Set_Charmap は形式 14 を選べない
  let selected = face.unicode;
  const charIndex = (code: number) => (selected >= 0 ? charmaps[selected]!.glyph(code) : 0);
  const useTT = (platform: number, encoding: number): boolean => {
    const i = charmaps.findIndex((c) => c.platform === platform && c.encoding === encoding);
    if (i < 0) return false;
    if (charmaps[i]!.format !== 14) selected = i;
    return true;
  };
  // GetGlyphIndexForMSSymbol：頭に 0x00・0xF0・0xF1・0xF2 を付けて順に
  const msSymbol = (code: number) => {
    for (const prefix of [0, 0xf000, 0xf100, 0xf200]) {
      const g = charIndex(prefix + code);
      if (g) return g;
    }
    return 0;
  };

  // 分かれ道 A：WinAnsi・MacRoman で /Differences の配列がない、または記号でない書体
  if (((base === "WinAnsi" || base === "MacRoman") && f.differences === null) || (f.flags & 32) !== 0) {
    if (face.hasGlyphNames && charmaps.length === 0) {
      // SetGlyphIndicesFromFirstChar：/FirstChar から順に 3, 4, 5, …
      const first = Math.trunc(f.firstChar ?? 0);
      if (first >= 0 && first <= 255) for (let code = first; code < 256; code++) map[code] = 3 + code - first;
      return map;
    }
    // DetermineCharmapType（UseTTCharmapUnicode：(3,1) があればそれ。なければ、(3,0) がないときだけ最初の Unicode の表）
    let type: "unicode" | "macRoman" | "symbol" | "other" = "other";
    const ms = charmaps.findIndex((c) => c.platform === 3 && c.encoding === 1);
    const anyUnicode = charmaps.findIndex((c) => !(c.platform === 3 && c.encoding === 0) && c.kind === "unicode");
    const hasSymbol = charmaps.some((c) => c.platform === 3 && c.encoding === 0);
    if (ms >= 0 || (anyUnicode >= 0 && !hasSymbol)) {
      const i = ms >= 0 ? ms : anyUnicode;
      if (charmaps[i]!.format !== 14) selected = i;
      type = "unicode";
    } else if ((f.flags & 32) !== 0) {
      type = useTT(1, 0) ? "macRoman" : useTT(3, 0) ? "symbol" : "other";
    } else {
      type = useTT(3, 0) ? "symbol" : useTT(1, 0) ? "macRoman" : "other";
    }
    for (let code = 0; code < 256; code++) {
      const name = pdfiumName(f, base, code);
      if (!name) {
        map[code] = charIndex(code);
        continue;
      }
      let unicode = pdfiumUnicode(name);
      let g = 0;
      if (type === "symbol") g = msSymbol(code);
      else if (unicode) {
        if (type === "unicode") g = charIndex(unicode);
        else if (type === "macRoman") {
          const mac = pdfiumMacCode(unicode);
          g = mac ? charIndex(mac) : face.nameIndex(name);
        }
      }
      if (g !== 0 && g !== 0xffff) {
        map[code] = g;
        continue;
      }
      if (name === ".notdef") {
        map[code] = charIndex(32);
        continue;
      }
      g = face.nameIndex(name);
      if (g === 0 && f.toUnicodeKey) {
        // UnicodeFromCharCode：/ToUnicode、なければ名前の Unicode
        const t = f.toUnicode?.(code);
        unicode = t ? t.codePointAt(0)! : unicode;
        if (unicode) g = charIndex(unicode);
      }
      map[code] = g;
    }
    return map;
  }
  // 分かれ道 B：(3,0) → (1,0) → Unicode の表（コードを Unicode とみなす）→ コードそのまま
  if (useTT(3, 0)) {
    for (let code = 0; code < 256; code++) map[code] = msSymbol(code);
    if (map.some((g) => g > 0)) return map;
  }
  if (useTT(1, 0)) return map.map((_, code) => charIndex(code));
  if (face.unicode >= 0) {
    selected = face.unicode;
    for (let code = 0; code < 256; code++) map[code] = charIndex(code);
    if (map.some((g) => g > 0)) return map;
  }
  return map.map((_, code) => code);
}

/** PDFium が引く表（f.sfnt.cmaps の番号。なければ -1）と、引く値（足した字形のコードをどこに書くかを決めるのに使う） */
export function pdfiumCmap(f: SimpleTrueType): CmapChoice {
  const face = freetypeFace(f.sfnt);
  const cmaps = f.sfnt.cmaps;
  const none: CmapChoice = { table: -1, key: "code" };
  if (!face) return none;
  // FreeType の表を、こちらの読み取りの表に対応づける（同じ platform・encoding・形式の最初のもの）
  const ours = (i: number) => {
    const c = face.charmaps[i];
    return c && c.format >= 0 ? cmaps.findIndex((x) => x.platform === c.platform && x.encoding === c.encoding && x.format === c.format) : -1;
  };
  const find = (p: number, e: number) => face.charmaps.findIndex((c) => c.platform === p && c.encoding === e);
  const base = pdfiumBase(f, face);
  if (((base === "WinAnsi" || base === "MacRoman") && f.differences === null) || (f.flags & 32) !== 0) {
    if (face.charmaps.length === 0) return none;
    const ms = find(3, 1);
    const anyUnicode = face.charmaps.findIndex((c) => !(c.platform === 3 && c.encoding === 0) && c.kind === "unicode");
    if (ms >= 0 || (anyUnicode >= 0 && find(3, 0) < 0)) return { table: ours(ms >= 0 ? ms : anyUnicode), key: "unicode" };
    const [mac, symbol] = [find(1, 0), find(3, 0)];
    const order = (f.flags & 32) !== 0 ? [mac, symbol] : [symbol, mac];
    const i = order.find((x) => x >= 0);
    return i === undefined ? none : { table: ours(i), key: i === mac ? "macRoman" : "code" };
  }
  const symbol = find(3, 0);
  if (symbol >= 0) return { table: ours(symbol), key: "code" };
  const mac = find(1, 0);
  if (mac >= 0) return { table: ours(mac), key: "code" };
  return { table: ours(face.unicode), key: "code" };
}
