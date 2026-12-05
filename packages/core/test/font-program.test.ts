// 埋め込みフォントのプログラムの読み取り（src/font/{sfnt,cff,type1,program}.ts）。
// 実在のフォントでの突き合わせは、コーパス（fontTools と比べる。test/helpers/font-compare.ts）にある。ここでは
// 小さなフォントを組み立てて、仕様の決まりと、壊れた入力の扱いを確かめる。
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { FontFormatError, FontLoader, PdfDocument, PdfRef, decrypt, embeddingPermission, parseCff, parseSfnt, parseType1, programPermission, sfntUnicodes, type PdfFont } from "../src";
import { PdfBuilder, concat, enc } from "./helpers/build";

const u16 = (v: number) => [(v >> 8) & 255, v & 255];
const u32 = (v: number) => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
const bytes = (...parts: (readonly number[] | Uint8Array)[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
const latin1 = (b: Uint8Array) => String.fromCharCode(...b);

// ---- TrueType・OpenType ------------------------------------------------------

/** 表の目次と表。base は、ファイルの先頭からこの sfnt までのバイト数（コレクションの中に置くとき） */
function sfnt(tables: Record<string, Uint8Array>, { version = 0x00010000, base = 0 } = {}): Uint8Array {
  const tags = Object.keys(tables);
  let offset = base + 12 + tags.length * 16;
  const dir = [...u32(version), ...u16(tags.length), 0, 0, 0, 0, 0, 0];
  const body: number[] = [];
  for (const tag of tags) {
    const t = tables[tag]!;
    dir.push(...enc(tag), 0, 0, 0, 0, ...u32(offset), ...u32(t.length));
    body.push(...t);
    offset += t.length;
  }
  return Uint8Array.from([...dir, ...body]);
}

const head = (unitsPerEm: number) => {
  const t = new Uint8Array(54);
  t.set(u16(unitsPerEm), 18);
  return t;
};
const maxp = (numGlyphs: number) => bytes(u32(0x5000), u16(numGlyphs));
const hhea = (numberOfHMetrics: number) => {
  const t = new Uint8Array(36);
  t.set(u16(numberOfHMetrics), 34);
  return t;
};
const hmtx = (advances: number[]) => bytes(advances.flatMap((a) => [...u16(a), 0, 0]));

/** cmap の表。同じ Uint8Array の表は同じ場所に置く */
function cmapTable(subtables: [platform: number, encoding: number, data: Uint8Array][]): Uint8Array {
  const placed = new Map<Uint8Array, number>();
  let offset = 4 + subtables.length * 8;
  const records: number[] = [];
  const body: number[] = [];
  for (const [platform, encoding, data] of subtables) {
    if (!placed.has(data)) {
      placed.set(data, offset);
      body.push(...data);
      offset += data.length;
    }
    records.push(...u16(platform), ...u16(encoding), ...u32(placed.get(data)!));
  }
  return bytes(u16(0), u16(subtables.length), records, body);
}

/** 形式 4。区間の glyphs があれば glyphIdArray で（idRangeOffset）、なければ delta で */
function format4(segments: { start: number; end: number; delta?: number; glyphs?: number[] }[]): Uint8Array {
  const n = segments.length;
  const array: number[] = [];
  const rangeOffsets = segments.map((s, i) => {
    if (!s.glyphs) return 0;
    const at = array.length;
    array.push(...s.glyphs);
    return (n - i) * 2 + at * 2;
  });
  const body = [
    ...u16(n * 2), 0, 0, 0, 0, 0, 0,
    ...segments.flatMap((s) => u16(s.end)), 0, 0,
    ...segments.flatMap((s) => u16(s.start)),
    ...segments.flatMap((s) => u16((s.delta ?? 0) & 0xffff)),
    ...rangeOffsets.flatMap(u16),
    ...array.flatMap(u16),
  ];
  return bytes(u16(4), u16(6 + body.length), u16(0), body);
}

const format0 = (glyphs: Record<number, number>) => bytes(u16(0), u16(262), u16(0), Array.from({ length: 256 }, (_, c) => glyphs[c] ?? 0));
const format6 = (first: number, glyphs: number[], count = glyphs.length) => bytes(u16(6), u16(10 + glyphs.length * 2), u16(0), u16(first), u16(count), glyphs.flatMap(u16));
const format12 = (groups: [start: number, end: number, gid: number][]) =>
  bytes(u16(12), u16(0), u32(16 + groups.length * 12), u32(0), u32(groups.length), groups.flatMap((g) => g.flatMap(u32)));

/** post の形式 2.0。名前が Mac の 258 の名前にあればその番号、なければ後ろに Pascal 文字列で */
function post2(names: string[], count = names.length): Uint8Array {
  const mac = parseSfnt(sfnt({ post: bytes(u32(0x00010000), new Array(28).fill(0)), maxp: maxp(258) })).glyphNames!;
  const extra: string[] = [];
  const indices = names.map((n) => {
    const i = mac.indexOf(n);
    if (i >= 0) return i;
    extra.push(n);
    return 257 + extra.length;
  });
  return bytes(u32(0x00020000), new Array(28).fill(0), u16(count), indices.flatMap(u16), extra.flatMap((n) => [n.length, ...enc(n)]));
}

const entries = (sub: { entries(): Iterable<readonly [number, number]> }) => Object.fromEntries([...sub.entries()].map(([c, g]) => [c, g]));

describe("TrueType and OpenType programs", () => {
  it("read cmap formats 0, 4, 6 and 12, sharing subtables that are at the same place", () => {
    const f4 = format4([
      { start: 0x41, end: 0x43, delta: -0x40 }, // A〜C → 1〜3
      { start: 0x61, end: 0x62, glyphs: [7, 0] }, // a → 7、b → なし
      { start: 0xffff, end: 0xffff, delta: 1 },
    ]);
    const s = parseSfnt(sfnt({
      head: head(2048),
      maxp: maxp(10),
      cmap: cmapTable([[1, 0, format0({ 0x41: 4 })], [3, 1, f4], [0, 3, f4], [3, 0, format6(0xf020, [5, 6])], [3, 10, format12([[0x1f600, 0x1f601, 8]])]]),
    }));
    expect(s.problems).toEqual([]);
    expect(s.unitsPerEm).toBe(2048);
    expect(s.numGlyphs).toBe(10);
    expect(s.cmaps.map((c) => [c.platform, c.encoding, c.format])).toEqual([[1, 0, 0], [3, 1, 4], [0, 3, 4], [3, 0, 6], [3, 10, 12]]);
    const [mac, win, uni, sym, full] = s.cmaps;
    expect(entries(mac!)).toEqual({ 0x41: 4 });
    expect(entries(win!)).toEqual({ 0x41: 1, 0x42: 2, 0x43: 3, 0x61: 7 });
    expect(entries(uni!)).toEqual(entries(win!));
    expect([0x41, 0x43, 0x44, 0x61, 0x62, 0xffff].map((c) => win!.glyph(c))).toEqual([1, 3, 0, 7, 0, 0]);
    expect(entries(sym!)).toEqual({ 0xf020: 5, 0xf021: 6 });
    expect(entries(full!)).toEqual({ 0x1f600: 8, 0x1f601: 9 });
    expect(full!.glyph(0x1f601)).toBe(9);
  });

  it("leave out the 0xFFFF sentinel of format 4, even when it maps to a glyph", () => {
    const s = parseSfnt(sfnt({ cmap: cmapTable([[3, 1, format4([{ start: 0x20, end: 0x20, delta: -0x1f }, { start: 0xffff, end: 0xffff, delta: 2 }])]]) }));
    expect(entries(s.cmaps[0]!)).toEqual({ 0x20: 1 });
    expect(s.cmaps[0]!.glyph(0xffff)).toBe(0);
  });

  it("read overlapping format-4 segments as the spec's search does (the first segment that ends at or after the code), and say so", () => {
    const s = parseSfnt(sfnt({
      head: head(1000),
      maxp: maxp(300),
      cmap: cmapTable([[3, 1, format4([{ start: 141, end: 143, delta: 0 }, { start: 143, end: 144, delta: 100 }, { start: 144, end: 144, delta: 200 }, { start: 0xffff, end: 0xffff, delta: 1 }])]]),
    }));
    expect(entries(s.cmaps[0]!)).toEqual({ 141: 141, 142: 142, 143: 143, 144: 244 });
    expect(s.cmaps[0]!.glyph(144)).toBe(244);
    expect(s.problems).toEqual(["cmap (3,1) format 4: segments overlap; each code is read from the first segment that ends at or after it"]);
  });

  it("read post glyph names, and only as many as maxp has glyphs", () => {
    const s = parseSfnt(sfnt({ maxp: maxp(4), post: post2([".notdef", "A", "Alpha.sc", "uni3042"]) }));
    expect(s.glyphNames).toEqual([".notdef", "A", "Alpha.sc", "uni3042"]);
    const more = parseSfnt(sfnt({ head: head(1000), maxp: maxp(2), post: post2([".notdef", "A", "B"]) }));
    expect(more.glyphNames).toEqual([".notdef", "A"]);
    expect(more.problems).toEqual(["post has 3 glyphs, maxp 2"]);
    const mac = parseSfnt(sfnt({ maxp: maxp(4), post: bytes(u32(0x00010000), new Array(28).fill(0)) }));
    expect(mac.glyphNames).toEqual([".notdef", ".null", "nonmarkingreturn", "space"]);
    expect(parseSfnt(sfnt({ maxp: maxp(4), post: bytes(u32(0x00030000), new Array(28).fill(0)) })).glyphNames).toBeNull();
    expect(parseSfnt(sfnt({ maxp: maxp(4) })).glyphNames).toBeNull();
  });

  it("repeat the last advance of hmtx for the glyphs after it", () => {
    const s = parseSfnt(sfnt({ maxp: maxp(4), hhea: hhea(2), hmtx: hmtx([500, 600]) }));
    expect([0, 1, 2, 3, 4].map((g) => s.advance(g))).toEqual([500, 600, 600, 600, null]);
    expect(parseSfnt(sfnt({ maxp: maxp(4) })).advance(0)).toBeNull();
  });

  it("read the first font of a collection, and keep the tables for other readers", () => {
    const inner = sfnt({ maxp: maxp(3), "CFF ": bytes([1, 2, 3]) }, { version: 0x4f54544f, base: 16 });
    const s = parseSfnt(bytes(enc("ttcf"), u32(0x00010000), u32(1), u32(16), inner));
    expect(s.version).toBe("OTTO");
    expect(s.numGlyphs).toBe(3);
    expect(s.table("CFF ")).toEqual(bytes([1, 2, 3]));
    expect(s.table("glyf")).toBeNull();
  });

  it("read what they can of broken tables, and say what they could not", () => {
    const cut = sfnt({ head: head(5), cmap: cmapTable([[3, 1, bytes(u16(4), u16(100))], [3, 0, format6(0xf041, [1, 2], 9)]]) });
    const s = parseSfnt(cut);
    expect(s.unitsPerEm).toBe(1000);
    expect(s.numGlyphs).toBe(0xffff);
    expect(entries(s.cmaps[0]!)).toEqual({ 0xf041: 1, 0xf042: 2 }); // 数が表を越えていれば、ある分だけ
    expect(s.problems).toEqual([
      "unitsPerEm 5; 1000 assumed",
      "no maxp; the number of glyphs is not known",
      expect.stringMatching(/^cmap \(3,1\): TrueType cmap: reading 2 bytes at \d+ beyond the end/),
    ]);
    // 目次が表の外を指す
    const outside = sfnt({ maxp: maxp(1) });
    outside.set(u32(1000), 12 + 8);
    expect(parseSfnt(outside).problems).toContain('1 of 1 tables are outside the font ("maxp")');
    expect(() => parseSfnt(enc("%!PS-AdobeFont"))).toThrow(FontFormatError);
    expect(() => parseSfnt(enc("tru"))).toThrow(FontFormatError);
  });
});

// ---- CFF ---------------------------------------------------------------------

/** INDEX（オフセットは4バイト） */
function index(items: (readonly number[] | Uint8Array)[]): number[] {
  if (items.length === 0) return [0, 0];
  const offsets = [1];
  for (const it of items) offsets.push(offsets.at(-1)! + it.length);
  return [...u16(items.length), 4, ...offsets.flatMap(u32), ...items.flatMap((it) => [...it])];
}

/** DICT の整数（いつも5バイト：位置を後から埋めても大きさが変わらない）と演算子 */
const int = (v: number) => [29, ...u32(v)];
const operator = (op: number) => (op >= 1200 ? [12, op - 1200] : [op]);
/** DICT の実数（§4 の表 5） */
function real(s: string): number[] {
  const nibbles = [...s].map((ch) => (ch === "." ? 0xa : ch === "-" ? 0xe : Number(ch)));
  nibbles.push(0xf);
  if (nibbles.length % 2) nibbles.push(0xf);
  return [30, ...Array.from({ length: nibbles.length / 2 }, (_, i) => (nibbles[i * 2]! << 4) | nibbles[i * 2 + 1]!)];
}

/**
 * CFF のフォント。charset・encoding は、数なら定義ずみの表の番号、配列ならその中身（形式の番号から）。
 * top は Top DICT のほかの項目。
 */
function cff(o: { names?: string[]; strings?: string[]; numGlyphs: number; charset?: number | number[]; encoding?: number | number[]; top?: number[]; version?: number }): Uint8Array {
  const dictFor = (charset: number, encoding: number, charStrings: number) => [
    ...(o.top ?? []),
    ...int(charset), ...operator(15),
    ...int(encoding), ...operator(16),
    ...int(charStrings), ...operator(17),
  ];
  const head = [o.version ?? 1, 0, 4, 4];
  const names = index((o.names ?? ["Test"]).map((n) => [...enc(n)]));
  const strings = index((o.strings ?? []).map((s) => [...enc(s)]));
  const gsubrs = index([]);
  const topSize = index([dictFor(0, 0, 0)]).length;
  let at = head.length + names.length + topSize + strings.length + gsubrs.length;
  const charsetAt = Array.isArray(o.charset) ? at : (o.charset ?? 0);
  if (Array.isArray(o.charset)) at += o.charset.length;
  const encodingAt = Array.isArray(o.encoding) ? at : (o.encoding ?? 0);
  if (Array.isArray(o.encoding)) at += o.encoding.length;
  const top = index([dictFor(charsetAt, encodingAt, at)]);
  const charStrings = index(Array.from({ length: o.numGlyphs }, () => [14]));
  return bytes(head, names, top, strings, gsubrs, Array.isArray(o.charset) ? o.charset : [], Array.isArray(o.encoding) ? o.encoding : [], charStrings);
}

describe("CFF programs", () => {
  it("read the charset, the built-in encoding and its supplements of a name-keyed font", () => {
    // SID 34 = A、35 = B、391 = 最初の独自の文字列
    const c = parseCff(cff({
      names: ["ABCDEF+Test"],
      strings: ["Alpha.alt"],
      numGlyphs: 4,
      charset: [0, ...u16(34), ...u16(35), ...u16(391)],
      encoding: [0x80, 3, 0x41, 0x42, 0x43, 2, 0x61, ...u16(34), 0x62, ...u16(999)],
    }));
    expect(c.problems).toEqual([]);
    expect(c.name).toBe("ABCDEF+Test");
    expect(c.ros).toBeNull();
    expect(c.numGlyphs).toBe(4);
    expect(c.glyphNames).toEqual([".notdef", "A", "B", "Alpha.alt"]);
    expect(c.cids).toBeNull();
    expect(Object.fromEntries(c.encoding!)).toEqual({ 0x41: 1, 0x42: 2, 0x43: 3, 0x61: 1 }); // SID 999 のグリフはない
    expect(c.fontMatrix).toEqual([0.001, 0, 0, 0.001, 0, 0]);
  });

  it("read the predefined ISOAdobe charset and StandardEncoding", () => {
    const c = parseCff(cff({ numGlyphs: 4, charset: 0, encoding: 0 }));
    expect(c.glyphNames).toEqual([".notdef", "space", "exclam", "quotedbl"]);
    expect(Object.fromEntries(c.encoding!)).toEqual({ 0x20: 1, 0x21: 2, 0x22: 3 });
    const expert = parseCff(cff({ numGlyphs: 3, charset: 1, encoding: 1 }));
    expect(expert.glyphNames).toEqual([".notdef", "space", "exclamsmall"]);
    expect(Object.fromEntries(expert.encoding!)).toEqual({ 0x20: 1, 0x21: 2 });
  });

  it("read charset and encoding ranges", () => {
    const c = parseCff(cff({ numGlyphs: 5, charset: [1, ...u16(34), 3], encoding: [1, 2, 0x41, 1, 0x30, 1] }));
    expect(c.glyphNames).toEqual([".notdef", "A", "B", "C", "D"]);
    expect(Object.fromEntries(c.encoding!)).toEqual({ 0x41: 1, 0x42: 2, 0x30: 3, 0x31: 4 });
  });

  it("read the ROS and the CIDs of a CID-keyed font, and its font matrix", () => {
    const c = parseCff(cff({
      strings: ["Adobe", "Japan1"],
      numGlyphs: 4,
      charset: [2, ...u16(100), ...u16(2)],
      top: [...int(391), ...int(392), ...int(6), ...operator(1230), ...real("0.0005"), 139, 139, ...real("0.0005"), 139, 139, ...operator(1207)],
    }));
    expect(c.ros).toEqual({ registry: "Adobe", ordering: "Japan1", supplement: 6 });
    expect(c.cids).toEqual([0, 100, 101, 102]);
    expect(c.glyphNames).toBeNull();
    expect(c.encoding).toBeNull();
    expect(c.fontMatrix).toEqual([0.0005, 0, 0, 0.0005, 0, 0]);
  });

  it("say what they could not read, and fail only without the font's glyphs", () => {
    const c = parseCff(cff({ numGlyphs: 2, charset: [0, ...u16(500)], encoding: [5] }));
    expect(c.glyphNames).toEqual([".notdef", ""]);
    expect(c.problems).toEqual(["string 500 is not in the String INDEX", "CFF: encoding format 5"]);
    const two = cff({ names: ["A", "B"], numGlyphs: 1 });
    expect(parseCff(two).problems).toContain("2 fonts in one CFF; the first is read");
    expect(() => parseCff(cff({ numGlyphs: 1, version: 2 }))).toThrow(/version 2/);
    expect(() => parseCff(bytes([1, 0, 4, 4], index([[...enc("X")]]), index([[]]), index([]), index([])))).toThrow(/no CharStrings/);
    expect(() => parseCff(bytes([1, 0, 4]))).toThrow(FontFormatError);
  });
});

// ---- Type 1 ------------------------------------------------------------------

function encrypt(plain: Uint8Array, key: number): Uint8Array {
  const out = new Uint8Array(plain.length);
  let r = key;
  for (let i = 0; i < plain.length; i++) {
    out[i] = plain[i]! ^ (r >> 8);
    r = ((out[i]! + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

const charString = (n: number) => latin1(encrypt(new Uint8Array(4 + n).fill(7), 4330));
const privatePart = (lenIV = "") =>
  `dup /Private 8 dict dup begin /RD{string currentfile exch readstring pop}executeonly def ${lenIV}/MinFeature{16 16}def end
dup /CharStrings 3 dict dup begin
/.notdef 5 RD ${charString(1)} ND
/A 7 RD ${charString(3)} ND
/Alpha 6 RD ${charString(2)} ND
end end
mark currentfile closefile
`;

/** 平文の部分と、eexec で暗号化した部分（binary・hex・PFB） */
function type1(clear: string, priv = privatePart(), form: "binary" | "hex" | "pfb" = "binary"): Uint8Array {
  const secret = encrypt(enc(`abcd${priv}`), 55665);
  const tail = `\n${"0".repeat(64)}\ncleartomark\n`;
  if (form === "hex") return enc(`${clear}currentfile eexec\n${[...secret].map((b) => b.toString(16).padStart(2, "0")).join("").replace(/.{64}/g, "$&\n")}${tail}`);
  const head = enc(`${clear}currentfile eexec\r`);
  if (form === "binary") return concat([head, secret, tail]);
  const segment = (type: number, data: Uint8Array) => bytes([0x80, type, data.length & 255, (data.length >> 8) & 255, (data.length >> 16) & 255, 0], data);
  return concat([segment(1, head), segment(2, secret), segment(1, enc(tail)), bytes([0x80, 3])]);
}

const clearPart = (encoding: string) => `%!PS-AdobeFont-1.0: Test 001.000
11 dict begin
/FontName /ABCDEF+Test def
/FontMatrix [0.001 0 0 0.001 0 0] readonly def
/Encoding ${encoding}
currentdict end
`;

const ARRAY = `256 array
0 1 255 {1 index exch /.notdef put} for
dup 65 /A put
dup 8#141 /Alpha put
dup 66 /.notdef put
readonly def`;

describe("Type 1 programs", () => {
  it("read the name, the font matrix, the built-in encoding and the glyph names of the charstrings", () => {
    const t = parseType1(type1(clearPart(ARRAY)));
    expect(t.problems).toEqual([]);
    expect(t.name).toBe("ABCDEF+Test");
    expect(t.fontMatrix).toEqual([0.001, 0, 0, 0.001, 0, 0]);
    const encoding = t.encoding as string[];
    expect(encoding.length).toBe(256);
    expect([encoding[65], encoding[0o141], encoding[66], encoding[0]]).toEqual(["A", "Alpha", "", ""]);
    expect([...t.charStrings.keys()]).toEqual([".notdef", "A", "Alpha"]);
    expect(t.lenIV).toBe(4);
    // charstring は暗号化したまま：解くと先頭の lenIV バイトの後に命令
    expect([...decrypt(t.charStrings.get("A")!, 4330).subarray(t.lenIV)]).toEqual([7, 7, 7]);
  });

  it("take the last /Encoding when the program defines it more than once, as PostScript would", () => {
    expect(parseType1(type1(clearPart(`${ARRAY}\n/Encoding StandardEncoding def`))).encoding).toBe("Standard");
    expect(parseType1(type1(clearPart(`StandardEncoding def\n/Encoding ${ARRAY}`))).encoding).not.toBe("Standard");
  });

  it("read the encrypted part written in hex or split into PFB segments", () => {
    for (const form of ["hex", "pfb"] as const) {
      const t = parseType1(type1(clearPart("StandardEncoding def"), privatePart("/lenIV 0 def "), form));
      expect(t.problems).toEqual([]);
      expect(t.encoding).toBe("Standard");
      expect([...t.charStrings.keys()]).toEqual([".notdef", "A", "Alpha"]);
      expect(t.lenIV).toBe(0);
    }
  });

  it("say what they could not read", () => {
    expect(parseType1(enc("%!FontType1 /FontName /X def")).problems).toEqual(["no eexec section", "no /Encoding"]);
    expect(parseType1(type1(clearPart("StandardEncoding def"), "nothing here")).problems).toEqual(["no /CharStrings"]);
    expect(() => parseType1(enc("\x00\x01binary"))).toThrow(FontFormatError);
  });
});

// ---- フォントの読み込みでの使い方 ------------------------------------------------

/** 1: カタログ、2: ページ木、ほかは objects（[辞書, 中身] は Flate のストリーム） */
function load(objects: Record<number, string | [dict: string, data: Uint8Array]>, num = 10): PdfFont {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [] /Count 0 >>");
  for (const [n, o] of Object.entries(objects)) {
    if (typeof o === "string") b.obj(Number(n), o);
    else b.stream(Number(n), `${o[0]} /Filter /FlateDecode`, deflateSync(o[1]));
  }
  b.xrefTable(`<< /Size ${Math.max(...Object.keys(objects).map(Number)) + 1} /Root 1 0 R >>`);
  return new FontLoader(PdfDocument.load(b.bytes())).load(new PdfRef(num, 0));
}

const text = (f: PdfFont, s: string | Uint8Array) => f.decode(typeof s === "string" ? enc(s) : s).map((g) => g.unicode).join("");

describe("fonts with embedded programs", () => {
  it("use the built-in encoding of an embedded Type 1 or CFF program when the font names none", () => {
    const t1 = load({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Test /FontDescriptor 11 0 R /FirstChar 65 /Widths [500] >>", 11: "<< /Flags 4 /FontFile 12 0 R >>", 12: ["", type1(clearPart(ARRAY))] });
    expect(t1.problems).toEqual([]);
    expect(text(t1, "Aa")).toBe("AΑ");
    const program = cff({ numGlyphs: 3, charset: [0, ...u16(34), ...u16(35)], encoding: [0, 2, 0x31, 0x32] });
    const c = load({
      10: "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Test /FontDescriptor 11 0 R /FirstChar 65 /Widths [500] /Encoding << /Differences [50 /Euro] >> >>",
      11: "<< /Flags 32 /FontFile3 12 0 R >>",
      12: ["/Subtype /Type1C", program],
    });
    expect(c.problems).toEqual([]);
    expect(text(c, "12A")).toBe("A€"); // 1 → A（組み込み）、2 → Euro（/Differences）、A（0x41）→ なし
  });

  it("look a symbolic TrueType font's codes up in its (3,0) cmap, and name glyphs from its post table", () => {
    const program = sfnt({
      head: head(1000),
      maxp: maxp(3),
      cmap: cmapTable([[3, 0, format4([{ start: 0xf041, end: 0xf042, delta: 1 - 0xf041 }, { start: 0xffff, end: 0xffff, delta: 1 }])]]),
      post: post2([".notdef", "bullet", "g2"]),
    });
    const f = load({ 10: "<< /Type /Font /Subtype /TrueType /BaseFont /Sym /FontDescriptor 11 0 R /FirstChar 65 /Widths [500] >>", 11: "<< /Flags 4 /FontFile2 12 0 R >>", 12: ["", program] });
    expect(f.problems).toEqual([]);
    expect(text(f, "ABC")).toBe("•"); // B は名前から Unicode が分からない（g2）、C はグリフがない
  });

  it("read the Unicode of a CIDFontType2's glyphs from its Unicode cmap, through /CIDToGIDMap", () => {
    const program = sfnt({ head: head(1000), maxp: maxp(6), cmap: cmapTable([[3, 1, format4([{ start: 0x3042, end: 0x3042, delta: 5 - 0x3042 }, { start: 0xffff, end: 0xffff, delta: 1 }])]]) });
    const objects = (map: string) => ({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [11 0 R] >>",
      11: `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 12 0 R ${map} >>`,
      12: "<< /Flags 4 /FontFile2 13 0 R >>",
      13: ["", program] as [string, Uint8Array],
      14: ["", bytes(u16(0), u16(0), u16(5))] as [string, Uint8Array],
    });
    const identity = load(objects("/CIDToGIDMap /Identity"));
    expect(identity.problems).toEqual([]);
    expect(text(identity, bytes(u16(5), u16(2)))).toBe("あ");
    expect(text(load(objects("/CIDToGIDMap 14 0 R")), bytes(u16(2), u16(5)))).toBe("あ");
  });

  it("trust the program over the declared format, and say when they differ", () => {
    const program = sfnt({ maxp: maxp(1) });
    const f = load({ 10: "<< /Type /Font /Subtype /Type1 /BaseFont /X /FontDescriptor 11 0 R >>", 11: "<< /Flags 32 /FontFile3 12 0 R >>", 12: ["/Subtype /Type1C", program] });
    expect(f.problems).toContain("FontFile3 (Type1C) holds a TrueType program");
    const broken = load({ 10: "<< /Type /Font /Subtype /TrueType /BaseFont /X /FontDescriptor 11 0 R >>", 11: "<< /Flags 32 /FontFile2 12 0 R >>", 12: ["", enc("true")] });
    expect(broken.problems[0]).toMatch(/^font program not read: TrueType: reading/);
    expect(text(broken, "A")).toBe("A"); // 記号でない TrueType は StandardEncoding
  });
});

// ---- 悪意のある入力 ------------------------------------------------------------

describe("hostile font programs", () => {
  it("are read in bounded time, and fail only with PdfError", () => {
    const start = performance.now();
    // CFF の長い名前（引数を展開して文字列にすると RangeError になる）
    expect(parseCff(cff({ names: ["N".repeat(300_000)], numGlyphs: 1 })).name.length).toBe(300_000);
    // Type 1：/Encoding を def なしで何度も、閉じない /FontMatrix [ を何度も
    expect(parseType1(enc(`%!\n${"/Encoding 256 array dup 1 /a put ".repeat(50_000)}`)).encoding).not.toBeNull();
    expect(parseType1(enc(`%!\n${"/FontMatrix [ 1 ".repeat(200_000)}`)).fontMatrix).toBeNull();
    // cmap の目次の水増し：全コードを覆う format 12 を 2000 個
    const all = Array.from({ length: 2000 }, () => format12([[0, 0x10ffff, 1]]));
    const s = parseSfnt(sfnt({ maxp: maxp(10), cmap: cmapTable(all.map((t): [number, number, Uint8Array] => [3, 1, t])) }));
    expect(s.cmaps.length).toBe(64);
    expect(s.problems).toContain("cmap: 2000 subtables; the first 64 are read");
    expect(sfntUnicodes(s)(5)).toBe("\u0004");
    expect(sfntUnicodes(s)).toBe(sfntUnicodes(s));
    expect(performance.now() - start).toBeLessThan(15_000);
  }, 60_000);
});

describe("the embedding permission a font program declares (fsType)", () => {
  const os2 = (fsType: number) => {
    const t = new Uint8Array(78);
    t.set(u16(fsType), 8);
    return t;
  };

  it("follows the OpenType bits, the least restrictive winning", () => {
    expect(embeddingPermission(0)).toEqual({ fsType: 0, usage: "installable", noSubsetting: false, bitmapOnly: false });
    expect(embeddingPermission(0x0002).usage).toBe("restricted");
    expect(embeddingPermission(0x0004).usage).toBe("preview");
    expect(embeddingPermission(0x0008).usage).toBe("editable");
    // 複数立っていれば、いちばん緩いもの。予約のビットは見ない
    expect(embeddingPermission(0x000c).usage).toBe("editable");
    expect(embeddingPermission(0x0006).usage).toBe("preview");
    expect(embeddingPermission(0x0001).usage).toBe("installable");
    expect(embeddingPermission(0x0804).usage).toBe("preview");
    expect(embeddingPermission(0x0308)).toEqual({ fsType: 0x0308, usage: "editable", noSubsetting: true, bitmapOnly: true });
  });

  it("is read from the OS/2 table, the CFF PostScript string and the Type 1 FontInfo, and is absent when not declared", () => {
    const tables = { head: head(1000), maxp: maxp(1), hhea: hhea(1), hmtx: hmtx([500]) };
    const trueType = (extra: Record<string, Uint8Array>) => programPermission({ format: "TrueType", sfnt: parseSfnt(sfnt({ ...tables, ...extra })), cff: null });
    expect(trueType({ "OS/2": os2(4) })?.usage).toBe("preview");
    expect(trueType({})).toBeNull();

    // CFF：Top DICT の PostScript（12 21）が指す文字列。標準の文字列は 391 個なので、最初の独自の文字列は SID 391
    const withPostScript = (ps: string) => parseCff(cff({ numGlyphs: 1, strings: [ps], top: [...int(391), ...operator(1221)] }));
    expect(withPostScript("/FSType 8 def").fsType).toBe(8);
    expect(withPostScript("/OrigFontType /TrueType def /FSType 4 def").fsType).toBe(4);
    expect(withPostScript("/OrigFontType /TrueType def").fsType).toBeNull();
    expect(parseCff(cff({ numGlyphs: 1 })).fsType).toBeNull();
    expect(programPermission({ format: "CFF", cff: withPostScript("/FSType 2 def") })?.usage).toBe("restricted");

    const clear = clearPart("StandardEncoding def").replace("/FontMatrix", "/FontInfo 1 dict dup begin /FSType 4 def end readonly def\n/FontMatrix");
    const t1 = parseType1(type1(clear));
    expect(t1.fsType).toBe(4);
    expect(programPermission({ format: "Type1", type1: t1 })?.usage).toBe("preview");
    expect(parseType1(type1(clearPart("StandardEncoding def"))).fsType).toBeNull();
  });
});
