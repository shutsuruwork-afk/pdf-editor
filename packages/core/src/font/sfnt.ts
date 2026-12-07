// TrueType・OpenType のフォントのプログラム（sfnt。OpenType 仕様 1.9、Apple TrueType Reference Manual）。
// 表の目次と、文字コードからグリフ番号への cmap、グリフ名の post、送り幅の hmtx、それに要る head・maxp・hhea を読む。
// 壊れた入力は寛容に読み（表が切れていれば読める分だけ）、読めなかったことは problems に残す。

import { Bytes, FontFormatError } from "./binary";
import { MAC_GLYPH_NAMES } from "./data/truetype";

const MAC_NAMES = MAC_GLYPH_NAMES.trim().split(/\s+/);

/** 1つの cmap の表（§ cmap） */
export interface CmapSubtable {
  readonly platform: number;
  readonly encoding: number;
  readonly format: number;
  /** コードのグリフ番号（なければ 0） */
  glyph(code: number): number;
  /** すべての対応 [コード, グリフ番号]（0 のグリフは除く）。とても大きい表は上限で打ち切る */
  entries(): Iterable<readonly [number, number]>;
}

export interface Sfnt {
  /** 'OTTO' なら CFF の字形、ほかは TrueType の字形 */
  readonly version: string;
  readonly numGlyphs: number;
  readonly unitsPerEm: number;
  readonly cmaps: readonly CmapSubtable[];
  /** post のグリフ名（グリフ番号の順。名前のないところは ""）。post がない・形式 3 なら null */
  readonly glyphNames: readonly string[] | null;
  /** hmtx の送り幅（フォントの単位）。hmtx がなければ null */
  advance(gid: number): number | null;
  /** 表の中身（目次にあって読めるもの） */
  table(tag: string): Uint8Array | null;
  /** フォントのファイル全体（TrueType Collection ならコレクション全体）と、このフォントの表の目次の位置 */
  readonly data: Uint8Array;
  readonly base: number;
  readonly problems: readonly string[];
}

/** 1つの表の対応の上限（format 12 の範囲などで膨らまない） */
const MAX_ENTRIES = 0x110000;
/** 読む cmap の表の数の上限（実際のフォントは多くて 10 ほど。目次を水増しした入力で時間を食わない） */
const MAX_SUBTABLES = 64;

/** フォントの数（TrueType Collection なら中のフォントの数、ほかは 1） */
export function sfntFontCount(data: Uint8Array): number {
  const b = new Bytes(data, "TrueType");
  return b.tag(0) === "ttcf" ? b.u32(8) : 1;
}

/** sfnt を読む。TrueType Collection なら index 番目（既定は最初）のフォント */
export function parseSfnt(data: Uint8Array, index = 0): Sfnt {
  const b = new Bytes(data, "TrueType");
  const problems: string[] = [];
  let base = 0;
  let version = b.tag(0);
  if (version === "ttcf") {
    // TrueType Collection：index 番目のフォント
    const count = b.u32(8);
    if (count === 0) b.fail("empty collection");
    if (!Number.isInteger(index) || index < 0 || index >= count) b.fail(`no font ${index} in the collection`);
    base = b.u32(12 + index * 4);
    version = b.tag(base);
  }
  if (version !== "\x00\x01\x00\x00" && version !== "true" && version !== "OTTO" && version !== "typ1") {
    b.fail(`not a TrueType or OpenType font (${JSON.stringify(version)})`);
  }
  const numTables = b.u16(base + 4);
  const tables = new Map<string, Uint8Array>();
  const outside: string[] = [];
  for (let i = 0; i < numTables; i++) {
    const at = base + 12 + i * 16;
    if (at + 16 > data.length) {
      problems.push("table directory is cut short");
      break;
    }
    const tag = b.tag(at);
    const offset = b.u32(at + 8);
    let length = b.u32(at + 12);
    if (offset >= data.length) {
      outside.push(JSON.stringify(tag));
      continue;
    }
    if (offset + length > data.length) {
      problems.push(`table ${JSON.stringify(tag)} is cut short`);
      length = data.length - offset;
    }
    if (!tables.has(tag)) tables.set(tag, data.subarray(offset, offset + length));
  }
  if (outside.length > 0) problems.push(`${outside.length} of ${numTables} tables are outside the font (${outside.slice(0, 3).join(", ")}${outside.length > 3 ? ", …" : ""})`);
  const table = (tag: string) => tables.get(tag) ?? null;
  const read = <T>(tag: string, f: (t: Bytes) => T, fallback: T): T => {
    const t = table(tag);
    if (!t) return fallback;
    try {
      return f(new Bytes(t, `TrueType ${tag.trim()}`));
    } catch (e) {
      if (!(e instanceof FontFormatError)) throw e;
      problems.push(e.message);
      return fallback;
    }
  };

  const unitsPerEm = read("head", (t) => t.u16(18), -1);
  if (unitsPerEm < 0) problems.push("no head; unitsPerEm 1000 assumed");
  else if (!(unitsPerEm >= 16 && unitsPerEm <= 16384)) problems.push(`unitsPerEm ${unitsPerEm}; 1000 assumed`);
  let numGlyphs = read("maxp", (t) => t.u16(4), -1);
  if (numGlyphs < 0) {
    problems.push("no maxp; the number of glyphs is not known");
    numGlyphs = 0xffff;
  }

  const numberOfHMetrics = read("hhea", (t) => t.u16(34), 0);
  const hmtx = table("hmtx");
  const metrics = hmtx && numberOfHMetrics > 0 ? new Bytes(hmtx, "TrueType hmtx") : null;
  const lastMetric = metrics ? Math.min(numberOfHMetrics, Math.floor(metrics.length / 4)) - 1 : -1;
  if (metrics && lastMetric < numberOfHMetrics - 1) problems.push("hmtx is cut short");

  const cmaps = read("cmap", (t) => readCmap(t, problems), []);
  const glyphNames = read("post", (t) => readPost(t, numGlyphs, problems), null);

  return {
    version,
    numGlyphs,
    unitsPerEm: unitsPerEm >= 16 && unitsPerEm <= 16384 ? unitsPerEm : 1000,
    cmaps,
    glyphNames,
    advance: (gid) => (metrics && lastMetric >= 0 && gid >= 0 && gid < numGlyphs ? metrics.u16(Math.min(gid, lastMetric) * 4) : null),
    table,
    data,
    base,
    problems,
  };
}

// ---- cmap ----------------------------------------------------------------------

function readCmap(t: Bytes, problems: string[]): CmapSubtable[] {
  const count = t.u16(2);
  const out: CmapSubtable[] = [];
  const seen = new Map<number, CmapSubtable | null>();
  const broken: string[] = [];
  if (count > MAX_SUBTABLES) problems.push(`cmap: ${count} subtables; the first ${MAX_SUBTABLES} are read`);
  for (let i = 0; i < Math.min(count, MAX_SUBTABLES); i++) {
    const at = 4 + i * 8;
    if (at + 8 > t.length) {
      problems.push("cmap: list of subtables is cut short");
      break;
    }
    const platform = t.u16(at);
    const encoding = t.u16(at + 2);
    const offset = t.u32(at + 4);
    // 同じ場所を指す表は1度だけ読む
    if (seen.has(offset)) {
      const same = seen.get(offset);
      if (same) out.push({ ...same, platform, encoding, glyph: same.glyph, entries: same.entries });
      continue;
    }
    try {
      const sub = readSubtable(t, offset, platform, encoding, problems);
      seen.set(offset, sub);
      if (sub) out.push(sub);
      else if (t.u16(offset) !== 14) problems.push(`cmap (${platform},${encoding}): format ${t.u16(offset)} is not read`);
    } catch (e) {
      if (!(e instanceof FontFormatError)) throw e;
      seen.set(offset, null);
      broken.push(`(${platform},${encoding}): ${e.message}`);
    }
  }
  // 目次が壊れていると、続く項目はみな読めない：まとめて1つ
  if (broken.length === 1) problems.push(`cmap ${broken[0]}`);
  else if (broken.length > 1) problems.push(`cmap: ${broken.length} of ${count} subtables cannot be read; the first ${broken[0]}`);
  return out;
}

/** cmap の表 table（cmap の表全体）の offset にある1つの表を読む。読めない形式・壊れた表は null */
export function readCmapSubtable(table: Uint8Array, offset: number, platform: number, encoding: number): CmapSubtable | null {
  try {
    return readSubtable(new Bytes(table, "TrueType cmap"), offset, platform, encoding, []);
  } catch (e) {
    if (e instanceof FontFormatError) return null;
    throw e;
  }
}

function readSubtable(t: Bytes, o: number, platform: number, encoding: number, problems: string[]): CmapSubtable | null {
  const format = t.u16(o);
  const make = (glyph: (c: number) => number, entries: () => Iterable<readonly [number, number]>): CmapSubtable => ({
    platform, encoding, format, glyph, entries,
  });
  switch (format) {
    case 0: {
      // 表が切れていれば、ある分だけ
      const glyphs = Array.from(t.slice(o + 6, Math.max(0, Math.min(256, t.length - o - 6))));
      return make((c) => glyphs[c] ?? 0, function* () {
        for (let c = 0; c < 256; c++) if (glyphs[c]) yield [c, glyphs[c]!];
      });
    }
    case 2:
      return format2(t, o, make);
    case 4:
      return format4(t, o, make, () => problems.push(`cmap (${platform},${encoding}) format 4: segments overlap; each code is read from the first segment that ends at or after it`));
    case 6: {
      const first = t.u16(o + 6);
      const count = Math.max(0, Math.min(t.u16(o + 8), Math.floor((t.length - o - 10) / 2)));
      const glyphs = Array.from({ length: count }, (_, i) => t.u16(o + 10 + i * 2));
      return make((c) => glyphs[c - first] ?? 0, function* () {
        for (let i = 0; i < count; i++) if (glyphs[i]) yield [first + i, glyphs[i]!];
      });
    }
    case 10: {
      const first = t.u32(o + 12);
      const count = Math.min(t.u32(o + 16), Math.floor((t.length - o - 20) / 2), MAX_ENTRIES);
      const glyphs = Array.from({ length: Math.max(0, count) }, (_, i) => t.u16(o + 20 + i * 2));
      return make((c) => glyphs[c - first] ?? 0, function* () {
        for (let i = 0; i < glyphs.length; i++) if (glyphs[i]) yield [first + i, glyphs[i]!];
      });
    }
    case 12:
    case 13: {
      const n = Math.min(t.u32(o + 12), Math.floor((t.length - o - 16) / 12));
      const groups: [number, number, number][] = [];
      for (let i = 0; i < n; i++) {
        const at = o + 16 + i * 12;
        const start = t.u32(at);
        const end = Math.min(t.u32(at + 4), 0x10ffff);
        if (end >= start) groups.push([start, end, t.u32(at + 8)]);
      }
      const constant = format === 13;
      const at = (g: [number, number, number], c: number) => (constant ? g[2] : g[2] + (c - g[0])) & 0xffff_ffff;
      const sorted = groups.every((g, i) => i === 0 || g[0] > groups[i - 1]![1]);
      return make(
        (c) => {
          if (sorted) {
            let lo = 0;
            let hi = groups.length - 1;
            while (lo <= hi) {
              const mid = (lo + hi) >> 1;
              const g = groups[mid]!;
              if (c < g[0]) hi = mid - 1;
              else if (c > g[1]) lo = mid + 1;
              else return at(g, c);
            }
            return 0;
          }
          const g = groups.find((x) => c >= x[0] && c <= x[1]);
          return g ? at(g, c) : 0;
        },
        function* () {
          let budget = MAX_ENTRIES;
          for (const g of groups) {
            for (let c = g[0]; c <= g[1]; c++) {
              if (--budget < 0) return;
              const gid = at(g, c);
              if (gid) yield [c, gid];
            }
          }
        },
      );
    }
    default:
      return null; // 14（異体字セレクタ）は文字コードの対応ではない（数えない）。8（16・32 ビットの混在）はまず使われない
  }
}

type Make = (glyph: (c: number) => number, entries: () => Iterable<readonly [number, number]>) => CmapSubtable;

/** 形式 2（2バイトの文字コードと1バイトの混在。中国語・日本語・韓国語の古いフォント） */
function format2(t: Bytes, o: number, make: Make): CmapSubtable {
  const keys = Array.from({ length: 256 }, (_, i) => t.u16(o + 6 + i * 2) >> 3);
  const headers = o + 6 + 512;
  const viaHeader = (k: number, low: number): number => {
    const at = headers + k * 8;
    const first = t.u16(at);
    const count = t.u16(at + 2);
    if (low < first || low >= first + count) return 0;
    const delta = t.i16(at + 4);
    const address = at + 6 + t.u16(at + 6) + (low - first) * 2;
    if (address + 2 > t.length) return 0;
    const g = t.u16(address);
    return g === 0 ? 0 : (g + delta) & 0xffff;
  };
  return make(
    (c) => {
      if (c <= 0xff) return keys[c] === 0 ? viaHeader(0, c) : 0;
      if (c > 0xffff) return 0;
      const k = keys[c >> 8]!;
      return k === 0 ? 0 : viaHeader(k, c & 0xff);
    },
    function* () {
      for (let high = 0; high < 256; high++) {
        const k = keys[high]!;
        if (k === 0) {
          const g = viaHeader(0, high);
          if (g) yield [high, g];
          continue;
        }
        for (let low = 0; low < 256; low++) {
          const g = viaHeader(k, low);
          if (g) yield [(high << 8) | low, g];
        }
      }
    },
  );
}

/**
 * 形式 4（BMP の区間の表）。最後の区間はコード 0xFFFF の番兵で、対応ではない（0xFFFF は文字でもない）ので除く。
 * 区間が重なる壊れた表は、仕様の探し方（endCode が c 以上の最初の区間）で読む（pdf.js も同じ。fontTools は後の区間）。
 */
function format4(t: Bytes, o: number, make: Make, overlap: () => void): CmapSubtable {
  const segCount = t.u16(o + 6) >> 1;
  const ends = o + 14;
  const starts = ends + segCount * 2 + 2;
  const deltas = starts + segCount * 2;
  const offsets = deltas + segCount * 2;
  const seg = Array.from({ length: segCount }, (_, i) => ({
    end: t.u16(ends + i * 2),
    start: t.u16(starts + i * 2),
    delta: t.u16(deltas + i * 2),
    offset: t.u16(offsets + i * 2),
    at: offsets + i * 2,
  }));
  const inSegment = (s: (typeof seg)[number], c: number): number => {
    if (s.offset === 0) return (c + s.delta) & 0xffff;
    const address = s.at + s.offset + (c - s.start) * 2;
    if (address + 2 > t.length) return 0;
    const g = t.u16(address);
    return g === 0 ? 0 : (g + s.delta) & 0xffff;
  };
  // 仕様の探し方（endCode が c 以上の最初の区間）で、各区間が受け持つコードの範囲。区間の並びが崩れていても同じ答え
  const owned: { lo: number; hi: number; s: (typeof seg)[number] }[] = [];
  let covered = -1;
  let overlaps = false;
  for (const s of seg) {
    const lo = Math.max(s.start, covered + 1);
    const hi = Math.min(s.end, 0xfffe);
    if (s.start <= covered && s.start <= s.end && s.start <= 0xfffe) overlaps = true;
    if (lo <= hi) owned.push({ lo, hi, s });
    covered = Math.max(covered, s.end);
  }
  if (overlaps) overlap();
  return make(
    (c) => {
      let lo = 0;
      let hi = owned.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const r = owned[mid]!;
        if (c < r.lo) hi = mid - 1;
        else if (c > r.hi) lo = mid + 1;
        else return inSegment(r.s, c);
      }
      return 0;
    },
    function* () {
      for (const r of owned) {
        for (let c = r.lo; c <= r.hi; c++) {
          const g = inSegment(r.s, c);
          if (g) yield [c, g];
        }
      }
    },
  );
}

// ---- post ----------------------------------------------------------------------

function readPost(t: Bytes, numGlyphs: number, problems: string[]): string[] | null {
  const version = t.u32(0);
  switch (version) {
    case 0x00010000:
      return MAC_NAMES.slice(0, Math.min(numGlyphs, MAC_NAMES.length));
    case 0x00020000: {
      const n = t.u16(32);
      if (n !== numGlyphs && numGlyphs !== 0xffff) problems.push(`post has ${n} glyphs, maxp ${numGlyphs}`);
      // maxp より多い名前は、グリフのないところの名前（読まない）
      const indices = Array.from({ length: Math.min(n, numGlyphs) }, (_, i) => t.u16(34 + i * 2));
      const extra: string[] = [];
      let at = 34 + n * 2;
      while (at < t.length) {
        const len = t.u8(at);
        if (at + 1 + len > t.length) {
          problems.push("post: names are cut short");
          break;
        }
        extra.push(String.fromCharCode(...t.slice(at + 1, len)));
        at += 1 + len;
      }
      return indices.map((i) => (i < 258 ? MAC_NAMES[i]! : (extra[i - 258] ?? "")));
    }
    case 0x00025000: {
      const n = Math.min(t.u16(32), numGlyphs);
      return Array.from({ length: n }, (_, gid) => {
        const v = t.u8(34 + gid);
        return MAC_NAMES[gid + (v >= 128 ? v - 256 : v)] ?? "";
      });
    }
    case 0x00030000:
      return null;
    default:
      problems.push(`post version ${version.toString(16)} is not read`);
      return null;
  }
}

/**
 * フォントの名前（name 表）：PostScript の名前（名前 ID 6）、ファミリーの名前（ID 16、なければ 1）、書体の名前（ID 4。"Arial Bold" など）。
 * Windows の Unicode（3,1・3,10）、なければ Macintosh の Roman（1,0）の記録から。なければ null
 */
export function sfntNames(sfnt: Sfnt): { postScript: string | null; family: string | null; full: string | null } {
  const t = sfnt.table("name");
  if (!t || t.length < 6) return { postScript: null, family: null, full: null };
  const b = new Bytes(t, "TrueType name");
  const found = new Map<number, { rank: number; text: string }>();
  try {
    const count = b.u16(2);
    const strings = b.u16(4);
    for (let i = 0; i < count; i++) {
      const at = 6 + i * 12;
      if (at + 12 > t.length) break;
      const platform = b.u16(at);
      const encoding = b.u16(at + 2);
      const id = b.u16(at + 6);
      const length = b.u16(at + 8);
      const offset = strings + b.u16(at + 10);
      if (id !== 1 && id !== 4 && id !== 6 && id !== 16) continue;
      if (offset + length > t.length) continue;
      const raw = t.subarray(offset, offset + length);
      let rank: number;
      let text: string;
      if (platform === 3 && (encoding === 1 || encoding === 10)) {
        rank = 0;
        text = "";
        for (let k = 0; k + 1 < raw.length; k += 2) text += String.fromCharCode((raw[k]! << 8) | raw[k + 1]!);
      } else if (platform === 1 && encoding === 0) {
        rank = 1;
        text = String.fromCharCode(...raw);
      } else continue;
      const had = found.get(id);
      if (!had || rank < had.rank) found.set(id, { rank, text });
    }
  } catch (e) {
    if (!(e instanceof FontFormatError)) throw e;
  }
  return { postScript: found.get(6)?.text ?? null, family: found.get(16)?.text ?? found.get(1)?.text ?? null, full: found.get(4)?.text ?? null };
}

/**
 * loca の位置が4バイト（長い形式）か。head の indexToLocFormat に従うが、loca の長さがもう一方の形式にだけ合う
 * （グリフの数 + 1 個ぶん）なら、その形式（head を書き誤ったフォントがある。fontTools も長さで直す）
 */
export function longLoca(sfnt: Sfnt): boolean {
  const head = sfnt.table("head");
  const loca = sfnt.table("loca");
  const declared = !!head && head.length >= 52 && ((head[50]! << 8) | head[51]!) === 1;
  if (!loca || sfnt.numGlyphs >= 0xffff) return declared;
  const n = sfnt.numGlyphs + 1;
  if (declared && loca.length < n * 4 && loca.length >= n * 2 && loca.length < n * 2 + 4) return false;
  if (!declared && loca.length >= n * 4 && loca.length < n * 4 + 4 && loca.length !== n * 2) return true;
  return declared;
}
