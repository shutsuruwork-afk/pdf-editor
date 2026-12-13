// ISO 32000-2 §9.7.4、§9.8、§9.10.3。文字→CID→字形と CID→文字を独立に作る。
// 同じ字形に見える二つの符号点も、取り出すときは別。既存の書体の対応表には触らない。
import type { PdfDocument } from "../document";
import { Bytes, FontFormatError } from "../font/binary";
import { embeddingPermission, forbidsEditing } from "../font/license";
import { trueTypePath } from "../font/outline";
import { glyfPresence } from "../font/presence";
import { parseSfnt, sfntFontCount, sfntNames, type Sfnt } from "../font/sfnt";
import { subsetTrueType } from "../font/truetype-subset";
import { PdfString, type PdfRef } from "../objects";
import { CannotAdd, check, dict, name, numbers, point, positive, rgb, stream, type Mark } from "./primitives";
import type { AddBox, AddedText, PageAddition } from "./types";

const hex16 = (v: number): string => v.toString(16).toUpperCase().padStart(4, "0");
const literal = (v: string): PdfString => new PdfString(new TextEncoder().encode(v), false);

function toUnicode(cps: number[]): string {
  const lines = [
    "/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def", "/CMapType 2 def",
    "1 begincodespacerange", "<0000> <FFFF>", "endcodespacerange",
  ];
  for (let start = 0; start < cps.length; start += 100) {
    const end = Math.min(start + 100, cps.length);
    lines.push((end - start) + " beginbfchar");
    for (let i = start; i < end; i++) {
      const s = String.fromCodePoint(cps[i]!);
      const chars = hex16(s.charCodeAt(0)) + (s.length === 1 ? "" : hex16(s.charCodeAt(1)));
      lines.push("<" + hex16(i + 1) + "> <" + chars + ">");
    }
    lines.push("endbfchar");
  }
  return [...lines, "endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end", ""].join("\n");
}

interface Letter {
  code: string;
  width: number;
  ink?: AddBox;
}

interface Embedded {
  ref: PdfRef;
  letters: Map<number, Letter>;
}

function measure(sfnt: Sfnt, gid: number, factor: number): AddBox | undefined {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const include = (x: number, y: number) => {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  };
  // 曲線は制御点の凸包に入る。合成部品と左の余白のずれも描画時と同じにする。
  for (const s of trueTypePath(sfnt, gid)) {
    include(s.x, s.y);
    if (s.op === "quad" || s.op === "curve") include(s.x1, s.y1);
    if (s.op === "curve") include(s.x2, s.y2);
  }
  if (!(x0 < x1 && y0 < y1)) return;
  return [x0 * factor, y0 * factor, x1 * factor, y1 * factor];
}

function tag(number: number): string {
  let result = "";
  for (let i = 0; i < 6; i++) {
    result += String.fromCharCode(65 + number % 26);
    number = Math.floor(number / 26);
  }
  return result + "+";
}

function embed(doc: PdfDocument, input: Uint8Array, face: number, cps: number[]): Embedded {
  // Buffer.slice は元のバイト列を共有する。利用者のファイルは変更しない。
  const data = new Uint8Array(input);
  check(Number.isInteger(face) && face >= 0 && face < sfntFontCount(data), "指定した書体番号がありません。", "font");
  const source = parseSfnt(data, face);
  check(source.table("glyf") && source.table("loca"), "TrueType の輪郭を持つ書体が必要です。", "font");
  const os2 = source.table("OS/2");
  const license = os2 ? embeddingPermission(new Bytes(os2, "OS/2").u16(8)) : null;
  check(!forbidsEditing(license) && !license?.bitmapOnly, "この書体は編集用に埋め込めません。", "license");
  check(!license?.noSubsetting || !source.base, "部分埋め込み不可のコレクションからは書き出せません。", "license");
  // TTC は選んだ書体の先頭から sfnt の版を取る。字形・部品と送り幅は既存の部分集合器で写す。
  const program = license?.noSubsetting ? data : subsetTrueType(data.subarray(source.base), cps, {
    sfnt: source, keep: ["OS/2", "name", "fvar", "avar", "STAT", "MVAR", "cvt ", "cvar", "fpgm", "prep", "gasp"],
  }).data;
  const sfnt = parseSfnt(program);
  const cmap = sfnt.cmaps.find(c => c.platform === 3 && c.encoding === 10) ??
    sfnt.cmaps.find(c => c.platform === 3 && c.encoding === 1) ?? sfnt.cmaps.find(c => c.platform === 0);
  const presence = glyfPresence(sfnt);
  check(cmap && presence, "書体に Unicode と字形の対応がありません。", "font");
  const scale = 1000 / sfnt.unitsPerEm;
  const gidMap = new Uint8Array((cps.length + 1) * 2);
  const letters = new Map<number, Letter>();
  const widths: number[] = [];
  for (const [i, cp] of cps.entries()) {
    const gid = cmap.glyph(cp);
    const state = presence(gid);
    const ink = state === "present" ? measure(sfnt, gid, scale) : undefined;
    const advance = sfnt.advance(gid);
    check(advance !== null && (ink || (state === "empty" && /^\p{Zs}$/u.test(String.fromCodePoint(cp)) && advance > 0)),
      "指定した書体で U+" + hex16(cp) + " を描けません。", "glyph");
    const cid = i + 1;
    gidMap[cid * 2] = gid >> 8;
    gidMap[cid * 2 + 1] = gid;
    const width = advance * scale;
    widths.push(width);
    letters.set(cp, { code: hex16(cid), width, ink });
  }

  const file = stream(doc, { Length1: program.length }, program, true);
  const fontName = sfntNames(source).postScript?.replace(/^[A-Z]{6}\+/, "").replace(/[^A-Za-z0-9_.-]/g, "");
  const base = name((license?.noSubsetting ? "" : tag(file.num)) + (fontName || "AddedTrueType"));
  const head = new Bytes(sfnt.table("head")!, "head");
  const hhea = new Bytes(sfnt.table("hhea")!, "hhea");
  const style = head.u16(44);
  const desc = doc.createObject(dict({
    Type: name("FontDescriptor"), FontName: base, Flags: 4 | (style & 2 ? 64 : 0),
    FontBBox: [36, 38, 40, 42].map(i => head.i16(i) * scale),
    Ascent: hhea.i16(4) * scale, Descent: hhea.i16(6) * scale,
    ItalicAngle: sfnt.table("post") ? (new Bytes(sfnt.table("post")!, "post").u32(4) | 0) / 65536 : 0,
    CapHeight: os2 && os2.length >= 90 && new Bytes(os2, "OS/2").u16(0) >= 2 ?
      new Bytes(os2, "OS/2").i16(88) * scale : hhea.i16(4) * scale,
    StemV: style & 1 ? 120 : 80, FontFile2: file,
  }));
  const descendant = doc.createObject(dict({
    Type: name("Font"), Subtype: name("CIDFontType2"), BaseFont: base, FontDescriptor: desc,
    CIDSystemInfo: dict({ Registry: literal("Adobe"), Ordering: literal("Identity"), Supplement: 0 }),
    CIDToGIDMap: stream(doc, {}, gidMap, true), W: [1, widths],
  }));
  const ref = doc.createObject(dict({
    Type: name("Font"), Subtype: name("Type0"), BaseFont: base,
    Encoding: name("Identity-H"), DescendantFonts: [descendant], ToUnicode: stream(doc, {}, toUnicode(cps), true),
  }));
  return { ref, letters };
}

const linesOf = (s: string): string[] => s.split(/\r\n|\n|\r/);

/** 同じ指定（同じバイト列オブジェクトと書体番号）は全ページ分を合わせて一度だけ埋め込む。 */
export function fontsFor(doc: PdfDocument, batches: Iterable<readonly PageAddition[]>): Map<AddedText, Embedded> {
  const inputs = new Map<Uint8Array, Map<number, AddedText[]>>();
  for (const items of batches) {
    for (const item of items) {
      if (item?.kind !== "text") continue;
      check(item.font instanceof Uint8Array, "書体のバイト列が必要です。", "font");
      check(typeof item.text === "string" && item.text.trim(), "空の文字列は書けません。");
      let faces = inputs.get(item.font);
      if (!faces) inputs.set(item.font, faces = new Map());
      const face = item.faceIndex ?? 0;
      if (!faces.has(face)) faces.set(face, []);
      faces.get(face)!.push(item);
    }
  }
  const fonts = new Map<AddedText, Embedded>();
  for (const [data, faces] of inputs) {
    for (const [face, items] of faces) {
      const cps = new Set<number>();
      for (const { text } of items) {
        for (const line of linesOf(text)) {
          for (const c of line) {
            check(!/[\p{Cc}\p{Cs}]/u.test(c), "制御文字または不正な文字が含まれています。");
            cps.add(c.codePointAt(0)!);
          }
        }
      }
      check(cps.size <= 0xffff, "一つの書体の符号数が 65,535 を超えています。", "font");
      try {
        const embedded = embed(doc, data, face, [...cps].sort((a, b) => a - b));
        for (const t of items) fonts.set(t, embedded);
      } catch (e) {
        if (e instanceof FontFormatError) throw new CannotAdd("font", "書体を読めません。" + e.message);
        throw e;
      }
    }
  }
  return fonts;
}

export function textMark(item: AddedText, font: Embedded): Mark {
  const { x, y, size, lineHeight = size * 1.2 } = item;
  point([x, y]);
  positive(size);
  positive(lineHeight);
  const k = size / 1000;
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  const ops = [numbers(rgb(item.color)) + " rg", "BT", "/F " + numbers([size]) + " Tf"];
  for (const [i, line] of linesOf(item.text).entries()) {
    if (!line) continue;
    const base = y - i * lineHeight;
    const codes: string[] = [];
    let at = x;
    for (const c of line) {
      const { code, width, ink } = font.letters.get(c.codePointAt(0)!)!;
      if (ink) {
        left = Math.min(left, at + ink[0] * k);
        right = Math.max(right, at + ink[2] * k);
        bottom = Math.min(bottom, base + ink[1] * k);
        top = Math.max(top, base + ink[3] * k);
      }
      codes.push(code);
      at += width * k;
    }
    ops.push(numbers([1, 0, 0, 1, x, base]) + " Tm", "<" + codes.join("") + "> Tj");
  }
  ops.push("ET");
  return { bounds: [left, bottom, right, top], commands: ops.join("\n"), resources: dict({ Font: dict({ F: font.ref }) }) };
}
