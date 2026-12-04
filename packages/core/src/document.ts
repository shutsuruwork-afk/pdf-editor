// 文書の読み込み：xref の連鎖・オブジェクトの解決・壊れたファイルの復元・ページ木。
// ISO 32000-2 §7.5（ファイル構造）、§7.7.3（ページ木）。

import { latin1 } from "./bytes";
import { PdfError } from "./errors";
import { DEFAULT_MAX_OUTPUT, decodeStreamData } from "./filters";
import { readPdfVersion } from "./header";
import { Lexer } from "./lexer";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "./objects";
import { Parser } from "./parser";
import { SecurityHandler } from "./security";
import { findStartxref, readXrefSection, type XrefEntry } from "./xref";

export interface PageEntry {
  /** ページ辞書への参照（ページ木の Kids が直接辞書を持つ壊れたファイルでは null） */
  ref: PdfRef | null;
  dict: PdfDict;
}

interface ObjectStream {
  data: Uint8Array;
  first: number;
  nums: number[];
  offsets: number[];
}

const TRAILER_KEYS = ["Size", "Root", "Info", "Encrypt", "ID"];
const MAX_XREF_SECTIONS = 10_000;
const MAX_REF_CHAIN = 32;

export class PdfDocument {
  /** オブジェクト番号 → xref 項目（新しい節が優先） */
  readonly entries = new Map<number, XrefEntry>();
  trailer = new PdfDict();
  /** xref が使えず、ファイル全体を走査して組み立て直したか */
  recovered = false;
  readonly version: string | null;
  /** "%PDF-" の位置。先頭にゴミがあるファイルでは 0 より大きい。 */
  readonly headerOffset: number;

  /** 暗号化の解除に使う。暗号化されていない・まだ開けていないときは null。 */
  security: SecurityHandler | null = null;
  /** 暗号化されているが、パスワードが合わず開けていない */
  needsPassword = false;
  /** 暗号化の方式に対応していないなど、開けない理由 */
  securityError: string | null = null;
  private encryptNum: number | null = null;
  private password = "";
  /** 暗号化された文書で、ストリームがどのオブジェクトに属するか（ストリームの鍵に必要） */
  private readonly streamOwner = new WeakMap<PdfStream, [number, number]>();

  private readonly cache = new Map<number, PdfObject>();
  private readonly objStms = new Map<number, ObjectStream | null>();
  private readonly loading = new Set<number>();

  private constructor(
    readonly data: Uint8Array,
    readonly maxOutput: number,
  ) {
    this.version = readPdfVersion(data);
    const head = latin1(data.subarray(0, 1024)).indexOf("%PDF-");
    this.headerOffset = Math.max(0, head);
  }

  /** PDF を読む。読めないときは PdfError を投げる。 */
  static load(data: Uint8Array, options: { maxOutput?: number; password?: string } = {}): PdfDocument {
    const doc = new PdfDocument(data, options.maxOutput ?? DEFAULT_MAX_OUTPUT);
    doc.password = options.password ?? "";
    try {
      doc.readXrefChain();
      doc.setupSecurity();
      if (!doc.catalog) throw new PdfError("document catalog not found");
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      doc.recover();
    }
    return doc;
  }

  get isEncrypted(): boolean {
    return this.trailer.get("Encrypt") !== undefined;
  }

  /** パスワードで暗号化を解除する。合えば true。 */
  unlock(password: string): boolean {
    this.password = password;
    this.setupSecurity();
    return this.security !== null;
  }

  // --- 暗号化 ---------------------------------------------------------------

  private setupSecurity(): void {
    this.security = null;
    this.needsPassword = false;
    this.securityError = null;
    this.encryptNum = null;
    const ref = this.trailer.get("Encrypt");
    if (ref === undefined) return;
    if (ref instanceof PdfRef) this.encryptNum = ref.num;
    // /Encrypt 辞書そのものは暗号化されていない。解除の前に読むので復号もされない。
    const enc = this.resolve(ref);
    if (!(enc instanceof PdfDict)) {
      this.securityError = "invalid /Encrypt dictionary";
      return;
    }
    const ids = this.resolve(this.trailer.get("ID"));
    const id0 = Array.isArray(ids) && ids[0] instanceof PdfString ? ids[0].bytes : new Uint8Array(0);
    const r = enc.get("R");
    // R5・R6 は UTF-8、それより前は PDFDocEncoding（ここでは1文字1バイトで近似）
    const pw =
      typeof r === "number" && r >= 5
        ? new TextEncoder().encode(this.password)
        : Uint8Array.from([...this.password].filter((c) => c.charCodeAt(0) < 256), (c) => c.charCodeAt(0));
    try {
      this.security = SecurityHandler.open(enc, id0, pw);
      this.needsPassword = this.security === null;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      this.securityError = e.message;
    }
    // 解除の前に読んだオブジェクトは復号されていないので捨てる
    const keep = this.encryptNum !== null ? this.cache.get(this.encryptNum) : undefined;
    this.cache.clear();
    this.objStms.clear();
    if (keep !== undefined && this.encryptNum !== null) this.cache.set(this.encryptNum, keep);
  }

  /** 読んだオブジェクトの中の文字列を復号し、ストリームの持ち主を記録する（§7.6.2）。 */
  private decryptTree(o: PdfObject, num: number, gen: number): PdfObject {
    const sec = this.security;
    if (!sec) return o;
    if (o instanceof PdfString) return new PdfString(sec.decryptString(o.bytes, num, gen), o.hex);
    if (Array.isArray(o)) return o.map((x) => this.decryptTree(x, num, gen));
    if (o instanceof PdfDict) {
      const m = new Map<string, PdfObject>();
      for (const [k, v] of o.map) m.set(k, this.decryptTree(v, num, gen));
      return new PdfDict(m);
    }
    if (o instanceof PdfStream) {
      const type = o.dict.get("Type");
      if (type instanceof PdfName && type.name === "XRef") return o; // xref ストリームは暗号化されない
      const s = new PdfStream(this.decryptTree(o.dict, num, gen) as PdfDict, o.raw, o.offset);
      this.streamOwner.set(s, [num, gen]);
      return s;
    }
    return o;
  }

  get catalog(): PdfDict | null {
    const c = this.resolve(this.trailer.get("Root"));
    return c instanceof PdfDict ? c : null;
  }

  // --- xref ---------------------------------------------------------------

  private readXrefChain(): void {
    const start = findStartxref(this.data);
    if (start === null) throw new PdfError("startxref not found");
    const trailers: PdfDict[] = [];
    const visited = new Set<number>();
    const queue = [start];
    while (queue.length > 0) {
      const offset = queue.shift()!;
      if (visited.has(offset)) continue; // Prev の循環
      if (visited.size >= MAX_XREF_SECTIONS) throw new PdfError("too many xref sections");
      visited.add(offset);
      const section = this.readSectionAt(offset);
      trailers.push(section.trailer);
      this.merge(section.entries);
      // 混成ファイル：表の次に XRefStm、その次に Prev の順で優先する（§7.5.8.4）
      const stm = section.trailer.get("XRefStm");
      if (typeof stm === "number" && !visited.has(stm)) {
        visited.add(stm);
        try {
          this.merge(this.readSectionAt(stm).entries);
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
        }
      }
      const prev = section.trailer.get("Prev");
      if (typeof prev === "number" && Number.isInteger(prev) && prev >= 0) queue.push(prev);
    }
    this.trailer = mergeTrailers(trailers);
  }

  private readSectionAt(offset: number) {
    try {
      return readXrefSection(this.data, offset);
    } catch (e) {
      // 先頭にゴミがあるファイルでは、位置が "%PDF-" からの距離で書かれていることがある
      if (!(e instanceof PdfError) || this.headerOffset === 0) throw e;
      return readXrefSection(this.data, offset + this.headerOffset);
    }
  }

  private merge(entries: Map<number, XrefEntry>): void {
    for (const [num, e] of entries) if (!this.entries.has(num)) this.entries.set(num, e);
  }

  // --- オブジェクト -----------------------------------------------------------

  /** 間接オブジェクトを返す。存在しない・読めないものは null（§7.3.10）。 */
  getObject(num: number, gen: number): PdfObject {
    const e = this.entries.get(num);
    if (!e || e.type === 0) return null;
    if (e.type === 1 ? e.gen !== gen : gen !== 0) return null;
    if (this.cache.has(num)) return this.cache.get(num)!;
    if (this.loading.has(num)) return null; // 自分自身に依存する循環（例：/Length が自分を指す）
    this.loading.add(num);
    let value: PdfObject | undefined;
    try {
      value = e.type === 1 ? this.readAt(num, e.offset, gen) : this.readFromObjectStream(num, e.stream, e.index);
    } finally {
      this.loading.delete(num);
    }
    if (value === undefined) {
      // xref の位置が誤っている：一度だけ全体を走査して組み立て直す
      if (!this.recovered) {
        this.recover();
        return this.getObject(num, gen);
      }
      value = null;
    }
    this.cache.set(num, value);
    return value;
  }

  /** 参照なら解決する（参照の連鎖も辿る）。 */
  resolve(obj: PdfObject | undefined): PdfObject {
    let o = obj ?? null;
    for (let i = 0; i < MAX_REF_CHAIN && o instanceof PdfRef; i++) o = this.getObject(o.num, o.gen);
    return o instanceof PdfRef ? null : o;
  }

  /** ストリームを（暗号化されていれば復号してから）展開する。 */
  decodeStream(stream: PdfStream): Uint8Array {
    let raw = stream.raw;
    const type = this.resolve(stream.dict.get("Type"));
    const typeName = type instanceof PdfName ? type.name : null;
    if (this.isEncrypted && typeName !== "XRef") {
      if (this.securityError) throw new PdfError(this.securityError);
      if (!this.security) throw new PdfError("password required");
      const owner = this.streamOwner.get(stream);
      // /EncryptMetadata false なら XMP メタデータは暗号化されていない
      if (owner && !(typeName === "Metadata" && !this.security.encryptMetadata)) {
        raw = this.security.decryptStream(raw, owner[0], owner[1], this.cryptFilterName(stream.dict));
      }
    }
    return decodeStreamData(stream.dict, raw, (o) => this.resolve(o), this.maxOutput);
  }

  /** ストリーム自身が /Crypt フィルタで暗号フィルタを指定していれば、その名前（§7.4.10）。 */
  private cryptFilterName(dict: PdfDict): string | undefined {
    const f = this.resolve(dict.get("Filter"));
    const first = Array.isArray(f) ? this.resolve(f[0]) : f;
    if (!(first instanceof PdfName) || first.name !== "Crypt") return undefined;
    const p = this.resolve(dict.get("DecodeParms"));
    const parms = this.resolve(Array.isArray(p) ? p[0] : p);
    const name = parms instanceof PdfDict ? parms.get("Name") : undefined;
    return name instanceof PdfName ? name.name : "Identity";
  }

  private parser(data: Uint8Array, pos: number): Parser {
    return new Parser(data, pos, {
      resolveLength: (ref) => {
        const v = this.getObject(ref.num, ref.gen);
        return typeof v === "number" ? v : undefined;
      },
    });
  }

  /** 位置 offset のオブジェクトを読む。番号が合わなければ undefined。 */
  private readAt(num: number, offset: number, gen: number): PdfObject | undefined {
    const candidates = this.headerOffset > 0 ? [offset, offset + this.headerOffset] : [offset];
    for (const at of candidates) {
      if (at >= this.data.length) continue;
      try {
        const obj = this.parser(this.data, at).parseIndirectObject();
        if (obj.num === num && obj.gen === gen) {
          // オブジェクトストリームの中身は、ストリームごと復号されるので個別には復号しない
          return num === this.encryptNum ? obj.value : this.decryptTree(obj.value, num, gen);
        }
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
    }
    return undefined;
  }

  private objectStream(num: number): ObjectStream | null {
    if (this.objStms.has(num)) return this.objStms.get(num)!;
    this.objStms.set(num, null); // 循環に備えて先に埋める
    const e = this.entries.get(num);
    const s = e?.type === 1 ? this.getObject(num, e.gen) : null;
    let result: ObjectStream | null = null;
    if (s instanceof PdfStream) {
      const n = this.resolve(s.dict.get("N"));
      const first = this.resolve(s.dict.get("First"));
      if (typeof n === "number" && typeof first === "number" && n >= 0 && first >= 0) {
        try {
          const data = this.decodeStream(s);
          const lexer = new Lexer(data, 0);
          const nums: number[] = [];
          const offsets: number[] = [];
          for (let i = 0; i < n; i++) {
            const a = lexer.next();
            const b = lexer.next();
            if (a.type !== "number" || b.type !== "number") break;
            nums.push(a.value);
            offsets.push(b.value);
          }
          result = { data, first, nums, offsets };
        } catch (err) {
          if (!(err instanceof PdfError)) throw err;
        }
      }
    }
    this.objStms.set(num, result);
    return result;
  }

  private readFromObjectStream(num: number, stream: number, index: number): PdfObject | undefined {
    const os = this.objectStream(stream);
    if (!os) return undefined;
    const i = os.nums[index] === num ? index : os.nums.indexOf(num);
    if (i < 0) return undefined;
    try {
      // オブジェクトストリームの中にストリームは入らない（§7.5.7）
      return new Parser(os.data, os.first + os.offsets[i]!).parseObject();
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return undefined;
    }
  }

  // --- 復元 -----------------------------------------------------------------

  /** xref を使わず、ファイル全体から「n g obj」と trailer を探して組み立て直す。 */
  private recover(): void {
    this.recovered = true;
    this.entries.clear();
    this.cache.clear();
    this.objStms.clear();
    const text = latin1(this.data);
    const re = /(?<![0-9A-Za-z.+-])(\d{1,10})[\0\t\n\f\r ]+(\d{1,5})[\0\t\n\f\r ]+obj(?![A-Za-z0-9])/g;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      // 後ろにあるもの（追記された新しい版）を優先する
      this.entries.set(Number(m[1]), { type: 1, offset: m.index, gen: Number(m[2]) });
    }
    if (this.entries.size === 0) throw new PdfError("no PDF objects found");

    // [ファイル内の位置, 辞書]。後ろにあるものほど新しい。
    const trailers: [number, PdfDict][] = [];
    for (let i = text.indexOf("trailer"); i >= 0; i = text.indexOf("trailer", i + 1)) {
      try {
        const t = new Parser(this.data, i + "trailer".length).parseObject();
        if (t instanceof PdfDict) trailers.push([i, t]);
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
    }
    const newestFirst = (list: [number, PdfDict][]) => [...list].sort((a, b) => b[0] - a[0]).map(([, d]) => d);

    this.trailer = mergeTrailers(newestFirst(trailers));
    this.setupSecurity();
    const scanned = this.scanObjects();
    let catalog = scanned.catalog;
    const xrefDicts = scanned.xrefDicts;
    const hadSecurity = this.trailer.get("Encrypt") !== undefined;
    this.trailer = mergeTrailers(newestFirst([...trailers, ...xrefDicts]));
    if (!hadSecurity && this.trailer.get("Encrypt") !== undefined) {
      // /Encrypt が xref ストリームの辞書にしかなかった：解除してから中身を拾い直す
      this.setupSecurity();
      ({ catalog } = this.scanObjects());
    }
    if (!(this.resolve(this.trailer.get("Root")) instanceof PdfDict) && catalog) {
      this.trailer.map.set("Root", catalog);
    }
  }

  /** 走査で見つけたオブジェクトから、オブジェクトストリームの中身・xref ストリームの辞書・カタログを拾う。 */
  private scanObjects(): { xrefDicts: [number, PdfDict][]; catalog: PdfRef | null } {
    const xrefDicts: [number, PdfDict][] = [];
    const direct = [...this.entries.entries()];
    let catalog: PdfRef | null = null;
    for (const [num, e] of direct) {
      if (e.type !== 1) continue;
      const v = this.getObject(num, e.gen);
      const dict = v instanceof PdfStream ? v.dict : v instanceof PdfDict ? v : null;
      const type = dict?.get("Type");
      if (!(type instanceof PdfName)) continue;
      if (type.name === "XRef" && dict) xrefDicts.push([e.offset, dict]);
      if (type.name === "Catalog") catalog = new PdfRef(num, e.gen);
      if (type.name === "ObjStm") {
        const os = this.objectStream(num);
        os?.nums.forEach((n, index) => {
          if (!this.entries.has(n)) this.entries.set(n, { type: 2, stream: num, index });
        });
      }
    }
    return { xrefDicts, catalog };
  }

  // --- ページ ---------------------------------------------------------------

  /** ページ木を順に辿ってページを並べる（§7.7.3）。循環や壊れた節は飛ばす。 */
  getPages(): PageEntry[] {
    const pages: PageEntry[] = [];
    const root = this.catalog?.get("Pages");
    if (root === undefined) return pages;
    const seen = new Set<string>();
    const stack: PdfObject[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const ref = node instanceof PdfRef ? node : null;
      if (ref) {
        const key = `${ref.num} ${ref.gen}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const dict = this.resolve(node);
      if (!(dict instanceof PdfDict)) continue;
      const type = this.resolve(dict.get("Type"));
      const kids = this.resolve(dict.get("Kids"));
      const typeName = type instanceof PdfName ? type.name : null;
      if (typeName !== "Page" && Array.isArray(kids)) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
      } else if (typeName === "Page" || typeName === null) {
        // /Type が欠けた葉もページとみなす。それ以外の種類（Catalog など）は飛ばす。
        pages.push({ ref, dict });
      }
    }
    return pages;
  }
}

function mergeTrailers(newestFirst: PdfDict[]): PdfDict {
  const out = new PdfDict();
  for (const key of TRAILER_KEYS) {
    for (const t of newestFirst) {
      const v = t.get(key);
      if (v !== undefined) {
        out.map.set(key, v);
        break;
      }
    }
  }
  return out;
}


