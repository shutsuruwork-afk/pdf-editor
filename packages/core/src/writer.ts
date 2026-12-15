// 書き出し：オブジェクトの直列化（ISO 32000-2 §7.3）と、相互参照（xref）の節（§7.5.4・§7.5.8）。
// 増分保存の組み立ては document.ts の save() が行う。

import { PdfError } from "./errors";
import { deflate } from "./filters/deflate";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "./objects";

/** 推奨される1行の長さ（§7.5.1：255バイトを超えない）より余裕を持って改行する目安 */
const WRAP_COLUMN = 200;
const MAX_DEPTH = 512;

/** バイト列を書き足していく。position はファイル全体での位置（base から数える）。 */
export class ByteWriter {
  private buf: Uint8Array;
  private used = 0;
  private checked = 0;
  private lineStart = 0;

  /**
   * 今の行で書いたバイト数。区切りを決めるときに、未確認の部分を末尾から
   * 最初の改行までだけ調べる。画像・書体の本体は直後に改行を書くため、
   * 巨大なバイナリを CR と LF のために毎回走査する必要はない。
   */
  get column(): number {
    for (let i = this.used - 1; i >= this.checked; i--) {
      if (this.buf[i] === 0x0a || this.buf[i] === 0x0d) {
        this.lineStart = i + 1;
        break;
      }
    }
    this.checked = this.used;
    return this.used - this.lineStart;
  }

  set column(n: number) {
    this.checked = this.used;
    this.lineStart = this.used - n;
  }

  /** capacity は、はじめに取る大きさ（書く量の見込み。足りなければ広げる） */
  constructor(
    private readonly base = 0,
    capacity = 4096,
  ) {
    this.buf = new Uint8Array(Math.max(4096, capacity));
  }

  get position(): number {
    return this.base + this.used;
  }

  private reserve(n: number): void {
    if (this.used + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.used + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.used));
    this.buf = next;
  }

  bytes(b: Uint8Array): this {
    this.reserve(b.length);
    this.buf.set(b, this.used);
    this.used += b.length;
    return this;
  }

  /** 1文字=1バイトで書く（0〜255 の文字だけを渡すこと）。 */
  text(s: string): this {
    this.reserve(s.length);
    for (let i = 0; i < s.length; i++) this.buf[this.used + i] = s.charCodeAt(i);
    this.used += s.length;
    return this;
  }

  /** 字句の区切り。行が長くなっていれば改行にする。 */
  separator(): this {
    return this.text(this.column >= WRAP_COLUMN ? "\n" : " ");
  }

  toBytes(): Uint8Array {
    return this.buf.slice(0, this.used);
  }

  /** 書いたバイト列のうち、位置 from から to まで（position と同じ数え方）の写し */
  slice(from: number, to: number): Uint8Array {
    return this.buf.slice(from - this.base, to - this.base);
  }
}

/**
 * 数値を書く（§7.3.3）。PDF には指数表記がないので、桁を展開して書く。
 * JavaScript の最短表現の桁をそのまま使うので、読み直すと同じ値になる。
 */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) throw new PdfError("cannot write a non-finite number");
  const s = String(n === 0 ? 0 : n); // -0 は 0 と書く
  const e = s.indexOf("e");
  if (e < 0) return s;
  const sign = s.startsWith("-") ? "-" : "";
  const mantissa = s.slice(sign.length, e);
  const exp = Number(s.slice(e + 1));
  const dot = mantissa.indexOf(".");
  const digits = mantissa.replace(".", "");
  const intLen = (dot < 0 ? mantissa.length : dot) + exp;
  if (intLen <= 0) return `${sign}0.${"0".repeat(-intLen)}${digits}`;
  if (intLen >= digits.length) return sign + digits + "0".repeat(intLen - digits.length);
  return `${sign}${digits.slice(0, intLen)}.${digits.slice(intLen)}`;
}

const HEX = "0123456789abcdef";
/** そのまま書ける文字（0x21〜0x7e のうち、区切り文字と # を除く） */
const PLAIN_NAME = /^[!"$&'*+,\-.0-9:;=?@A-Z\\^_`a-z|~]*$/;

/** 名前を書く（§7.3.5）。範囲外のバイト・区切り文字・# は #xx で書く。 */
export function formatName(name: string): string {
  // ほとんどの名前は、そのまま書ける文字だけでできている
  if (PLAIN_NAME.test(name)) return `/${name}`;
  let bytes: ArrayLike<number>;
  if ([...name].some((c) => c.codePointAt(0)! > 0xff)) {
    bytes = new TextEncoder().encode(name); // コードで作った名前（読んだ名前は1文字=1バイト）
  } else {
    bytes = Array.from(name, (c) => c.charCodeAt(0));
  }
  let out = "/";
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]!;
    const plain =
      c > 0x20 && c < 0x7f && c !== 0x23 && c !== 0x28 && c !== 0x29 && c !== 0x3c && c !== 0x3e &&
      c !== 0x5b && c !== 0x5d && c !== 0x7b && c !== 0x7d && c !== 0x2f && c !== 0x25;
    out += plain ? String.fromCharCode(c) : `#${HEX[c >> 4]}${HEX[c & 15]}`;
  }
  return out;
}

/** 文字列を書く形にする（§7.3.4）。16進表記かどうかは読んだときのものを保つ。 */
export function formatString(bytes: Uint8Array, hex: boolean): Uint8Array {
  if (hex) {
    const out = new Uint8Array(bytes.length * 2 + 2);
    out[0] = 0x3c;
    for (let i = 0; i < bytes.length; i++) {
      out[1 + i * 2] = HEX.charCodeAt(bytes[i]! >> 4);
      out[2 + i * 2] = HEX.charCodeAt(bytes[i]! & 15);
    }
    out[out.length - 1] = 0x3e;
    return out;
  }
  // 括弧と \ はエスケープする。行末は読むときに LF へ正規化されるので、CR と LF もエスケープで書く。
  const out: number[] = [0x28];
  for (const c of bytes) {
    if (c === 0x28 || c === 0x29 || c === 0x5c) out.push(0x5c, c);
    else if (c === 0x0d) out.push(0x5c, 0x72);
    else if (c === 0x0a) out.push(0x5c, 0x6e);
    else out.push(c);
  }
  out.push(0x29);
  return Uint8Array.from(out);
}

export interface WriteHooks {
  /** 文字列のバイト列を、書き出す形（暗号化したもの）に変える */
  string?: (bytes: Uint8Array) => Uint8Array;
}

/** 直接オブジェクトを書く。ストリームは間接オブジェクトとしてしか書けない（writeIndirect）。 */
export function writeObject(w: ByteWriter, o: PdfObject, hooks: WriteHooks = {}, depth = 0): void {
  if (depth > MAX_DEPTH) throw new PdfError("object nesting too deep to write");
  if (o === null) w.text("null");
  else if (typeof o === "boolean") w.text(o ? "true" : "false");
  else if (typeof o === "number") w.text(formatNumber(o));
  else if (o instanceof PdfName) w.text(formatName(o.name));
  else if (o instanceof PdfString) w.bytes(formatString(hooks.string ? hooks.string(o.bytes) : o.bytes, o.hex));
  else if (o instanceof PdfRef) w.text(`${o.num} ${o.gen} R`);
  else if (Array.isArray(o)) {
    w.text("[");
    o.forEach((x, i) => {
      if (i > 0) w.separator();
      writeObject(w, x, hooks, depth + 1);
    });
    w.text("]");
  } else if (o instanceof PdfDict) {
    w.text("<<");
    for (const [k, v] of o.map) {
      if (v === null) continue; // 値が null の項目は、項目がないのと同じ（§7.3.7）
      w.separator().text(formatName(k)).text(" ");
      writeObject(w, v, hooks, depth + 1);
    }
    w.separator().text(">>");
  } else if (o instanceof PdfStream) {
    throw new PdfError("a stream can only be written as an indirect object");
  } else {
    throw new PdfError("unknown object type");
  }
}

export interface IndirectHooks extends WriteHooks {
  /** ストリームの中身を、書き出す形（暗号化したもの）にする。省くと raw をそのまま書く。 */
  stream?: (s: PdfStream) => Uint8Array;
}

/** 間接オブジェクト「num gen obj … endobj」を書く（§7.3.10）。ストリームの /Length は実際の長さにする。 */
export function writeIndirect(w: ByteWriter, num: number, gen: number, value: PdfObject, hooks: IndirectHooks = {}): void {
  w.text(`${num} ${gen} obj\n`);
  if (value instanceof PdfStream) {
    const raw = hooks.stream ? hooks.stream(value) : value.raw;
    const dict = new PdfDict(new Map(value.dict.map));
    dict.map.set("Length", raw.length); // 別のオブジェクトを指す /Length も、ここで直接の値にする
    writeObject(w, dict, hooks);
    w.text("\nstream\n").bytes(raw).text("\nendstream");
  } else {
    writeObject(w, value, hooks);
  }
  w.text("\nendobj\n");
}

/** xref の1行。type 0 は空き（next は次の空き番号）、1 は位置、2 はオブジェクトストリームの中。 */
export type XrefRow =
  | { type: 0; next: number; gen: number }
  | { type: 1; offset: number; gen: number }
  | { type: 2; stream: number; index: number };

/** 番号の昇順に並べ、連続する番号ごとの [最初の番号, 個数] にまとめる。 */
function subsections(nums: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const n of [...nums].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && last[0] + last[1] === n) last[1]++;
    else out.push([n, 1]);
  }
  return out;
}

/** 表形式の xref と trailer を書く（§7.5.4・§7.5.5）。戻り値は xref の位置。 */
export function writeXrefTable(w: ByteWriter, rows: Map<number, XrefRow>, trailer: PdfDict): number {
  const at = w.position;
  w.text("xref\n");
  for (const [first, count] of subsections([...rows.keys()])) {
    w.text(`${first} ${count}\n`);
    for (let n = first; n < first + count; n++) {
      const r = rows.get(n)!;
      if (r.type === 2) throw new PdfError("an xref table cannot point into an object stream");
      const f2 = r.type === 0 ? r.next : r.offset;
      if (f2 > 9_999_999_999) throw new PdfError("offset too large for an xref table");
      // 各行はちょうど20バイト：10桁 SP 5桁 SP n|f CR LF
      w.text(`${String(f2).padStart(10, "0")} ${String(r.gen).padStart(5, "0")} ${r.type === 0 ? "f" : "n"}\r\n`);
    }
  }
  w.text("trailer\n");
  writeObject(w, trailer);
  w.text(`\nstartxref\n${at}\n%%EOF\n`);
  return at;
}

function byteWidth(v: number): number {
  let n = 1;
  while (v >= 256 ** n) n++;
  return n;
}

/**
 * ストリーム形式の xref を書く（§7.5.8）。num は xref ストリーム自身の番号で、自身の行も含める。
 * dict には /Size・/Root・/Prev などを入れておく（/Type・/W・/Index・/Length・/Filter はここで決める）。
 * compress なら Flate で圧縮する。戻り値は xref の位置。xref ストリームは暗号化しない。
 */
export function writeXrefStream(w: ByteWriter, num: number, rows: Map<number, XrefRow>, dict: PdfDict, compress = false): number {
  const at = w.position;
  const all = new Map(rows);
  all.set(num, { type: 1, offset: at, gen: 0 });
  const f2 = (r: XrefRow) => (r.type === 0 ? r.next : r.type === 1 ? r.offset : r.stream);
  const f3 = (r: XrefRow) => (r.type === 2 ? r.index : r.gen);
  const w2 = Math.max(...[...all.values()].map((r) => byteWidth(f2(r))));
  const w3 = Math.max(...[...all.values()].map((r) => byteWidth(f3(r))));
  const parts = subsections([...all.keys()]);
  const width = 1 + w2 + w3;
  const data = new Uint8Array(all.size * width);
  let pos = 0;
  const put = (v: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) data[pos + i] = Math.floor(v / 256 ** (n - 1 - i)) % 256;
    pos += n;
  };
  for (const [first, count] of parts) {
    for (let n = first; n < first + count; n++) {
      const r = all.get(n)!;
      put(r.type, 1);
      put(f2(r), w2);
      put(f3(r), w3);
    }
  }
  const d = new PdfDict(new Map(dict.map));
  d.map.set("Type", new PdfName("XRef"));
  d.map.set("W", [1, w2, w3]);
  d.map.set("Index", parts.flat());
  d.map.delete("Filter");
  d.map.delete("DecodeParms");
  if (compress) d.map.set("Filter", new PdfName("FlateDecode"));
  writeIndirect(w, num, 0, new PdfStream(d, compress ? deflate(data) : data, 0));
  w.text(`startxref\n${at}\n%%EOF\n`);
  return at;
}

/**
 * オブジェクトストリーム（§7.5.7）を作る。objects は [番号, 値] の並びで、値はストリーム以外・世代0のもの。
 * 中の文字列は個別には暗号化しない（暗号化された文書では、ストリームごと暗号化する）。Flate で圧縮する。
 */
export function objectStream(objects: [number, PdfObject][]): PdfStream {
  const body = new ByteWriter();
  const offsets: number[] = [];
  for (const [, value] of objects) {
    offsets.push(body.position);
    writeObject(body, value);
    body.text("\n");
  }
  const header = objects.map(([num], i) => `${num} ${offsets[i]}`).join(" ") + "\n";
  const data = new Uint8Array(header.length + body.position);
  for (let i = 0; i < header.length; i++) data[i] = header.charCodeAt(i);
  data.set(body.toBytes(), header.length);
  const dict = new PdfDict(
    new Map<string, PdfObject>([
      ["Type", new PdfName("ObjStm")],
      ["N", objects.length],
      ["First", header.length],
      ["Filter", new PdfName("FlateDecode")],
    ]),
  );
  return new PdfStream(dict, deflate(data), 0);
}
