// Type 1 のプログラム（PDF の FontFile：平文・eexec で暗号化した部分・終わりの 0 の並び）に字形を書き足す（Phase 3）。
// 前からあるものは変えない：平文の部分と終わりの部分はバイト列のまま、暗号化した部分は、解いた中身の CharStrings の
// 辞書の数を増やして、終わり（end）の前に新しい字形を足し、元の先頭の4バイトのまま暗号化し直す（前からの字形・
// サブルーチンのバイト列はそのまま）。暗号化した部分は2進で書く（元が16進でも）。
// 新しい字形の charstring は、形式によらない輪郭（outline.ts）から：hsbw（左の余白 0・送り幅）、座標は整数に丸めた
// 相対の rmoveto・rlineto・rrcurveto、輪郭ごとの closepath、endchar。外側の輪郭は反時計回り。ヒントなし。

import { FontFormatError } from "./binary";
import { designEm, reversePath, scaleOutline, toCubic, type GlyphOutline } from "./outline";
import { CHARSTRING_KEY, decrypt, parseType1, type1Sections } from "./type1";

const EEXEC_KEY = 55665;

export interface Type1GlyphToAdd {
  /** グリフ名（CharStrings にない名前） */
  readonly name: string;
  readonly outline: GlyphOutline;
}

export interface AppendedType1Glyphs {
  readonly data: Uint8Array;
  /** FontFile のストリームの /Length1・/Length2・/Length3（平文・暗号化した部分・終わりの部分の長さ） */
  readonly length1: number;
  readonly length2: number;
  readonly length3: number;
  /** 書き足した字形の送り幅（フォントの単位） */
  readonly advances: readonly number[];
}

/** 暗号化（§7.1 の逆） */
function encrypt(data: Uint8Array, key: number): Uint8Array {
  const out = new Uint8Array(data.length);
  let r = key;
  for (let i = 0; i < data.length; i++) {
    const c = data[i]! ^ (r >> 8);
    out[i] = c;
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

/** Type 1 の charstring の数 */
function num(v: number): number[] {
  if (v >= -107 && v <= 107) return [v + 139];
  if (v >= 108 && v <= 1131) return [((v - 108) >> 8) + 247, (v - 108) & 0xff];
  if (v >= -1131 && v <= -108) return [((-v - 108) >> 8) + 251, (-v - 108) & 0xff];
  return [255, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
}

/** 輪郭（フォントの単位）を charstring に（暗号化の前） */
function charstring(outline: GlyphOutline, advance: number): Uint8Array {
  const out: number[] = [...num(0), ...num(advance), 13]; // hsbw
  const path = toCubic(outline.clockwise ? reversePath(outline.path) : outline.path);
  let [x, y] = [0, 0];
  let open = false;
  const rel = (nx: number, ny: number) => {
    const [ax, ay] = [Math.round(nx), Math.round(ny)];
    out.push(...num(ax - x), ...num(ay - y));
    [x, y] = [ax, ay];
  };
  for (const s of path) {
    if (s.op === "move") {
      if (open) out.push(9); // closepath
      rel(s.x, s.y);
      out.push(21);
      open = true;
    } else if (s.op === "line") {
      rel(s.x, s.y);
      out.push(5);
    } else {
      rel(s.x1, s.y1);
      rel(s.x2, s.y2);
      rel(s.x, s.y);
      out.push(8);
    }
  }
  if (open) out.push(9);
  out.push(14); // endchar
  return Uint8Array.from(out);
}

const latin1 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return s;
};
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/**
 * Type 1 のプログラム data に字形を書き足した、新しいプログラムを返す。lengths は、元のストリームの /Length1・/Length2
 * （あれば、暗号化した部分の範囲に使う）。書けないとき（CharStrings が読めない・単位が字形を回す など）は
 * FontFormatError
 */
export function appendType1Glyphs(data: Uint8Array, glyphs: readonly Type1GlyphToAdd[], lengths?: { readonly length1?: number; readonly length2?: number }): AppendedType1Glyphs {
  const program = parseType1(data);
  const em = designEm(program.fontMatrix ?? [0.001, 0, 0, 0.001, 0, 0]);
  const sections = type1Sections(data, lengths);
  const plain = latin1(decrypt(sections.encrypted, EEXEC_KEY));

  // CharStrings の辞書：数・最初の項目の書き方（RD・ND の言葉）・最後の項目の終わり（end の位置）
  const header = /\/CharStrings\s+(\d+)(\s+dict\b)/.exec(plain);
  if (!header) throw new FontFormatError("Type 1: no /CharStrings");
  const entry = /\/([^\s/[\]{}()<>%]*)\s+(\d+)\s+(\S+) /y;
  let at = plain.indexOf("/", header.index + header[0].length);
  let rd: string | null = null;
  let nd: string | null = null;
  let insert = -1;
  const names = new Set<string>();
  while (at >= 0) {
    entry.lastIndex = at;
    const e = entry.exec(plain);
    if (!e) break;
    names.add(e[1]!);
    const end = at + e[0].length + Number(e[2]);
    if (end > plain.length) throw new FontFormatError("Type 1: a charstring is cut short");
    rd ??= e[3]!;
    const next = plain.indexOf("/", end);
    const tail = plain.slice(end, next < 0 ? plain.length : next);
    const close = /\bend\b/.exec(tail);
    if (close) {
      insert = end + close.index;
      nd ??= tail.slice(0, close.index);
      break;
    }
    nd ??= tail;
    at = next;
  }
  if (insert < 0 || rd === null || nd === null) throw new FontFormatError("Type 1: the end of /CharStrings is not found");

  const advances: number[] = [];
  let added = "";
  for (const g of glyphs) {
    if (!/^[\x21-\x7e]+$/.test(g.name) || /[/[\]{}()<>%]/.test(g.name) || names.has(g.name)) throw new FontFormatError(`Type 1: the glyph name ${g.name} cannot be added`);
    names.add(g.name);
    const scaled = scaleOutline(g.outline, em);
    const advance = Math.round(scaled.advance);
    if (!(advance >= 0 && advance <= 32000)) throw new FontFormatError("Type 1: the advance is out of range");
    const cs = charstring(scaled, advance);
    const sealed = program.lenIV < 0 ? cs : encrypt(Uint8Array.from([...new Array<number>(program.lenIV).fill(0), ...cs]), CHARSTRING_KEY);
    added += `/${g.name} ${sealed.length} ${rd} ${latin1(sealed)}${nd}`;
    advances.push(advance);
  }
  const before = plain.slice(0, insert);
  const count = `/CharStrings ${Number(header[1]) + glyphs.length}${header[2]}`;
  const next = before.slice(0, header.index) + count + before.slice(header.index + header[0].length) + added + plain.slice(insert);
  const encrypted = encrypt(bytesOf(next), EEXEC_KEY);

  const out = new Uint8Array(sections.clear.length + encrypted.length + sections.trailer.length);
  out.set(sections.clear, 0);
  out.set(encrypted, sections.clear.length);
  out.set(sections.trailer, sections.clear.length + encrypted.length);
  return { data: out, length1: sections.clear.length, length2: encrypted.length, length3: sections.trailer.length, advances };
}
