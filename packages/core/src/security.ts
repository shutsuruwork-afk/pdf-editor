// 標準セキュリティハンドラ（ISO 32000-2 §7.6.4）：パスワードから鍵を導き、文字列とストリームを復号する。
// R2〜R4（RC4・AES-128、Algorithm 1〜7）、R5（廃止された拡張）と R6（AES-256、Algorithm 2.A・2.B）。

import { cbcDecrypt, cbcEncrypt, md5, rc4, sha256, sha384, sha512 } from "./crypto";
import { PdfError } from "./errors";
import { PdfDict, PdfName, PdfString, type PdfObject } from "./objects";

/** 暗号化の方式（暗号フィルタの CFM） */
type Method = "None" | "V2" | "AESV2" | "AESV3";

const PADDING = Uint8Array.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** R2〜R4：パスワード（PDFDocEncoding）を32バイトに切り詰め、足りなければ PADDING で埋める。 */
function padPassword(pw: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  const n = Math.min(pw.length, 32);
  out.set(pw.subarray(0, n));
  out.set(PADDING.subarray(0, 32 - n), n);
  return out;
}

function bytesOf(o: PdfObject | undefined): Uint8Array | null {
  return o instanceof PdfString ? o.bytes : null;
}

/** 暗号化の設定（/Encrypt 辞書から読んだもの） */
interface Config {
  v: number;
  r: number;
  o: Uint8Array;
  u: Uint8Array;
  p: number;
  encryptMetadata: boolean;
  methods: Map<string, Method>;
  stringMethod: Method;
  streamMethod: Method;
  /** 埋め込みファイルに使う暗号フィルタの名前（/EFF）。なければ StmF と同じ。 */
  embeddedFileFilter: string | undefined;
  cfLength: number | null;
}

export class SecurityHandler {
  private constructor(
    /** ファイル鍵。パスワードなしで開いた（文字列・ストリームが暗号化されていない）ときは null。 */
    private readonly key: Uint8Array | null,
    private readonly revision: number,
    private readonly config: Config,
    /** 所有者パスワードで開いたか */
    readonly isOwner: boolean,
  ) {}

  /**
   * 利用者の権限（§7.6.4.2 表 22 の /P）のビット（1 始まり）が立っているか。所有者パスワードで開いたなら、すべて許す
   * （§7.6.4.1：所有者パスワードは文書のすべての操作を許す）。
   */
  allows(bit: number): boolean {
    return this.isOwner || ((this.config.p >>> (bit - 1)) & 1) === 1;
  }

  get encryptMetadata(): boolean {
    return this.config.encryptMetadata;
  }

  /** 埋め込みファイルのストリームに使う暗号フィルタの名前（§7.6.5 の /EFF）。undefined なら既定の StmF。 */
  get embeddedFileFilter(): string | undefined {
    return this.config.embeddedFileFilter;
  }

  /** 鍵を持っているか（false なら、暗号化された埋め込みファイルなどはパスワードがないと読めない） */
  get hasKey(): boolean {
    return this.key !== null;
  }

  /**
   * /Encrypt 辞書とファイル識別子（/ID の1つ目）から開く。
   * password はバイト列（R2〜R4 は PDFDocEncoding、R5・R6 は SASLprep 後の UTF-8）。合わなければ null。
   */
  static open(enc: PdfDict, id0: Uint8Array, password: Uint8Array): SecurityHandler | null {
    const config = SecurityHandler.readConfig(enc);
    const { v, r, o, u, p, encryptMetadata, cfLength } = config;

    if (r >= 5) {
      const key = SecurityHandler.keyR6(r, enc, o, u, password);
      if (!key) return null;
      return new SecurityHandler(key.key, r, config, key.owner);
    }

    const lengthBits = r === 2 ? 40 : num(enc.get("Length"), 0) || cfLength || (v >= 4 ? 128 : 40);
    const n = Math.max(5, Math.min(16, Math.floor(lengthBits / 8)));
    const keyFor = (userPw: Uint8Array) => {
      // Algorithm 2
      const pb = new Uint8Array(4);
      new DataView(pb.buffer).setInt32(0, p, true);
      const extra = r >= 4 && !encryptMetadata ? Uint8Array.of(0xff, 0xff, 0xff, 0xff) : new Uint8Array(0);
      let h = md5(concat(padPassword(userPw), o.subarray(0, 32), pb, id0, extra));
      if (r >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, n));
      return h.subarray(0, n);
    };
    const checkUser = (key: Uint8Array) => {
      // Algorithm 4・5
      if (r === 2) return equal(rc4(key, PADDING), u.subarray(0, 32));
      let x = rc4(key, md5(concat(PADDING, id0)));
      for (let i = 1; i <= 19; i++) x = rc4(key.map((b) => b ^ i), x);
      return equal(x.subarray(0, 16), u.subarray(0, 16));
    };

    // まず利用者パスワードとして、次に所有者パスワードとして試す（Algorithm 6・7）
    let key = keyFor(password);
    if (checkUser(key)) return new SecurityHandler(key, r, config, false);
    let h = md5(padPassword(password));
    if (r >= 3) for (let i = 0; i < 50; i++) h = md5(h);
    const ok = h.subarray(0, n);
    let userPw = o.subarray(0, 32);
    if (r === 2) userPw = rc4(ok, userPw);
    else for (let i = 19; i >= 0; i--) userPw = rc4(ok.map((b) => b ^ i), userPw);
    key = keyFor(userPw);
    if (checkUser(key)) return new SecurityHandler(key, r, config, true);
    return null;
  }

  /**
   * パスワードが合わなくても開ける場合（文字列とストリームは暗号化せず、埋め込みファイルだけを
   * 暗号化した文書。§7.6.5 の /EFF と /AuthEvent /EFOpen）の、鍵を持たないハンドラ。開けなければ null。
   */
  static withoutPassword(enc: PdfDict): SecurityHandler | null {
    const config = SecurityHandler.readConfig(enc);
    if (config.stringMethod !== "None" || config.streamMethod !== "None") return null;
    return new SecurityHandler(null, config.r, config, false);
  }

  private static readConfig(enc: PdfDict): Config {
    const filter = enc.get("Filter");
    if (!(filter instanceof PdfName) || filter.name !== "Standard") {
      throw new PdfError(`unsupported security handler ${filter instanceof PdfName ? filter.name : "?"}`);
    }
    const v = num(enc.get("V"), 0);
    const r = num(enc.get("R"), 0);
    const o = bytesOf(enc.get("O"));
    const u = bytesOf(enc.get("U"));
    const p = num(enc.get("P"), 0);
    if (!o || !u || r < 2 || r > 6) throw new PdfError("invalid /Encrypt dictionary");
    const encryptMetadata = enc.get("EncryptMetadata") !== false;

    // 暗号フィルタ（V4・V5）
    const methods = new Map<string, Method>([["Identity", "None"]]);
    let cfLength: number | null = null;
    const cf = enc.get("CF");
    if (cf instanceof PdfDict) {
      for (const [name, entry] of cf.map) {
        if (!(entry instanceof PdfDict)) continue;
        const cfm = entry.get("CFM");
        const m = cfm instanceof PdfName && ["None", "V2", "AESV2", "AESV3"].includes(cfm.name) ? (cfm.name as Method) : "None";
        methods.set(name, m);
        const l = entry.get("Length");
        if (name === "StdCF" && typeof l === "number") cfLength = l < 40 ? l * 8 : l; // バイトで書く作成ソフトがある
      }
    }
    const pick = (key: string): Method => {
      if (v < 4) return "V2";
      const n = enc.get(key);
      return methods.get(n instanceof PdfName ? n.name : "Identity") ?? "None";
    };
    const stringMethod = pick("StrF");
    const streamMethod = pick("StmF");
    const eff = enc.get("EFF");
    const embeddedFileFilter = v >= 4 && eff instanceof PdfName ? eff.name : undefined;
    return { v, r, o, u, p, encryptMetadata, methods, stringMethod, streamMethod, embeddedFileFilter, cfLength };
  }

  /** R5・R6（Algorithm 2.A）。 */
  private static keyR6(r: number, enc: PdfDict, o: Uint8Array, u: Uint8Array, password: Uint8Array) {
    const pw = password.subarray(0, 127);
    const hash = (input: Uint8Array, salt: Uint8Array, userKey: Uint8Array) =>
      r === 5 ? sha256(concat(input, salt, userKey)) : hash2B(input, salt, userKey);
    const oe = bytesOf(enc.get("OE"));
    const ue = bytesOf(enc.get("UE"));
    if (o.length < 48 || u.length < 48) throw new PdfError("invalid /O or /U for revision 5 or 6");
    const u48 = u.subarray(0, 48);
    const zero = new Uint8Array(16);
    if (equal(hash(pw, o.subarray(32, 40), u48), o.subarray(0, 32))) {
      if (!oe) throw new PdfError("missing /OE");
      return { key: cbcDecrypt(hash(pw, o.subarray(40, 48), u48), zero, oe.subarray(0, 32), false), owner: true };
    }
    if (equal(hash(pw, u.subarray(32, 40), new Uint8Array(0)), u.subarray(0, 32))) {
      if (!ue) throw new PdfError("missing /UE");
      return { key: cbcDecrypt(hash(pw, u.subarray(40, 48), new Uint8Array(0)), zero, ue.subarray(0, 32), false), owner: false };
    }
    return null;
  }

  private objectKey(num: number, gen: number, method: Method): Uint8Array {
    if (!this.key) throw new PdfError("password required");
    if (method === "AESV3") return this.key; // R5・R6 はファイル鍵をそのまま使う
    // Algorithm 1
    const salt = method === "AESV2" ? Uint8Array.of(0x73, 0x41, 0x6c, 0x54) : new Uint8Array(0);
    const k = concat(this.key, Uint8Array.of(num & 0xff, (num >> 8) & 0xff, (num >> 16) & 0xff, gen & 0xff, (gen >> 8) & 0xff), salt);
    return md5(k).subarray(0, Math.min(this.key.length + 5, 16));
  }

  private decrypt(data: Uint8Array, num: number, gen: number, method: Method): Uint8Array {
    if (method === "None") return data;
    const key = this.objectKey(num, gen, method);
    if (method === "V2") return rc4(key, data);
    if (data.length < 16) return new Uint8Array(0); // 初期化ベクトルすらない
    return cbcDecrypt(key, data.subarray(0, 16), data.subarray(16), true);
  }

  private encrypt(data: Uint8Array, num: number, gen: number, method: Method, iv: Uint8Array): Uint8Array {
    if (method === "None") return data;
    const key = this.objectKey(num, gen, method);
    if (method === "V2") return rc4(key, data);
    return concat(iv, cbcEncrypt(key, iv, data, true));
  }

  decryptString(data: Uint8Array, num: number, gen: number): Uint8Array {
    return this.decrypt(data, num, gen, this.config.stringMethod);
  }

  /** cryptFilter はストリーム自身の /Crypt フィルタで指定された名前（なければ既定の StmF）。 */
  decryptStream(data: Uint8Array, num: number, gen: number, cryptFilter?: string): Uint8Array {
    return this.decrypt(data, num, gen, this.methodFor(cryptFilter));
  }

  /** 書き出し用。iv は AES のときの初期化ベクトル（16バイトの乱数）。 */
  encryptString(data: Uint8Array, num: number, gen: number, iv: Uint8Array): Uint8Array {
    return this.encrypt(data, num, gen, this.config.stringMethod, iv);
  }

  encryptStream(data: Uint8Array, num: number, gen: number, iv: Uint8Array, cryptFilter?: string): Uint8Array {
    return this.encrypt(data, num, gen, this.methodFor(cryptFilter), iv);
  }

  private methodFor(cryptFilter: string | undefined): Method {
    return cryptFilter === undefined ? this.config.streamMethod : (this.config.methods.get(cryptFilter) ?? "None");
  }

  get revisionNumber(): number {
    return this.revision;
  }
}

function num(v: PdfObject | undefined, def: number): number {
  return typeof v === "number" ? v : def;
}

/**
 * R5・R6 のパスワードの前処理（§7.6.4.3.3：RFC 4013 SASLprep）。
 * 対応付け（B.1 の文字を消し、C.1.2 の空白を U+0020 にする）と NFKC 正規化を行う。
 * 禁止文字の検査はしない（読む側は寛容に。合わなければ呼び出し側が元の文字列でも試す）。
 */
export function saslprep(password: string): string {
  let out = "";
  for (const ch of password) {
    const c = ch.codePointAt(0)!;
    const toNothing =
      c === 0xad || c === 0x34f || c === 0x1806 || (c >= 0x180b && c <= 0x180d) || (c >= 0x200b && c <= 0x200d) ||
      c === 0x2060 || (c >= 0xfe00 && c <= 0xfe0f) || c === 0xfeff;
    if (toNothing) continue;
    const space = c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x202f || c === 0x205f || c === 0x3000;
    out += space ? " " : ch;
  }
  return out.normalize("NFKC");
}

/** Algorithm 2.B（R6 のハッシュ）。 */
export function hash2B(password: Uint8Array, salt: Uint8Array, userKey: Uint8Array): Uint8Array {
  let k = sha256(concat(password, salt, userKey));
  for (let round = 0; ; round++) {
    const k1 = concat(password, k, userKey);
    const k64 = new Uint8Array(k1.length * 64);
    for (let i = 0; i < 64; i++) k64.set(k1, i * k1.length);
    const e = cbcEncrypt(k.subarray(0, 16), k.subarray(16, 32), k64, false);
    let mod = 0;
    for (let i = 0; i < 16; i++) mod += e[i]!;
    mod %= 3;
    k = mod === 0 ? sha256(e) : mod === 1 ? sha384(e) : sha512(e);
    // 64 回（0〜63回目）は必ず行い、その後は「E の最後のバイト ≤ 済んだ回数 − 32」になるまで続ける
    const done = round + 1;
    if (done >= 64 && e[e.length - 1]! <= done - 32) break;
  }
  return k.subarray(0, 32);
}
