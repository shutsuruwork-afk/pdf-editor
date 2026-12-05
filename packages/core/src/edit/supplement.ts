// フォントに字を足す（Phase 3）：TrueType の書体（単純フォント・CIDFontType2）のプログラムに字形を書き足し、その字を
// 書くコードを、辞書（字幅・エンコーディング・ToUnicode・CIDToGIDMap・CIDSet）に足す。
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

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { deflate } from "../filters";
import { encodingTable, namedEncoding } from "../font/encodings";
import { FontLoader, type FontGlyph, type PdfFont } from "../font/font";
import { glyphNameOf } from "../font/glyphs";
import { parseCMap } from "../font/cmap";
import { parseSfnt, type Sfnt } from "../font/sfnt";
import { appendTrueTypeGlyphs, type GlyphToAdd } from "../font/truetype-write";
import { PdfDict, PdfName, PdfRef, PdfStream, type PdfObject } from "../objects";
import type { Change } from "./editor";
import { EditError } from "./patch";

/** 足す字と、その字形の取り寄せ元（TrueType の字形を持つフォントの、グリフ番号） */
export interface FontAddition {
  readonly text: string;
  readonly source: Sfnt;
  readonly gid: number;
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
 * TrueType の書体 fontRef に字を足す。used は、文書の中でこのフォントで描かれているコード。
 * 足したオブジェクトは文書に書いてある（changes は setObject で当てる前のもの。当てるのは呼ぶ側）。
 * 足せなければ EditError。
 */
export function extendTrueTypeFont(doc: PdfDocument, fontRef: PdfRef, additions: readonly FontAddition[], used: ReadonlySet<number>): ExtendedFont {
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
  let result: { changes: Change[]; codes: Map<string, Uint8Array>; added: Set<number> };
  if (subtype === "TrueType") result = extendSimple(doc, fontRef, dict, additions, used);
  else if (subtype === "Type0") result = extendComposite(doc, fontRef, dict, additions, used);
  else throw new EditError(`fonts of type ${subtype ?? "?"} are not extended yet`);

  // 当てて読み直し、前からのコードが同じに読めるかを確かめる（合わなければ戻す）
  const undo = result.changes.map((c) => [c.ref, doc.getObject(c.ref.num, c.ref.gen)] as const);
  for (const c of result.changes) doc.setObject(c.ref, c.after);
  try {
    const after = new FontLoader(doc).load(fontRef);
    const problem = compareFonts(before, after, result.added, subtype === "Type0", used);
    if (problem) throw new EditError(`extending the font would change it: ${problem}`);
    for (const a of additions) {
      const bytes = result.codes.get(a.text)!;
      const glyphs = after.decode(bytes);
      const g = glyphs[0];
      if (glyphs.length !== 1 || !g || g.unicode !== a.text || after.presence(g) !== "present" || !after.widthDeclared(g)) {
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
  const writable = (f: PdfFont, g: FontGlyph) => f.presence(g) === "present" && f.widthDeclared(g);
  const tt = after.trueType;
  const codes: number[] = [];
  if (!twoByte) for (let c = 0; c < 256; c++) codes.push(c);
  else {
    for (let c = 0; c < 0x10000; c++) codes.push(c);
    for (const c of used) if (c >= 0x10000) codes.push(c);
  }
  for (const code of codes) {
    if (added.has(code)) continue;
    const bytes = twoByte ? Uint8Array.of(code >> 8, code & 0xff) : Uint8Array.of(code);
    const a = before.decode(bytes);
    const b = after.decode(bytes);
    if (a.length !== b.length) return `code ${code} reads differently`;
    for (let i = 0; i < a.length; i++) {
      const [x, y] = [a[i]!, b[i]!];
      if (used.has(code)) {
        if (!same(x, y)) return `code ${code}, which the document draws, reads differently`;
        if (before.presence(x) !== after.presence(y)) return `the glyph of code ${code}, which the document draws, changed`;
        if (before.widthDeclared(x) !== after.widthDeclared(y)) return `the width of code ${code}, which the document draws, changed`;
      } else if (writable(after, y) && !(writable(before, x) && same(x, y))) {
        const advance = tt ? tt.sfnt.advance(tt.glyph(y)) : null;
        if (advance === null || Math.abs((advance * 1000) / tt!.sfnt.unitsPerEm - y.width) > 1) return `code ${code} would be written with a width that is not its glyph's`;
      }
    }
  }
  return null;
}

/** フォントのプログラム（FontFile2）と記述子 */
function program(doc: PdfDocument, descriptor: PdfDict): { stream: PdfStream; data: Uint8Array; sfnt: Sfnt } {
  const stream = doc.resolve(descriptor.get("FontFile2"));
  if (!(stream instanceof PdfStream)) throw new EditError("the font program is not embedded as a TrueType program");
  let data: Uint8Array;
  try {
    data = doc.decodeStream(stream);
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    throw new EditError(`the font program cannot be read: ${e.message}`);
  }
  const sfnt = parseSfnt(data);
  if (sfnt.version === "OTTO" || !sfnt.table("glyf")) throw new EditError("the font program has no TrueType outlines");
  return { stream, data, sfnt };
}

/** 新しいプログラムのストリーム（Flate。/Length1 は展開した長さ）と、それを指す記述子 */
function newDescriptor(doc: PdfDocument, descriptor: PdfDict, old: PdfStream, data: Uint8Array, extra: Record<string, PdfObject> = {}): PdfRef {
  const map = new Map(old.dict.map);
  for (const key of ["Filter", "DecodeParms", "Length", "DL", "F", "FFilter", "FDecodeParms"]) map.delete(key);
  map.set("Filter", new PdfName("FlateDecode"));
  map.set("Length1", data.length);
  const stream = doc.createObject(new PdfStream(new PdfDict(map), deflate(data), 0));
  const d = new Map(descriptor.map);
  d.set("FontFile2", stream);
  for (const [k, v] of Object.entries(extra)) d.set(k, v);
  return doc.createObject(new PdfDict(d));
}

function appendGlyphs(data: Uint8Array, glyphs: GlyphToAdd[]): ReturnType<typeof appendTrueTypeGlyphs> {
  try {
    return appendTrueTypeGlyphs(data, glyphs);
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    throw new EditError(`the glyph cannot be added: ${e.message}`);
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
    text = String.fromCharCode(...data);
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
  const flags = numberOf(doc.resolve(descriptor.get("Flags"))) ?? 0;
  const symbolic = (flags & 4) !== 0 && (flags & 32) === 0;

  // 今のエンコーディング（読むときと同じ：基本の表に Differences を重ねる）
  const encoding = doc.resolve(dict.get("Encoding"));
  const encodingName = encoding instanceof PdfName ? encoding.name : encoding instanceof PdfDict ? nameOf(doc.resolve(encoding.get("BaseEncoding"))) : null;
  const baseTable = encodingName ? namedEncoding(encodingName) : symbolic ? null : "Standard";
  if (encodingName && !baseTable) throw new EditError(`unknown encoding ${encodingName}`);
  const names = baseTable ? [...encodingTable(baseTable)] : new Array<string>(256).fill("");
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
  // 記号のフォントで基本のエンコーディングがなければ、コードで cmap を引く。ほかは名前で
  const byCode = symbolic && !encodingName;

  const font = new FontLoader(doc).load(fontRef);
  // 空きのコード：使われていなくて、字形がない（部分集合が番号だけ残して中身を抜いたグリフ＝空も含む）
  const free = (c: number) => {
    if (c === 32 || used.has(c)) return false;
    const presence = font.presence(font.decode(Uint8Array.of(c))[0]!);
    return presence === "missing" || presence === "empty";
  };
  // コードの選び方：字幅の配列（FirstChar〜LastChar）を広げても、間に字形のあるコードを挟まないもの（間のコードには
  // MissingWidth を書くので、字形のあるコードの「幅が書いてある」が変わってしまう）。同じなら、基本の表がその名前を
  // 置くコード（Differences が要らない）、基本の表に名前のないコード、大きいコードの順
  const widths0 = doc.resolve(dict.get("Widths"));
  let lo0 = numberOf(doc.resolve(dict.get("FirstChar"))) ?? 0;
  let hi0 = Array.isArray(widths0) ? lo0 + widths0.length - 1 : -1;
  const glyphed = [...Array(256).keys()].map((c) => font.presence(font.decode(Uint8Array.of(c))[0]!) !== "missing");
  const taken = new Set<number>();
  const plan = additions.map((a) => {
    const name = glyphNameOf(a.text);
    /** 広げると間に挟む、字形のあるコードがあるか */
    const risky = (c: number) => {
      if (hi0 < lo0) return false;
      const [from, to] = c < lo0 ? [c + 1, lo0 - 1] : [hi0 + 1, c - 1];
      for (let k = from; k <= to; k++) if (glyphed[k] && !taken.has(k)) return true;
      return false;
    };
    const code =
      [...Array(256).keys()]
        .filter((c) => c >= 33 && free(c) && !taken.has(c))
        .sort((x, y) => Number(risky(x)) - Number(risky(y)) || Number(byCode || names[y] === name) - Number(byCode || names[x] === name) || Number(names[x] !== "") - Number(names[y] !== "") || y - x)[0] ?? -1;
    if (code < 0) throw new EditError("the font has no free character code");
    taken.add(code);
    if (hi0 < lo0) [lo0, hi0] = [code, code];
    else [lo0, hi0] = [Math.min(lo0, code), Math.max(hi0, code)];
    return { ...a, name, code, unicode: a.text.codePointAt(0)! };
  });

  const hasCmap = (p: number, e: number) => prog.sfnt.cmaps.some((c) => c.platform === p && c.encoding === e);
  const appended = appendGlyphs(
    prog.data,
    plan.map((p) => ({
      source: p.source,
      gid: p.gid,
      name: p.name,
      codes: [
        // 名前の Unicode で (3,1) を引くソフト（記号のフォントでも、名前のあるコードはこれで引くものがある）
        { platform: 3, encoding: 1, code: p.unicode },
        ...(byCode && (hasCmap(3, 0) || !hasCmap(1, 0)) ? [{ platform: 3, encoding: 0, code: 0xf000 + p.code }] : []),
        ...(byCode && hasCmap(1, 0) ? [{ platform: 1, encoding: 0, code: p.code }] : []),
      ],
    })),
  );

  // 字幅：FirstChar から LastChar まで。新しく覆うコードは MissingWidth（読むときの幅と同じ）
  const widths = doc.resolve(dict.get("Widths"));
  const first = numberOf(doc.resolve(dict.get("FirstChar"))) ?? 0;
  const missing = numberOf(doc.resolve(descriptor.get("MissingWidth"))) ?? 0;
  const list = Array.isArray(widths) ? widths.map((w) => numberOf(doc.resolve(w)) ?? missing) : [];
  const last = first + list.length - 1;
  const lo = Math.min(first, ...plan.map((p) => p.code));
  const hi = Math.max(list.length > 0 ? last : 0, ...plan.map((p) => p.code));
  const newWidths: number[] = [];
  for (let c = lo; c <= hi; c++) newWidths.push(c >= first && c <= last ? list[c - first]! : missing);
  const scale = 1000 / appended.unitsPerEm;
  plan.forEach((p, i) => (newWidths[p.code - lo] = Math.round(appended.advances[i]! * scale * 1000) / 1000));

  const map = new Map(dict.map);
  map.set("FirstChar", lo);
  map.set("LastChar", hi);
  map.set("Widths", newWidths);
  map.set("FontDescriptor", newDescriptor(doc, descriptor, prog.stream, appended.data));
  // 名前で引くフォント：基本の表の名前と違えば Differences
  const needs = plan.filter((p) => !byCode && names[p.code] !== p.name);
  if (needs.length > 0) {
    const enc = new Map<string, PdfObject>(encoding instanceof PdfDict ? encoding.map : []);
    if (encoding instanceof PdfName) enc.set("BaseEncoding", encoding);
    enc.set("Type", new PdfName("Encoding"));
    enc.set("Differences", [...differences, ...needs.flatMap((p) => [p.code, new PdfName(p.name)])]);
    map.set("Encoding", new PdfDict(enc));
  }
  if (dict.get("ToUnicode") !== undefined || byCode) {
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

// ---- 合成フォント（CIDFontType2、Identity-H・Identity-V） ----------------------------

function extendComposite(doc: PdfDocument, fontRef: PdfRef, dict: PdfDict, additions: readonly FontAddition[], used: ReadonlySet<number>) {
  const encoding = nameOf(doc.resolve(dict.get("Encoding")));
  if (encoding !== "Identity-H" && encoding !== "Identity-V") throw new EditError("only fonts with the Identity encodings are extended");
  const descendants = doc.resolve(dict.get("DescendantFonts"));
  const cidRef = Array.isArray(descendants) ? descendants[0] : undefined;
  const cidFont = asDict(doc.resolve(cidRef));
  if (!cidFont || nameOf(doc.resolve(cidFont.get("Subtype"))) !== "CIDFontType2") throw new EditError("the CID font is not a TrueType CID font");
  const descriptor = asDict(doc.resolve(cidFont.get("FontDescriptor")));
  if (!descriptor) throw new EditError("the font has no descriptor");
  const prog = program(doc, descriptor);

  const map = doc.resolve(cidFont.get("CIDToGIDMap"));
  const identity = map === undefined || map === null || nameOf(map) === "Identity";
  let gidMap: Uint8Array | null = null;
  if (!identity) {
    if (!(map instanceof PdfStream)) throw new EditError("the /CIDToGIDMap cannot be read");
    try {
      gidMap = doc.decodeStream(map);
    } catch {
      throw new EditError("the /CIDToGIDMap cannot be read");
    }
  }
  const appended = appendGlyphs(
    prog.data,
    additions.map((a) => ({ source: a.source, gid: a.gid, name: glyphNameOf(a.text), codes: [{ platform: 3, encoding: 1, code: a.text.codePointAt(0)! }] })),
  );
  // CID：Identity なら CID = グリフ番号。表なら、表の終わりの後ろ（どのコードも指していない CID）
  let next = gidMap ? Math.max(1, Math.ceil(gidMap.length / 2)) : 0;
  const cids = appended.gids.map((gid) => {
    if (identity) return gid;
    while (used.has(next)) next++;
    return next++;
  });
  for (const cid of cids) if (cid > 0xffff || used.has(cid)) throw new EditError("no free CID for the added glyph");

  const cidMap = new Map(cidFont.map);
  // 字幅：/W に [CID [幅]]
  const w = doc.resolve(cidFont.get("W"));
  const scale = 1000 / appended.unitsPerEm;
  cidMap.set("W", [...(Array.isArray(w) ? w.map((x) => doc.resolve(x) ?? null) : []), ...cids.flatMap((cid, i) => [cid, [Math.round(appended.advances[i]! * scale * 1000) / 1000]])]);
  if (gidMap) {
    const bytes = new Uint8Array(Math.max(gidMap.length, (Math.max(...cids) + 1) * 2));
    bytes.set(gidMap);
    cids.forEach((cid, i) => {
      bytes[cid * 2] = appended.gids[i]! >> 8;
      bytes[cid * 2 + 1] = appended.gids[i]! & 0xff;
    });
    cidMap.set("CIDToGIDMap", doc.createObject(new PdfStream(new PdfDict(new Map<string, PdfObject>([["Filter", new PdfName("FlateDecode")]])), deflate(bytes), 0)));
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
  cidMap.set("FontDescriptor", newDescriptor(doc, descriptor, prog.stream, appended.data, extra));

  const changes: Change[] = [];
  const fontMap = new Map(dict.map);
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

