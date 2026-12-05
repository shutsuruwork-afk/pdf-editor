// 合成フォントの定義済みの CMap（ISO 32000-2 の表 116）と、CID から Unicode への対応（§9.10.2）の表
// （src/font/data/cjk/*.ts）を、固定した版の Adobe の元データから作る。
//   node scripts/cmap-data.ts fetch   … 元データを .corpus/font-data/cjk/ に取る（版とハッシュを確かめる）
//   node scripts/cmap-data.ts write   … 取った元データから src/font/data/cjk/*.ts を書く
// 元データ（どちらも BSD-3-Clause。告知は src/font/data/cjk/index.ts に残す）：
// - 文字コード → CID：Adobe の cmap-resources（CMap の正本）
// - CID → Unicode：Adobe の mapping-resources-pdf の pdf2unicode（Acrobat が使う Adobe-*-UCS2）。そこにない CID は、
//   Unicode の CMap がちょうど1つのコードポイントから引くなら、それ（readCollectionUnicode）
// 元データは決まった書式なので、ここでは寛容に読まず、知らない行があれば止まる（実行時の CMap の読み取り
// src/font/cmap.ts とは別に書く）。gate のテストが、書いた表がこの元データから作ったものと同じことと、
// pdf.js・poppler（poppler-data）が同じ文字コードから取り出す文字と食い違わないことを確かめる。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CMAP_RESOURCES = "https://raw.githubusercontent.com/adobe-type-tools/cmap-resources/f5cf3bca7fdfeaceb77aa82847e974f2306c20b4";
const MAPPING_RESOURCES = "https://raw.githubusercontent.com/adobe-type-tools/mapping-resources-pdf/2dd5e53fb74a01718b9dfd448a0d1cce6fff2aa5";

/** 表 116 の CMap（Identity-H・Identity-V を除く）と、その文字集合の元データの置き場所 */
export const PREDEFINED: Record<string, readonly string[]> = {
  "Adobe-GB1-6": [
    "GB-EUC-H", "GB-EUC-V", "GBpc-EUC-H", "GBpc-EUC-V", "GBK-EUC-H", "GBK-EUC-V", "GBKp-EUC-H", "GBKp-EUC-V",
    "GBK2K-H", "GBK2K-V", "UniGB-UCS2-H", "UniGB-UCS2-V", "UniGB-UTF16-H", "UniGB-UTF16-V",
  ],
  "Adobe-CNS1-7": [
    "B5pc-H", "B5pc-V", "HKscs-B5-H", "HKscs-B5-V", "ETen-B5-H", "ETen-B5-V", "ETenms-B5-H", "ETenms-B5-V",
    "CNS-EUC-H", "CNS-EUC-V", "UniCNS-UCS2-H", "UniCNS-UCS2-V", "UniCNS-UTF16-H", "UniCNS-UTF16-V",
  ],
  "Adobe-Japan1-7": [
    "83pv-RKSJ-H", "90ms-RKSJ-H", "90ms-RKSJ-V", "90msp-RKSJ-H", "90msp-RKSJ-V", "90pv-RKSJ-H", "Add-RKSJ-H",
    "Add-RKSJ-V", "EUC-H", "EUC-V", "Ext-RKSJ-H", "Ext-RKSJ-V", "H", "V", "UniJIS-UCS2-H", "UniJIS-UCS2-V",
    "UniJIS-UCS2-HW-H", "UniJIS-UCS2-HW-V", "UniJIS-UTF16-H", "UniJIS-UTF16-V",
  ],
  "Adobe-Korea1-2": [
    "KSC-EUC-H", "KSC-EUC-V", "KSCms-UHC-H", "KSCms-UHC-V", "KSCms-UHC-HW-H", "KSCms-UHC-HW-V", "KSCpc-EUC-H",
    "UniKS-UCS2-H", "UniKS-UCS2-V", "UniKS-UTF16-H", "UniKS-UTF16-V",
  ],
};

/** §9.10.2 の文字集合（CID → Unicode の表がある4つ） */
export const COLLECTIONS = ["Adobe-GB1", "Adobe-CNS1", "Adobe-Japan1", "Adobe-Korea1"] as const;

/** 取ってくるファイル：置く名前 → URL */
export function sources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [dir, names] of Object.entries(PREDEFINED)) for (const n of names) out.set(`cmap/${n}`, `${CMAP_RESOURCES}/${dir}/CMap/${n}`);
  for (const c of COLLECTIONS) out.set(`ucs2/${c}-UCS2`, `${MAPPING_RESOURCES}/pdf2unicode/${c}-UCS2`);
  out.set("LICENSE-cmap-resources.md", `${CMAP_RESOURCES}/LICENSE.md`);
  out.set("LICENSE-mapping-resources-pdf.txt", `${MAPPING_RESOURCES}/LICENSE.txt`);
  return out;
}

/** 取ったファイル全体のハッシュ：各ファイルの "名前<TAB>sha256" の行を名前の順に並べたものの sha256 */
export const SOURCES_SHA256 = "5a565ee016d278b30237c986f2c299a9e4a8f0127c9b18851619e1044786f2a2";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

function manifest(files: Map<string, Uint8Array>): string {
  return [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, body]) => `${name}\t${sha256(body)}\n`).join("");
}

// ---- 元データの読み取り（厳密に） ----

export interface SourceCMap {
  name: string;
  registry: string;
  ordering: string;
  supplement: number;
  vertical: boolean;
  useCMap: string | null;
  /** [バイト数, 下限, 上限]（16進） */
  codespace: [number, string, string][];
  /** [コードの下限, 上限, 最初の CID]（コードは数。コードの長さは codespace から決まる） */
  cids: [number, number, number][];
  notdef: [number, number, number][];
  /** [CID の下限, 上限, 対応先（UTF-16 の単位の列）]。bfrange は最後の単位を1ずつ増やす */
  unicode: [number, number, number[]][];
}

const hex = (s: string) => Number.parseInt(s, 16);

export function readSourceCMap(source: string): SourceCMap {
  // 行の前後と、値の間の空白の数は揃っていない
  const text = source.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim().replace(/\s+/g, " ")).join("\n");
  const one = (re: RegExp, what: string) => {
    const m = re.exec(text);
    if (!m) throw new Error(`CMap: no ${what}`);
    return m[1]!;
  };
  const out: SourceCMap = {
    name: one(/^\/CMapName \/([\w-]+) def$/m, "CMapName"),
    registry: one(/\/Registry \((\w+)\) def/, "Registry"),
    ordering: one(/\/Ordering \((\w+)\) def/, "Ordering"),
    supplement: Number(one(/\/Supplement (\d+) def/, "Supplement")),
    vertical: /^\/WMode 1 def$/m.test(text),
    useCMap: /^\/([\w-]+) usecmap$/m.exec(text)?.[1] ?? null,
    codespace: [],
    cids: [],
    notdef: [],
    unicode: [],
  };
  const blocks = /^(\d+) begin(codespacerange|cidrange|cidchar|notdefrange|notdefchar|bfrange|bfchar)\n([\s\S]*?)\nend\2$/gm;
  let counted = 0;
  for (const m of text.matchAll(blocks)) {
    const rows = m[3]!.split("\n");
    if (rows.length !== Number(m[1])) throw new Error(`CMap ${out.name}: ${m[1]} ${m[2]} entries, ${rows.length} rows`);
    counted += rows.length;
    for (const row of rows) {
      const fail = () => new Error(`CMap ${out.name}: unexpected ${m[2]} row ${JSON.stringify(row)}`);
      switch (m[2]) {
        case "codespacerange": {
          const r = /^<([0-9a-f]+)> <([0-9a-f]+)>$/i.exec(row);
          if (!r || r[1]!.length !== r[2]!.length) throw fail();
          out.codespace.push([r[1]!.length / 2, r[1]!, r[2]!]);
          break;
        }
        case "cidrange":
        case "notdefrange": {
          const r = /^<([0-9a-f]+)> <([0-9a-f]+)> (\d+)$/i.exec(row);
          if (!r || r[1]!.length !== r[2]!.length || hex(r[2]!) < hex(r[1]!)) throw fail();
          (m[2] === "cidrange" ? out.cids : out.notdef).push([hex(r[1]!), hex(r[2]!), Number(r[3])]);
          break;
        }
        case "cidchar":
        case "notdefchar": {
          const r = /^<([0-9a-f]+)> (\d+)$/i.exec(row);
          if (!r) throw fail();
          (m[2] === "cidchar" ? out.cids : out.notdef).push([hex(r[1]!), hex(r[1]!), Number(r[2])]);
          break;
        }
        case "bfrange": {
          const r = /^<([0-9a-f]{4})> <([0-9a-f]{4})> <((?:[0-9a-f]{4})+)>$/i.exec(row);
          if (!r || hex(r[2]!) < hex(r[1]!)) throw fail();
          const units = r[3]!.match(/.{4}/g)!.map(hex);
          // 最後の単位を増やして、低サロゲートや BMP の端を越えない
          const first = units[units.length - 1]!;
          const last = first + hex(r[2]!) - hex(r[1]!);
          const low = first >= 0xdc00 && first <= 0xdfff;
          if (low ? last > 0xdfff : last > 0xffff || (first < 0xd800 && last >= 0xd800)) throw fail();
          out.unicode.push([hex(r[1]!), hex(r[2]!), units]);
          break;
        }
        case "bfchar": {
          const r = /^<([0-9a-f]{4})> <((?:[0-9a-f]{4})+)>$/i.exec(row);
          if (!r) throw fail();
          out.unicode.push([hex(r[1]!), hex(r[1]!), r[2]!.match(/.{4}/g)!.map(hex)]);
          break;
        }
      }
    }
  }
  // 区画の外に対応の行がない（読み落としがない）
  const all = text.split("\n").filter((l) => l.startsWith("<")).length;
  if (all !== counted) throw new Error(`CMap ${out.name}: ${all - counted} rows outside the blocks`);
  return out;
}

// ---- 書き出しの形式 ----
// 整数の列を、1文字6ビットの数字（"0"〜"9"、"A"〜"Z"、"a"〜"z"、"+"、"/"）で書く。上位の桁から並べ、32 以上の
// 文字は「続きがある」（下位5ビットがその桁）、32 未満の文字が最後の桁。符号つきの数はジグザグで正にする。
// 範囲の列 [下限, 上限, 先頭の値] は、下限を前の上限+1 からの差、上限を下限からの差、先頭の値を「前の範囲が
// 続いていれば次に来る値」からの差（符号つき）で書く。src/font/predefined.ts が読む。

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz+/";

function varints(values: readonly number[]): string {
  let s = "";
  for (const v of values) {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error(`varint: ${v}`);
    const digits: number[] = [];
    let x = v;
    do {
      digits.unshift(x % 32);
      x = Math.floor(x / 32);
    } while (x > 0);
    s += digits.map((d, i) => DIGITS[i < digits.length - 1 ? d + 32 : d]).join("");
  }
  return s;
}

const zigzag = (n: number) => (n >= 0 ? n * 2 : -n * 2 - 1);

/** 範囲の列（下限の順。重なってはいけない） */
function ranges(list: readonly [number, number, number][], what: string): string {
  const sorted = [...list].sort((a, b) => a[0] - b[0]);
  const values: number[] = [];
  let next = 0;
  let nextValue = 0;
  for (const [lo, hi, v] of sorted) {
    if (lo < next) throw new Error(`${what}: ranges overlap at ${lo.toString(16)}`);
    values.push(lo - next, hi - lo, zigzag(v - nextValue));
    next = hi + 1;
    nextValue = v + (hi - lo) + 1;
  }
  return varints(values);
}

/** 1つのコードポイントになる対応先なら、そのコードポイント */
function codePoint(units: readonly number[]): number | null {
  if (units.length === 1 && (units[0]! < 0xd800 || units[0]! > 0xdfff)) return units[0]!;
  if (units.length === 2 && units[0]! >= 0xd800 && units[0]! <= 0xdbff && units[1]! >= 0xdc00 && units[1]! <= 0xdfff) {
    return 0x10000 + ((units[0]! - 0xd800) << 10) + (units[1]! - 0xdc00);
  }
  return null;
}

const HEADER = "// このファイルは scripts/cmap-data.ts が作る。手で直さない。元データの告知は index.ts。\n";

/** 表 116 の CMap の元データ（名前 → 中身） */
export function readCMaps(dir: string): Map<string, SourceCMap> {
  const cmaps = new Map<string, SourceCMap>();
  for (const names of Object.values(PREDEFINED)) {
    for (const name of names) {
      const c = readSourceCMap(readFileSync(join(dir, `cmap/${name}`), "latin1"));
      if (c.name !== name) throw new Error(`cmap/${name}: CMapName ${c.name}`);
      if (c.unicode.length > 0) throw new Error(`${name}: bfchar in an encoding CMap`);
      cmaps.set(name, c);
    }
  }
  return cmaps;
}

/**
 * 文字集合の CID → Unicode（UTF-16 の単位の列）。Adobe-*-UCS2 が U+FFFD（字がない）とする CID は持たない。
 * Adobe-*-UCS2 にない CID は、その文字集合の Unicode の CMap
 * （Uni*-UTF16-H・-V）でちょうど1つのコードポイントから引かれるなら、そのコードポイントとする
 * （Adobe-GB1-UCS2 は Supplement 5 までで、Supplement 6 の CID 30284〜30571 がない。Adobe-Korea1 の 8637 も）。
 * 2つ以上から引かれる CID が UCS2 になければ止まる（どれにするかを決めてから足す）。
 */
export function readCollectionUnicode(dir: string, collection: string, cmaps: ReadonlyMap<string, SourceCMap>): Map<number, number[]> {
  const c = readSourceCMap(readFileSync(join(dir, `ucs2/${collection}-UCS2`), "latin1"));
  if (c.name !== `${collection}-UCS2`) throw new Error(`${collection}-UCS2: CMapName ${c.name}`);
  if (c.cids.length > 0) throw new Error(`${collection}-UCS2: cidrange in a ToUnicode CMap`);
  const out = new Map<number, number[]>();
  const seen = new Set<number>();
  for (const [lo, hi, units] of c.unicode) {
    for (let cid = lo; cid <= hi; cid++) {
      if (seen.has(cid)) throw new Error(`${collection}-UCS2: CID ${cid} twice`);
      seen.add(cid);
      // U+FFFD は「対応する字がない」の印（CID 0 など）。ないものとして扱う
      if (units.length === 1 && units[0] === 0xfffd) continue;
      out.set(cid, [...units.slice(0, -1), units[units.length - 1]! + (cid - lo)]);
    }
  }
  const from = new Map<number, Set<number>>();
  for (const [name, m] of cmaps) {
    if (`${m.registry}-${m.ordering}` !== collection || !/^Uni\w+-UTF16-/.test(name)) continue;
    for (const [lo, hi, first] of m.cids) {
      for (let code = lo; code <= hi; code++) {
        const cid = first + (code - lo);
        if (out.has(cid)) continue;
        const high = Math.floor(code / 0x10000);
        const low = code % 0x10000;
        const cp = high === 0 ? low : 0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00);
        if (high === 0 ? low >= 0xd800 && low <= 0xdfff : high < 0xd800 || high > 0xdbff || low < 0xdc00 || low > 0xdfff) {
          throw new Error(`${name}: code ${code.toString(16)} is not UTF-16`);
        }
        if (!from.has(cid)) from.set(cid, new Set());
        from.get(cid)!.add(cp);
      }
    }
  }
  for (const [cid, cps] of from) {
    if (cps.size !== 1) throw new Error(`${collection}: CID ${cid} is not in the UCS2 and has ${cps.size} code points`);
    out.set(cid, [...String.fromCodePoint([...cps][0]!)].flatMap((ch) => [...Array(ch.length).keys()].map((i) => ch.charCodeAt(i))));
  }
  return out;
}

export function generate(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const read = (name: string) => readFileSync(join(dir, name), "latin1");
  const cmaps = readCMaps(dir);
  const entries: string[] = [];
  for (const [name, c] of cmaps) {
    if (c.useCMap && !cmaps.has(c.useCMap)) throw new Error(`${name} uses ${c.useCMap}, which is not read`);
    // 長さの違うコードが同じ数にならない（実行時はコードを数で引く）
    const chain: SourceCMap[] = [];
    for (let x: SourceCMap | undefined = c; x; x = x.useCMap ? cmaps.get(x.useCMap) : undefined) chain.push(x);
    // codespace はバイトごとの範囲（§9.7.6.2）。<0020> のように上位が 0 のコードもその長さのコード
    const fits = (code: number, [len, lo, hi]: [number, string, string]) => {
      if (code >= 256 ** len) return false;
      for (let i = 0; i < len; i++) {
        const b = Math.floor(code / 256 ** (len - 1 - i)) % 256;
        if (b < hex(lo.slice(i * 2, i * 2 + 2)) || b > hex(hi.slice(i * 2, i * 2 + 2))) return false;
      }
      return true;
    };
    const spaces = chain.flatMap((x) => x.codespace);
    for (const [lo, hi] of c.cids) {
      for (let code = lo; code <= hi; code++) {
        const lengths = new Set(spaces.filter((r) => fits(code, r)).map((r) => r[0]));
        if (lengths.size !== 1) throw new Error(`${name}: code ${code.toString(16)} fits ${lengths.size} code lengths`);
      }
    }
    const data = {
      name,
      collection: `${c.registry}-${c.ordering}`,
      supplement: c.supplement,
      vertical: c.vertical,
      useCMap: c.useCMap,
      codespace: c.codespace,
      cids: ranges(c.cids, `${name} cidrange`),
      notdef: ranges(c.notdef, `${name} notdefrange`),
    };
    out.set(`${name}.ts`, `${HEADER}import type { PredefinedCMapData } from "../../predefined";\n\nexport const CMAP: PredefinedCMapData = ${JSON.stringify(data)};\n`);
    entries.push(`  ${JSON.stringify(name)}: { collection: ${JSON.stringify(data.collection)}, useCMap: ${JSON.stringify(c.useCMap)}, load: () => import("./${name}").then((m) => m.CMAP) },`);
  }
  const collections: string[] = [];
  for (const collection of COLLECTIONS) {
    const supplement = readSourceCMap(read(`ucs2/${collection}-UCS2`)).supplement;
    const single: [number, number, number][] = [];
    const multi: string[] = [];
    // 1つのコードポイントになる CID は、続く CID・続くコードポイントをまとめて範囲にする
    for (const [cid, units] of [...readCollectionUnicode(dir, collection, cmaps)].sort((a, b) => a[0] - b[0])) {
      const cp = codePoint(units);
      const last = single[single.length - 1];
      if (cp === null) multi.push(`${cid.toString(36)}:${units.map((u) => u.toString(36)).join(",")}`);
      else if (last && last[1] === cid - 1 && last[2] + (cid - last[0]) === cp) last[1] = cid;
      else single.push([cid, cid, cp]);
    }
    const data = { collection, supplement, unicode: ranges(single, `${collection}-UCS2`), multi: multi.join(";") };
    out.set(`${collection}-UCS2.ts`, `${HEADER}import type { CollectionUnicodeData } from "../../predefined";\n\nexport const UCS2: CollectionUnicodeData = ${JSON.stringify(data)};\n`);
    collections.push(`  ${JSON.stringify(collection)}: () => import("./${collection}-UCS2").then((m) => m.UCS2),`);
  }
  const notice = (file: string) => read(file).trim().split("\n").map((l) => `// ${l}`.trimEnd()).join("\n");
  out.set(
    "index.ts",
    `${HEADER.replace("元データの告知は index.ts。", "")}// 定義済みの CMap（表 116）と、文字集合の CID → Unicode。中身は使うときに読み込む（src/font/predefined.ts）。
// 元データ：Adobe の cmap-resources と mapping-resources-pdf（scripts/cmap-data.ts）。その告知：
//
// cmap-resources:
${notice("LICENSE-cmap-resources.md")}
//
// mapping-resources-pdf:
${notice("LICENSE-mapping-resources-pdf.txt")}

import type { PredefinedCMapData, CollectionUnicodeData } from "../../predefined";

export const PREDEFINED_CMAPS: Readonly<Record<string, { readonly collection: string; readonly useCMap: string | null; readonly load: () => Promise<PredefinedCMapData> }>> = {
${entries.join("\n")}
};

export const COLLECTION_UNICODE: Readonly<Record<string, () => Promise<CollectionUnicodeData>>> = {
${collections.join("\n")}
};
`,
  );
  return out;
}

// ---- 取ってくる・書く ----

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
export const sourceDir = () => join(process.env.PDF_CORPUS_DIR ?? join(root, ".corpus"), "font-data", "cjk");
const dataDir = join(here, "..", "src", "font", "data", "cjk");

function readAll(dir: string): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (const name of sources().keys()) {
    const path = join(dir, name);
    if (existsSync(path)) out.set(name, new Uint8Array(readFileSync(path)));
  }
  return out;
}

async function fetchSources(): Promise<void> {
  const dir = sourceDir();
  const have = readAll(dir);
  if (have.size === sources().size && sha256(manifest(have)) === SOURCES_SHA256) return;
  const got = new Map<string, Uint8Array>();
  for (const [name, url] of sources()) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    got.set(name, new Uint8Array(await res.arrayBuffer()));
  }
  const hash = sha256(manifest(got));
  if (hash !== SOURCES_SHA256) {
    throw new Error(`cmap sources: sha256 ${hash}, expected ${SOURCES_SHA256}\n${manifest(got)}`);
  }
  for (const [name, body] of got) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), body);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cmd = process.argv[2];
  if (cmd === "fetch") await fetchSources();
  else if (cmd === "write") {
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    for (const [file, text] of generate(sourceDir())) writeFileSync(join(dataDir, file), text);
    console.log(`${readdirSync(dataDir).length} files`);
  } else {
    console.error("usage: node scripts/cmap-data.ts fetch|write");
    process.exit(2);
  }
}
