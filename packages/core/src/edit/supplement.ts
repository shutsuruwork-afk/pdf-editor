// フォントに字を足す（Phase 3）：書体のプログラムに字形を書き足し、その字を書くコードを、辞書（字幅・エンコーディング・
// ToUnicode・CIDToGIDMap・CIDSet・CharSet）に足す。書体は TrueType（単純フォント・CIDFontType2）と CFF（FontFile3 の
// Type1C・CIDFontType0C）、その両方の OpenType（§9.9）、Type 1（FontFile の単純フォント）、Type 3（CharProcs）。字形は同じ形式の
// プログラムから写す（形式が違えば、輪郭を写しかえる：outline.ts。Type 1・Type 3 はいつも輪郭から）。
//
// 前からあるコードの意味（字形・字幅・Unicode）は変えない：
// - 使うコードは、文書のどこでもこのフォントで描かれていないもの（used）で、字形のないもの。32 は使わない
//   （語間 Tw は 1 バイトのコード 32 にかかるので、新しい字の位置がずれる）。
// - 字形は、どの閲覧ソフトの道筋（§9.6.5.4：名前から (3,1) の cmap、記号のフォントはコードから (3,0)・(1,0)）でも
//   新しいグリフに着くように、プログラムの cmap・post とフォントの辞書をそろえる。
// - 書き終えたら、フォントを読み直して、足したコードのほかのすべてのコードが前と同じに読めることを確かめる。
//   合わなければ書かない（EditError）。
// フォントのプログラム・記述子・字幅の配列などは、ほかのフォントと共有されていることがあるので、変えずに新しい
// オブジェクトを作る。置き換えるのは、このフォントの辞書（と CIDFont の辞書）だけ。

import { latin1 } from "../bytes";
import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { deflate } from "../filters";
import { forbidsEditing } from "../font/license";
import { encodingTable, namedEncoding } from "../font/encodings";
import { FontLoader, simpleTrueTypeInput, type FontGlyph, type PdfFont } from "../font/font";
import { glyphNameOf } from "../font/glyphs";
import { parseCMap } from "../font/cmap";
import { parseSfnt, type Sfnt } from "../font/sfnt";
import { appendTrueTypeGlyphs, type GlyphToAdd } from "../font/truetype-write";
import { appendCffGlyphs, type CffGlyphToAdd } from "../font/cff-write";
import { appendOpenTypeGlyphs } from "../font/opentype-write";
import { cffGlyphOutline, trueTypeGlyphOutline, type GlyphOutline } from "../font/outline";
import { parseType1, type Type1Program } from "../font/type1";
import { namedOpenTypeGlyphs, macRomanCode, pdfiumCmap, pdfiumGlyphs, pdfjsCmap, pdfjsGlyphs, popplerCmap, popplerGlyphs, type SimpleTrueType } from "../font/viewers";
import { type1GlyphOutline } from "../font/type1-charstring";
import { appendType1Glyphs } from "../font/type1-write";
import { writeType3Glyph } from "../font/type3";
import { parseCff, type Cff } from "../font/cff";
import { cffEncodingNames, trueTypeGlyphOfName } from "../font/program";
import { runType2 } from "../font/type2";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
import type { Change } from "./editor";
import { EditError } from "./patch";
import { CompositeCodes, withWidths, writeByteUnicode } from "./composite-codes";
import { codeBytes } from "./encode";

/**
 * 字形の取り寄せ元のグリフ：TrueType の輪郭（glyf）を持つフォントか、CFF のフォントの、グリフ番号。または、形を
 * 合わせた字形そのもの（似た書体から作ったもの：similar.ts）
 */
export type SourceGlyph =
  | { readonly format: "TrueType"; readonly sfnt: Sfnt; readonly gid: number; readonly own?: boolean }
  | { readonly format: "CFF"; readonly cff: Cff; readonly gid: number; readonly own?: boolean }
  /** Type 1：gid は CharStrings の並びでの番号、name はグリフ名 */
  | { readonly format: "Type1"; readonly program: Type1Program; readonly gid: number; readonly name: string; readonly own?: boolean }
  | { readonly format: "outline"; readonly outline: GlyphOutline; readonly own?: undefined };
// own：字形は足す先のフォント自身のプログラムにある（ほかのフォントの辞書と共有しているプログラム）。字形は書き足さず、
// コード・字幅・Unicode だけを足す

/** 足す字と、その字形の取り寄せ元 */
export interface FontAddition {
  readonly text: string;
  readonly glyph: SourceGlyph;
}

export interface ExtendedFont {
  /** 置き換えたオブジェクト（フォントの辞書など）。新しく作ったオブジェクトは含まない */
  readonly changes: readonly Change[];
  /** 足した字を書くコード（文字列に書くバイト列） */
  readonly codes: ReadonlyMap<string, Uint8Array>;
}

const asDict = (o: PdfObject | undefined | null): PdfDict | null => (o instanceof PdfDict ? o : null);
const nameOf = (o: PdfObject | undefined | null): string | null => (o instanceof PdfName ? o.name : null);
const numberOf = (o: PdfObject | undefined | null): number | null => (typeof o === "number" && Number.isFinite(o) ? o : null);

/**
 * 書体 fontRef に字を足す。used は、文書の中でこのフォントで描かれているコード。
 * 足したオブジェクトは文書に書いてある（changes は setObject で当てる前のもの。当てるのは呼ぶ側）。
 * 足せなければ EditError。
 */
export function extendFont(doc: PdfDocument, fontRef: PdfRef, additions: readonly FontAddition[], used: ReadonlySet<number>): ExtendedFont {
  const dict = asDict(doc.resolve(fontRef));
  if (!dict) throw new EditError("the font is not a dictionary");
  const subtype = nameOf(doc.resolve(dict.get("Subtype")));
  if (additions.length === 0) return { changes: [], codes: new Map() };
  if (new Set(additions.map((a) => a.text)).size !== additions.length) throw new EditError("a character is added twice");
  for (const a of additions) {
    const p = a.text.codePointAt(0);
    if (p === undefined || a.text.length !== (p > 0xffff ? 2 : 1)) throw new EditError("only single characters are added");
  }
  const before = new FontLoader(doc).load(fontRef);
  if (forbidsEditing(before.permission)) throw new EditError("the font's licence forbids editing documents with it");
  let result: { changes: Change[]; codes: Map<string, Uint8Array>; added: Set<number>; check?: (after: PdfFont) => void };
  if (subtype === "TrueType" || subtype === "Type1" || subtype === "MMType1") result = extendSimple(doc, fontRef, dict, additions, used);
  else if (subtype === "Type3") result = extendType3(doc, fontRef, dict, before, additions, used);
  else if (subtype === "Type0") result = extendComposite(doc, fontRef, dict, before, additions, used);
  else throw new EditError(`fonts of type ${subtype ?? "?"} are not extended yet`);

  // 当てて読み直し、前からのコードが同じに読めるかを確かめる（合わなければ戻す）
  const viewersBefore = subtype === "TrueType" && before.trueType ? simpleTrueTypeInput(doc, dict, before.trueType.sfnt) : null;
  const undo = result.changes.map((c) => [c.ref, doc.getObject(c.ref.num, c.ref.gen)] as const);
  for (const c of result.changes) doc.setObject(c.ref, c.after);
  try {
    const after = new FontLoader(doc).load(fontRef);
    const problem = compareFonts(before, after, result.added, subtype === "Type0", used);
    if (problem) throw new EditError(`extending the font would change it: ${problem}`);
    result.check?.(after);
    const afterDict = asDict(doc.resolve(fontRef));
    if (viewersBefore && after.trueType && afterDict) {
      const added = new Map([...result.added].map((code) => [code, after.trueType!.glyph(after.decode(Uint8Array.of(code))[0]!)] as const));
      const viewer = compareViewers(viewersBefore, simpleTrueTypeInput(doc, afterDict, after.trueType.sfnt), used, added);
      if (viewer) throw new EditError(`extending the font would change it: ${viewer}`);
    }
    if (subtype !== "Type0" && before.cff?.openType && after.cff?.openType && afterDict) {
      const from = namedOpenTypeGlyphs(simpleTrueTypeInput(doc, dict, before.cff.openType), before.cff.cff, subtype === "TrueType");
      const to = namedOpenTypeGlyphs(simpleTrueTypeInput(doc, afterDict, after.cff.openType), after.cff.cff, subtype === "TrueType");
      for (const code of used) {
        if (from.some((view, i) => view[code] !== to[i]![code])) throw new EditError(`a viewer would draw code ${code} with a different glyph`);
      }
    }
    for (const a of additions) {
      const bytes = result.codes.get(a.text)!;
      const glyphs = after.decode(bytes);
      const g = glyphs[0];
      if (glyphs.length !== 1 || !g || g.unicode !== a.text || after.presence(g) !== "present" || !after.widthDeclared(g) || !after.drawnAlike(g) ||
          (subtype === "Type3" && !after.type3?.outline(g.code))) {
        throw new EditError(`the added character ${JSON.stringify(a.text)} does not read back`);
      }
    }
  } finally {
    for (const [ref, value] of undo) if (value !== null) doc.setObject(ref, value);
  }
  return { changes: result.changes, codes: result.codes };
}

/**
 * 前からのコードの意味が変わらないか。問題があればその説明。
 * - 文書で描かれているコード（used）：字・字幅・字形の有無・幅が書いてあるかが、すべて前と同じ（見え方が変わらない）。
 * - 描かれていないコード：意味は変わってよい（見え方には出ない）が、書ける字（字形があり幅が書いてある）になるなら、
 *   その幅は字形の本当の送り幅（でなければ、この編集器が後でその字を違う幅で書いてしまう）。
 */
function compareFonts(before: PdfFont, after: PdfFont, added: ReadonlySet<number>, twoByte: boolean, used: ReadonlySet<number>): string | null {
  const same = (a: FontGlyph, b: FontGlyph) => a.code === b.code && a.length === b.length && a.unicode === b.unicode && a.width === b.width && a.cid === b.cid;
  const writable = (f: PdfFont, g: FontGlyph) => f.presence(g) === "present" && f.widthDeclared(g) && f.drawnAlike(g);
  /** 字形の本当の送り幅（字の大きさ 1000 あたり） */
  const advanceOf = (g: FontGlyph): number | null => {
    if (after.trueType) {
      const a = after.trueType.sfnt.advance(after.trueType.glyph(g));
      return a === null ? null : (a * 1000) / after.trueType.sfnt.unitsPerEm;
    }
    if (after.cff) {
      const cff = after.cff.cff;
      const gid = after.cff.glyph(g);
      const p = cff.privates[cff.fdOf(gid)];
      const cs = cff.charStrings[gid];
      if (!p || !cs) return null;
      try {
        return runType2(cs, { localSubrs: p.localSubrs, globalSubrs: cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX }).width * (cff.fontMatrices[cff.fdOf(gid)] ?? cff.fontMatrix)[0]! * 1000;
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        return null;
      }
    }
    if (after.type1) {
      const name = after.type1.glyph(g);
      if (!name) return null;
      try {
        const o = type1GlyphOutline(after.type1.program, name);
        return o.advance * (after.type1.program.fontMatrix ?? [0.001])[0]! * 1000;
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        return null;
      }
    }
    return null;
  };
  /** コードの着くグリフ（番号か名前。前からのグリフの番号・名前は、足しても変わらない） */
  const glyphOf = (f: PdfFont, g: FontGlyph): number | string | null => (f.trueType ? f.trueType.glyph(g) : f.cff ? f.cff.glyph(g) : f.type1 ? f.type1.glyph(g) : f.type3?.name(g.code) ?? null);
  const codes: number[] = [];
  const lengths: number[] = [];
  if (before.cidCodes) {
    if (!after.cidCodes || before.vertical !== after.vertical) return "the CMap changed its writing mode or cannot be read";
    // 同じ数でも、可変長の CMap ではバイトの数が違う。CID を引く・使っている全コードを実際の長さで読み直す。
    const mapped = new Set(used);
    for (const table of [before.cidCodes.cids, before.cidCodes.notdef, after.cidCodes.cids, after.cidCodes.notdef]) {
      const entries = table.entries();
      if (!entries) return "the CMap cannot be checked completely";
      for (const [c] of entries) mapped.add(c);
    }
    for (const c of mapped) {
      const ns = before.cidCodes.lengths(c);
      if (!ns.length && used.has(c)) {
        // 壊れた入力の切り方（§9.7.6.3）も保つ。範囲外の使用済みコードは候補にしない。
        for (let n = 1; n <= 4; n++) if (c < 256 ** n && before.cidCodes.readCode(codeBytes(c, n), 0).length === n) ns.push(n);
        if (!ns.length) return "a code outside the codespace cannot be checked";
      }
      for (const n of ns) { codes.push(c); lengths.push(n); }
    }
  } else if (!twoByte) for (let c = 0; c < 256; c++) codes.push(c);
  else {
    for (let c = 0; c < 0x10000; c++) codes.push(c);
    for (const c of used) if (c >= 0x10000) codes.push(c);
  }
  // 合成フォントで、文書の描かないコードが、前と同じに読め（字・字幅・CID）、前からある同じ字形に着くなら、確かめは
  // 前と変わらない：字形を足すとき、前からの字形のデータと送り幅は変えない（書き足すだけ）ので、字形の有無・字幅が
  // 書いてあるか・表示するソフトの描き方（合成フォントでは同じ）は前のまま。6 万あまりのコードのすべてで調べると、
  // 1字足すのに 1 秒かかった
  const oldGlyphs = before.trueType ? before.trueType.sfnt.numGlyphs : before.cff ? before.cff.cff.charStrings.length : null;
  const unchanged = (x: FontGlyph, y: FontGlyph): boolean => {
    if (!same(x, y)) return false;
    const [gx, gy] = [glyphOf(before, x), glyphOf(after, y)];
    return gx === gy && (typeof gx !== "number" || (oldGlyphs !== null && gx < oldGlyphs));
  };
  for (let j = 0; j < codes.length; j++) {
    const code = codes[j]!;
    if (added.has(code)) continue;
    const bytes = lengths.length ? codeBytes(code, lengths[j]!) : twoByte ? Uint8Array.of(code >> 8, code & 0xff) : Uint8Array.of(code);
    const a = before.decode(bytes);
    const b = after.decode(bytes);
    if (a.length !== b.length) return `code ${code} reads differently`;
    if (twoByte && !used.has(code) && a.every((x, i) => unchanged(x, b[i]!))) continue;
    for (let i = 0; i < a.length; i++) {
      const [x, y] = [a[i]!, b[i]!];
      if (used.has(code)) {
        if (!same(x, y)) return `code ${code}, which the document draws, reads differently`;
        if (before.presence(x) !== after.presence(y) || glyphOf(before, x) !== glyphOf(after, y)) return `the glyph of code ${code}, which the document draws, changed`;
        if (before.widthDeclared(x) !== after.widthDeclared(y)) return `the width of code ${code}, which the document draws, changed`;
      } else if (writable(after, y) && !(writable(before, x) && same(x, y))) {
        const advance = advanceOf(y);
        if (advance === null || Math.abs(advance - y.width) > 1) return `code ${code} would be written with a width that is not its glyph's`;
      }
    }
  }
  return null;
}

/**
 * 表示するソフト（poppler・pdf.js・PDFium）の規則で、文書で描かれているコードのグリフが変わらず、足したコード（added：
 * コード → 足したグリフ）が足したグリフに着くか。問題があればその説明。PDFium がプログラムを開かない（代わりの書体で
 * 描く）書体は、書いたあとも開かなければ、足した字も代わりの書体で描かれるだけなので問わない。開くかが変わるなら書かない
 */
function compareViewers(before: SimpleTrueType, after: SimpleTrueType, used: ReadonlySet<number>, added: ReadonlyMap<number, number>): string | null {
  for (const [viewer, glyphs] of [["poppler", popplerGlyphs], ["pdf.js", pdfjsGlyphs], ["PDFium", pdfiumGlyphs]] as const) {
    const [a, b] = [glyphs(before), glyphs(after)];
    if (!a || !b) {
      if (a !== b) return `${viewer} would ${b ? "start" : "stop"} using the embedded program`;
      continue;
    }
    for (const code of used) if (code < 256 && a[code] !== b[code]) return `${viewer} would draw code ${code}, which the document draws, with another glyph`;
    for (const [code, gid] of added) if (b[code] !== gid) return `${viewer} would draw glyph ${b[code]} for code ${code}, not the added glyph ${gid}`;
  }
  return null;
}

/**
 * フォントのプログラム：FontFile2（TrueType の輪郭）か、FontFile3 の Type1C・CIDFontType0C（CFF）か、CFF の輪郭の
 * OpenType（FontFile3 の OpenType、CIDFontType0C などと名乗る OpenType、FontFile2 の OpenType）か、FontFile（Type 1）
 */
type Program =
  | { readonly kind: "TrueType"; readonly key: "FontFile2" | "FontFile3"; readonly stream: PdfStream; readonly data: Uint8Array; readonly sfnt: Sfnt }
  | { readonly kind: "CFF"; readonly key: "FontFile3"; readonly stream: PdfStream; readonly data: Uint8Array; readonly cff: Cff }
  /** cff は、sfnt の CFF の表 */
  | { readonly kind: "OpenType"; readonly key: "FontFile2" | "FontFile3"; readonly stream: PdfStream; readonly data: Uint8Array; readonly sfnt: Sfnt; readonly cff: Cff }
  | {
      readonly kind: "Type1";
      readonly key: "FontFile";
      readonly stream: PdfStream;
      readonly data: Uint8Array;
      readonly type1: Type1Program;
      /** CharStrings のグリフ名の並び（グリフ番号の代わり） */
      readonly names: readonly string[];
      /** ストリームの /Length1・/Length2 */
      readonly lengths: { readonly length1?: number; readonly length2?: number };
    };

function program(doc: PdfDocument, descriptor: PdfDict): Program {
  const read = (stream: PdfStream) => {
    try {
      return doc.decodeStream(stream);
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      throw new EditError(`the font program cannot be read: ${e.message}`);
    }
  };
  /** CFF の輪郭の OpenType（sfnt の版が OTTO で、CFF の表がある） */
  const openType = (key: "FontFile2" | "FontFile3", stream: PdfStream, data: Uint8Array): Program | null => {
    if (String.fromCharCode(...data.subarray(0, 4)) !== "OTTO") return null;
    const sfnt = parseSfnt(data);
    const table = sfnt.table("CFF ");
    if (!table) throw new EditError("the OpenType program has no CFF outlines");
    return { kind: "OpenType", key, stream, data, sfnt, cff: parseCff(table) };
  };
  const ff2 = doc.resolve(descriptor.get("FontFile2"));
  if (ff2 instanceof PdfStream) {
    const data = read(ff2);
    const ot = openType("FontFile2", ff2, data);
    if (ot) return ot;
    const sfnt = parseSfnt(data);
    if (!sfnt.table("glyf")) throw new EditError("the font program has no TrueType outlines");
    return { kind: "TrueType", key: "FontFile2", stream: ff2, data, sfnt };
  }
  const ff3 = doc.resolve(descriptor.get("FontFile3"));
  const subtype = ff3 instanceof PdfStream ? nameOf(doc.resolve(ff3.dict.get("Subtype"))) : null;
  if (ff3 instanceof PdfStream && (subtype === "Type1C" || subtype === "CIDFontType0C" || subtype === "OpenType")) {
    const data = read(ff3);
    const ot = openType("FontFile3", ff3, data);
    if (ot) return ot;
    if (subtype === "OpenType" && data[0] !== 1) {
      const sfnt = parseSfnt(data);
      if (!sfnt.table("glyf")) throw new EditError("the OpenType program has no TrueType outlines");
      return { kind: "TrueType", key: "FontFile3", stream: ff3, data, sfnt };
    }
    if (data[0] !== 1) throw new EditError("the font program is not a CFF program");
    return { kind: "CFF", key: "FontFile3", stream: ff3, data, cff: parseCff(data) };
  }
  const ff1 = doc.resolve(descriptor.get("FontFile"));
  if (ff1 instanceof PdfStream) {
    const data = read(ff1);
    const type1 = parseType1(data);
    if (type1.charStrings.size === 0) throw new EditError("the Type 1 program has no glyphs");
    return { kind: "Type1", key: "FontFile", stream: ff1, data, type1, names: [...type1.charStrings.keys()], lengths: type1Lengths(doc, ff1) };
  }
  throw new EditError("the font program is neither TrueType, CFF nor Type 1");
}

/** Type 1 のプログラムのストリームの /Length1・/Length2（暗号化した部分の範囲に使う） */
function type1Lengths(doc: PdfDocument, stream: PdfStream): { length1?: number; length2?: number } {
  const n = (key: string) => {
    const v = doc.resolve(stream.dict.get(key));
    return typeof v === "number" ? v : undefined;
  };
  const [length1, length2] = [n("Length1"), n("Length2")];
  return { ...(length1 !== undefined ? { length1 } : {}), ...(length2 !== undefined ? { length2 } : {}) };
}

/**
 * 新しいプログラムのストリーム（Flate。TrueType は /Length1 に展開した長さ、Type 1 は /Length1・/Length2・/Length3 に
 * 平文・暗号化した部分・終わりの部分の長さ）と、それを指す記述子
 */
function newDescriptor(doc: PdfDocument, descriptor: PdfDict, prog: Program, data: Uint8Array, extra: Record<string, PdfObject> = {}, lengths?: Type1Lengths): PdfRef {
  const map = new Map(prog.stream.dict.map);
  for (const key of ["Filter", "DecodeParms", "Length", "DL", "F", "FFilter", "FDecodeParms"]) map.delete(key);
  map.set("Filter", new PdfName("FlateDecode"));
  if (prog.key === "FontFile2" || (prog.key === "FontFile3" && map.has("Length1"))) map.set("Length1", data.length);
  if (prog.kind === "Type1") {
    if (!lengths) throw new EditError("the Type 1 program has no lengths");
    map.set("Length1", lengths.length1);
    map.set("Length2", lengths.length2);
    map.set("Length3", lengths.length3);
  }
  // 書体のプログラムは、字を足すたびに書き直して圧縮する（大きな和文の書体で 1 回 100 ms あまり）：速い圧縮にする
  // （圧縮した大きさは 2〜4% 増える）。作ってすぐ読み直して確かめるので、展開したデータを文書に覚えさせる
  const program = new PdfStream(new PdfDict(map), deflate(data, { fast: true }), 0);
  doc.setDecoded(program, data);
  const stream = doc.createObject(program);
  const d = new Map(descriptor.map);
  d.set(prog.key, stream);
  for (const [k, v] of Object.entries(extra)) d.set(k, v);
  return doc.createObject(new PdfDict(d));
}

interface Type1Lengths {
  readonly length1: number;
  readonly length2: number;
  readonly length3: number;
}

/** プログラムの中のグリフの送り幅（字の大きさ 1000 あたり） */
function ownWidth(prog: Program, gid: number): number {
  if (prog.kind === "Type1") {
    try {
      const g = type1GlyphOutline(prog.type1, prog.names[gid] ?? "");
      return Math.round(g.advance * (prog.type1.fontMatrix ?? [0.001])[0]! * 1000 * 1000) / 1000;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      throw new EditError(`the glyph cannot be read: ${e.message}`);
    }
  }
  if (prog.kind === "TrueType") {
    const a = prog.sfnt.advance(gid);
    if (a === null) throw new EditError("the glyph has no advance");
    return Math.round(((a * 1000) / prog.sfnt.unitsPerEm) * 1000) / 1000;
  }
  const p = prog.cff.privates[prog.cff.fdOf(gid)];
  const cs = prog.cff.charStrings[gid];
  if (!p || !cs) throw new EditError("the glyph is not in the program");
  try {
    const w = runType2(cs, { localSubrs: p.localSubrs, globalSubrs: prog.cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX }).width;
    return Math.round(w * (prog.cff.fontMatrices[prog.cff.fdOf(gid)] ?? prog.cff.fontMatrix)[0]! * 1000 * 1000) / 1000;
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    throw new EditError(`the glyph cannot be read: ${e.message}`);
  }
}

/** 取り寄せ元のグリフの、形式によらない字形（outline.ts） */
/** 取り寄せ元の字形（形式によらない輪郭） */
export function glyphOutline(g: SourceGlyph): GlyphOutline {
  switch (g.format) {
    case "TrueType":
      return trueTypeGlyphOutline(g.sfnt, g.gid);
    case "CFF":
      return cffGlyphOutline(g.cff, g.gid);
    case "Type1":
      return type1GlyphOutline(g.program, g.name);
    case "outline":
      return g.outline;
  }
}

/**
 * 単純な TrueType のフォントに足すコードを、cmap のどの表にどの値で書くか。表を新しく作ると、表示するソフトが前からの
 * 字まで別の表で引くようになる（poppler は /Encoding があれば (3,1) を、pdf.js は記号でなければ (3,1) を、PDFium は
 * (3,1) を何より先に選ぶ）ので、
 * 表があれば、表示するソフト（font/viewers.ts）が引く表だけに、そのソフトが引く値で足す：名前の Unicode（このときは
 * Unicode の表のすべてに）、名前の MacRoman のコード、コード（(3,0) は 0xF000 + コード）。
 * どれでも引けなければ、post のグリフ名で引かれる。cmap がなければ作る：(3,1) に Unicode と、記号の書体なら (3,0) に
 * 0xF000 + コード
 */
function cmapKeys(prog: Program, p: { readonly code: number; readonly unicode: number; readonly name: string }, viewer: SimpleTrueType | null): { platform: number; encoding: number; code: number }[] {
  if (prog.kind !== "TrueType" || !viewer) return [];
  const cmaps = prog.sfnt.cmaps;
  if (cmaps.length === 0) return [{ platform: 3, encoding: 1, code: p.unicode }, ...((viewer.flags & 4) !== 0 ? [{ platform: 3, encoding: 0, code: 0xf000 + p.code }] : [])];
  const out: { platform: number; encoding: number; code: number }[] = [];
  const mac = macRomanCode(p.name);
  const choices = [popplerCmap(viewer), pdfjsCmap(viewer), pdfiumCmap(viewer)];
  // Unicode で引くソフトがあれば、Unicode の表のすべてに（表どうしで意味が同じなので、書体の中で食い違わないように）
  if (choices.some((c) => c.key === "unicode")) {
    cmaps.forEach((c, i) => {
      if (c.platform === 0 || (c.platform === 3 && (c.encoding === 1 || c.encoding === 10))) choices.push({ table: i, key: "unicode" });
    });
  }
  for (const choice of choices) {
    const c = cmaps[choice.table];
    if (!c) continue;
    const key = choice.key === "unicode" ? p.unicode : choice.key === "macRoman" ? (mac > 0 ? mac : null) : c.platform === 3 && c.encoding === 0 ? 0xf000 + p.code : p.code;
    if (key === null || out.some((o) => o.platform === c.platform && o.encoding === c.encoding && o.code === key)) continue;
    // 足す表は、足した値も引ける形式で書き直される（truetype-write.ts）。その値がすでに別のグリフ（部分集合で字形の
    // 空になったものなど）を指していれば上書きする：描かれているコードがそれで変わらないことは、書いたあとに確かめる
    out.push({ platform: c.platform, encoding: c.encoding, code: key });
  }
  return out;
}

/** 字形を書き足す（取り寄せ元の形式が違えば、輪郭を写しかえて：outline.ts）。返すのは新しいプログラム・グリフ番号・字の大きさ 1000 あたりの送り幅 */
function appendGlyphs(prog: Program, additions: readonly { readonly glyph: SourceGlyph; readonly name: string; readonly cid?: number; readonly codes?: GlyphToAdd["codes"] }[]): { data: Uint8Array; gids: readonly number[]; widths: readonly number[]; lengths?: Type1Lengths } {
  try {
    if (prog.kind === "Type1") {
      // 字形はいつも輪郭から（同じ Type 1 でも、charstring はサブルーチンと lenIV がフォントごとに違う）
      const r = appendType1Glyphs(prog.data, additions.map((a) => ({ name: a.name, outline: glyphOutline(a.glyph) })), prog.lengths);
      const unit = (prog.type1.fontMatrix ?? [0.001])[0]!;
      return {
        data: r.data,
        gids: additions.map((_, i) => prog.names.length + i),
        widths: r.advances.map((w) => Math.round(w * unit * 1000 * 1000) / 1000),
        lengths: { length1: r.length1, length2: r.length2, length3: r.length3 },
      };
    }
    if (prog.kind === "TrueType") {
      const glyphs: GlyphToAdd[] = additions.map((a) => ({
        ...(a.glyph.format === "TrueType" ? { source: a.glyph.sfnt, gid: a.glyph.gid } : { outline: glyphOutline(a.glyph) }),
        name: a.name,
        ...(a.codes ? { codes: a.codes } : {}),
      }));
      const r = appendTrueTypeGlyphs(prog.data, glyphs);
      return { data: r.data, gids: r.gids, widths: r.advances.map((w) => Math.round(((w * 1000) / r.unitsPerEm) * 1000) / 1000) };
    }
    const glyphs: CffGlyphToAdd[] = additions.map((a) => ({
      ...(a.glyph.format === "CFF" ? { source: a.glyph.cff, gid: a.glyph.gid } : { outline: glyphOutline(a.glyph) }),
      ...(prog.cff.ros ? { cid: a.cid! } : { name: a.name }),
    }));
    const r = prog.kind === "OpenType" ? appendOpenTypeGlyphs(prog.data, glyphs) : appendCffGlyphs(prog.data, glyphs);
    // 書き足した字形は Font DICT 0 の単位
    const unit = (prog.cff.fontMatrices[0] ?? prog.cff.fontMatrix)[0]!;
    return { data: r.data, gids: r.gids, widths: r.advances.map((w) => Math.round(w * unit * 1000 * 1000) / 1000) };
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    throw e instanceof EditError ? e : new EditError(`the glyph cannot be added: ${e.message}`);
  }
}

/** ToUnicode に対応を足した、新しいストリーム。元がなければ、足す対応だけのもの */
function toUnicodeWith(doc: PdfDocument, value: PdfObject | undefined, length: 1 | 2, entries: readonly (readonly [number, string])[]): PdfRef | null {
  const hex = (code: number) => code.toString(16).toUpperCase().padStart(length * 2, "0");
  const utf16 = (s: string) => [...s].map((ch) => {
    const p = ch.codePointAt(0)!;
    if (p <= 0xffff) return p.toString(16).toUpperCase().padStart(4, "0");
    const v = p - 0x10000;
    return ((0xd800 + (v >> 10)).toString(16) + (0xdc00 + (v & 0x3ff)).toString(16)).toUpperCase();
  }).join("");
  const block = `\n${entries.length} beginbfchar\n${entries.map(([c, s]) => `<${hex(c)}> <${utf16(s)}>`).join("\n")}\nendbfchar\n`;
  const resolved = doc.resolve(value);
  let text: string;
  if (resolved instanceof PdfStream) {
    let data: Uint8Array;
    try {
      data = doc.decodeStream(resolved);
    } catch {
      return null;
    }
    // codespace は見ない：ToUnicode はコードの値で引かれる（単純フォントに 2 バイトの codespace を宣言して、1 バイトの
    // コードで対応を書く ToUnicode が多い。読むソフトはコードの値で引く）。足す対応は、フォントのコードの長さで書く
    parseCMap(data);
    text = latin1(data);
    const end = text.lastIndexOf("endcmap");
    text = end < 0 ? text + block : text.slice(0, end) + block.slice(text[end - 1] === "\n" ? 1 : 0) + text.slice(end);
  } else if (resolved === undefined || resolved === null) {
    const space = length === 1 ? "<00> <FF>" : "<0000> <FFFF>";
    text = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n${space}\nendcodespacerange${block}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
  } else return null;
  const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
  return doc.createObject(new PdfStream(new PdfDict(new Map<string, PdfObject>([["Filter", new PdfName("FlateDecode")]])), deflate(bytes), 0));
}

// ---- 単純フォント（§9.6.5.4） ------------------------------------------------------

function extendSimple(doc: PdfDocument, fontRef: PdfRef, dict: PdfDict, additions: readonly FontAddition[], used: ReadonlySet<number>) {
  const descriptor = asDict(doc.resolve(dict.get("FontDescriptor")));
  if (!descriptor) throw new EditError("the font has no descriptor");
  const prog = program(doc, descriptor);
  const namedCff = prog.kind === "CFF" || prog.kind === "OpenType";
  if (namedCff && (!prog.cff.glyphNames || prog.cff.ros)) throw new EditError("a simple font needs a name-keyed CFF program");
  if (prog.kind === "OpenType" && prog.cff.charStrings.length !== prog.sfnt.numGlyphs) throw new EditError("the glyph counts in CFF and maxp differ");
  const flags = numberOf(doc.resolve(descriptor.get("Flags"))) ?? 0;
  const symbolic = (flags & 4) !== 0 && (flags & 32) === 0;
  if (prog.kind !== "OpenType" && (prog.kind === "TrueType") !== (nameOf(doc.resolve(dict.get("Subtype"))) === "TrueType")) throw new EditError("the font type and its program do not match");

  // 今のエンコーディング（読むときと同じ：基本の表に Differences を重ねる）。基本の表がなければ、TrueType は
  // 記号でなければ StandardEncoding、CFF は組み込みのエンコーディング（§9.6.5）
  const encoding = doc.resolve(dict.get("Encoding"));
  const encodingName = encoding instanceof PdfName ? encoding.name : encoding instanceof PdfDict ? nameOf(doc.resolve(encoding.get("BaseEncoding"))) : null;
  const baseTable = encodingName ? namedEncoding(encodingName) : namedCff || prog.kind === "Type1" ? null : symbolic ? null : "Standard";
  if (encodingName && !baseTable) throw new EditError(`unknown encoding ${encodingName}`);
  let names = baseTable ? [...encodingTable(baseTable)] : new Array<string>(256).fill("");
  if (namedCff && !encodingName) names = cffEncodingNames(prog.cff) ?? [...encodingTable("Standard")];
  if (prog.kind === "Type1" && !encodingName) names = Array.isArray(prog.type1.encoding) ? [...prog.type1.encoding] : [...encodingTable("Standard")];
  const differences: PdfObject[] = [];
  if (encoding instanceof PdfDict) {
    const diff = doc.resolve(encoding.get("Differences"));
    if (Array.isArray(diff)) {
      let code = 0;
      for (const item of diff) {
        const v = doc.resolve(item);
        differences.push(v ?? null);
        if (typeof v === "number") code = v;
        else if (v instanceof PdfName) {
          if (code >= 0 && code < 256) names[code] = v.name;
          code++;
        }
      }
    }
  }
  // TrueType の記号のフォントで基本のエンコーディングがなければ、コードで cmap を引く。ほかは名前で
  const byCode = prog.kind === "TrueType" && symbolic && !encodingName;
  // CFF は名前で字形を引く：書き足す字形の名前は、プログラムにない名前（あれば ".1" などを付ける。字は同じに読める）
  // TrueType も post の名前と重ねない（名前で引き直すソフトは、同じ名前の最初のグリフを取る：部分集合の空のグリフなど）
  const existing = new Set(namedCff ? (prog.cff.glyphNames ?? []) : prog.kind === "Type1" ? prog.names : (prog.sfnt.glyphNames ?? []));
  // 名前のなかった字形を書き足して、今まで描かなかった別のコードが急に描かれることも防ぐ。
  if (prog.kind === "OpenType") for (const c of used) if (names[c]) existing.add(names[c]!);
  const unique = (name: string) => {
    if (!existing.has(name)) return name;
    for (let k = 1; ; k++) if (!existing.has(`${name}.${k}`)) return `${name}.${k}`;
  };

  const font = new FontLoader(doc).load(fontRef);
  // 空きのコード：使われていなくて、字形がない（部分集合が番号だけ残して中身を抜いたグリフ＝空も含む）
  const free = (c: number) => {
    if (c === 32 || used.has(c)) return false;
    const presence = font.presence(font.decode(Uint8Array.of(c))[0]!);
    return presence === "missing" || presence === "empty";
  };
  // コードの選び方：字幅の配列（FirstChar〜LastChar）を広げても、間に字形のあるコードを挟まないもの（挟むと、その
  // コードの「幅が書いてある」が変わる。描かれていなければ本当の送り幅を書くが、なるべく変えない）。同じなら、基本の
  // 表がその名前を置くコード（Differences が要らない）、".1" などを付ける前の名前を置くコード、基本の表に名前のない
  // コード、大きいコードの順
  const widths0 = doc.resolve(dict.get("Widths"));
  const first0 = numberOf(doc.resolve(dict.get("FirstChar"))) ?? 0;
  if (!Number.isInteger(first0) || first0 < 0 || first0 > 255 || (Array.isArray(widths0) && widths0.length > 256)) throw new EditError("invalid simple font widths");
  let lo0 = first0;
  let hi0 = Array.isArray(widths0) ? lo0 + widths0.length - 1 : -1;
  // 幅が書かれていないのに使っているコードをまたいで /Widths を広げると、そのコードも「幅あり」になる。
  // OpenType の空きは 32 より下にもあるので、幅の抜けた空白 (32) をまたがない側から選ぶ。
  const available = (c: number) => {
    if (prog.kind === "OpenType") {
      for (const old of used) if ((c <= old && old < lo0) || (hi0 < old && old <= c)) return false;
      return c > 0;
    }
    return c >= 33;
  };
  const glyphed = [...Array(256).keys()].map((c) => font.presence(font.decode(Uint8Array.of(c))[0]!) !== "missing");
  const taken = new Set<number>();
  const plan = additions.map((a) => {
    // 自分のプログラムにある字形：その字形に着く名前（CFF は文字集合の名前、TrueType は字の名前か post の名前）
    let name: string;
    const ownGid = a.glyph.own ? a.glyph.gid : -1;
    if (a.glyph.own) {
      if (namedCff) name = prog.cff.glyphNames?.[ownGid] ?? "";
      else if (prog.kind === "Type1") name = prog.names[ownGid] ?? "";
      else {
        const sfnt = prog.sfnt;
        const candidates = [glyphNameOf(a.text), sfnt.glyphNames?.[ownGid] ?? ""];
        name = candidates.find((n) => n && trueTypeGlyphOfName(sfnt, n) === ownGid) ?? "";
      }
      if (!name || byCode) throw new EditError("the font's own glyph cannot be reached by a name");
    } else {
      name = unique(glyphNameOf(a.text));
      existing.add(name);
    }
    /** 広げると間に挟む、字形のあるコードがあるか */
    const risky = (c: number) => {
      if (hi0 < lo0) return false;
      const [from, to] = c < lo0 ? [c + 1, lo0 - 1] : [hi0 + 1, c - 1];
      for (let k = from; k <= to; k++) if (glyphed[k] && !taken.has(k)) return true;
      return false;
    };
    // 自分の字形：すでにその字形に着くコード（描かれていなくて、字幅が書かれていないもの）があれば、それ（字幅を書くだけ）
    const reach = (c: number) => {
      const g = font.decode(Uint8Array.of(c))[0]!;
      if (font.type1 && prog.kind === "Type1") return prog.names.indexOf(font.type1.glyph(g) ?? "");
      const program = font.trueType ?? font.cff;
      return program ? program.glyph(g) : 0;
    };
    // 名前を重ねないために ".1" などを付けたとき：元の名前を置くコード（その名前で引くソフトが、古い空のグリフでなく
    // 新しいグリフを描くように、そのコードを使って名前を書き換える）
    const plain = glyphNameOf(a.text);
    const mapped = a.glyph.own ? [...Array(256).keys()].find((c) => c >= 33 && !used.has(c) && !taken.has(c) && !font.widthDeclared(font.decode(Uint8Array.of(c))[0]!) && reach(c) === ownGid) : undefined;
    if (mapped !== undefined) name = names[mapped] || name;
    const code =
      mapped ??
      [...Array(256).keys()]
        .filter((c) => available(c) && free(c) && !taken.has(c))
        .sort((x, y) => Number(risky(x)) - Number(risky(y)) || Number(byCode || names[y] === name) - Number(byCode || names[x] === name) || Number(names[y] === plain) - Number(names[x] === plain) || Number(names[x] !== "") - Number(names[y] !== "") || y - x)[0] ?? -1;
    if (code < 0) throw new EditError("the font has no free character code");
    taken.add(code);
    if (hi0 < lo0) [lo0, hi0] = [code, code];
    else [lo0, hi0] = [Math.min(lo0, code), Math.max(hi0, code)];
    return { ...a, name, code, unicode: a.text.codePointAt(0)! };
  });

  // 編集のあとのフォントを、表示するソフトがどう読むか（cmap の表は増やさないので、プログラムは今のもので）
  let viewer: SimpleTrueType | null = null;
  if (prog.kind === "TrueType") {
    const before = simpleTrueTypeInput(doc, dict, prog.sfnt);
    const differences = new Map(before.differences ?? []);
    for (const q of plan) if (!byCode && names[q.code] !== q.name) differences.set(q.code, q.name);
    viewer = { ...before, differences: before.differences || differences.size > 0 ? differences : null };
  }
  const fresh = plan.filter((p) => !p.glyph.own);
  const appendedFresh: ReturnType<typeof appendGlyphs> = fresh.length === 0 ? { data: prog.data, gids: [], widths: [] } : appendGlyphs(
    prog,
    fresh.map((p) => ({
      glyph: p.glyph,
      name: p.name,
      codes: cmapKeys(prog, p, viewer),
    })),
  );
  // 書き足したものと自分の字形の、送り幅（plan の順）。書き足さなければ、プログラムはそのまま
  const appended = {
    data: fresh.length > 0 ? appendedFresh.data : null,
    widths: plan.map((p) => (p.glyph.own ? ownWidth(prog, p.glyph.gid) : appendedFresh.widths[fresh.indexOf(p)]!)),
  };

  // 字幅：FirstChar から LastChar まで。新しく覆うコードは MissingWidth（読むときの幅と同じ）。ただし字形があって
  // 文書で描かれていないコードは、その字形の送り幅（幅が書いてあれば書ける字になるので、本当の幅に）
  const widths = doc.resolve(dict.get("Widths"));
  const first = numberOf(doc.resolve(dict.get("FirstChar"))) ?? 0;
  const missing = numberOf(doc.resolve(descriptor.get("MissingWidth"))) ?? 0;
  const list = Array.isArray(widths) ? widths.map((w) => numberOf(doc.resolve(w)) ?? missing) : [];
  const last = first + list.length - 1;
  const lo = Math.min(first, ...plan.map((p) => p.code));
  const hi = Math.max(list.length > 0 ? last : 0, ...plan.map((p) => p.code));
  const covered = (c: number): number => {
    const g = font.decode(Uint8Array.of(c))[0]!;
    if (used.has(c) || font.presence(g) !== "present") return missing;
    const gid = prog.kind === "Type1" ? prog.names.indexOf(font.type1?.glyph(g) ?? "") : ((font.trueType ?? font.cff)?.glyph(g) ?? 0);
    if (gid < 0) return missing;
    try {
      return ownWidth(prog, gid);
    } catch (e) {
      if (e instanceof EditError) return missing;
      throw e;
    }
  };
  const newWidths: number[] = [];
  for (let c = lo; c <= hi; c++) newWidths.push(c >= first && c <= last ? list[c - first]! : covered(c));
  plan.forEach((p, i) => (newWidths[p.code - lo] = appended.widths[i]!));

  const map = new Map(dict.map);
  map.set("FirstChar", lo);
  map.set("LastChar", hi);
  map.set("Widths", newWidths);
  // Type 1 の CharSet（グリフ名の並び。PDF/A-1 が求める）があれば、足した名前を加える
  const extra: Record<string, PdfObject> = {};
  const charSet = doc.resolve(descriptor.get("CharSet"));
  if (charSet instanceof PdfString) extra.CharSet = new PdfString(Uint8Array.from(String.fromCharCode(...charSet.bytes) + fresh.map((p) => `/${p.name}`).join(""), (c) => c.charCodeAt(0)), false);
  if (appended.data) map.set("FontDescriptor", newDescriptor(doc, descriptor, prog, appended.data, extra, appendedFresh.lengths));
  // 名前で引くフォント：基本の表の名前と違えば Differences
  // 単純な CFF の OpenType では、どのソフトも名前から引く道を持つ。基本の表の選び方の差を避けるため、
  // 名前が基本の表と同じでも明記する。前からの /Differences はそのまま残す。
  const needs = plan.filter((p) => prog.kind === "OpenType" || (!byCode && names[p.code] !== p.name));
  if (needs.length > 0) {
    const enc = new Map<string, PdfObject>(encoding instanceof PdfDict ? encoding.map : []);
    if (encoding instanceof PdfName) enc.set("BaseEncoding", encoding);
    enc.set("Type", new PdfName("Encoding"));
    enc.set("Differences", [...differences, ...needs.flatMap((p) => [p.code, new PdfName(p.name)])]);
    map.set("Encoding", new PdfDict(enc));
  }
  if (dict.get("ToUnicode") !== undefined || byCode || prog.kind === "OpenType") {
    const ref = toUnicodeWith(doc, dict.get("ToUnicode"), 1, plan.map((p) => [p.code, p.text] as const));
    if (!ref) throw new EditError("the /ToUnicode of the font cannot be extended");
    map.set("ToUnicode", ref);
  }
  return {
    changes: [{ ref: fontRef, before: dict, after: new PdfDict(map) }],
    codes: new Map(plan.map((p) => [p.text, Uint8Array.of(p.code)] as const)),
    added: new Set(plan.map((p) => p.code)),
  };
}

// ---- Type 3（§9.6.4） -------------------------------------------------------------

/** CharProcs の辞書そのものや、参照している資源・命令列には触れない。新しい名前と命令列だけを足す */
function extendType3(doc: PdfDocument, fontRef: PdfRef, dict: PdfDict, font: PdfFont, additions: readonly FontAddition[], used: ReadonlySet<number>) {
  const program = font.type3;
  const procedures = asDict(doc.resolve(dict.get("CharProcs")));
  const encoding = doc.resolve(dict.get("Encoding"));
  const old = doc.resolve(dict.get("Widths"));
  const first = numberOf(doc.resolve(dict.get("FirstChar")));
  const bbox = doc.resolve(dict.get("FontBBox"));
  const matrix = doc.resolve(dict.get("FontMatrix"));
  if (!program || !procedures || !Array.isArray(matrix) || matrix.length !== 6 || !matrix.every((v) => numberOf(doc.resolve(v)) !== null))
    throw new EditError("the Type 3 font has no usable CharProcs or FontMatrix");
  if (!Array.isArray(old) || !old.length || first === null || !Number.isInteger(first) || first < 0 || first + old.length > 256 ||
      numberOf(doc.resolve(dict.get("LastChar"))) !== first + old.length - 1 || old.some((v) => numberOf(doc.resolve(v)) === null))
    throw new EditError("invalid Type 3 widths");
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((v) => numberOf(doc.resolve(v)) !== null))
    throw new EditError("invalid Type 3 FontBBox");
  const box = bbox.map((v) => doc.resolve(v)) as [number, number, number, number];
  const [flipX, flipY] = [box[0] > box[2], box[1] > box[3]];
  const lo = [Math.min(box[0], box[2]), Math.min(box[1], box[3])] as const;
  const hi = [Math.max(box[0], box[2]), Math.max(box[1], box[3])] as const;
  const bounds = [...lo, ...hi];
  // 形だけの範囲（例：幅 50 の字に [0 0 1 -1]）。ここを広げると Poppler が前からの字まで
  // 別の方法で描く（SplashOutputDev::type3D1 の画像キャッシュ）。[0 0 0 0] は §9.6.4 の明示的な例外。
  if (box.some((v) => v !== 0) && (hi[1] - lo[1] < program.em * 0.1 || hi[1] - lo[1] > program.em * 4))
    throw new EditError("the Type 3 FontBBox cannot be enlarged safely");

  const enc = new Map<string, PdfObject>(encoding instanceof PdfDict ? encoding.map : []);
  if (encoding instanceof PdfName) enc.set("BaseEncoding", encoding);
  const base = doc.resolve(enc.get("BaseEncoding"));
  if ((base && (!(base instanceof PdfName) || !namedEncoding(base.name))) || !(encoding instanceof PdfName || encoding instanceof PdfDict))
    throw new EditError("unknown encoding for the Type 3 font");
  const diffs = doc.resolve(enc.get("Differences"));
  if (diffs && !Array.isArray(diffs)) throw new EditError("invalid Type 3 Differences");
  const differences: PdfObject[] = Array.isArray(diffs) ? [...diffs] : [];
  const procs = new Map(procedures.map);
  const slots = Array.from({ length: 256 }, (_, c) => c);
  const names = new Set([...procs.keys(), ...slots.map((c) => program.name(c))]);
  const added = new Set<number>();
  const codes = new Map<string, Uint8Array>();
  const width = new Map<number, number>();
  let lower = first, upper = first + old.length - 1;
  // /Widths の範囲外の、幅を宣言していない既存の字をまたがない。範囲内の空き、範囲のすぐ隣の順。
  const occupied = (c: number) => used.has(c) || procs.has(program.name(c));
  const free = slots.filter((c) => c > 0 && c !== 32 && !occupied(c));
  const distance = (c: number) => Math.max(0, lower - c, c - upper);
  const safe = (c: number) => {
    for (let j = c + 1; j < lower; j++) if (occupied(j)) return false;
    for (let j = upper + 1; j < c; j++) if (occupied(j)) return false;
    return true;
  };
  for (const a of additions) {
    const code = free.filter((c) => !added.has(c) && safe(c)).sort((x, y) => distance(x) - distance(y) || y - x)[0];
    if (code === undefined) throw new EditError("the Type 3 font has no free character code");
    // Poppler は Type 3 の一文字の欧字名の幅から他の字の大きさも見積もる。初めて /Q の
    // ような名前を持たせると、前からの字の間に空白が入ることがあるので Unicode の名前にする。
    const u = a.text.codePointAt(0)!;
    const plain = u <= 0xffff ? "uni" + u.toString(16).toUpperCase().padStart(4, "0") : "u" + u.toString(16).toUpperCase();
    let name = plain;
    for (let i = 1; names.has(name); i++) name = `${plain}.${i}`;
    names.add(name);
    let written: ReturnType<typeof writeType3Glyph>;
    try {
      written = writeType3Glyph(glyphOutline(a.glyph), program);
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      throw new EditError(e.message);
    }
    lower = Math.min(lower, code);
    upper = Math.max(upper, code);
    width.set(code, written.width);
    for (let i = 0; i < 4; i++) bounds[i] = (i < 2 ? Math.min : Math.max)(bounds[i]!, written.box[i]!);
    const stream = new PdfStream(new PdfDict(new Map([["Filter", new PdfName("FlateDecode")]])), deflate(written.data), 0);
    procs.set(name, doc.createObject(stream));
    differences.push(code, new PdfName(name));
    added.add(code);
    codes.set(a.text, Uint8Array.of(code));
  }
  const map = new Map(dict.map);
  map.set("FirstChar", lower);
  map.set("LastChar", upper);
  map.set("Widths", Array.from({ length: upper - lower + 1 }, (_, i) => width.get(lower + i) ?? old[lower + i - first] ?? 0));
  // すべて 0 は範囲不明の印（§9.6.4）。前からの字の範囲を、新しい字の範囲と決めつけない
  if (box.some((v) => v !== 0)) map.set("FontBBox", [bounds[flipX ? 2 : 0]!, bounds[flipY ? 3 : 1]!, bounds[flipX ? 0 : 2]!, bounds[flipY ? 1 : 3]!]);
  map.set("CharProcs", new PdfDict(procs));
  enc.set("Differences", differences);
  map.set("Encoding", new PdfDict(enc));
  // 初めて /ToUnicode に文字を割り当てると、pdf.js は Type 3 の旧字を /Encoding の
  // グリフ名から読まなくなる。使用中の字のほか、同じ辞書で後から打てる字も守る。
  const previous = doc.resolve(dict.get("ToUnicode")) ?? null;
  if (previous !== null && !(previous instanceof PdfStream)) throw new EditError("the /ToUnicode of the Type 3 font cannot be extended");
  const entries = new Map<number, string>();
  let firstMapping = previous === null;
  if (previous) {
    try {
      const parsed = parseCMap(doc.decodeStream(previous));
      firstMapping = parsed.unicode.size === 0 && !parsed.useCMap && !previous.dict.get("UseCMap");
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      throw new EditError("the /ToUnicode of the Type 3 font cannot be read");
    }
  }
  if (firstMapping) {
    for (const code of slots) {
      if (added.has(code) || !occupied(code)) continue;
      const text = font.decode(Uint8Array.of(code))[0]?.unicode;
      if (text) entries.set(code, text); // 読めない字にコード値を当てない
    }
  }
  for (const [text, bytes] of codes) entries.set(bytes[0]!, text);
  map.set("ToUnicode", writeByteUnicode(doc, previous, entries));
  return { changes: [{ ref: fontRef, before: dict, after: new PdfDict(map) }], codes, added };
}

// ---- 合成フォント（CIDFontType0・CIDFontType2、§9.7） ------------------------------

function extendComposite(doc: PdfDocument, fontRef: PdfRef, dict: PdfDict, font: PdfFont, additions: readonly FontAddition[], used: ReadonlySet<number>) {
  const encoding = nameOf(doc.resolve(dict.get("Encoding")));
  const identityCodes = encoding === "Identity-H" || encoding === "Identity-V";
  const descendants = doc.resolve(dict.get("DescendantFonts"));
  const cidRef = Array.isArray(descendants) ? descendants[0] : undefined;
  const cidFont = asDict(doc.resolve(cidRef));
  const cidType = cidFont ? nameOf(doc.resolve(cidFont.get("Subtype"))) : null;
  if (!cidFont || (cidType !== "CIDFontType2" && cidType !== "CIDFontType0")) throw new EditError("the descendant is not a CID font");
  const descriptor = asDict(doc.resolve(cidFont.get("FontDescriptor")));
  if (!descriptor) throw new EditError("the font has no descriptor");
  const prog = program(doc, descriptor);
  // CIDFontType0 は CFF（OpenType の中の CFF も）。名前で引く CFF は、CID がそのままグリフ番号（§9.7.4.2）
  if (prog.kind === "Type1" || (prog.kind === "TrueType") !== (cidType === "CIDFontType2")) throw new EditError("the CID font and its program do not match");
  const cidKeyed = prog.kind !== "TrueType" && prog.cff.ros !== null;

  const map = doc.resolve(cidFont.get("CIDToGIDMap"));
  const identity = prog.kind !== "TrueType" || map === undefined || map === null || nameOf(map) === "Identity";
  let gidMap: Uint8Array | null = null;
  if (!identity) {
    if (!(map instanceof PdfStream)) throw new EditError("the /CIDToGIDMap cannot be read");
    try {
      gidMap = doc.decodeStream(map);
    } catch {
      throw new EditError("the /CIDToGIDMap cannot be read");
    }
  }
  const custom = identityCodes ? null : new CompositeCodes(doc, dict, font, used, gidMap);
  // CID：自分のプログラムの字形は、その字形の CID（CFF は文字集合、TrueType は Identity ならグリフ番号、表なら
  // その字形を指す CID）。書き足す字形は、CFF は文字集合の CID の後ろ（どのコードも指していない CID）、TrueType は
  // Identity ならグリフ番号、CIDToGIDMap があればその表の終わりの後ろ
  const dw = numberOf(doc.resolve(cidFont.get("DW"))) ?? 1000;
  const ownCid = (gid: number): number => {
    if (cidKeyed) return prog.cff.cids![gid] ?? -1;
    if (identity) return gid;
    for (let c = 0; c * 2 + 1 < gidMap!.length; c++) if (((gidMap![c * 2]! << 8) | gidMap![c * 2 + 1]!) === gid) return c;
    return -1;
  };
  const fresh = additions.filter((a) => !a.glyph.own);
  let cfNext = cidKeyed ? Math.max(0, ...prog.cff.cids!) + 1 : 0;
  const cffCids = fresh.map(() => {
    while (custom ? custom.has(cfNext) : used.has(cfNext)) cfNext++;
    return cfNext++;
  });
  const known = new Set(custom && prog.kind !== "TrueType" ? prog.cff.glyphNames ?? [] : []);
  const appendedFresh =
    fresh.length === 0
      ? { data: prog.data, gids: [] as number[], widths: [] as number[] }
      : appendGlyphs(prog, fresh.map((a, i) => {
        const plain = glyphNameOf(a.text);
        let name = plain;
        for (let k = 1; known.has(name); k++) name = plain + "." + k;
        known.add(name);
        const p = a.text.codePointAt(0)!;
        // CID で字形に、ToUnicode で文字に着く。プログラムの既存の対応は上書きしない。
        const codes = custom && prog.kind === "TrueType" && prog.sfnt.cmaps.some((t) => t.glyph(p) > 0)
          ? [] : [{ platform: 3, encoding: custom && p > 0xffff ? 10 : 1, code: p }];
        return { glyph: a.glyph, name, cid: cffCids[i]!, codes };
      }));
  let next = gidMap ? Math.max(1, Math.ceil(gidMap.length / 2)) : 0;
  const cids: number[] = [];
  const widths: number[] = [];
  const gidsOf: number[] = [];
  for (const a of additions) {
    if (a.glyph.own) {
      const cid = custom ? custom.claim(a.text, gidMap ? null : ownCid(a.glyph.gid), true) : ownCid(a.glyph.gid);
      const width = ownWidth(prog, a.glyph.gid);
      // 描かれている CID なら、字幅を書くと（既定の幅と違えば）見え方が変わる
      if (cid < 0 || (!custom && used.has(cid) && Math.abs(width - dw) > 1e-9)) throw new EditError("the font's own glyph has no free CID");
      cids.push(cid);
      widths.push(width);
      gidsOf.push(a.glyph.gid);
      continue;
    }
    const k = fresh.indexOf(a);
    const gid = appendedFresh.gids[k]!;
    gidsOf.push(gid);
    widths.push(appendedFresh.widths[k]!);
    if (custom) cids.push(custom.claim(a.text, gidMap ? null : cidKeyed ? cffCids[k]! : gid, false));
    else if (cidKeyed) cids.push(cffCids[k]!);
    else if (identity) cids.push(gid);
    else {
      while (used.has(next)) next++;
      cids.push(next++);
    }
  }
  for (const [i, cid] of cids.entries()) if (cid > 0xffff || (!custom && !additions[i]!.glyph.own && used.has(cid))) throw new EditError("no free CID for the added glyph");
  const appended = { data: fresh.length > 0 ? appendedFresh.data : null, gids: gidsOf, widths };

  const cidMap = new Map(cidFont.map);
  // 字幅：/W に [CID [幅]]
  const w = doc.resolve(cidFont.get("W"));
  cidMap.set("W", custom ? withWidths(doc, w, cids, appended.widths) : [...(Array.isArray(w) ? w.map((x) => doc.resolve(x) ?? null) : []), ...cids.flatMap((cid, i) => [cid, [appended.widths[i]!]])]);
  if (gidMap) {
    const bytes = new Uint8Array(Math.max(gidMap.length, (Math.max(...cids) + 1) * 2));
    bytes.set(gidMap);
    cids.forEach((cid, i) => {
      bytes[cid * 2] = appended.gids[i]! >> 8;
      bytes[cid * 2 + 1] = appended.gids[i]! & 0xff;
    });
    // 自分の字形だけなら表は変わらない（その字形を指す CID を使う）
    const changed = bytes.length !== gidMap.length || bytes.some((v, i) => v !== gidMap![i]);
    if (changed) cidMap.set("CIDToGIDMap", doc.createObject(new PdfStream(new PdfDict(new Map<string, PdfObject>([["Filter", new PdfName("FlateDecode")]])), deflate(bytes), 0)));
  }
  // CIDSet（PDF/A）：足した CID のビットを立てる
  const extra: Record<string, PdfObject> = {};
  const cidSet = doc.resolve(descriptor.get("CIDSet"));
  if (cidSet instanceof PdfStream) {
    let bits: Uint8Array;
    try {
      bits = doc.decodeStream(cidSet);
    } catch {
      throw new EditError("the /CIDSet cannot be read");
    }
    const out = new Uint8Array(Math.max(bits.length, (Math.max(...cids) >> 3) + 1));
    out.set(bits);
    for (const cid of cids) out[cid >> 3]! |= 0x80 >> (cid & 7);
    extra.CIDSet = doc.createObject(new PdfStream(new PdfDict(new Map<string, PdfObject>([["Filter", new PdfName("FlateDecode")]])), deflate(out), 0));
  }
  if (appended.data || Object.keys(extra).length > 0) cidMap.set("FontDescriptor", appended.data ? newDescriptor(doc, descriptor, prog, appended.data, extra) : doc.createObject(new PdfDict(new Map([...descriptor.map, ...Object.entries(extra)]))));

  const changes: Change[] = [];
  const fontMap = new Map(dict.map);
  if (custom) {
    // 同じ子フォントに別の Encoding で書く辞書もある。元の子フォントは変更しない。
    fontMap.set("DescendantFonts", [doc.createObject(new PdfDict(cidMap))]);
    custom.write(fontMap);
    return {
      changes: [{ ref: fontRef, before: dict, after: new PdfDict(fontMap) }], codes: custom.codes, added: custom.added,
      check: (after: PdfFont) => custom.check(after, appended.gids, appended.widths),
    };
  }
  if (cidRef instanceof PdfRef) changes.push({ ref: cidRef, before: cidFont, after: new PdfDict(cidMap) });
  else fontMap.set("DescendantFonts", [new PdfDict(cidMap)]);
  if (dict.get("ToUnicode") !== undefined) {
    const ref = toUnicodeWith(doc, dict.get("ToUnicode"), 2, cids.map((cid, i) => [cid, additions[i]!.text] as const));
    if (!ref) throw new EditError("the /ToUnicode of the font cannot be extended");
    fontMap.set("ToUnicode", ref);
  }
  if (fontMap.get("ToUnicode") !== dict.get("ToUnicode") || fontMap.get("DescendantFonts") !== dict.get("DescendantFonts")) {
    changes.unshift({ ref: fontRef, before: dict, after: new PdfDict(fontMap) });
  }
  return {
    changes,
    codes: new Map(additions.map((a, i) => [a.text, Uint8Array.of(cids[i]! >> 8, cids[i]! & 0xff)] as const)),
    added: new Set(cids),
  };
}

