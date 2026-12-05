// 定義済みの CMap（§9.7.5.2 の表 116）と、文字集合の CID から Unicode への対応（§9.10.2 の Adobe-*-UCS2）。
// 表（src/font/data/cjk/、scripts/cmap-data.ts が Adobe の元データから作る）は大きいので、使う分だけ読み込む：
// 文書を開いたら predefinedResources(doc) で要るものを集め、loadPredefined(...) を待ってから字を読む。
// 読み込んでいない表は、フォントの読み込みが problems に残す（例外にはしない）。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfStream, PdfString, type PdfObject } from "../objects";
import { CMap } from "./cmap";
import { COLLECTION_UNICODE, PREDEFINED_CMAPS } from "./data/cjk";

/** scripts/cmap-data.ts が書く CMap の表 */
export interface PredefinedCMapData {
  readonly name: string;
  /** 文字集合（"Adobe-Japan1" など） */
  readonly collection: string;
  readonly supplement: number;
  readonly vertical: boolean;
  readonly useCMap: string | null;
  /** [バイト数, 下限, 上限]（16進） */
  readonly codespace: readonly (readonly [number, string, string])[];
  /** コード → CID の範囲の列（書き方は scripts/cmap-data.ts） */
  readonly cids: string;
  readonly notdef: string;
}

/** scripts/cmap-data.ts が書く CID → Unicode の表 */
export interface CollectionUnicodeData {
  readonly collection: string;
  readonly supplement: number;
  /** CID → コードポイントの範囲の列 */
  readonly unicode: string;
  /** 複数の字になる CID："cid:単位,単位;…"（36進） */
  readonly multi: string;
}

/** §9.10.2 の4つの文字集合 */
export const UNICODE_COLLECTIONS = Object.freeze(Object.keys(COLLECTION_UNICODE));

const cmapData = new Map<string, PredefinedCMapData>();
const cmaps = new Map<string, CMap>();
const unicodeData = new Map<string, CollectionUnicodeData>();
const unicodes = new Map<string, (cid: number) => string>();

/** 表 116 の CMap の名前か（Identity-H・Identity-V を除く） */
export function isPredefinedCMap(name: string): boolean {
  return Object.hasOwn(PREDEFINED_CMAPS, name);
}

/** 定義済みの CMap の文字集合（"Adobe-Japan1" など）。知らない名前なら null */
export function predefinedCMapCollection(name: string): string | null {
  return isPredefinedCMap(name) ? PREDEFINED_CMAPS[name]!.collection : null;
}

export interface PredefinedRequest {
  readonly cmaps?: Iterable<string>;
  readonly collections?: Iterable<string>;
}

/** 表を読み込む（usecmap で使う CMap も）。"all" ならすべて。知らない名前は無視する */
export async function loadPredefined(request: PredefinedRequest | "all"): Promise<void> {
  const names = request === "all" ? Object.keys(PREDEFINED_CMAPS) : [...(request.cmaps ?? [])];
  const collections = request === "all" ? UNICODE_COLLECTIONS : [...(request.collections ?? [])];
  const wanted = new Set<string>();
  for (const first of names) {
    let name: string | null = first;
    for (let depth = 0; name && isPredefinedCMap(name) && !wanted.has(name) && depth < 8; depth++) {
      wanted.add(name);
      name = PREDEFINED_CMAPS[name]!.useCMap;
    }
  }
  await Promise.all([
    ...[...wanted].filter((n) => !cmapData.has(n)).map(async (n) => cmapData.set(n, await PREDEFINED_CMAPS[n]!.load())),
    ...collections
      .filter((c) => Object.hasOwn(COLLECTION_UNICODE, c) && !unicodeData.has(c))
      .map(async (c) => unicodeData.set(c, await COLLECTION_UNICODE[c]!())),
  ]);
}

/**
 * 定義済みの CMap。表 116 にない名前なら null、読み込んでいなければ undefined。
 * 同じ名前には同じ CMap を返す（読むだけにし、書き換えない）。
 */
export function predefinedCMap(name: string): CMap | null | undefined {
  if (!isPredefinedCMap(name)) return null;
  const made = cmaps.get(name);
  if (made) return made;
  const data = cmapData.get(name);
  if (!data) return undefined;
  let parent: CMap | null | undefined = null;
  if (data.useCMap) {
    parent = predefinedCMap(data.useCMap);
    if (parent === undefined) return undefined;
  }
  const cmap = new CMap();
  cmap.name = data.name;
  cmap.vertical = data.vertical;
  for (const [length, low, high] of data.codespace) cmap.codespace.push({ length, low: fromHex(low), high: fromHex(high) });
  readRanges(data.cids, (lo, hi, cid) => cmap.cids.setRange(lo, hi, (c) => cid + (c - lo)));
  readRanges(data.notdef, (lo, hi, cid) => cmap.notdef.setRange(lo, hi, () => cid));
  if (parent) cmap.inherit(parent);
  cmaps.set(name, cmap);
  return cmap;
}

/**
 * 文字集合（"Adobe-Japan1" など）の CID → Unicode（Adobe-Japan1-UCS2 など。§9.10.2）。分からない CID は ""。
 * 表のない文字集合なら null、読み込んでいなければ undefined。
 */
export function collectionUnicode(collection: string): ((cid: number) => string) | null | undefined {
  if (!Object.hasOwn(COLLECTION_UNICODE, collection)) return null;
  const made = unicodes.get(collection);
  if (made) return made;
  const data = unicodeData.get(collection);
  if (!data) return undefined;
  let max = 0;
  readRanges(data.unicode, (_, hi) => (max = Math.max(max, hi)));
  const points = new Int32Array(max + 1).fill(-1);
  readRanges(data.unicode, (lo, hi, cp) => {
    for (let c = lo; c <= hi; c++) points[c] = cp + (c - lo);
  });
  const multi = new Map<number, string>();
  for (const entry of data.multi ? data.multi.split(";") : []) {
    const [cid, units] = entry.split(":") as [string, string];
    multi.set(Number.parseInt(cid, 36), String.fromCharCode(...units.split(",").map((u) => Number.parseInt(u, 36))));
  }
  const out = (cid: number): string => {
    const m = multi.get(cid);
    if (m !== undefined) return m;
    const cp = cid >= 0 && cid < points.length ? points[cid]! : -1;
    return cp >= 0 ? String.fromCodePoint(cp) : "";
  };
  unicodes.set(collection, out);
  return out;
}

/**
 * 文書のフォントが使う定義済みの表：合成フォントの /Encoding の名前・埋め込みの CMap の /UseCMap、
 * 子の CIDFont の /CIDSystemInfo と CMap の文字集合、ToUnicode が usecmap で引き継ぐ文字集合。
 */
export function predefinedResources(doc: PdfDocument): { cmaps: string[]; collections: string[] } {
  const names = new Set<string>();
  const collections = new Set<string>();
  const addCMap = (o: PdfObject | undefined, depth = 0) => {
    const v = doc.resolve(o);
    if (v instanceof PdfName && isPredefinedCMap(v.name)) {
      names.add(v.name);
      collections.add(predefinedCMapCollection(v.name)!);
    } else if (v instanceof PdfStream && depth < 8) {
      if (v.dict.get("UseCMap") !== undefined) addCMap(v.dict.get("UseCMap"), depth + 1);
      const info = systemInfo(doc, v.dict.get("CIDSystemInfo"));
      if (info) collections.add(info);
    }
  };
  for (const [num, e] of doc.entries) {
    if (e.type === 0) continue;
    let font: PdfObject;
    try {
      font = doc.getObject(num, e.type === 1 ? e.gen : 0);
    } catch (err) {
      if (!(err instanceof PdfError)) throw err;
      continue;
    }
    if (!(font instanceof PdfDict)) continue;
    const type = doc.resolve(font.get("Type"));
    const subtype = doc.resolve(font.get("Subtype"));
    if (!(type instanceof PdfName) || type.name !== "Font" || !(subtype instanceof PdfName)) continue;
    if (subtype.name === "Type0") addCMap(font.get("Encoding"));
    // ToUnicode が usecmap で文字集合の表を引き継ぐ（/Adobe-Korea1-UCS2 usecmap など）
    const toUnicode = doc.resolve(font.get("ToUnicode"));
    if (toUnicode instanceof PdfStream) {
      try {
        const text = latin1(doc.decodeStream(toUnicode).subarray(0, 1 << 16));
        const m = /\/(Adobe-(?:GB1|CNS1|Japan1|Korea1))-UCS2\s+usecmap/.exec(text);
        if (m) collections.add(m[1]!);
      } catch (err) {
        if (!(err instanceof PdfError)) throw err;
      }
    }
    else if (subtype.name === "CIDFontType0" || subtype.name === "CIDFontType2") {
      const info = systemInfo(doc, font.get("CIDSystemInfo"));
      if (info) collections.add(info);
    }
  }
  return { cmaps: [...names].sort(), collections: [...collections].filter((c) => Object.hasOwn(COLLECTION_UNICODE, c)).sort() };
}

function latin1(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return s;
}

/** /CIDSystemInfo の "Registry-Ordering" */
export function systemInfo(doc: PdfDocument, o: PdfObject | undefined): string | null {
  const info = doc.resolve(o);
  if (!(info instanceof PdfDict)) return null;
  const text = (k: string) => {
    const v = doc.resolve(info.get(k));
    return v instanceof PdfString && v.bytes.length < 64 ? String.fromCharCode(...v.bytes) : null;
  };
  const registry = text("Registry");
  const ordering = text("Ordering");
  return registry && ordering ? `${registry}-${ordering}` : null;
}

// ---- 表の読み取り（書き方は scripts/cmap-data.ts） ----

const DIGIT = new Int8Array(128).fill(-1);
[..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz+/"].forEach((ch, i) => (DIGIT[ch.charCodeAt(0)] = i));

function readRanges(s: string, emit: (lo: number, hi: number, value: number) => void): void {
  let i = 0;
  const next = (): number => {
    let v = 0;
    for (;;) {
      const d = DIGIT[s.charCodeAt(i++)]!;
      if (d < 32) return v * 32 + d;
      v = v * 32 + (d - 32);
    }
  };
  let start = 0;
  let nextValue = 0;
  while (i < s.length) {
    const lo = start + next();
    const hi = lo + next();
    const z = next();
    const value = nextValue + (z % 2 === 0 ? z / 2 : -(z + 1) / 2);
    emit(lo, hi, value);
    start = hi + 1;
    nextValue = value + (hi - lo) + 1;
  }
}

function fromHex(h: string): Uint8Array {
  return Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
}
