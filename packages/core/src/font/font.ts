// フォント（§9.5〜§9.10）。文字列を文字コードに区切り、コードごとの字幅と Unicode を返す。
// 埋め込みフォントのプログラムからは、組み込みのエンコーディングと、グリフの Unicode（TrueType・OpenType の cmap、
// グリフ名）を読む。定義済みの CMap と、CID からの Unicode はまだ読まない。
// 分からなかったことは problems に残し、例外にはしない。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, PdfStream, type PdfObject } from "../objects";
import { CMap, identityCMap, parseCMap } from "./cmap";
import { encodingTable, namedEncoding, standard14, type Standard14 } from "./encodings";
import { glyphUnicode } from "./glyphs";
import { FontProgramCache, cffEncodingNames, sfntUnicodes, symbolicTrueTypeGlyph, type FontProgram } from "./program";

export interface FontGlyph {
  /** 文字コード */
  readonly code: number;
  /** コードのバイト数 */
  readonly length: number;
  /** Unicode。分からなければ "" */
  readonly unicode: string;
  /** 横書きの送り幅（グリフ空間。FontMatrix で文字空間に移す。Type 3 以外は 1/1000） */
  readonly width: number;
  /** 語間（Tw）がかかる、1バイトのコード 32（§9.3.3） */
  readonly space: boolean;
  /** 合成フォントの CID */
  readonly cid?: number;
  /** 縦書き（§9.7.4.3）：縦の送り w1y と、横書きの原点から縦書きの原点への位置 (vx, vy)。グリフ空間 */
  readonly vertical?: { readonly w1: number; readonly vx: number; readonly vy: number };
}

export type FontKind = "Type1" | "MMType1" | "TrueType" | "Type3" | "Type0";

export interface PdfFont {
  readonly kind: FontKind;
  /** /BaseFont（Type 3 は /Name か ""） */
  readonly name: string;
  /** グリフ空間から文字空間への行列 */
  readonly fontMatrix: readonly number[];
  readonly vertical: boolean;
  /** フォントのプログラムが埋め込まれているか */
  readonly embedded: boolean;
  /** 字幅を標準14書体の表から取ったとき、その書体名 */
  readonly standard14: string | null;
  /** 読めなかったこと・推測したこと */
  readonly problems: readonly string[];
  /** 文字列を、コードごとのグリフに分ける */
  decode(bytes: Uint8Array): FontGlyph[];
}

const DEFAULT_MATRIX = [0.001, 0, 0, 0.001, 0, 0] as const;

/** 同じ文書の中でフォントを使い回す（参照ごと。直接置かれた辞書は辞書ごと）。 */
export class FontLoader {
  private readonly byRef = new Map<string, PdfFont>();
  private readonly byDict = new WeakMap<PdfDict, PdfFont>();
  private readonly programs: FontProgramCache;

  constructor(private readonly doc: PdfDocument) {
    this.programs = new FontProgramCache(doc);
  }

  load(font: PdfObject): PdfFont {
    const key = font instanceof PdfRef ? `${font.num} ${font.gen}` : null;
    const cached = key ? this.byRef.get(key) : undefined;
    if (cached) return cached;
    const dict = this.doc.resolve(font);
    if (!key && dict instanceof PdfDict) {
      const d = this.byDict.get(dict);
      if (d) return d;
    }
    const loaded = dict instanceof PdfDict ? loadFont(this.doc, dict, this.programs) : fallbackFont("the font is not a dictionary");
    if (key) this.byRef.set(key, loaded);
    else if (dict instanceof PdfDict) this.byDict.set(dict, loaded);
    return loaded;
  }
}

export function loadFont(doc: PdfDocument, dict: PdfDict, programs = new FontProgramCache(doc)): PdfFont {
  const subtype = name(doc.resolve(dict.get("Subtype")));
  if (subtype === "Type0") return compositeFont(doc, dict, programs);
  return simpleFont(doc, dict, subtype, programs);
}

// ---- 単純フォント（§9.6） --------------------------------------------------

function simpleFont(doc: PdfDocument, dict: PdfDict, subtype: string | null, programs: FontProgramCache): PdfFont {
  const problems: string[] = [];
  const kind: FontKind = subtype === "Type1" || subtype === "MMType1" || subtype === "TrueType" || subtype === "Type3" ? subtype : "Type1";
  if (kind !== subtype) problems.push(`unknown font subtype ${subtype ?? "(none)"}, read as Type1`);
  const baseFont = name(doc.resolve(dict.get(kind === "Type3" ? "Name" : "BaseFont"))) ?? "";
  const descriptor = asDict(doc.resolve(dict.get("FontDescriptor")));
  const embedded = descriptor !== null && ["FontFile", "FontFile2", "FontFile3"].some((k) => descriptor.get(k) !== undefined);
  const flags = descriptor ? num(doc.resolve(descriptor.get("Flags"))) ?? 0 : 0;
  const symbolic = (flags & 4) !== 0 && (flags & 32) === 0;
  // 標準14書体の名前なら、埋め込まれていなければ組み込みのエンコーディングに、/Widths がなければ字幅に、その表を使う
  const std = kind !== "Type3" ? standard14(baseFont) : null;
  const dingbats = std?.name === "ZapfDingbats" || /ZapfDingbats|Dingbats$/.test(baseFont);

  const program = embedded && kind !== "Type3" ? programs.load(descriptor, problems) : null;
  const sfnt = program && (program.format === "TrueType" || program.format === "OpenType") ? program.sfnt : null;

  // エンコーディング（§9.6.5）：基本の表に /Differences を重ねる。基本の表がなければ、埋め込まれたプログラムの
  // 組み込みのもの（Type 1・CFF）。TrueType は、記号でなければ StandardEncoding（§9.6.5.4）、記号ならコードで
  // cmap を直接引く。
  const names: string[] = new Array<string>(256).fill("");
  const encoding = doc.resolve(dict.get("Encoding"));
  const encodingName = encoding instanceof PdfName ? encoding.name : encoding instanceof PdfDict ? name(doc.resolve(encoding.get("BaseEncoding"))) : null;
  let base = encodingName ? namedEncoding(encodingName) : null;
  if (encodingName && !base) problems.push(`unknown encoding ${encodingName}`);
  let glyphOfCode: ((code: number) => number) | null = null;
  if (!base && kind !== "Type3") {
    const builtin = program ? builtinEncoding(program) : null;
    if (builtin === "Standard") base = "Standard";
    else if (builtin) builtin.forEach((n, c) => (names[c] = n));
    else if (std && !embedded) base = std.encoding;
    else if (program?.format === "TrueType" && !symbolic) base = "Standard";
    else if (sfnt && symbolic) {
      glyphOfCode = symbolicTrueTypeGlyph(sfnt);
      if (!glyphOfCode) problems.push("symbolic TrueType font without a (3,0) or (1,0) cmap");
    } else if (std && std.encoding !== "Standard") {
      // 埋め込まれた Symbol・ZapfDingbats を読めなかった：組み込みのエンコーディングは、ふつう標準のものと同じ
      base = std.encoding;
      problems.push(`built-in encoding of the embedded font not read; that of ${std.name} assumed`);
    } else if (!symbolic) {
      base = "Standard";
      if (embedded) problems.push("built-in encoding of the embedded font not read; StandardEncoding assumed");
    } else problems.push("built-in encoding of a symbolic font not read");
  }
  if (base) encodingTable(base).forEach((n, c) => (names[c] = n));
  if (encoding instanceof PdfDict) applyDifferences(doc, encoding, names);

  // 字幅（§9.6.2.1）：/Widths（FirstChar から）、なければ標準14書体の表、どちらにもなければ MissingWidth
  const widths: number[] = new Array<number>(256).fill(Number.NaN);
  const list = doc.resolve(dict.get("Widths"));
  const first = num(doc.resolve(dict.get("FirstChar")));
  if (Array.isArray(list)) {
    const start = first !== null && Number.isInteger(first) ? first : 0;
    if (first === null) problems.push("/Widths without /FirstChar");
    list.forEach((w, i) => {
      const c = start + i;
      const v = num(doc.resolve(w));
      if (c >= 0 && c < 256 && v !== null) widths[c] = v;
    });
  }
  const missing = descriptor ? num(doc.resolve(descriptor.get("MissingWidth"))) ?? 0 : 0;
  const usedStandard = !Array.isArray(list) && std !== null;
  if (!Array.isArray(list) && !std && kind !== "Type3") problems.push("no /Widths and not a standard 14 font");
  for (let c = 0; c < 256; c++) {
    if (!Number.isNaN(widths[c]!)) continue;
    widths[c] = usedStandard ? standardWidth(std!, names[c]!) : missing;
  }

  // Unicode：ToUnicode、なければグリフ名、それもなければ（記号の TrueType で）コードの引くグリフの cmap の Unicode
  const toUnicode = loadToUnicode(doc, dict, problems);
  const ofGlyph = sfnt && glyphOfCode ? sfntUnicodes(sfnt) : null;
  const unicode = (c: number) => {
    const mapped = known(toUnicode?.unicode.get(c));
    if (mapped !== undefined) return mapped;
    const byName = names[c] ? glyphUnicode(names[c]!, dingbats) : "";
    if (byName || !ofGlyph || !glyphOfCode) return byName;
    const gid = glyphOfCode(c);
    return gid ? ofGlyph(gid) : "";
  };
  const glyphs = Array.from({ length: 256 }, (_, c): FontGlyph => ({ code: c, length: 1, unicode: unicode(c), width: widths[c]!, space: c === 32 }));

  return {
    kind,
    name: baseFont,
    fontMatrix: kind === "Type3" ? fontMatrix(doc, dict, problems) : DEFAULT_MATRIX,
    vertical: false,
    embedded,
    standard14: usedStandard ? std!.name : null,
    problems,
    decode: (bytes) => Array.from(bytes, (b) => glyphs[b]!),
  };
}

/** Type 1・CFF のプログラムの組み込みのエンコーディング（256 個のグリフ名）。TrueType と CID-keyed の CFF は null */
function builtinEncoding(program: FontProgram): readonly string[] | "Standard" | null {
  if (program.format === "Type1") return program.type1.encoding;
  return program.cff ? cffEncodingNames(program.cff) : null;
}

function standardWidth(std: Standard14, glyph: string): number {
  return std.widths.get(glyph) ?? 0;
}

/** /Differences：[コード /名前 /名前 … コード /名前 …]（§9.6.5.1） */
function applyDifferences(doc: PdfDocument, encoding: PdfDict, names: string[]): void {
  const diff = doc.resolve(encoding.get("Differences"));
  if (!Array.isArray(diff)) return;
  let code = -1;
  for (const item of diff) {
    const v = doc.resolve(item);
    if (typeof v === "number") code = Number.isInteger(v) ? v : -1;
    else if (v instanceof PdfName && code >= 0) {
      if (code < 256) names[code] = v.name;
      code++;
    }
  }
}

function fontMatrix(doc: PdfDocument, dict: PdfDict, problems: string[]): readonly number[] {
  const m = doc.resolve(dict.get("FontMatrix"));
  const values = Array.isArray(m) ? m.map((x) => num(doc.resolve(x))) : [];
  if (values.length === 6 && values.every((x) => x !== null)) return values as number[];
  problems.push("Type 3 font without a valid /FontMatrix");
  return DEFAULT_MATRIX;
}

// ---- 合成フォント（§9.7） --------------------------------------------------

function compositeFont(doc: PdfDocument, dict: PdfDict, programs: FontProgramCache): PdfFont {
  const problems: string[] = [];
  const baseFont = name(doc.resolve(dict.get("BaseFont"))) ?? "";
  const cmap = encodingCMap(doc, dict.get("Encoding"), problems, 0);
  const descendants = doc.resolve(dict.get("DescendantFonts"));
  const cidFont = asDict(doc.resolve(Array.isArray(descendants) ? descendants[0] : descendants));
  if (!cidFont) problems.push("no descendant CIDFont");
  const descriptor = cidFont ? asDict(doc.resolve(cidFont.get("FontDescriptor"))) : null;
  const embedded = descriptor !== null && ["FontFile", "FontFile2", "FontFile3"].some((k) => descriptor.get(k) !== undefined);

  // 字幅（§9.7.4.3）：/W と /DW（既定 1000）。縦書きは /W2 と /DW2（既定 [880 -1000]）。
  const dw = (cidFont && num(doc.resolve(cidFont.get("DW")))) ?? 1000;
  const w = new Map<number, number>();
  const wRanges: [number, number, number][] = [];
  if (cidFont) readW(doc, doc.resolve(cidFont.get("W")), 1, (cid, v) => w.set(cid, v[0]!), (lo, hi, v) => wRanges.push([lo, hi, v[0]!]));
  const widthOf = (cid: number) => {
    const v = w.get(cid);
    if (v !== undefined) return v;
    for (let i = wRanges.length - 1; i >= 0; i--) if (cid >= wRanges[i]![0] && cid <= wRanges[i]![1]) return wRanges[i]![2];
    return dw;
  };
  let verticalOf: ((cid: number, w0: number) => FontGlyph["vertical"]) | null = null;
  if (cmap.vertical) {
    const dw2 = cidFont ? doc.resolve(cidFont.get("DW2")) : null;
    const d = Array.isArray(dw2) && dw2.length >= 2 ? dw2.map((x) => num(doc.resolve(x))) : [];
    const vy0 = d[0] ?? 880;
    const w10 = d[1] ?? -1000;
    const w2 = new Map<number, number[]>();
    const w2Ranges: [number, number, number[]][] = [];
    if (cidFont) readW(doc, doc.resolve(cidFont.get("W2")), 3, (cid, v) => w2.set(cid, v), (lo, hi, v) => w2Ranges.push([lo, hi, v]));
    verticalOf = (cid, w0) => {
      let v = w2.get(cid);
      for (let i = w2Ranges.length - 1; !v && i >= 0; i--) if (cid >= w2Ranges[i]![0] && cid <= w2Ranges[i]![1]) v = w2Ranges[i]![2];
      return v ? { w1: v[0]!, vx: v[1]!, vy: v[2]! } : { w1: w10, vx: w0 / 2, vy: vy0 };
    };
  }

  // Unicode：ToUnicode、なければ埋め込まれたプログラムがグリフに与えるもの（cmap・グリフ名）
  const toUnicode = loadToUnicode(doc, dict, problems);
  const program = embedded && cidFont ? programs.load(descriptor, problems) : null;
  const fromProgram = program && cidFont ? cidUnicodes(doc, cidFont, program, problems) : null;
  if (!toUnicode && !fromProgram) {
    const ordering = program?.format === "CFF" && program.cff.ros ? ` (${program.cff.ros.registry}-${program.cff.ros.ordering})` : "";
    problems.push(`no /ToUnicode; Unicode from the CID${ordering} is not read yet`);
  }

  return {
    kind: "Type0",
    name: baseFont,
    fontMatrix: DEFAULT_MATRIX,
    vertical: cmap.vertical,
    embedded,
    standard14: null,
    problems,
    decode(bytes) {
      const out: FontGlyph[] = [];
      for (let i = 0; i < bytes.length; ) {
        const c = cmap.readCode(bytes, i);
        i += c.length;
        const cid = c.invalid ? cmap.notdef.get(c.code) ?? 0 : cmap.cid(c.code);
        const width = widthOf(cid);
        const glyph: FontGlyph = {
          code: c.code,
          length: c.length,
          unicode: known(toUnicode?.unicode.get(c.code)) ?? fromProgram?.(cid) ?? "",
          width,
          space: c.length === 1 && c.code === 32,
          cid,
          ...(verticalOf ? { vertical: verticalOf(cid, width) } : {}),
        };
        out.push(glyph);
      }
      return out;
    },
  };
}

/**
 * CID のグリフの Unicode を、埋め込まれたプログラムから：TrueType・OpenType は CID からグリフ番号（CIDFontType2 は
 * /CIDToGIDMap、CID-keyed の CFF は文字集合）を引いて cmap を逆に、名前で引く CFF はグリフ名から。
 * CID-keyed の CFF だけなら null（CID の文字集合の表が要る）。
 */
function cidUnicodes(doc: PdfDocument, cidFont: PdfDict, program: FontProgram, problems: string[]): ((cid: number) => string) | null {
  const cff = program.format === "Type1" ? null : program.cff;
  // CID → グリフ番号
  let gidOf: (cid: number) => number = (cid) => cid;
  if (cff?.cids) {
    const byCid = new Map<number, number>();
    cff.cids.forEach((cid, gid) => {
      if (!byCid.has(cid)) byCid.set(cid, gid);
    });
    gidOf = (cid) => byCid.get(cid) ?? 0;
  } else if (name(doc.resolve(cidFont.get("Subtype"))) === "CIDFontType2") {
    const map = doc.resolve(cidFont.get("CIDToGIDMap"));
    if (map instanceof PdfStream) {
      let bytes: Uint8Array | null = null;
      try {
        bytes = doc.decodeStream(map);
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        problems.push(`/CIDToGIDMap cannot be decoded: ${e.message}`);
      }
      gidOf = (cid) => (bytes && cid * 2 + 1 < bytes.length ? (bytes[cid * 2]! << 8) | bytes[cid * 2 + 1]! : 0);
    }
  }
  if (program.format === "TrueType" || program.format === "OpenType") {
    const unicodes = sfntUnicodes(program.sfnt);
    return (cid) => {
      const gid = gidOf(cid);
      return gid ? unicodes(gid) : "";
    };
  }
  if (cff?.glyphNames) {
    const names = cff.glyphNames;
    return (cid) => {
      const n = names[gidOf(cid)];
      return n ? glyphUnicode(n) : "";
    };
  }
  return null;
}

/**
 * /W・/W2 の並び（§9.7.4.3）：「c [v v …]」は c から順に、「c1 c2 v…」は c1〜c2 のすべてに。
 * group は1つの CID の値の個数（/W は 1、/W2 は 3）。
 */
function readW(
  doc: PdfDocument,
  w: PdfObject,
  group: number,
  single: (cid: number, v: number[]) => void,
  range: (lo: number, hi: number, v: number[]) => void,
): void {
  if (!Array.isArray(w)) return;
  const items = w.map((x) => doc.resolve(x));
  for (let i = 0; i < items.length; ) {
    const first = items[i];
    const next = items[i + 1];
    if (typeof first !== "number" || !Number.isInteger(first)) { i++; continue; }
    if (Array.isArray(next)) {
      const values = next.map((x) => num(doc.resolve(x)));
      for (let k = 0; k + group <= values.length; k += group) {
        const v = values.slice(k, k + group);
        if (v.every((x) => x !== null)) single(first + k / group, v as number[]);
      }
      i += 2;
      continue;
    }
    const v = items.slice(i + 2, i + 2 + group).map((x) => (typeof x === "number" ? x : null));
    if (typeof next === "number" && Number.isInteger(next) && v.length === group && v.every((x) => x !== null)) {
      range(first, next, v as number[]);
      i += 2 + group;
    } else i++;
  }
}

/** 合成フォントの /Encoding：Identity-H・Identity-V か、埋め込みの CMap（§9.7.5）。 */
function encodingCMap(doc: PdfDocument, obj: PdfObject | undefined, problems: string[], depth: number): CMap {
  const value = doc.resolve(obj);
  if (value instanceof PdfName) {
    if (value.name === "Identity-H" || value.name === "Identity-V") return identityCMap(value.name === "Identity-V");
    problems.push(`predefined CMap ${value.name} is not read yet; read as Identity`);
    return identityCMap(value.name.endsWith("-V"));
  }
  if (value instanceof PdfStream && depth < 8) {
    let cmap: CMap;
    try {
      cmap = parseCMap(doc.decodeStream(value));
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      problems.push(`CMap stream cannot be decoded: ${e.message}; read as Identity`);
      return identityCMap(false);
    }
    const wmode = num(doc.resolve(value.dict.get("WMode")));
    if (wmode !== null) cmap.vertical = wmode === 1;
    const parent = value.dict.get("UseCMap") ?? (cmap.useCMap ? new PdfName(cmap.useCMap) : undefined);
    if (parent !== undefined) cmap.inherit(encodingCMap(doc, parent, problems, depth + 1));
    if (cmap.codespace.length === 0) {
      problems.push("CMap without codespace; read as two-byte codes");
      cmap.codespace.push({ length: 2, low: Uint8Array.of(0, 0), high: Uint8Array.of(0xff, 0xff) });
    }
    return cmap;
  }
  problems.push("composite font without a usable /Encoding; read as Identity-H");
  return identityCMap(false);
}

// ---- ToUnicode（§9.10.3） ----------------------------------------------------

function loadToUnicode(doc: PdfDocument, dict: PdfDict, problems: string[]): CMap | null {
  const value = doc.resolve(dict.get("ToUnicode"));
  if (value instanceof PdfStream) {
    try {
      const cmap = parseCMap(doc.decodeStream(value));
      if (cmap.unicode.size === 0) problems.push("/ToUnicode maps nothing");
      return cmap;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      problems.push(`/ToUnicode cannot be decoded: ${e.message}`);
      return null;
    }
  }
  if (value instanceof PdfName && (value.name === "Identity-H" || value.name === "Identity-V")) {
    // 仕様の値ではないが、2バイトのコードをそのまま UTF-16 と読む意味で書くソフトがある
    const cmap = new CMap();
    cmap.unicode.setRange(0, 0xffff, (c) => String.fromCharCode(c));
    problems.push(`/ToUnicode is the name ${value.name}; codes read as UTF-16`);
    return cmap;
  }
  return null;
}

/**
 * 非文字（U+FFFF など）と置換文字だけの対応は、作ったソフトが「分からない」の意味で書いたもの：対応がないとみなす。
 * 空の対応（字を持たないグリフ）はそのまま。
 */
function known(u: string | undefined): string | undefined {
  if (u === undefined || u === "") return u;
  for (const ch of u) {
    const c = ch.codePointAt(0)!;
    if (c !== 0xfffd && !(c >= 0xfdd0 && c <= 0xfdef) && (c & 0xfffe) !== 0xfffe) return u;
  }
  return undefined;
}

// ---- 小物 --------------------------------------------------------------------

/** 読めないフォントの代わり：1バイトのコード、字幅 0、Unicode なし。 */
export function fallbackFont(problem: string): PdfFont {
  return {
    kind: "Type1",
    name: "",
    fontMatrix: DEFAULT_MATRIX,
    vertical: false,
    embedded: false,
    standard14: null,
    problems: [problem],
    decode: (bytes) => Array.from(bytes, (b) => ({ code: b, length: 1, unicode: "", width: 0, space: b === 32 })),
  };
}

const name = (o: PdfObject): string | null => (o instanceof PdfName ? o.name : null);
const num = (o: PdfObject): number | null => (typeof o === "number" && Number.isFinite(o) ? o : null);
const asDict = (o: PdfObject): PdfDict | null => (o instanceof PdfDict ? o : null);
