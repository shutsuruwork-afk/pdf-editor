// フォント（§9.5〜§9.10）。文字列を文字コードに区切り、コードごとの字幅と Unicode を返す。
// 埋め込みフォントのプログラムからは、組み込みのエンコーディングと、グリフの Unicode（TrueType・OpenType の cmap、
// グリフ名）を読む。定義済みの CMap と文字集合の CID → Unicode は src/font/predefined.ts（読み込んだものだけ使う）。
// 分からなかったことは problems に残し、例外にはしない。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, PdfStream, type PdfObject } from "../objects";
import { CMap, identityCMap, parseCMap } from "./cmap";
import { encodingTable, namedEncoding, standard14, type Standard14 } from "./encodings";
import { glyphUnicode } from "./glyphs";
import { collectionUnicode, predefinedCMap, predefinedCMapCollection, systemInfo } from "./predefined";
import { cffPresence, glyfPresence, type1Presence, type GlyphPresence } from "./presence";
import type { Type1Program } from "./type1";
import { programPermission, type EmbeddingPermission } from "./license";
import { FontProgramCache, cffEncodingNames, sfntUnicodes, symbolicTrueTypeGlyph, trueTypeGlyphOfName, type FontProgram } from "./program";
import { namedOpenTypeGlyphs, pdfiumGlyphs, pdfjsGlyphs, popplerGlyphs, type SimpleTrueType } from "./viewers";
import type { Sfnt } from "./sfnt";
import type { Cff } from "./cff";
import { type3Program, type Type3Program } from "./type3";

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
  /**
   * 字の上下の範囲（文字空間：字の大きさ 1 あたり。ベースラインが 0）。字の枠・行の高さ・キャレットに使う。
   * Type 3 のほかは、どの書体も上 0.8・下 -0.2（書体ごとの値は当てにならない）。Type 3 はグリフ空間が自由なので
   * （FontMatrix が 0.001 倍とは限らず、字の大きさ 1 が字の高さを表さない）、/FontBBox か字幅から求める。
   */
  readonly ascent: number;
  readonly descent: number;
  readonly vertical: boolean;
  /** フォントのプログラムが埋め込まれているか */
  readonly embedded: boolean;
  /** 埋め込まれたプログラムのライセンスの印（fsType）。プログラム・印がなければ null */
  readonly permission: EmbeddingPermission | null;
  /** 字幅を標準14書体の表から取ったとき、その書体名 */
  readonly standard14: string | null;
  /** 読めなかったこと・推測したこと */
  readonly problems: readonly string[];
  /** 文字列を、コードごとのグリフに分ける */
  decode(bytes: Uint8Array): FontGlyph[];
  /** このグリフの字形が、フォントにあるか（編集で新しく書く字は、字形のあるものに限る） */
  presence(glyph: FontGlyph): GlyphPresence;
  /**
   * このグリフの字幅が、フォントの辞書に書かれているか（/Widths の範囲・/W・標準14書体の表）。書かれていない
   * コードの幅は MissingWidth・/DW で、字形の本当の幅とは限らない（部分集合のフォントは、使った字の幅しか書かない）。
   */
  widthDeclared(glyph: FontGlyph): boolean;
  /**
   * 埋め込まれていない、標準14書体と同じ字幅の書体（Arial・Times New Roman など）の、このグリフの本当の字幅（標準14書体の
   * 表。辞書に書いた字幅とは別）。辞書の英数字の幅が表と合わない（幅を変えた書体）か、分からなければ null
   */
  readonly namedWidth?: (glyph: FontGlyph) => number | null;
  /**
   * 表示するソフト（poppler・pdf.js。font/viewers.ts）が、このグリフのコードに、こちらの読み取り（trueType.glyph）と
   * 同じ字形を描くか。ソフトごとに引き方の違う、単純な TrueType・OpenType でだけ false になりうる。編集で新しく書く
   * コードは、これが true のものに限る（違えば、打った字が別の字形や空白で描かれる）
   */
  drawnAlike(glyph: FontGlyph): boolean;
  /**
   * TrueType の輪郭（glyf）を埋め込んだフォントなら、そのプログラムと、コードを描くグリフの番号（表示するソフトと同じ
   * 道筋で引く。§9.6.5.4・§9.7.4.2）。ほかは null。字形を足す（Phase 3）ときの取り寄せ元・足す先に使う。
   */
  readonly trueType: { readonly sfnt: Sfnt; glyph(glyph: FontGlyph): number } | null;
  /** CFF のプログラム（FontFile3 の Type1C・CIDFontType0C や OpenType の中の CFF）を埋め込んだフォントなら、そのプログラムとコードのグリフ番号 */
  readonly cff: { readonly cff: Cff; readonly openType?: Sfnt; glyph(glyph: FontGlyph): number } | null;
  /** Type 1 のプログラム（FontFile）を埋め込んだ単純フォントなら、そのプログラムとコードのグリフ名（名前がなければ null） */
  readonly type1: { readonly program: Type1Program; glyph(glyph: FontGlyph): string | null } | null;
  /** Type 3 の文字コードからグリフ名。手本にできる字だけ、要求されたときに輪郭を読む */
  readonly type3?: Type3Program | null;
  /** Identity 以外で、代わりの読み方に頼らず読めた Encoding の CMap。共有しているので変更しない */
  readonly cidCodes?: CMap;
  /** Identity で、Unicode と埋め込みの字形番号がありうる2バイトのコード（昇順）。字幅・字形の確認は別に要る。 */
  readonly identityCandidates?: () => Iterable<number>;
}

const DEFAULT_MATRIX = [0.001, 0, 0, 0.001, 0, 0] as const;

/** 同じ文書の中でフォントを使い回す（参照ごと。直接置かれた辞書は辞書ごと）。 */
export class FontLoader {
  private readonly byRef = new Map<string, PdfFont>();
  private readonly byDict = new WeakMap<PdfDict, PdfFont>();
  private readonly refs = new WeakMap<PdfFont, PdfRef>();
  private readonly programs: FontProgramCache;

  constructor(private readonly doc: PdfDocument) {
    this.programs = new FontProgramCache(doc);
  }

  reuseInspection(source: FontProgramCache): void {
    this.programs.reuseInspection(source);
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
    if (key) {
      this.byRef.set(key, loaded);
      this.refs.set(loaded, font as PdfRef);
    } else if (dict instanceof PdfDict) this.byDict.set(dict, loaded);
    return loaded;
  }

  /** 間接オブジェクトの辞書から読んだフォントなら、その参照（直接置かれた辞書なら null） */
  refOf(font: PdfFont): PdfRef | null {
    return this.refs.get(font) ?? null;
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
    const mapped = known(toUnicode?.get(c));
    if (mapped !== undefined) return mapped;
    const byName = names[c] ? glyphUnicode(names[c]!, dingbats) : "";
    if (byName || !ofGlyph || !glyphOfCode) return byName;
    const gid = glyphOfCode(c);
    return gid ? ofGlyph(gid) : "";
  };
  const glyphs = Array.from({ length: 256 }, (_, c): FontGlyph => ({ code: c, length: 1, unicode: unicode(c), width: widths[c]!, space: c === 32 }));

  // 字形の有無。コードからグリフへの道筋は、表示するソフトと同じ（§9.6.5）：Type 1・CFF はグリフ名、
  // TrueType は名前（エンコーディングがあるとき）か、コード（記号のフォント）で cmap を引く
  const charProcs = kind === "Type3" ? asDict(doc.resolve(dict.get("CharProcs"))) : null;
  const cffGids = program && program.format !== "Type1" && program.cff?.glyphNames ? new Map(program.cff.glyphNames.map((n, gid) => [n, gid] as const)) : null;
  const presence = (g: FontGlyph): GlyphPresence => {
    const c = g.code;
    const glyphName = names[c] ?? "";
    if (kind === "Type3") return charProcs && glyphName ? (charProcs.get(glyphName) !== undefined ? "present" : "missing") : "unknown";
    if (!embedded) return glyphName || unicode(c) ? "external" : "unknown";
    if (!program) return "unknown";
    if (program.format === "Type1") return glyphName ? type1Presence(program.type1)(glyphName) : "missing";
    if (program.format === "CFF" || (program.cff && !glyfPresence(program.sfnt))) {
      const cff = program.cff!;
      if (!cffGids) return "unknown"; // CID-keyed の CFF を単純フォントに使ったもの
      return glyphName ? cffPresence(cff)(cffGids.get(glyphName) ?? 0) : "missing";
    }
    const glyf = glyfPresence(program.sfnt);
    if (!glyf) return "unknown";
    return glyf(trueTypeGid(g));
  };
  /** TrueType のコードのグリフ番号：名前で（エンコーディングがあるとき）か、コードで（記号のフォント）cmap を引く */
  const trueTypeGid = (g: FontGlyph): number => {
    if (!sfnt) return 0;
    const glyphName = names[g.code] ?? "";
    return glyphOfCode ? glyphOfCode(g.code) : glyphName ? trueTypeGlyphOfName(sfnt, glyphName) || symbolicTrueTypeGlyph(sfnt)?.(g.code) || 0 : 0;
  };
  const matrix = kind === "Type3" ? fontMatrix(doc, dict, problems) : DEFAULT_MATRIX;
  const firstChar = first !== null && Number.isInteger(first) ? first : 0;
  const declared = (c: number) => {
    if (Array.isArray(list)) return c >= firstChar && c < firstChar + list.length && num(doc.resolve(list[c - firstChar]!)) !== null;
    return usedStandard && std!.widths.has(names[c] ?? "");
  };

  // 表示するソフトの引き方（単純な TrueType のフォント）。読み取りと食い違うコードを、初めて聞かれたときに求める
  let alike: boolean[] | null = null;
  const openType = program?.format === "OpenType" && program.cff && cffGids ? program : null;
  const drawnAlike = (g: FontGlyph): boolean => {
    if (openType && cffGids) {
      if (!alike) {
        const views = namedOpenTypeGlyphs(simpleTrueTypeInput(doc, dict, openType.sfnt), openType.cff!, kind === "TrueType");
        alike = names.map((n, c) => views.every((v) => v[c] === cffGids.get(n)));
      }
      return alike[g.code] ?? false;
    }
    if (kind !== "TrueType" || !sfnt || !glyfPresence(sfnt)) return true;
    if (!alike) {
      const input = simpleTrueTypeInput(doc, dict, sfnt, toUnicode ? (c) => toUnicode.get(c) : null);
      // PDFium（Chrome）がプログラムを開かない書体は、どの字も代わりの書体で描かれる（打った字だけが違って見えはしない）
      const [poppler, pdfjs, pdfium] = [popplerGlyphs(input), pdfjsGlyphs(input), pdfiumGlyphs(input)];
      alike = glyphs.map((x) => {
        const ours = trueTypeGid(x);
        return ours === poppler[x.code] && ours === pdfjs[x.code] && (!pdfium || ours === pdfium[x.code]);
      });
    }
    return alike[g.code] ?? true;
  };

  // 名前の書体と、辞書の幅の書体が同じか：幅の書いてある英数字がどれも表と合う（使っていない字の 0 は数えない。丸めの差は許す）
  let metric: boolean | null = null;
  const sameMetrics = () =>
    (metric ??= (() => {
      const known = glyphs.filter((g) => /^[A-Za-z0-9]$/.test(g.unicode) && declared(g.code) && g.width > 0 && std!.widths.has(names[g.code] ?? ""));
      return known.length > 0 && known.every((g) => Math.abs(g.width - std!.widths.get(names[g.code]!)!) <= 5);
    })());

  return {
    kind,
    name: baseFont,
    fontMatrix: matrix,
    ...(kind === "Type3" ? type3Extent(doc, dict, matrix, widths) : NOMINAL_EXTENT),
    ...(charProcs ? { type3: type3Program(doc, charProcs, matrix, widths, names) } : {}),
    vertical: false,
    embedded,
    permission: program ? programPermission(program) : null,
    standard14: usedStandard ? std!.name : null,
    problems,
    decode: (bytes) => Array.from(bytes, (b) => glyphs[b]!),
    presence,
    widthDeclared: (g) => declared(g.code),
    ...(std && !embedded ? { namedWidth: (g: FontGlyph) => (sameMetrics() ? std.widths.get(names[g.code] ?? "") ?? null : null) } : {}),
    drawnAlike,
    trueType: sfnt && program?.format === "TrueType" && glyfPresence(sfnt) ? { sfnt, glyph: trueTypeGid } : null,
    cff: (program?.format === "CFF" || program?.format === "OpenType") && program.cff && cffGids ? { cff: program.cff, ...(openType ? { openType: openType.sfnt } : {}), glyph: (g: FontGlyph) => cffGids.get(names[g.code] ?? "") ?? 0 } : null,
    type1: program?.format === "Type1" ? { program: program.type1, glyph: (g: FontGlyph) => names[g.code] || null } : null,
  };
}

/**
 * 単純な TrueType のフォントの辞書から、表示するソフトの規則（font/viewers.ts）に渡す値。toUnicode を省くと、辞書の
 * /ToUnicode を読む
 */
export function simpleTrueTypeInput(doc: PdfDocument, dict: PdfDict, sfnt: Sfnt, toUnicode?: ((code: number) => string | undefined) | null): SimpleTrueType {
  const descriptor = asDict(doc.resolve(dict.get("FontDescriptor")));
  const encoding = doc.resolve(dict.get("Encoding"));
  let differences: Map<number, string> | null = null;
  if (encoding instanceof PdfDict) {
    const diff = doc.resolve(encoding.get("Differences"));
    if (Array.isArray(diff)) {
      differences = new Map();
      let code = -1;
      for (const item of diff) {
        const v = doc.resolve(item);
        if (typeof v === "number") code = Number.isInteger(v) ? v : -1;
        else if (v instanceof PdfName && code >= 0) differences.set(code++, v.name);
      }
    }
  }
  return {
    sfnt,
    flags: (descriptor ? num(doc.resolve(descriptor.get("Flags"))) : null) ?? 0,
    baseEncoding: encoding instanceof PdfName ? encoding.name : encoding instanceof PdfDict ? name(doc.resolve(encoding.get("BaseEncoding"))) : null,
    differences,
    toUnicode: toUnicode === undefined ? readToUnicode(doc, dict) : toUnicode,
    toUnicodeKey: dict.get("ToUnicode") !== undefined,
    encodingDict: encoding instanceof PdfDict,
    firstChar: num(doc.resolve(dict.get("FirstChar"))),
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

const NOMINAL_EXTENT = { ascent: 0.8, descent: -0.2 } as const;

/**
 * Type 3 の字の上下の範囲（文字空間）。/FontBBox（§9.6.4。グリフ空間）を FontMatrix で移したもの。FontBBox が
 * ない・つぶれている・字幅とかけ離れている（[0 0 0 0] や [0 0 1 1] のような形だけのものが多い）ときは、字幅から見積もる：
 * 字の高さ（em）は平均の字幅のおよそ 2 倍で、グリフ空間は上が正、ベースラインの上 0.8・下 0.2 とみなす。
 */
function type3Extent(doc: PdfDocument, dict: PdfDict, m: readonly number[], widths: readonly number[]): { ascent: number; descent: number } {
  const [, b, , d, , f] = m as [number, number, number, number, number, number];
  let sum = 0;
  let count = 0;
  for (const w of widths) {
    if (w > 0 && Number.isFinite(w)) {
      sum += w;
      count++;
    }
  }
  const em = count > 0 ? (2 * sum) / count : 0; // グリフ空間
  const estimated = em > 0 && d !== 0 ? [-0.2 * em * d + f, 0.8 * em * d + f] : null;
  const box = doc.resolve(dict.get("FontBBox"));
  const n = Array.isArray(box) ? box.slice(0, 4).map((x) => num(doc.resolve(x))) : [];
  let declared: number[] | null = null;
  if (n.length === 4 && n.every((x): x is number => x !== null && Number.isFinite(x))) {
    const [x0, y0, x1, y1] = n as [number, number, number, number];
    declared = [x0 * b + y0 * d + f, x1 * b + y0 * d + f, x0 * b + y1 * d + f, x1 * b + y1 * d + f];
  }
  const range = (ys: readonly number[]) => ({ ascent: Math.max(...ys), descent: Math.min(...ys) });
  const height = (ys: readonly number[]) => Math.max(...ys) - Math.min(...ys);
  if (declared && height(declared) > 0) {
    if (!estimated) return range(declared);
    const ratio = height(declared) / height(estimated);
    if (ratio > 0.4 && ratio < 4) return range(declared);
  }
  if (estimated && height(estimated) > 0) return range(estimated);
  return NOMINAL_EXTENT;
}

// ---- 合成フォント（§9.7） --------------------------------------------------

function compositeFont(doc: PdfDocument, dict: PdfDict, programs: FontProgramCache): PdfFont {
  const problems: string[] = [];
  const baseFont = name(doc.resolve(dict.get("BaseFont"))) ?? "";
  const cmap = encodingCMap(doc, dict.get("Encoding"), problems, 0);
  const encoding = name(doc.resolve(dict.get("Encoding")));
  const custom = problems.length === 0 && encoding !== "Identity-H" && encoding !== "Identity-V";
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
  // 範囲が多い書体では、字のないところでも毎回すべての範囲を探すと重い。順に並び、重ならない範囲だけ二分する。
  // 一つずつ書いた幅が先、範囲が重なれば後の指定が先（順番が不規則な入力も前と同じ形で読む）。
  const orderedWidths = wRanges.length >= 16 && wRanges.every(([lo, hi], i) => lo <= hi && (i === 0 || wRanges[i - 1]![1] < lo));
  const listedWidth = (cid: number): number | undefined => {
    const v = w.get(cid);
    if (v !== undefined) return v;
    if (orderedWidths) {
      let lo = 0;
      let hi = wRanges.length;
      if (!(cid >= wRanges[lo]![0] && cid <= wRanges[hi - 1]![1])) return undefined;
      while (lo < hi) {
        const mid = lo + Math.floor((hi - lo) / 2);
        const range = wRanges[mid]!;
        if (cid < range[0]) hi = mid;
        else if (cid > range[1]) lo = mid + 1;
        else return range[2];
      }
    } else {
      for (let i = wRanges.length - 1; i >= 0; i--) if (cid >= wRanges[i]![0] && cid <= wRanges[i]![1]) return wRanges[i]![2];
    }
    return undefined;
  };
  const widthOf = (cid: number) => listedWidth(cid) ?? dw;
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

  // Unicode（§9.10.2）：ToUnicode、なければ CID から。ただし Unicode の CMap（Uni*-UCS2・-UTF16）のコードは、
  // 書き手が書いた Unicode そのもの：CID を経ると、CMap にないコード（.notdef）の字や、同じ字形を使う別の字
  // （U+0300 と U+0060 など）が失われるので、コードを字にする（制御文字・対にならないサロゲートなどは CID から）。
  // 私用領域のコードは意味が決まっていない（HKSCS などの古い割り当て）ので CID の字を先にし、なければコードの字。
  const unicodeCodes = cmap.name !== null && UNICODE_CMAP.test(cmap.name);
  // CID からは：TrueType・OpenType のプログラムがあれば、描くグリフに
  // フォント自身が与える Unicode（cmap）を先に（/CIDSystemInfo が文字集合を名乗っても、CID がグリフ番号のままの
  // フォントが多い）。次に文字集合の CID → Unicode（Adobe-Japan1-UCS2 など）。文字集合は、CID-keyed の CFF なら
  // その ROS、次に CMap の文字集合（cmapCollection）、なければ CIDFont の /CIDSystemInfo。最後に CFF のグリフ名。
  const toUnicode = loadToUnicode(doc, dict, problems);
  const program = embedded && cidFont ? programs.load(descriptor, problems) : null;
  const mapping = program && cidFont ? cidToGid(doc, cidFont, program, problems) : null;
  const gidOf = mapping?.glyph ?? null;
  const fromProgram = program && gidOf ? cidUnicodes(program, gidOf) : null;
  const cff = program && program.format !== "Type1" ? program.cff : null;
  const collection = cff?.ros
    ? `${cff.ros.registry}-${cff.ros.ordering}`
    : cmapCollection(doc, dict.get("Encoding"), 0) ?? (cidFont ? systemInfo(doc, cidFont.get("CIDSystemInfo")) : null);
  const fromCollection = collection ? collectionUnicode(collection) : null;
  if (fromCollection === undefined) problems.push(`CID → Unicode of ${collection} is not loaded`);
  const sources = (program?.format === "TrueType" || program?.format === "OpenType" ? [fromProgram, fromCollection] : [fromCollection, fromProgram])
    .filter((f): f is (cid: number) => string => typeof f === "function");
  if (!toUnicode && sources.length === 0) problems.push(`no /ToUnicode, and no Unicode for the CIDs${collection ? ` of ${collection}` : ""}`);
  const cidUnicode = (cid: number) => {
    for (const f of sources) {
      const u = f(cid);
      if (u) return u;
    }
    return "";
  };

  const unicodeOf = (code: number, cid: number, written: string | null) =>
    known(toUnicode?.get(code)) ?? (written && !PRIVATE_USE.test(written) ? written : cidUnicode(cid) || written || "");

  // 字形の有無：CID からグリフ番号（CIDFontType2 は /CIDToGIDMap、CID-keyed の CFF は文字集合）を引いて、字形を見る
  const presence = (g: FontGlyph): GlyphPresence => {
    if (g.cid === undefined) return "unknown";
    // CID 0 は .notdef（CMap が対応を持たないコードもここに来る）
    if (g.cid === 0) return "missing";
    if (!embedded) return cidFont ? "external" : "unknown";
    if (!program || !gidOf || program.format === "Type1") return "unknown";
    const gid = gidOf(g.cid);
    const glyf = program.format === "CFF" ? null : glyfPresence(program.sfnt);
    if (glyf) return glyf(gid);
    return program.cff ? cffPresence(program.cff)(gid) : "unknown";
  };
  // 字幅：/W にあるか、プログラム（TrueType・OpenType の hmtx）の送り幅が辞書の幅（/DW）と合う
  const sfnt = program && (program.format === "TrueType" || program.format === "OpenType") ? program.sfnt : null;
  const widthDeclared = (g: FontGlyph): boolean => {
    if (g.cid === undefined) return false;
    if (listedWidth(g.cid) !== undefined) return true;
    if (!embedded) return cidFont !== null && cidFont.get("W") === undefined; // 幅を書いていないフォント：すべて /DW
    const advance = sfnt && gidOf ? sfnt.advance(gidOf(g.cid)) : null;
    return advance !== null && Math.abs((advance * 1000) / sfnt!.unitsPerEm - dw) <= 1;
  };

  // Identity はコード = CID だが、CID = 字形番号とは限らない。埋め込まれた
  // 部分集合で字形番号が明らかに範囲外なら、Unicode や幅を引く前に除ける。
  // 不明な Encoding を Identity と仮定したときや、外部書体には適用しない。
  const count = sfnt && glyfPresence(sfnt) ? sfnt.numGlyphs : cff?.charStrings.length;
  const identityCandidates = (encoding === "Identity-H" || encoding === "Identity-V") && mapping && count
    ? function* () {
        // コードを Unicode として書く CMap ではない。対応のない字は
        // 字幅・縦書き位置の参照が要らない（番号が飛び飛びの部分集合）。
        for (const cid of mapping.candidates(count)) if (unicodeOf(cid, cid, null)) yield cid;
      }
    : null;

  return {
    kind: "Type0",
    name: baseFont,
    fontMatrix: DEFAULT_MATRIX,
    ...NOMINAL_EXTENT,
    vertical: cmap.vertical,
    ...(custom ? { cidCodes: cmap } : {}),
    ...(identityCandidates ? { identityCandidates } : {}),
    embedded,
    permission: program ? programPermission(program) : null,
    standard14: null,
    problems,
    decode(bytes) {
      const out: FontGlyph[] = [];
      for (let i = 0; i < bytes.length; ) {
        const c = cmap.readCode(bytes, i);
        i += c.length;
        const cid = c.invalid ? cmap.notdef.get(c.code) ?? 0 : cmap.cid(c.code);
        const width = widthOf(cid);
        const written = unicodeCodes && !c.invalid ? codeText(c.code, c.length) : null;
        const glyph: FontGlyph = {
          code: c.code,
          length: c.length,
          unicode: unicodeOf(c.code, cid, written),
          width,
          space: c.length === 1 && c.code === 32,
          cid,
          ...(verticalOf ? { vertical: verticalOf(cid, width) } : {}),
        };
        out.push(glyph);
      }
      return out;
    },
    presence,
    widthDeclared,
    drawnAlike: () => true,
    trueType:
      sfnt && program?.format === "TrueType" && gidOf && glyfPresence(sfnt) ? { sfnt, glyph: (g: FontGlyph) => (g.cid === undefined ? 0 : gidOf(g.cid)) } : null,
    // CFF の字形（CID-keyed は文字集合で、名前で引く CFF は CID がそのままグリフ番号で引く。OpenType の中の CFF も）
    cff: (program?.format === "CFF" || program?.format === "OpenType") && program.cff && gidOf ? { cff: program.cff, glyph: (g: FontGlyph) => (g.cid === undefined ? 0 : gidOf(g.cid)) } : null,
    type1: null,
  };
}

/**
 * CID のグリフの Unicode を、埋め込まれたプログラムから：TrueType・OpenType は CID からグリフ番号（CIDFontType2 は
 * /CIDToGIDMap、CID-keyed の CFF は文字集合）を引いて cmap を逆に、名前で引く CFF はグリフ名から。
 * CID-keyed の CFF だけなら null（CID の文字集合の表が要る）。
 */
function cidUnicodes(program: FontProgram, gidOf: (cid: number) => number): ((cid: number) => string) | null {
  const cff = program.format === "Type1" ? null : program.cff;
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

/** CID → グリフ番号：CID-keyed の CFF は文字集合、CIDFontType2 は /CIDToGIDMap（なければ CID のまま）。§9.7.4.2 */
function cidToGid(doc: PdfDocument, cidFont: PdfDict, program: FontProgram, problems: string[]): {
  glyph: (cid: number) => number;
  candidates: (count: number) => Iterable<number>;
} {
  const cff = program.format === "Type1" ? null : program.cff;
  if (cff?.cids) {
    const byCid = new Map<number, number>();
    cff.cids.forEach((cid, gid) => {
      if (!byCid.has(cid)) byCid.set(cid, gid);
    });
    return {
      glyph: (cid) => byCid.get(cid) ?? 0,
      // 同じ Unicode の候補は最小のコードを優先する。字形番号の順とは限らない。
      candidates: () => [...byCid.keys()].filter((c) => c > 0 && c < 0x10000).sort((a, b) => a - b),
    };
  }
  if (name(doc.resolve(cidFont.get("Subtype"))) === "CIDFontType2") {
    const map = doc.resolve(cidFont.get("CIDToGIDMap"));
    if (map instanceof PdfStream) {
      let bytes: Uint8Array | null = null;
      try {
        bytes = doc.decodeStream(map);
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        problems.push(`/CIDToGIDMap cannot be decoded: ${e.message}`);
      }
      const glyph = (cid: number) => (bytes && cid * 2 + 1 < bytes.length ? (bytes[cid * 2]! << 8) | bytes[cid * 2 + 1]! : 0);
      return {
        glyph,
        *candidates(count) {
          const end = bytes ? Math.min(0x10000, Math.floor(bytes.length / 2)) : 0;
          for (let cid = 1; cid < end; cid++) {
            const gid = glyph(cid);
            if (gid > 0 && gid < count) yield cid;
          }
        },
      };
    }
  }
  return {
    glyph: (cid) => cid,
    *candidates(count) {
      for (let cid = 1; cid < Math.min(count, 0x10000); cid++) yield cid;
    },
  };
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

/** 合成フォントの /Encoding：Identity-H・Identity-V、定義済みの CMap（表 116）か、埋め込みの CMap（§9.7.5）。 */
/** 表 116 の、コードが Unicode（UCS-2・UTF-16BE）の CMap */
const UNICODE_CMAP = /^Uni(?:GB|CNS|JIS|KS)-(?:UCS2|UTF16)(?:-HW)?-[HV]$/;
const CODE_TEXT = /^[^\p{Cc}\p{Cs}\p{Noncharacter_Code_Point}]$/u;
const PRIVATE_USE = /^\p{Co}$/u;

/** Unicode の CMap のコード（2バイトか、4バイトのサロゲート対）の字。字にならなければ null */
function codeText(code: number, length: number): string | null {
  const s = length === 2 ? String.fromCharCode(code) : length === 4 ? String.fromCharCode(Math.floor(code / 0x10000), code % 0x10000) : "";
  return CODE_TEXT.test(s) ? s : null;
}

/** CMap の文字集合（§9.10.2）：定義済みならその文字集合、埋め込みなら /CIDSystemInfo、なければ /UseCMap の先の */
function cmapCollection(doc: PdfDocument, obj: PdfObject | undefined, depth: number): string | null {
  const value = doc.resolve(obj);
  if (value instanceof PdfName) return predefinedCMapCollection(value.name);
  if (value instanceof PdfStream && depth < 8) return systemInfo(doc, value.dict.get("CIDSystemInfo")) ?? cmapCollection(doc, value.dict.get("UseCMap"), depth + 1);
  return null;
}

function encodingCMap(doc: PdfDocument, obj: PdfObject | undefined, problems: string[], depth: number): CMap {
  const value = doc.resolve(obj);
  if (value instanceof PdfName) {
    if (value.name === "Identity-H" || value.name === "Identity-V") return identityCMap(value.name === "Identity-V");
    const cmap = predefinedCMap(value.name);
    if (cmap) return cmap;
    problems.push(cmap === undefined ? `predefined CMap ${value.name} is not loaded; read as Identity` : `unknown CMap ${value.name}; read as Identity`);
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

/** コード → Unicode（ToUnicode の対応） */
interface ToUnicode {
  get(code: number): string | undefined;
}

/** ToUnicode の usecmap で使われる、文字集合の CID → Unicode の CMap（Adobe-Japan1-UCS2 など） */
const TO_UNICODE_PARENT = /^(Adobe-(?:GB1|CNS1|Japan1|Korea1))-UCS2$/;

/** フォントの辞書の /ToUnicode（なければ・読めなければ null） */
export function readToUnicode(doc: PdfDocument, dict: PdfDict): ((code: number) => string | undefined) | null {
  const t = loadToUnicode(doc, dict, []);
  return t ? (code) => t.get(code) : null;
}

function loadToUnicode(doc: PdfDocument, dict: PdfDict, problems: string[]): ToUnicode | null {
  const value = doc.resolve(dict.get("ToUnicode"));
  if (value instanceof PdfStream) {
    let cmap: CMap;
    try {
      cmap = parseCMap(doc.decodeStream(value));
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      problems.push(`/ToUnicode cannot be decoded: ${e.message}`);
      return null;
    }
    // usecmap で文字集合の表を引き継ぐもの（コードを CID として引く）。書いていない対応をそこから補う
    let parent: ((cid: number) => string) | null = null;
    if (cmap.useCMap) {
      const collection = TO_UNICODE_PARENT.exec(cmap.useCMap)?.[1];
      const u = collection ? collectionUnicode(collection) : null;
      if (u === undefined) problems.push(`CID → Unicode of ${collection} is not loaded`);
      else if (u === null) problems.push(`/ToUnicode uses ${cmap.useCMap}, which is not read`);
      else parent = u;
    }
    if (cmap.unicode.size === 0 && !parent) problems.push("/ToUnicode maps nothing");
    return { get: (code) => cmap.unicode.get(code) ?? (parent?.(code) || undefined) };
  }
  if (value instanceof PdfName && (value.name === "Identity-H" || value.name === "Identity-V")) {
    // 仕様の値ではないが、2バイトのコードをそのまま UTF-16 と読む意味で書くソフトがある
    problems.push(`/ToUnicode is the name ${value.name}; codes read as UTF-16`);
    return { get: (code) => (code <= 0xffff ? String.fromCharCode(code) : undefined) };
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

const fallbacks = new WeakSet<PdfFont>();

/** 読めないフォントの代わり（fallbackFont）か */
export const isFallbackFont = (font: PdfFont): boolean => fallbacks.has(font);

/** 読めないフォントの代わり：1バイトのコード、字幅 0、Unicode なし。 */
export function fallbackFont(problem: string): PdfFont {
  const font = makeFallback(problem);
  fallbacks.add(font);
  return font;
}

function makeFallback(problem: string): PdfFont {
  return {
    kind: "Type1",
    name: "",
    fontMatrix: DEFAULT_MATRIX,
    ...NOMINAL_EXTENT,
    vertical: false,
    embedded: false,
    permission: null,
    standard14: null,
    problems: [problem],
    decode: (bytes) => Array.from(bytes, (b) => ({ code: b, length: 1, unicode: "", width: 0, space: b === 32 })),
    presence: () => "unknown",
    widthDeclared: () => false,
    drawnAlike: () => true,
    trueType: null,
    cff: null,
    type1: null,
  };
}

const name = (o: PdfObject): string | null => (o instanceof PdfName ? o.name : null);
const num = (o: PdfObject): number | null => (typeof o === "number" && Number.isFinite(o) ? o : null);
const asDict = (o: PdfObject): PdfDict | null => (o instanceof PdfDict ? o : null);
