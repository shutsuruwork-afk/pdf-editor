// CMap（§9.7.5・§9.10.3）。文字列を文字コードに区切る codespace と、コードから CID（合成フォントの
// エンコーディング）または Unicode（ToUnicode）への対応を読む。壊れた入力でも寛容に読み、巨大な範囲は展開しない。

import { Lexer, type Token } from "../lexer";

export interface CodespaceRange {
  /** コードのバイト数（1〜4） */
  readonly length: number;
  /** 各バイトの下限と上限（codespace はバイトごとの範囲の組。§9.7.6.2） */
  readonly low: Uint8Array;
  readonly high: Uint8Array;
}

export interface CharCode {
  readonly code: number;
  readonly length: number;
  /** どの codespace にも合わなかった（§9.7.6.3） */
  readonly invalid: boolean;
}

/** 範囲を展開して持つ件数の上限。超えた分は範囲のまま持つ（<00000000> <FFFFFFFF> のような範囲で確保が膨らまない）。 */
const EXPAND_BUDGET = 1 << 18;

/** コード → 値。個別の対応と、展開しなかった範囲。後に定義したものが勝つ（範囲は展開した分だけ）。 */
export class CodeMap<T> {
  private readonly single = new Map<number, T>();
  private readonly ranges: { lo: number; hi: number; at: (code: number) => T }[] = [];
  private budget = EXPAND_BUDGET;

  set(code: number, value: T): void {
    this.single.set(code, value);
  }

  setRange(lo: number, hi: number, at: (code: number) => T): void {
    if (hi < lo) return;
    if (hi - lo + 1 <= this.budget) {
      this.budget -= hi - lo + 1;
      for (let c = lo; c <= hi; c++) this.single.set(c, at(c));
    } else {
      this.ranges.push({ lo, hi, at });
    }
  }

  get(code: number): T | undefined {
    const v = this.single.get(code);
    if (v !== undefined) return v;
    for (let i = this.ranges.length - 1; i >= 0; i--) {
      const r = this.ranges[i]!;
      if (code >= r.lo && code <= r.hi) return r.at(code);
    }
    return undefined;
  }

  get size(): number {
    return this.single.size + this.ranges.length;
  }

  /** 有限の対応を列挙できる場合だけ。書き足すために巨大な範囲を展開してしまわない。 */
  entries(): IterableIterator<[number, T]> | null {
    return this.ranges.length ? null : this.single.entries();
  }

  /** 足りないものを parent から補う（usecmap）。 */
  inherit(parent: CodeMap<T>): void {
    for (const [c, v] of parent.single) if (!this.single.has(c)) this.single.set(c, v);
    this.ranges.unshift(...parent.ranges);
  }
}

export class CMap {
  name: string | null = null;
  /** WMode 1（縦書き） */
  vertical = false;
  /** usecmap で参照する、定義済みの CMap の名前（ここでは解決しない） */
  useCMap: string | null = null;
  readonly codespace: CodespaceRange[] = [];
  /** コード → CID（cidchar・cidrange） */
  readonly cids = new CodeMap<number>();
  /** コード → notdef の CID（notdefchar・notdefrange） */
  readonly notdef = new CodeMap<number>();
  /** コード → Unicode（bfchar・bfrange） */
  readonly unicode = new CodeMap<string>();

  /**
   * offset から1つのコードを読む（§9.7.6.2）。1バイトから順に、その長さの codespace に合うかを見る。
   * どれにも合わなければ、先頭のバイトが最も多く合う codespace の長さだけ読む（同じなら短いほう）。
   * 先頭のバイトさえ合わなければ、最も短い codespace の長さだけ読む。codespace がなければ1バイト。
   */
  readCode(bytes: Uint8Array, offset: number): CharCode {
    const left = bytes.length - offset;
    for (let n = 1; n <= 4 && n <= left; n++) {
      for (const r of this.codespace) {
        if (r.length === n && matches(r, bytes, offset, n) === n) return { code: codeOf(bytes, offset, n), length: n, invalid: false };
      }
    }
    let best: CodespaceRange | null = null;
    let bestMatched = 0;
    let shortest = 0;
    for (const r of this.codespace) {
      if (shortest === 0 || r.length < shortest) shortest = r.length;
      const k = matches(r, bytes, offset, Math.min(r.length, left));
      if (k > bestMatched || (k === bestMatched && k > 0 && best && r.length < best.length)) {
        best = r;
        bestMatched = k;
      }
    }
    const n = Math.max(1, Math.min(left, best && bestMatched > 0 ? best.length : shortest || 1));
    return { code: codeOf(bytes, offset, n), length: n, invalid: true };
  }

  /** コードを数だけで覚えている箇所（使用中のコードなど）から、元の長さの候補を求める。 */
  lengths(code: number): number[] {
    const ns: number[] = [];
    for (const r of this.codespace) {
      if (code >= 256 ** r.length || ns.includes(r.length)) continue;
      let ok = true;
      for (let i = r.length - 1, v = code; i >= 0; i--, v = Math.floor(v / 256)) {
        if (v % 256 < r.low[i]! || v % 256 > r.high[i]!) { ok = false; break; }
      }
      if (ok) ns.push(r.length);
    }
    return ns;
  }

  /** 範囲に合うコードの CID。なければ notdef の CID、それもなければ 0（§9.7.6.3）。 */
  cid(code: number): number {
    return this.cids.get(code) ?? this.notdef.get(code) ?? 0;
  }

  /** usecmap の CMap から、足りない codespace と対応を補う。 */
  inherit(parent: CMap): void {
    for (const r of parent.codespace) {
      if (!this.codespace.some((s) => s.length === r.length && equal(s.low, r.low) && equal(s.high, r.high))) this.codespace.push(r);
    }
    this.cids.inherit(parent.cids);
    this.notdef.inherit(parent.notdef);
    this.unicode.inherit(parent.unicode);
    if (this.name === null) this.name = parent.name;
  }
}

function matches(r: CodespaceRange, bytes: Uint8Array, offset: number, n: number): number {
  let k = 0;
  while (k < n && bytes[offset + k]! >= r.low[k]! && bytes[offset + k]! <= r.high[k]!) k++;
  return k;
}

function codeOf(bytes: Uint8Array, offset: number, n: number): number {
  let c = 0;
  for (let i = 0; i < n; i++) c = c * 256 + bytes[offset + i]!;
  return c;
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Identity-H・Identity-V（2バイトのコード = CID）。読むだけで、変えないこと：predefined の CMap と同じく、フォントどうしで共有する */
const identities = new Map<boolean, CMap>();

export function identityCMap(vertical: boolean): CMap {
  // 作るたびに 65536 のコードの表を作ると、合成フォントを読むたびに 60 ms かかる（字形を足した書体を確かめるとき、
  // 足す前と後の2つを読む）
  let known = identities.get(vertical);
  if (!known) identities.set(vertical, (known = makeIdentity(vertical)));
  return known;
}

function makeIdentity(vertical: boolean): CMap {
  const cmap = new CMap();
  cmap.name = vertical ? "Identity-V" : "Identity-H";
  cmap.vertical = vertical;
  cmap.codespace.push({ length: 2, low: Uint8Array.of(0, 0), high: Uint8Array.of(0xff, 0xff) });
  cmap.cids.setRange(0, 0xffff, (c) => c);
  return cmap;
}

type Operand = number | string | Uint8Array | (string | Uint8Array)[] | null;

/** CMap のプログラム（PostScript の一部）を読む。知らない命令は飛ばす。 */
export function parseCMap(data: Uint8Array): CMap {
  const cmap = new CMap();
  const lx = new Lexer(data);
  const stack: Operand[] = [];
  for (let guard = 0; guard < data.length + 1; guard++) {
    const t = lx.next();
    if (t.type === "eof") break;
    if (t.type === "delim") {
      if (t.value === "[") stack.push(readArray(lx));
      continue; // << >> { } は区切りとして読み飛ばす
    }
    if (t.type !== "keyword") {
      stack.push(operand(t));
      continue;
    }
    switch (t.value) {
      case "def": {
        const [key, value] = stack.slice(-2);
        if (key === "/WMode" && typeof value === "number") cmap.vertical = value === 1;
        if (key === "/CMapName" && typeof value === "string" && value.startsWith("/")) cmap.name = value.slice(1);
        break;
      }
      case "usecmap": {
        const top = stack[stack.length - 1];
        if (typeof top === "string" && top.startsWith("/")) cmap.useCMap = top.slice(1);
        break;
      }
      case "endcodespacerange":
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const [low, high] = [stack[i], stack[i + 1]];
          if (low instanceof Uint8Array && high instanceof Uint8Array && low.length === high.length && low.length >= 1 && low.length <= 4) {
            cmap.codespace.push({ length: low.length, low, high });
          }
        }
        break;
      case "endbfchar":
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const [src, dst] = [stack[i], stack[i + 1]];
          const code = codeValue(src);
          const u = unicodeOf(dst);
          if (code !== null && u !== null) cmap.unicode.set(code, u);
        }
        break;
      case "endbfrange":
        for (let i = 0; i + 2 < stack.length; i += 3) {
          const [lo, hi, dst] = [codeValue(stack[i]), codeValue(stack[i + 1]), stack[i + 2]];
          if (lo === null || hi === null) continue;
          if (Array.isArray(dst)) {
            const list = dst.map(unicodeOf);
            cmap.unicode.setRange(lo, Math.min(hi, lo + list.length - 1), (c) => list[c - lo] ?? "");
          } else if (dst instanceof Uint8Array) {
            const base = utf16(dst);
            cmap.unicode.setRange(lo, hi, (c) => increment(base, c - lo));
          }
        }
        break;
      case "endcidchar":
      case "endnotdefchar": {
        const target = t.value === "endcidchar" ? cmap.cids : cmap.notdef;
        for (let i = 0; i + 1 < stack.length; i += 2) {
          const code = codeValue(stack[i]);
          const cid = stack[i + 1];
          if (code !== null && typeof cid === "number" && Number.isInteger(cid) && cid >= 0) target.set(code, cid);
        }
        break;
      }
      case "endcidrange":
      case "endnotdefrange": {
        const target = t.value === "endcidrange" ? cmap.cids : cmap.notdef;
        const ranges = t.value === "endcidrange";
        for (let i = 0; i + 2 < stack.length; i += 3) {
          const [lo, hi, cid] = [codeValue(stack[i]), codeValue(stack[i + 1]), stack[i + 2]];
          if (lo === null || hi === null || typeof cid !== "number" || !Number.isInteger(cid) || cid < 0) continue;
          // cidrange は CID が1ずつ増える。notdefrange は範囲の全体が同じ CID。
          target.setRange(lo, hi, ranges ? (c) => cid + (c - lo) : () => cid);
        }
        break;
      }
    }
    stack.length = 0;
  }
  return cmap;
}

function operand(t: Token): Operand {
  switch (t.type) {
    case "number": return t.value;
    case "name": return `/${t.value}`;
    case "string": return t.bytes;
    default: return null;
  }
}

function readArray(lx: Lexer): (string | Uint8Array)[] {
  const out: (string | Uint8Array)[] = [];
  for (;;) {
    const t = lx.next();
    if (t.type === "eof" || (t.type === "delim" && t.value === "]")) return out;
    if (t.type === "keyword") return out; // 閉じていない配列：命令の前で終える（命令そのものは捨てる）
    if (t.type === "string") out.push(t.bytes);
    else if (t.type === "name") out.push(`/${t.value}`);
  }
}

/** 文字列のバイト列をコードの値に（1〜4バイト） */
function codeValue(o: Operand | undefined): number | null {
  if (!(o instanceof Uint8Array) || o.length < 1 || o.length > 4) return null;
  return codeOf(o, 0, o.length);
}

/** ToUnicode の対応先。UTF-16BE の文字列（§9.10.3）。名前は、そのグリフ名の文字として読む書き手がいるので受け入れない（意味が決まらない）。 */
function unicodeOf(o: Operand | undefined): string | null {
  return o instanceof Uint8Array ? utf16(o) : null;
}

/** UTF-16BE。奇数バイトなら先頭に 0 を補う（<41> を U+0041 と読む）。 */
function utf16(b: Uint8Array): string {
  const bytes = b.length % 2 === 0 ? b : Uint8Array.from([0, ...b]);
  let s = "";
  for (let i = 0; i < bytes.length; i += 2) s += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
  return s;
}

/** bfrange の対応先を n 進める：最後の UTF-16 の単位を増やす（§9.10.3 は最後のバイトを増やすとし、繰り上がる範囲は書かない約束）。 */
function increment(base: string, n: number): string {
  if (base === "" || n === 0) return base;
  const last = base.charCodeAt(base.length - 1);
  return base.slice(0, -1) + String.fromCharCode((last + n) & 0xffff);
}
