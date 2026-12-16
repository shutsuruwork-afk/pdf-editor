// 埋め込みフォントのプログラム（§9.9）：FontFile（Type 1）・FontFile2（TrueType）・FontFile3（CFF・OpenType）。
// 宣言（どの鍵か・/Subtype）より中身を信じて形式を見分ける（宣言と違えば problems に残す）。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, PdfStream } from "../objects";
import { FontFormatError } from "./binary";
import { parseCff, type Cff } from "./cff";
import { encodingTable } from "./encodings";
import { glyphUnicode } from "./glyphs";
import { parseSfnt, type CmapSubtable, type Sfnt } from "./sfnt";
import { parseType1, type Type1Program } from "./type1";

export type FontProgram =
  | { readonly format: "Type1"; readonly type1: Type1Program }
  | { readonly format: "CFF"; readonly cff: Cff }
  | { readonly format: "TrueType" | "OpenType"; readonly sfnt: Sfnt; readonly cff: Cff | null };

interface ReadProgram {
  key: string;
  stream: unknown;
  program: FontProgram | null;
  problems: string[];
}

/** 文書の中でプログラムを使い回す（同じストリームを指すフォントが多い） */
export class FontProgramCache {
  private readonly byRef = new Map<string, ReadProgram>();
  private inspected?: Map<string, WeakRef<ReadProgram>>;

  /** 同じ初版の利用条件を検査した読み手から、すでに読んだ書体だけ引き継ぐ。
   * 使わないページの巨大な書体をこのために持ち続けない。回収されたら普通に読む。 */
  reuseInspection(source: FontProgramCache): void {
    if (this.doc !== source.doc || !this.pristine() || typeof WeakRef === "undefined") return;
    const checked = new Map<string, WeakRef<ReadProgram>>();
    for (const [ref, read] of source.byRef) {
      if (read.program && read.stream instanceof PdfStream) checked.set(ref, new WeakRef(read));
    }
    this.inspected = checked;
  }

  private pristine(): boolean {
    return !this.doc.hasChanges && !this.doc.recovered && !this.doc.isEncrypted;
  }

  constructor(private readonly doc: PdfDocument) {}

  /** フォント記述子の埋め込みプログラム。なければ null、読めなければ null と problems */
  load(descriptor: PdfDict | null, problems: string[]): FontProgram | null {
    if (!descriptor) return null;
    for (const key of ["FontFile", "FontFile2", "FontFile3"] as const) {
      const ref = descriptor.get(key);
      if (ref === undefined) continue;
      const cacheKey = ref instanceof PdfRef ? `${ref.num} ${ref.gen}` : null;
      let result = cacheKey ? this.byRef.get(cacheKey) : undefined;
      if (!result) {
        const stream = this.doc.resolve(ref);
        const prior = cacheKey ? this.inspected?.get(cacheKey)?.deref() : undefined;
        // 宣言の鍵が違うと警告も違う。同じ番号でも実体を取り替えたら読み直す。
        result = prior && prior.key === key && prior.stream === stream && this.pristine()
          ? prior : { key, stream, ...readProgram(this.doc, key, stream) };
        if (cacheKey) this.byRef.set(cacheKey, result);
      }
      problems.push(...result.problems);
      return result.program;
    }
    return null;
  }
}

function readProgram(doc: PdfDocument, key: string, stream: unknown): { program: FontProgram | null; problems: string[] } {
  const problems: string[] = [];
  if (!(stream instanceof PdfStream)) return { program: null, problems: [`${key} is not a stream`] };
  let data: Uint8Array;
  try {
    data = doc.decodeStream(stream);
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    return { program: null, problems: [`${key} cannot be decoded: ${e.message}`] };
  }
  const subtype = doc.resolve(stream.dict.get("Subtype"));
  const declared = key === "FontFile" ? "Type1" : key === "FontFile2" ? "TrueType" : subtype instanceof PdfName ? subtype.name : "";
  const format = sniff(data);
  try {
    let program: FontProgram;
    if (format === "sfnt") {
      const sfnt = parseSfnt(data);
      problems.push(...sfnt.problems);
      const table = sfnt.table("CFF ");
      let cff: Cff | null = null;
      if (table) {
        cff = parseCff(table);
        problems.push(...cff.problems);
      }
      program = { format: sfnt.version === "OTTO" ? "OpenType" : "TrueType", sfnt, cff };
    } else if (format === "CFF") {
      const cff = parseCff(data);
      problems.push(...cff.problems);
      program = { format: "CFF", cff };
    } else {
      const type1 = parseType1(data);
      problems.push(...type1.problems);
      program = { format: "Type1", type1 };
    }
    const expected = { Type1: ["Type1"], TrueType: ["TrueType"], Type1C: ["CFF"], CIDFontType0C: ["CFF"], OpenType: ["OpenType", "TrueType"] }[declared];
    if (expected && !expected.includes(program.format)) {
      problems.push(`${key}${key === "FontFile3" ? ` (${declared})` : ""} holds a ${program.format} program`);
    }
    return { program, problems };
  } catch (e) {
    if (!(e instanceof FontFormatError)) throw e;
    return { program: null, problems: [...problems, `font program not read: ${e.message}`] };
  }
}

function sniff(data: Uint8Array): "sfnt" | "CFF" | "Type1" {
  const tag = String.fromCharCode(...data.subarray(0, 4));
  if (tag === "\x00\x01\x00\x00" || tag === "true" || tag === "OTTO" || tag === "ttcf" || tag === "typ1") return "sfnt";
  if (data[0] === 1 && data[1] === 0 && data[2]! >= 4) return "CFF";
  return "Type1";
}

/**
 * フォントが言うグリフの Unicode：Unicode の cmap（(3,10)・(3,1)・(0,*)）を逆に引き、なければ post のグリフ名から。
 * 1つのグリフに複数の Unicode があれば、いちばん小さいもの。
 */
export function sfntUnicodes(sfnt: Sfnt): (gid: number) => string {
  const cached = unicodesOf.get(sfnt);
  if (cached) return cached;
  const byGlyph = new Map<number, number>();
  // (3,1)・(3,10)・(0,*) の最初の表を1つずつ（同じ種類の表を重ねて読まない）
  const kinds = new Map<string, CmapSubtable>();
  for (const c of sfnt.cmaps) {
    const kind = c.platform === 0 ? "0" : c.platform === 3 && (c.encoding === 1 || c.encoding === 10) ? `3,${c.encoding}` : null;
    if (kind && !kinds.has(kind)) kinds.set(kind, c);
  }
  for (const cmap of kinds.values()) {
    for (const [code, gid] of cmap.entries()) {
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || gid >= sfnt.numGlyphs) continue;
      const had = byGlyph.get(gid);
      if (had === undefined || code < had) byGlyph.set(gid, code);
    }
  }
  const names = sfnt.glyphNames;
  const out = (gid: number) => {
    const code = byGlyph.get(gid);
    if (code !== undefined) return String.fromCodePoint(code);
    const n = names?.[gid];
    return n ? glyphUnicode(n) : "";
  };
  unicodesOf.set(sfnt, out);
  return out;
}

const unicodesOf = new WeakMap<Sfnt, (gid: number) => string>();

/**
 * 記号の TrueType で、1バイトのコードからグリフ番号（§9.6.5.4）：(3,0) の cmap ならコードに 0xF000・0xF100・0xF200 の
 * 上位バイトを足して、(1,0) ならコードのまま引く。どちらもなければ 0。
 */
export function symbolicTrueTypeGlyph(sfnt: Sfnt): ((code: number) => number) | null {
  const c30 = sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 0);
  const c10 = sfnt.cmaps.find((c) => c.platform === 1 && c.encoding === 0);
  if (!c30 && !c10) return null;
  return (code) => {
    if (c30) {
      for (const high of [0, 0xf000, 0xf100, 0xf200]) {
        const g = c30.glyph(high | code);
        if (g) return g;
      }
    }
    return c10?.glyph(code) ?? 0;
  };
}

/**
 * 記号でない TrueType で、グリフ名からグリフ番号（§9.6.5.4）：(3,1) の cmap を名前の Unicode で、なければ (1,0) の cmap を
 * 名前の MacRoman のコードで引く。どちらにもなければ post のグリフ名。なければ 0。
 */
export function trueTypeGlyphOfName(sfnt: Sfnt, glyphName: string): number {
  const unicode = glyphUnicode(glyphName);
  const point = unicode.codePointAt(0);
  if (point !== undefined && unicode.length === (point > 0xffff ? 2 : 1)) {
    for (const c of sfnt.cmaps) {
      if (c.platform === 0 || (c.platform === 3 && (c.encoding === 1 || c.encoding === 10))) {
        const g = c.glyph(point);
        if (g) return g;
      }
    }
  }
  const c10 = sfnt.cmaps.find((c) => c.platform === 1 && c.encoding === 0);
  if (c10) {
    macRomanCodes ??= new Map(encodingTable("MacRoman").map((n, code) => [n, code] as const).filter(([n]) => n !== ""));
    const code = macRomanCodes.get(glyphName);
    const g = code === undefined ? 0 : c10.glyph(code);
    if (g) return g;
  }
  const byName = sfnt.glyphNames?.indexOf(glyphName) ?? -1;
  return byName > 0 ? byName : 0;
}

let macRomanCodes: Map<string, number> | null = null;

/** CFF の組み込みのエンコーディングを、256 個のグリフ名に（CID-keyed なら null） */
export function cffEncodingNames(cff: Cff): string[] | null {
  if (!cff.encoding || !cff.glyphNames) return null;
  const out = new Array<string>(256).fill("");
  for (const [code, gid] of cff.encoding) if (code < 256) out[code] = cff.glyphNames[gid] ?? "";
  return out;
}
