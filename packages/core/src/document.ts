// 文書の読み込み：xref の連鎖・オブジェクトの解決・壊れたファイルの復元・ページ木。
// ISO 32000-2 §7.5（ファイル構造）、§7.7.3（ページ木）。

import { latin1 } from "./bytes";
import { PdfError } from "./errors";
import { DEFAULT_MAX_OUTPUT, decodeStreamData } from "./filters";
import { readPdfVersion } from "./header";
import { Lexer } from "./lexer";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "./objects";
import { Parser } from "./parser";
import { SecurityHandler, saslprep } from "./security";
import { ByteWriter, objectStream, writeIndirect, writeXrefStream, writeXrefTable, type XrefRow } from "./writer";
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

export interface SaveOptions {
  /** 乱数（AES の初期化ベクトルと文書 ID）。省くと crypto.getRandomValues を使う。 */
  randomBytes?: (n: number) => Uint8Array;
  /**
   * 増分保存（save）で、作ったが今の版で辿れないオブジェクトを書かない：編集器（edit/editor.ts）が、編集の途中で
   * 作って使わなくなったもの・ページを分けている間の、ページの内容の原本（edit/pages.ts。文書のどこからも指されない）。
   * 省くと、作ったオブジェクトは、すべて書く（呼ぶ側が作った）
   */
  live?: boolean;
}

const TRAILER_KEYS = ["Size", "Root", "Info", "Encrypt", "ID"];
const MAX_XREF_SECTIONS = 10_000;
const MAX_REF_CHAIN = 32;
/** オブジェクト番号の上限（PDF 1.7 の実装上の限界）。これを超える /Size は信用しない。 */
const MAX_OBJECT_NUMBER = 8_388_607;
/** 書き直しで、1つのオブジェクトストリームに入れるオブジェクトの数（qpdf と同じ） */
const OBJECTS_PER_STREAM = 100;

/** 変更の記録の印（PdfDocument.changeMark） */
export interface ChangeMark {
  readonly changes: ReadonlyMap<number, { readonly gen: number; readonly value: PdfObject }>;
  readonly next: number;
}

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
  /** 暗号化の辞書と、そこから参照されるオブジェクト（暗号フィルタの辞書など）。暗号化されない（§7.6.2）。 */
  private encryptionObjects = new Set<number>();
  private password = "";
  /** 暗号化された文書で、ストリームがどのオブジェクトに属するか（ストリームの鍵に必要） */
  private readonly streamOwner = new WeakMap<PdfStream, [number, number]>();

  private readonly cache = new Map<number, PdfObject>();
  /** 編集で作ったストリームの、展開したデータ（setDecoded） */
  private readonly decoded = new WeakMap<PdfStream, Uint8Array>();
  /**
   * 書き直し（rewrite）で書いたもの。暗号化していない文書だけ。値（読んだオブジェクト・編集で置いたもの。作った後に
   * 変えない）ごとに、書いたバイト列（ストリームは、データの前まで）と、中の参照。値と番号・世代が同じで、中の参照が
   * すべて今も書くもの（null にしない）なら、書くバイト列も同じ。書き直しは、画面に描くために編集のたびに走るので、
   * 変わらないオブジェクトを書き直さない（12 MB の文書で、1回 250 ms かかっていた）
   */
  private readonly written = new WeakMap<object, { readonly num: number; readonly gen: number; readonly refs: readonly PdfRef[]; readonly head: Uint8Array }>();
  /** 同じく、オブジェクトストリームにまとめたもの（まとめの番号ごと）：同じ番号・値の並びなら、同じストリーム */
  private writtenPacks: { readonly entries: readonly (readonly [number, PdfObject])[]; readonly refs: readonly PdfRef[]; readonly stream: PdfStream }[] = [];
  private readonly objStms = new Map<number, ObjectStream | null>();
  private readonly loading = new Set<number>();

  /** 最後の xref 節の位置（startxref の値）と形式。増分保存の /Prev と形式に使う。 */
  private startxref: number | null = null;
  private xrefKind: "table" | "stream" = "table";
  /** 編集：オブジェクト番号 → 新しい値。保存すると、元のバイト列の後ろに追記される。 */
  private readonly changes = new Map<number, { gen: number; value: PdfObject }>();
  private nextNumber = 0;
  /** 変更の記録を変えた回数（changeCount） */
  private tally = 0;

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

  /**
   * 内容を変えてよいか（§7.6.4.2 表 22 のビット4：注釈・フォームの欄・ページの組み立て以外の変更）。暗号化していない
   * 文書と、所有者パスワードで開いた文書は変えてよい。作成者が禁じた文書は、技術的には変えられても変えない（約束を守る）。
   */
  get mayModify(): boolean {
    return !this.isEncrypted || !this.security || this.security.allows(4);
  }

  /** 内容をコピーしてよいか（§7.6.4.2 表 22 のビット5）。変更やアクセシビリティの許可とは別。 */
  get mayCopy(): boolean {
    return !this.needsPassword && !this.securityError && (!this.isEncrypted || this.security?.allows(5) === true);
  }

  get isEncrypted(): boolean {
    return this.trailer.get("Encrypt") !== undefined;
  }

  /** パスワードで暗号化を解除する。合えば（鍵が得られれば）true。 */
  unlock(password: string): boolean {
    this.password = password;
    this.setupSecurity();
    return this.security?.hasKey ?? false;
  }

  // --- 暗号化 ---------------------------------------------------------------

  private setupSecurity(): void {
    this.security = null;
    this.needsPassword = false;
    this.securityError = null;
    this.encryptionObjects = new Set();
    const ref = this.trailer.get("Encrypt");
    if (ref === undefined) return;
    // /Encrypt 辞書と、そこから参照されるもの（/CF の中の暗号フィルタの辞書など）は暗号化されていない。
    // 解除の前に読むので復号もされない。参照を解いた写しを使う。
    const enc = this.encryptionDictionary(ref);
    if (!(enc instanceof PdfDict)) {
      this.securityError = "invalid /Encrypt dictionary";
      return;
    }
    const ids = this.resolve(this.trailer.get("ID"));
    const id0 = Array.isArray(ids) && ids[0] instanceof PdfString ? ids[0].bytes : new Uint8Array(0);
    const r = enc.get("R");
    // R5・R6 は SASLprep の後の UTF-8（前処理をしない作成ソフトもあるので、元の文字列でも試す）。
    // それより前は PDFDocEncoding（ここでは1文字1バイトで近似）。
    const utf8 = (s: string) => new TextEncoder().encode(s);
    const candidates =
      typeof r === "number" && r >= 5
        ? [utf8(saslprep(this.password)), utf8(this.password)]
        : [Uint8Array.from([...this.password].filter((c) => c.charCodeAt(0) < 256), (c) => c.charCodeAt(0))];
    try {
      for (const pw of candidates) {
        this.security = SecurityHandler.open(enc, id0, pw);
        if (this.security) break;
      }
      // 埋め込みファイルだけが暗号化された文書は、パスワードなしでも本文を読める
      this.security ??= SecurityHandler.withoutPassword(enc);
      this.needsPassword = this.security === null;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      this.securityError = e.message;
    }
    // 解除の前に読んだオブジェクトは復号されていないので捨てる（暗号化されないものは残す）
    const keep = [...this.encryptionObjects].map((n) => [n, this.cache.get(n)] as const);
    this.cache.clear();
    this.objStms.clear();
    this.undecodableObjStms.clear();
    for (const [n, v] of keep) if (v !== undefined) this.cache.set(n, v);
  }

  /** 暗号化の辞書か、そこから参照されるオブジェクトか（暗号化されず、編集もできない）。 */
  isEncryptionObject(num: number): boolean {
    return this.encryptionObjects.has(num);
  }

  /** /Encrypt の値の参照をすべて解いた写し。辿ったオブジェクトを encryptionObjects に記録する。 */
  private encryptionDictionary(ref: PdfObject): PdfObject {
    const done = new Map<number, PdfObject>();
    const visiting = new Set<number>();
    const deep = (o: PdfObject, depth: number): PdfObject => {
      if (depth > 32) return null;
      if (o instanceof PdfRef) {
        if (done.has(o.num)) return done.get(o.num)!;
        if (visiting.has(o.num)) return null; // 循環
        visiting.add(o.num);
        this.encryptionObjects.add(o.num);
        const v = deep(this.getObject(o.num, o.gen), depth + 1);
        visiting.delete(o.num);
        done.set(o.num, v);
        return v;
      }
      if (Array.isArray(o)) return o.map((x) => deep(x, depth + 1));
      if (o instanceof PdfDict) return new PdfDict(new Map([...o.map].map(([k, v]) => [k, deep(v, depth + 1)])));
      return o;
    };
    return deep(ref, 0);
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
    this.startxref = start;
    while (queue.length > 0) {
      const offset = queue.shift()!;
      if (visited.has(offset)) continue; // Prev の循環
      if (visited.size >= MAX_XREF_SECTIONS) throw new PdfError("too many xref sections");
      visited.add(offset);
      const section = this.readSectionAt(offset);
      if (trailers.length === 0) this.xrefKind = section.kind;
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
    const changed = this.changes.get(num);
    if (changed) return changed.gen === gen ? changed.value : null;
    return this.storedObject(num, gen);
  }

  /** ファイルに書かれている（変える前の）間接オブジェクト。存在しない・読めないものは null */
  private storedObject(num: number, gen: number): PdfObject {
    const e = this.entries.get(num);
    if (!e || e.type === 0) return null;
    if (e.type === 1 ? e.gen !== gen : gen !== 0) return null;
    // 位置0はファイルの先頭（ヘッダ）で、オブジェクトはありえない。作成ソフトの誤りで、
    // 「使っていない」の意味で書かれる。組み立て直さずに null とする（qpdf・pdf.js と同じ）。
    if (e.type === 1 && e.offset === 0 && !this.recovered) return null;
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
        return this.storedObject(num, gen);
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

  /**
   * ストリームを（暗号化されていれば復号してから）展開する。壊れたデータは寛容に読む。形式に合わないところを
   * 推測で読んだら notes に書く（読み方は実装ごとに違う：結果を書き直すと、ほかの実装での見え方が変わりうる）。
   */
  decodeStream(stream: PdfStream, notes?: string[]): Uint8Array {
    const known = this.decoded.get(stream);
    if (known) return known.slice();
    return decodeStreamData(stream.dict, this.plainRaw(stream), (o) => this.resolve(o), this.maxOutput, notes);
  }

  /**
   * 編集で作るストリーム stream の、展開したデータ data（作った側が持っているもの）を覚える：decodeStream が、展開し
   * 直さずに返す（字形を足した書体のプログラムは、作ってすぐ読み直して確かめる。大きな和文の書体では 1 回 10〜50 ms）
   */
  setDecoded(stream: PdfStream, data: Uint8Array): void {
    this.decoded.set(stream, data.slice());
  }

  /** setDecoded で覚えた、展開したデータを忘れる（展開し直せる：覚え続けると、編集の履歴の分だけ大きくなる） */
  forgetDecoded(stream: PdfStream): void {
    this.decoded.delete(stream);
  }

  /** ストリームが暗号化されずに置かれるもの（xref ストリーム・平文のメタデータ）か（§7.6.2・§7.6.3）。 */
  private isCleartextStream(stream: PdfStream): boolean {
    const type = this.resolve(stream.dict.get("Type"));
    const typeName = type instanceof PdfName ? type.name : null;
    // /EncryptMetadata false なら XMP メタデータは暗号化されていない
    return typeName === "XRef" || (typeName === "Metadata" && this.security?.encryptMetadata === false);
  }

  /** ストリームの raw を、暗号化を解いた形（フィルタはかかったまま）で返す。 */
  private plainRaw(stream: PdfStream): Uint8Array {
    if (!this.isEncrypted || this.isCleartextStream(stream)) return stream.raw;
    if (this.securityError) throw new PdfError(this.securityError);
    if (!this.security) throw new PdfError("password required");
    // 持ち主がないのは、編集で新しく作ったストリーム（中身は平文）
    const owner = this.streamOwner.get(stream);
    if (!owner) return stream.raw;
    return this.security.decryptStream(stream.raw, owner[0], owner[1], this.streamCryptFilter(stream.dict));
  }

  /** ストリームに使う暗号フィルタの名前。undefined なら既定の StmF。 */
  private streamCryptFilter(dict: PdfDict): string | undefined {
    const own = this.cryptFilterName(dict);
    if (own !== undefined) return own;
    // 埋め込みファイルは /EFF の暗号フィルタを使う（§7.6.5）
    const type = this.resolve(dict.get("Type"));
    if (type instanceof PdfName && type.name === "EmbeddedFile") return this.security?.embeddedFileFilter;
    return undefined;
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
          return this.encryptionObjects.has(num) ? obj.value : this.decryptTree(obj.value, num, gen);
        }
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
    }
    return undefined;
  }

  /** オブジェクトストリームのうち、ストリームはあるが展開できなかったもの（パスワードがない、壊れているなど） */
  private readonly undecodableObjStms = new Set<number>();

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
          this.undecodableObjStms.add(num);
        }
      }
    }
    this.objStms.set(num, result);
    return result;
  }

  private readFromObjectStream(num: number, stream: number, index: number): PdfObject | undefined {
    const os = this.objectStream(stream);
    // 展開できないなら、組み立て直しても同じストリームしか見つからない：null とする
    if (!os) return this.undecodableObjStms.has(stream) ? null : undefined;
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
    this.nextNumber = 0; // 番号の割り当ては、見つけ直したオブジェクトも見て決め直す
    this.entries.clear();
    this.cache.clear();
    this.objStms.clear();
    this.undecodableObjStms.clear();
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

  // --- 編集と保存 -------------------------------------------------------------
  // 読んだオブジェクトは直接書き換えない。値を作り直して setObject・createObject に渡す。

  /** 編集があるか */
  get hasChanges(): boolean {
    return this.changes.size > 0;
  }

  /**
   * 変更の記録（置き換えた値・作ったオブジェクト・印に戻したこと）を変えた回数。読むだけ：同じ値なら、その間に記録は
   * 変わっていない（DocumentEditor.contentPoint が、記録が印のときのままかを見るのに使う）
   */
  get changeCount(): number {
    return this.tally;
  }

  /** 既存の間接オブジェクトの値を置き換える。 */
  setObject(ref: PdfRef, value: PdfObject): void {
    if (this.encryptionObjects.has(ref.num)) throw new PdfError("the encryption dictionary cannot be changed");
    const gen = this.currentGeneration(ref.num);
    if (gen === null || gen !== ref.gen) throw new PdfError(`object ${ref.num} ${ref.gen} does not exist`);
    this.changes.set(ref.num, { gen, value });
    this.tally++;
  }

  /**
   * 今の変更の記録（置き換えた値と作ったオブジェクト）の印。restoreChanges で、この時の記録に戻せる：編集を
   * 取り消すと、その編集で置き換えた値だけでなく作ったオブジェクトも記録から消え、すべて取り消して保存すると元の
   * バイト列そのものになる（何も変えない更新を足すと、xref を作り直して読む読み手で読み方が変わりうる）
   */
  changeMark(): ChangeMark {
    return { changes: new Map(this.changes), next: this.nextNumber };
  }

  /** 変更の記録を、印 mark の時に戻す */
  restoreChanges(mark: ChangeMark): void {
    this.changes.clear();
    for (const [num, change] of mark.changes) this.changes.set(num, change);
    this.nextNumber = mark.next;
    this.tally++;
  }

  /** 新しい間接オブジェクトを作り、その参照を返す。 */
  createObject(value: PdfObject): PdfRef {
    if (this.nextNumber === 0) this.nextNumber = this.firstUnusedNumber();
    const num = this.nextNumber++;
    this.changes.set(num, { gen: 0, value });
    this.tally++;
    return new PdfRef(num, 0);
  }

  /** 番号 num の今の世代番号。オブジェクトがなければ null。 */
  private currentGeneration(num: number): number | null {
    const changed = this.changes.get(num);
    if (changed) return changed.gen;
    const e = this.entries.get(num);
    if (!e || e.type === 0) return null;
    return e.type === 1 ? e.gen : 0;
  }

  /** 元のファイルでも編集でも使われていない最小の番号（/Size と、実際にある番号の両方を見る）。 */
  private firstUnusedNumber(): number {
    let n = 1;
    for (const k of this.entries.keys()) n = Math.max(n, k + 1);
    for (const k of this.changes.keys()) n = Math.max(n, k + 1);
    const size = this.trailer.get("Size");
    if (typeof size === "number" && Number.isInteger(size) && size <= MAX_OBJECT_NUMBER + 1) n = Math.max(n, size);
    return n;
  }

  /**
   * 保存したバイト列を返す（増分保存、§7.5.6）。元のバイト列はそのまま先頭に残り、
   * 編集したオブジェクトと新しい xref 節だけを後ろに足す。編集がなければ元のバイト列と同じ。
   * 文書そのもの（この PdfDocument）は変えない。続けて編集するなら、返したバイト列を読み直す。
   */
  save(options: SaveOptions = {}): Uint8Array {
    const changes = this.changes;
    if (changes.size === 0) return this.data.slice();
    if (this.isEncrypted && !this.security) {
      throw new PdfError(this.securityError ?? "password required to save an encrypted document");
    }
    const random = options.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
    const wasRecovered = this.recovered;
    const last = this.data[this.data.length - 1];
    const needsEol = this.data.length > 0 && last !== 0x0a && last !== 0x0d;
    const w = new ByteWriter(this.data.length);
    if (needsEol) w.text("\n");

    const rows = new Map<number, XrefRow>();
    if (this.recovered) {
      // 元の xref は壊れている：/Prev で辿らせず、すべてのオブジェクトを載せた xref を書く
      rows.set(0, { type: 0, next: 0, gen: 65535 });
      for (const [num, e] of this.entries) {
        if (num === 0) continue;
        if (e.type === 1) rows.set(num, { type: 1, offset: e.offset, gen: e.gen });
        else if (e.type === 2) rows.set(num, { type: 2, stream: e.stream, index: e.index });
      }
    }
    /**
     * 元はオブジェクトストリームの中にあった、変えたオブジェクト：新しいオブジェクトストリームに入れて足す（下）。xref を
     * 作り直して読む読み手（MuPDF）は、ファイルを走査して見つけたオブジェクトより、オブジェクトストリームの中のものを
     * 採る：普通の間接オブジェクトとして足すと、そうした読み手は古い値を読む。xref が表の文書（ストリームを読まない読み手
     * のための併用の形も）は、表のまま足す
     */
    const streamed = this.recovered ? [...this.entries.values()].some((e) => e.type === 2) : this.xrefKind === "stream";
    const packed: [number, PdfObject][] = [];
    // options.live：作ったが、今の版で辿れないオブジェクトは、書かない
    const fresh = (num: number) => (this.entries.get(num)?.type ?? 0) === 0;
    const live = options.live && [...changes.keys()].some(fresh) ? this.liveObjects() : null;
    for (const num of [...changes.keys()].sort((a, b) => a - b)) {
      const { gen, value } = changes.get(num)!;
      if (live && fresh(num) && !live.has(num)) continue;
      if (streamed && this.entries.get(num)?.type === 2 && gen === 0 && !this.encryptionObjects.has(num) && !(value instanceof PdfStream)) {
        packed.push([num, value]);
        continue;
      }
      rows.set(num, { type: 1, offset: w.position, gen });
      writeIndirect(w, num, gen, value, this.encryptionHooks(num, gen, value, random));
    }
    // 書く途中で xref の誤りに気づいて組み立て直した：全体の xref を書くために最初からやり直す
    if (this.recovered !== wasRecovered) return this.save(options);

    const kind = this.recovered
      ? [...rows.values()].some((r) => r.type === 2) || packed.length > 0 ? "stream" : "table"
      : packed.length > 0 ? "stream" : this.xrefKind;
    let size = this.firstUnusedNumber();
    for (let k = 0; k < packed.length; k += OBJECTS_PER_STREAM) {
      const group = packed.slice(k, k + OBJECTS_PER_STREAM);
      const num = size++;
      const stream = objectStream(group);
      group.forEach(([n], index) => rows.set(n, { type: 2, stream: num, index }));
      rows.set(num, { type: 1, offset: w.position, gen: 0 });
      writeIndirect(w, num, 0, stream, this.encryptionHooks(num, 0, stream, random));
    }
    const xrefNum = size;
    if (kind === "stream") size++;
    const trailer = new PdfDict();
    trailer.map.set("Size", size);
    for (const key of ["Root", "Info", "Encrypt"]) {
      const v = this.trailer.get(key);
      if (v !== undefined) trailer.map.set(key, v);
    }
    const id = this.nextId(random);
    if (id) trailer.map.set("ID", id);
    if (!this.recovered && this.startxref !== null) trailer.map.set("Prev", this.startxref);

    if (kind === "table") writeXrefTable(w, rows, trailer);
    else writeXrefStream(w, xrefNum, rows, trailer);

    const appendix = w.toBytes();
    const out = new Uint8Array(this.data.length + appendix.length);
    out.set(this.data);
    out.set(appendix, this.data.length);
    return out;
  }

  /**
   * 前の版を残さずに、ファイル全体を書き直したバイト列を返す（アプリの保存はこれを使う）。
   * 今の版で trailer の /Root・/Info・/Encrypt から辿れる間接オブジェクトだけを、同じ番号・世代で書く。
   * 書かないもの：過去の版の値、どこからも使われていないオブジェクト、オブジェクトストリームと xref ストリーム
   * （中身は1つずつの間接オブジェクトとして書く）、線形化の情報、コメントやオブジェクトの間のゴミ。
   * 存在しないオブジェクトへの参照は null にする（§7.3.10 で同じ意味。後で番号が使われて意味が変わるのを防ぐ）。
   * ストリームのデータは元のまま写す（暗号化された文書では、同じ鍵で暗号化し直す）。
   * 元のファイルがオブジェクトストリームを使っていれば、ストリーム以外のオブジェクトを新しいオブジェクトストリームに
   * まとめて圧縮し、xref もストリームで書く（使っていなければ使わない。PDF/A-1 などは禁じているため、形を変えない）。
   * 文書そのもの（この PdfDocument）は変えない。
   */
  rewrite(options: SaveOptions = {}): Uint8Array {
    if (this.isEncrypted && !this.security) {
      throw new PdfError(this.securityError ?? "password required to save an encrypted document");
    }
    const random = options.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
    const wasRecovered = this.recovered;
    const live = this.liveObjects();
    const root = this.withoutDanglingRefs(this.trailer.get("Root") ?? null, live);
    if (!(root instanceof PdfRef) && !(root instanceof PdfDict)) throw new PdfError("document catalog not found");

    const pack = [...this.entries.values()].some((e) => e.type === 2);
    // 書き直したファイルは、たいてい元のファイルより少し小さい（前の版を書かない）
    const w = new ByteWriter(0, this.data.length + 65536);
    // 2行目のコメントは、ファイルがバイナリを含むことを示す（§7.5.2）
    w.text(`%PDF-${this.version ?? "2.0"}\n%\xe2\xe3\xcf\xd3\n`);
    const rows = new Map<number, XrefRow>([[0, { type: 0, next: 0, gen: 65535 }]]);
    let size = 1;
    const packed: [number, PdfObject][] = [];
    /** 前に書いたものを使える（暗号化していない文書。暗号化は、書くたびに違う初期値を使う） */
    const reuse = !this.isEncrypted;
    const stillLive = (refs: readonly PdfRef[]) => refs.every((r) => live.get(r.num) === r.gen);
    for (const [num, gen] of live) {
      size = Math.max(size, num + 1);
      const raw = this.getObject(num, gen);
      // オブジェクトストリームに入れられないもの：ストリーム、世代が0でないもの、暗号化の辞書（§7.5.7）。
      // 暗号化の辞書から参照されるものも、解除する前に読めるよう外に置く
      if (pack && gen === 0 && !this.encryptionObjects.has(num) && !(raw instanceof PdfStream)) {
        packed.push([num, raw]);
        continue;
      }
      rows.set(num, { type: 1, offset: w.position, gen });
      const known = reuse && raw !== null && typeof raw === "object" ? this.written.get(raw) : undefined;
      if (known && known.num === num && known.gen === gen && stillLive(known.refs)) {
        w.bytes(known.head);
        if (raw instanceof PdfStream) w.bytes(raw.raw).text("\nendstream\nendobj\n");
        continue;
      }
      const value = this.withoutDanglingRefs(raw, live);
      const start = w.position;
      // 暗号化の辞書と、そこから参照されるものは暗号化しない（§7.6.2）
      writeIndirect(w, num, gen, value, this.encryptionObjects.has(num) ? {} : this.encryptionHooks(num, gen, value, random));
      // 覚えるのは、中の参照をどれも null にしなかったものだけ（null にしたものは、参照が書くものになると変わる）
      const refs = reuse && raw !== null && typeof raw === "object" ? refsIn(raw) : null;
      if (refs && stillLive(refs)) {
        const end = raw instanceof PdfStream ? w.position - "\nendstream\nendobj\n".length - raw.raw.length : w.position;
        this.written.set(raw as object, { num, gen, refs, head: w.slice(start, end) });
      }
    }
    // 読む途中で xref の誤りに気づいて組み立て直した：組み立て直した内容で最初からやり直す
    if (this.recovered !== wasRecovered) return this.rewrite(options);

    const packs: typeof this.writtenPacks = [];
    for (let k = 0; k < packed.length; k += OBJECTS_PER_STREAM) {
      const group = packed.slice(k, k + OBJECTS_PER_STREAM);
      const num = size++;
      const known = reuse ? this.writtenPacks[packs.length] : undefined;
      const same = known && known.entries.length === group.length && known.entries.every(([n, v], i) => group[i]![0] === n && group[i]![1] === v) && stillLive(known.refs);
      const stream = same ? known.stream : objectStream(group.map(([n, v]) => [n, this.withoutDanglingRefs(v, live)]));
      const refs = same ? known.refs : group.flatMap(([, v]) => refsIn(v));
      // 中の参照を null にしたまとめは、覚えない（参照が書くものになると変わる）
      packs.push(same ? known : stillLive(refs) ? { entries: group, refs, stream } : { entries: [], refs: [], stream });
      group.forEach(([n], index) => rows.set(n, { type: 2, stream: num, index }));
      rows.set(num, { type: 1, offset: w.position, gen: 0 });
      writeIndirect(w, num, 0, stream, this.encryptionHooks(num, 0, stream, random));
    }
    if (reuse) this.writtenPacks = packs;
    const xrefNum = size;
    if (pack) size++;
    const trailer = new PdfDict();
    trailer.map.set("Size", size);
    trailer.map.set("Root", root);
    for (const key of ["Info", "Encrypt"]) {
      const v = this.withoutDanglingRefs(this.trailer.get(key) ?? null, live);
      if (v !== null) trailer.map.set(key, v);
    }
    const id = this.nextId(random);
    if (id) trailer.map.set("ID", id);
    if (pack) writeXrefStream(w, xrefNum, rows, trailer, true);
    else writeXrefTable(w, rows, trailer);
    return w.toBytes();
  }

  /** 今の版で trailer から辿れる間接オブジェクト（番号 → 世代、番号順）。オブジェクトストリームと xref ストリームは除く。 */
  reachableObjects(): ReadonlyMap<number, number> {
    return this.liveObjects();
  }

  private liveObjects(): Map<number, number> {
    const live = new Map<number, number>();
    const stack: PdfObject[] = [];
    for (const key of ["Root", "Info", "Encrypt"]) {
      const v = this.trailer.get(key);
      if (v !== undefined) stack.push(v);
    }
    while (stack.length > 0) {
      const o = stack.pop()!;
      if (o instanceof PdfRef) {
        if (live.has(o.num)) continue;
        const v = this.getObject(o.num, o.gen);
        if (v === null || this.isContainer(v)) continue;
        live.set(o.num, o.gen);
        stack.push(v);
      } else if (Array.isArray(o)) {
        for (const x of o) stack.push(x);
      } else if (o instanceof PdfDict) {
        for (const x of o.map.values()) stack.push(x);
      } else if (o instanceof PdfStream) {
        // /Length は書くときに実際の長さを直接書くので、/Length が指すオブジェクトは要らない
        for (const [k, x] of o.dict.map) if (k !== "Length") stack.push(x);
      }
    }
    return new Map([...live].sort((a, b) => a[0] - b[0]));
  }

  /** オブジェクトを入れておく容れ物（オブジェクトストリーム・xref ストリーム）か。書き直しでは書かない。 */
  private isContainer(v: PdfObject): boolean {
    if (!(v instanceof PdfStream)) return false;
    const type = this.resolve(v.dict.get("Type"));
    return type instanceof PdfName && (type.name === "ObjStm" || type.name === "XRef");
  }

  /** 書き直しで書かないオブジェクトへの参照を null にした値（変わらない部分は同じオブジェクトのまま）。 */
  private withoutDanglingRefs(o: PdfObject, live: Map<number, number>): PdfObject {
    if (o instanceof PdfRef) return live.get(o.num) === o.gen ? o : null;
    if (Array.isArray(o)) {
      let out: PdfObject[] | null = null;
      o.forEach((x, i) => {
        const y = this.withoutDanglingRefs(x, live);
        if (y !== x) (out ??= [...o])[i] = y;
      });
      return out ?? o;
    }
    if (o instanceof PdfDict) {
      let out: Map<string, PdfObject> | null = null;
      for (const [k, x] of o.map) {
        const y = this.withoutDanglingRefs(x, live);
        if (y !== x) (out ??= new Map(o.map)).set(k, y);
      }
      return out ? new PdfDict(out) : o;
    }
    if (o instanceof PdfStream) {
      const dict = this.withoutDanglingRefs(o.dict, live) as PdfDict;
      if (dict === o.dict) return o;
      const s = new PdfStream(dict, o.raw, o.offset);
      const owner = this.streamOwner.get(o);
      if (owner) this.streamOwner.set(s, owner); // 暗号化の鍵を決める持ち主を引き継ぐ
      return s;
    }
    return o;
  }

  /** 保存する版の文書 ID（§14.4）。1つ目は変えず、2つ目は版ごとに新しくする。 */
  private nextId(random: (n: number) => Uint8Array): PdfString[] | null {
    const ids = this.resolve(this.trailer.get("ID"));
    const first = Array.isArray(ids) ? this.resolve(ids[0]) : null;
    const next = new PdfString(random(16), true);
    if (first instanceof PdfString) return [new PdfString(first.bytes, true), next];
    // 暗号化の鍵は ID の1つ目から作る（R2〜R4）。もとが無いなら、足すと開けなくなるので足さない。
    if (this.isEncrypted) return null;
    return [next, next];
  }

  /** 暗号化された文書で、オブジェクト num gen として書くときの文字列・ストリームの暗号化（§7.6.2）。 */
  private encryptionHooks(num: number, gen: number, value: PdfObject, random: (n: number) => Uint8Array) {
    const sec = this.security;
    if (!this.isEncrypted || !sec) return {};
    // xref ストリームは、辞書の文字列も含めて暗号化しない（§7.6.3。読むときも復号しない）
    if (value instanceof PdfStream) {
      const type = this.resolve(value.dict.get("Type"));
      if (type instanceof PdfName && type.name === "XRef") return {};
    }
    return {
      string: (b: Uint8Array) => sec.encryptString(b, num, gen, random(16)),
      stream: (s: PdfStream) => {
        if (this.isCleartextStream(s)) return s.raw;
        const owner = this.streamOwner.get(s);
        // 同じオブジェクトとして読んだストリームは、同じ鍵で暗号化されたままなのでそのまま書く
        if (owner && owner[0] === num && owner[1] === gen) return s.raw;
        return sec.encryptStream(this.plainRaw(s), num, gen, random(16), this.streamCryptFilter(s.dict));
      },
    };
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
      const rawKids = dict.get("Kids");
      const resolved = this.resolve(rawKids);
      // /Kids が配列でなく1つの子を直接指す壊れたファイルもある（qpdf・poppler と同じく1つの子として読む）
      const kids = Array.isArray(resolved) ? resolved : resolved instanceof PdfDict ? [rawKids!] : null;
      const typeName = type instanceof PdfName ? type.name : null;
      if (typeName !== "Page" && kids) {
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

/** 値 o の中の参照（辞書・配列・ストリームの辞書の中まで） */
function refsIn(o: PdfObject, out: PdfRef[] = []): PdfRef[] {
  if (o instanceof PdfRef) out.push(o);
  else if (Array.isArray(o)) for (const x of o) refsIn(x, out);
  else if (o instanceof PdfDict) for (const x of o.map.values()) refsIn(x, out);
  else if (o instanceof PdfStream) refsIn(o.dict, out);
  return out;
}
