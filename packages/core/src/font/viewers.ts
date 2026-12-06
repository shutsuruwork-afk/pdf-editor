// 表示するソフトが、単純な TrueType のフォント（§9.6.5.4）のコードにどのグリフを描くか。ソフトごとに規則が違う
// （仕様の規則のあいまいなところを、それぞれの読み方で埋めている）ので、主なソフトの規則をそのまま写す：
// - poppler（Gfx8BitFont::getCodeToGIDMap と、/Encoding の読み方。24.02）
// - pdf.js（Font の TrueType の対応づけと readCmapTable。2026-12）
// 字形を書き足したら、どちらの規則でも、前からのコードが同じグリフに着き、足したコードが足したグリフに着くことを
// 確かめる（src/edit/supplement.ts）。読み取り（font.ts）はどれか1つのソフトに合わせたものではないので、これを使う。
// 例：/Encoding のある記号の書体に (3,1) の cmap を足すと、poppler は前からの字もすべて (3,1) で引くようになる。

import { encodingTable } from "./encodings";
import { aglUnicode, glyphUnicode } from "./glyphs";
import type { Sfnt } from "./sfnt";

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
