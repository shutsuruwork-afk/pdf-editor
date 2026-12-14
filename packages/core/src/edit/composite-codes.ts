// Identity でない合成フォントでは「文字列に書くコード」「CID」「グリフ番号」は別々（§9.7）。
// 前のコードの区切りを変えず、そのコードに着く道も、同じ CID に着く別のコードの道も奪わない。
// /Encoding は不足する対応だけを足す。/ToUnicode は CID でなく文字列に書くコードから引く。
import { latin1 } from "../bytes";
import type { PdfDocument } from "../document";
import { deflate } from "../filters";
import type { CMap, CodespaceRange } from "../font/cmap";
import { readToUnicode, type PdfFont } from "../font/font";
import { viewerCode } from "../font/viewers";
import { Lexer } from "../lexer";
import { PdfDict, PdfName, PdfStream, type PdfObject, type PdfRef } from "../objects";
import { codeBytes } from "./encode";
import { EditError } from "./patch";

const value = (bytes: Uint8Array) => bytes.reduce((v, b) => v * 256 + b, 0);
const hex = (bytes: Uint8Array) => "<" + [...bytes].map((v) => v.toString(16).padStart(2, "0")).join("") + ">";
const ranges = (space: readonly CodespaceRange[]) => space.map((r) => hex(r.low) + " " + hex(r.high));

function blocks(type: string, lines: string[]) {
  let text = "";
  for (let i = 0; i < lines.length; i += 100) {
    const part = lines.slice(i, i + 100);
    text += `${part.length} begin${type}\n${part.join("\n")}\nend${type}\n`;
  }
  return text;
}

function utf16(s: string) {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    out[i * 2] = s.charCodeAt(i) >> 8;
    out[i * 2 + 1] = s.charCodeAt(i) & 255;
  }
  return out;
}

/** 前の命令を保ち、コメントやリテラル中の文字列を終わりと間違えない。/UseCMap と /WMode も保つ */
function writeCMap(doc: PdfDocument, original: PdfStream | null, extra: string, entries: string): PdfRef {
  const map = new Map<string, PdfObject>(original?.dict.map);
  let text: string;
  if (original) {
    const data = doc.decodeStream(original);
    const lexer = new Lexer(data);
    let start = -1, end = -1;
    for (let limit = data.length; limit > 0; limit--) {
      const t = lexer.next();
      if (t.type === "eof") break;
      if (t.type !== "keyword") continue;
      if (t.value === "endcodespacerange") start = lexer.pos;
      if (t.value === "endcmap") { end = lexer.pos - t.value.length; break; }
    }
    if (end < 0 || (extra && start < 0)) throw new EditError("the CMap cannot be extended safely");
    text = latin1(data);
    text = text.slice(0, end) + "\n" + entries + text.slice(end);
    if (extra) text = text.slice(0, start) + "\n" + extra + text.slice(start);
  } else {
    text = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
${extra}${entries}endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;
  }
  for (const key of ["Length", "DL", "DecodeParms", "F", "FFilter", "FDecodeParms"]) map.delete(key);
  map.set("Filter", new PdfName("FlateDecode"));
  const data = Uint8Array.from(text, (c) => c.charCodeAt(0));
  return doc.createObject(new PdfStream(new PdfDict(map), deflate(data), 0));
}

/** 1バイトの書体でも、コメントを飛ばす終端の読み取りと100件ずつの対応の書き出しは同じ。 */
export function writeByteUnicode(doc: PdfDocument, original: PdfStream | null, entries: ReadonlyMap<number, string>): PdfRef {
  const space = original ? "" : blocks("codespacerange", ["<00> <FF>"]);
  const pairs = [...entries].map(([code, text]) => hex(Uint8Array.of(code)) + " " + hex(utf16(text)));
  return writeCMap(doc, original, space, blocks("bfchar", pairs));
}

/** 書き足しで ToUnicode に対応を足すときの、ただ一つの書き方。コードは length バイトの値で書く。元があれば前の命令・
 * /UseCMap・/WMode を保ち、終わり（endcmap）は字句を読んで探す（コメントや文字列の中の語と間違えない）。対応は100件ずつ。
 * 元がなければ、足す対応だけの CMap を作る。 */
export function writeUnicode(doc: PdfDocument, original: PdfStream | null, length: 1 | 2, entries: Iterable<readonly [number, string]>): PdfRef {
  const code = (v: number) => hex(Uint8Array.from({ length }, (_, i) => (v >> (8 * (length - 1 - i))) & 255));
  const space = original ? "" : blocks("codespacerange", [length === 1 ? "<00> <FF>" : "<0000> <FFFF>"]);
  // これまでの書き出しと同じ大文字の16進で書く（バイト列を変えない）
  const pairs = [...entries].map(([c, text]) => (code(c) + " " + hex(utf16(text))).toUpperCase());
  return writeCMap(doc, original, space, blocks("bfchar", pairs));
}

interface Code {
  readonly bytes: Uint8Array;
  readonly cid: number;
  readonly text: string;
  readonly mapped: boolean;
  readonly extra: boolean;
}

/** 4 バイトの全範囲を走査しない。各バイトが区間に収まるコードを先頭から試す */
function* candidates(cmap: CMap): Generator<Uint8Array> {
  let budget = 1 << 18;
  for (const r of cmap.codespace) {
    const bytes = r.low.slice();
    for (;;) {
      if (--budget < 0) return;
      yield bytes;
      let i = bytes.length - 1;
      while (i >= 0 && bytes[i] === r.high[i]) { bytes[i] = r.low[i]!; i--; }
      if (i < 0) break;
      bytes[i] = bytes[i]! + 1;
    }
  }
}

export class CompositeCodes {
  readonly cmap: CMap;
  readonly codes = new Map<string, Uint8Array>();
  readonly added = new Set<number>();
  private readonly mappings: Code[] = [];
  /** 1 つの未使用のコードだけが指す CID はそのコード、それ以外の使用済み CID は null */
  private readonly owner = new Map<number, number | null>();
  private readonly unicode: ((c: number) => string | undefined) | null;
  private readonly encoding: PdfStream | null;
  private readonly toUnicode: PdfStream | null;
  private readonly identityText: boolean;
  private next: number;

  constructor(
    private readonly doc: PdfDocument, dict: PdfDict, private readonly font: PdfFont,
    private readonly used: ReadonlySet<number>, private readonly gidMap: Uint8Array | null,
  ) {
    const cmap = font.cidCodes;
    if (!cmap) throw new EditError("the non-Identity encoding of the font could not be read");
    const cids = cmap.cids.entries(), notdef = cmap.notdef.entries();
    if (!cids || !notdef || cmap.unicode.size || !cmap.codespace.length || cmap.codespace.length > 256)
      throw new EditError("the non-Identity CMap is not a bounded code-to-CID map");
    this.cmap = cmap;
    const enc = doc.resolve(dict.get("Encoding"));
    this.encoding = enc instanceof PdfStream ? enc : null;
    const tu = doc.resolve(dict.get("ToUnicode"));
    this.identityText = tu instanceof PdfName && (tu.name === "Identity-H" || tu.name === "Identity-V");
    if (!this.identityText && tu != null && !(tu instanceof PdfStream)) throw new EditError("the /ToUnicode is not an embedded CMap");
    this.toUnicode = tu instanceof PdfStream ? tu : null;
    this.unicode = readToUnicode(doc, dict);
    if (this.toUnicode && !this.unicode) throw new EditError("the /ToUnicode CMap could not be read");
    this.next = Math.max(1, Math.ceil((gidMap?.length ?? 0) / 2));
    if (this.next > 0xffff) this.next = 1;
    this.owner.set(0, null);
    for (const [, cid] of notdef) this.owner.set(cid, null);
    for (const [c, cid] of cids) {
      if (!Number.isInteger(cid) || cid < 0 || cid > 0xffff) throw new EditError("invalid CID in the CMap");
      this.owner.set(cid, used.has(c) || this.owner.has(cid) ? null : c);
    }
  }

  has(cid: number): boolean {
    return this.owner.has(cid);
  }

  private freeCid(code: number): number {
    // /CIDToGIDMap が 65535 まで用意されている書体では、どのコードからも指さない空きも試す。
    const bytes = this.gidMap!;
    if (this.identityText && code > 0 && code <= 0xffff && !this.has(code) && !bytes[code * 2] && !bytes[code * 2 + 1]) return code;
    for (let i = 0; i < 0xffff; i++) {
      const cid = this.next;
      this.next = cid >= 0xffff ? 1 : cid + 1;
      if (cid <= 0xffff && !this.has(cid) && !bytes[cid * 2] && !bytes[cid * 2 + 1]) return cid;
    }
    throw new EditError("no free CID for the added glyph");
  }

  /** CID は CFF の文字集合かグリフ番号。/CIDToGIDMap があるときだけ自由に選べる（null） */
  claim(text: string, fixed: number | null, own: boolean): number {
    const cmap = this.cmap;
    const forced = fixed === null ? undefined : this.owner.get(fixed);
    if (forced === null || (fixed !== null && !(fixed > 0 && fixed <= 0xffff))) throw new EditError("the CID is already used by other codes");
    const choose = (bytes: Uint8Array, extra = false): Code | null => {
      const code = value(bytes);
      if (!code || (bytes.length === 1 && code === 32) || this.used.has(code) || this.added.has(code) || cmap.notdef.get(code) !== undefined) return null;
      if (!extra && (!viewerCode(cmap, bytes) || cmap.lengths(code).length !== 1)) return null;
      const previous = this.unicode?.(code);
      if (previous && previous !== text) return null;
      if (this.identityText && previous !== text) return null;
      const cid = cmap.cids.get(code);
      if (cid !== undefined) {
        if (extra || this.owner.get(cid) !== code || (fixed !== null && fixed !== cid)) return null;
        const old = this.font.decode(bytes)[0]!;
        if (fixed === null) {
          const map = this.gidMap!;
          // 部分集合では、コードも幅もあるが空の字形が割り当てられていることもある。同じ字を
          // 補うときだけ、その CID を新しい字形に向ける。前の字形自体・他の CID は変えない。
          if ((map[cid * 2] || map[cid * 2 + 1]) && !(old.unicode === text && this.font.presence(old) === "empty")) return null;
        } else if (!own && this.font.presence(old) !== "missing") return null;
        return { bytes: bytes.slice(), cid, text, mapped: true, extra: false };
      }
      if (forced !== undefined || !this.encoding) return null;
      return { bytes: bytes.slice(), cid: fixed ?? this.freeCid(code), text, mapped: false, extra };
    };
    let chosen: Code | null = null;
    if (forced !== undefined) {
      const lengths = cmap.lengths(forced);
      if (lengths.length === 1) chosen = choose(codeBytes(forced, lengths[0]!));
    } else {
      // Unicode と同じコードを使える書体ならそれを先にする。UTF-8、UTF-16、1 バイトの順。
      const p = text.codePointAt(0)!;
      const variable = cmap.codespace.some((s) => s.length === 1);
      chosen = (variable ? choose(new TextEncoder().encode(text)) : null) ?? choose(utf16(text)) ?? (p < 256 ? choose(Uint8Array.of(p)) : null);
      if (!chosen && this.encoding) {
        for (const bytes of candidates(cmap)) {
          chosen = choose(bytes);
          if (chosen) break;
        }
        // 全て 1 バイトなら、区切りは変えずに範囲だけを広げられる。
        if (!chosen && cmap.codespace.every((r) => r.length === 1)) {
          for (let i = 1; i <= 255 && !chosen; i++) if (cmap.lengths(i).length === 0) chosen = choose(Uint8Array.of(i), true);
        }
      }
    }
    if (!chosen) throw new EditError("no free code in the non-Identity CMap for this glyph");
    this.owner.set(chosen.cid, null);
    this.codes.set(text, chosen.bytes);
    this.added.add(value(chosen.bytes));
    this.mappings.push(chosen);
    return chosen.cid;
  }

  /** 追加分を実際に読み直した結果が、予定した区切り・CID・字形・幅とすべて合っていること */
  check(after: PdfFont, gids: readonly number[], widths: readonly number[]): void {
    for (const [i, { bytes, cid }] of this.mappings.entries()) {
      const [g] = after.decode(bytes);
      if (!after.cidCodes || !viewerCode(after.cidCodes, bytes) || !g || g.length !== bytes.length || g.cid !== cid ||
          (after.trueType ?? after.cff)?.glyph(g) !== gids[i] || g.width !== widths[i])
        throw new EditError("the new code does not reach the intended CID, glyph and width");
    }
  }

  write(map: Map<string, PdfObject>): void {
    const added = this.mappings.filter((a) => a.extra).map(({ bytes }) => ({ length: bytes.length, low: bytes, high: bytes }));
    const space = blocks("codespacerange", ranges(added));
    const lines = this.mappings.filter((a) => !a.mapped).map(({ bytes, cid }) => hex(bytes) + " " + cid);
    if (lines.length) map.set("Encoding", writeCMap(this.doc, this.encoding, space, blocks("cidchar", lines)));
    // CID が既に決まっているなら、文字集合の表を読み込んでいないだけのこともある。不完全な
    // ToUnicode で他のコードを消さず、元の道を残す。補った字を読めるかは書き足し後にも確かめる。
    if (!this.toUnicode && this.mappings.every((m) => {
      const old = this.font.decode(m.bytes)[0]?.unicode;
      return m.mapped && (!old || old === m.text);
    })) return;
    const unicode: string[] = [];
    // 新しい字だけの ToUnicode を作ると、これまで CID から文字を読めていた閲覧ソフトが
    // 既存の文字を読み落とす。元の表がなければ、既存の対応も写す（§9.10.2）。
    if (!this.toUnicode && !this.identityText) {
      // 読み取れない使用済みコードがあると、初めて ToUnicode を付けたために、ほかのソフトの
      // 代わりの読み方まで失い得る（issue11768_reduced の <E0E0E0>）。部分的な表は作らない。
      for (const code of this.used) {
        const ns = this.cmap.lengths(code);
        if (ns.length !== 1 || !this.cmap.cids.get(code) || !this.font.decode(codeBytes(code, ns[0]!))[0]?.unicode)
          throw new EditError("the new /ToUnicode would miss a code used by the document");
      }
      for (const [code] of this.cmap.cids.entries()!) {
        if (this.added.has(code)) continue;
        const ns = this.cmap.lengths(code);
        if (ns.length !== 1) continue;
        const bytes = codeBytes(code, ns[0]!);
        const [g] = this.font.decode(bytes);
        if (g?.unicode && g.length === bytes.length) unicode.push(hex(bytes) + " " + hex(utf16(g.unicode)));
      }
    }
    for (const { bytes, text } of this.mappings) {
      // poppler 24 の CharCodeToUnicode::parseCMap1 は 0xffff を超える bfrange を飛ばす。
      // 範囲に同じ字があっても個別の bfchar を明記する（issue20232 の UTF-8 の書体）。
      if (value(bytes) > 0xffff || this.unicode?.(value(bytes)) !== text) unicode.push(hex(bytes) + " " + hex(utf16(text)));
    }
    if (!unicode.length) return;
    const all = this.toUnicode ? space : blocks("codespacerange", ranges([...this.cmap.codespace, ...added]));
    map.set("ToUnicode", writeCMap(this.doc, this.toUnicode, all, blocks("bfchar", unicode)));
  }
}

/** 埋め込みの可変長 CMap は、まだ空の CID にも幅を書いていることがある。
 * 前の /W を消さず、同じ CID に幅を二度書かず（最初を採るソフトも最後を採るソフトもある）、該当部分だけを置き換える。 */
export function withWidths(doc: PdfDocument, old: PdfObject | undefined, cids: readonly number[], widths: readonly number[]): PdfObject[] {
  if (old != null && !Array.isArray(old)) throw new EditError("invalid CID widths");
  const items = (old ?? []).map((v) => doc.resolve(v) ?? null);
  const wanted = new Map(cids.map((cid, i) => [cid, widths[i]!] as const));
  const out: PdfObject[] = [];
  for (let i = 0; i < items.length;) {
    const first = items[i++], next = items[i++];
    if (typeof first !== "number" || !Number.isInteger(first) || first < 0 || first > 0xffff) throw new EditError("invalid CID widths");
    if (Array.isArray(next)) {
      const values = [...next];
      for (const [cid, width] of wanted) if (cid >= first && cid < first + values.length) {
        values[cid - first] = width;
        wanted.delete(cid);
      }
      out.push(first, values);
    } else {
      const width = items[i++];
      if (typeof next !== "number" || !Number.isInteger(next) || next < first || next > 0xffff || typeof width !== "number") throw new EditError("invalid CID width range");
      let start = first;
      for (const cid of [...wanted.keys()].filter((c) => c >= first && c <= next).sort((a, b) => a - b)) {
        if (start < cid) out.push(start, cid - 1, width);
        out.push(cid, [wanted.get(cid)!]);
        wanted.delete(cid);
        start = cid + 1;
      }
      if (start <= next) out.push(start, next, width);
    }
  }
  for (const [cid, width] of wanted) out.push(cid, [width]);
  return out;
}
