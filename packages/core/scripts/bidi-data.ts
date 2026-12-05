// 双方向の文字の並び（UAX #9）に使う字の表（src/text/data/bidi.ts）を、固定した版の Unicode の元データ（UCD 16.0.0）から作る。
//   node scripts/bidi-data.ts fetch   … 元データと適合テストを .corpus/unicode/ に取る（版とハッシュを確かめる）
//   node scripts/bidi-data.ts write   … 取った元データから src/text/data/bidi.ts を書く
// 元データ（Unicode License V3。告知は書いた表の頭に残す）：unicode-org/unicodetools の UCD 16.0.0
// - 字の類（Bidi_Class）：extracted/DerivedBidiClass.txt（割り当てのないコードポイントの既定の類は @missing の行）
// - 対になる括弧（Bidi_Paired_Bracket）：BidiBrackets.txt
// - 鏡に映した形の字（Bidi_Mirroring_Glyph）：BidiMirroring.txt
// - 適合テスト：BidiTest.txt（類の列）・BidiCharacterTest.txt（字の列）。表には入らない。gate が全件を確かめる
// 元データは決まった書式なので、寛容に読まず、知らない行があれば止まる。gate のテスト（bidi-data.gate.test.ts）が、
// 書いた表がこの元データから作ったものと同じことを確かめる。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const UCD = "https://raw.githubusercontent.com/unicode-org/unicodetools/dab2709cbea876ec702b6cb150921e8e611e4891";

/** 取ってくるファイル：置く名前 → URL */
export function sources(): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, path] of [
    ["DerivedBidiClass.txt", "extracted/DerivedBidiClass.txt"],
    ["BidiBrackets.txt", "BidiBrackets.txt"],
    ["BidiMirroring.txt", "BidiMirroring.txt"],
    ["BidiTest.txt", "BidiTest.txt"],
    ["BidiCharacterTest.txt", "BidiCharacterTest.txt"],
  ] as const)
    out.set(name, `${UCD}/unicodetools/data/ucd/16.0.0/${path}`);
  out.set("LICENSE", `${UCD}/LICENSE`);
  return out;
}

/** 取ったファイル全体のハッシュ：各ファイルの "名前<TAB>sha256" の行を名前の順に並べたものの sha256 */
export const SOURCES_SHA256 = "65b3cc03904b6655ab96d0e60fa2d0e7cb28d58c1941d6440f3b7c8b51c40ea8";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

function manifest(files: Map<string, Uint8Array>): string {
  return [...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, body]) => `${name}\t${sha256(body)}\n`).join("");
}

// ---- 元データの読み取り（厳密に） ----

/** 字の類（UAX #9 の表 4）。番号は表（BIDI_CLASS_RUNS）に書く値 */
export const CLASSES = ["L", "R", "AL", "EN", "ES", "ET", "AN", "CS", "NSM", "BN", "B", "S", "WS", "ON", "LRE", "LRO", "RLE", "RLO", "PDF", "LRI", "RLI", "FSI", "PDI"] as const;

/** @missing の行が使う長い名前 */
const LONG: Record<string, (typeof CLASSES)[number]> = {
  Left_To_Right: "L",
  Right_To_Left: "R",
  Arabic_Letter: "AL",
  European_Terminator: "ET",
};

const MAX = 0x10ffff;

function range(text: string, where: string): [number, number] {
  const m = /^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?$/.exec(text);
  if (!m) throw new Error(`${where}: range ${JSON.stringify(text)}`);
  const lo = parseInt(m[1]!, 16);
  const hi = m[2] ? parseInt(m[2], 16) : lo;
  if (lo > hi || hi > MAX) throw new Error(`${where}: range ${JSON.stringify(text)}`);
  return [lo, hi];
}

/** コードポイントごとの類の番号 */
export function readClasses(source: string): Uint8Array {
  const out = new Uint8Array(MAX + 1).fill(255);
  const index = (name: string, where: string) => {
    const i = (CLASSES as readonly string[]).indexOf(name);
    if (i < 0) throw new Error(`${where}: class ${JSON.stringify(name)}`);
    return i;
  };
  const lines = source.split("\n");
  // 既定の類（後ろの行が前の行に勝つ）
  lines.forEach((line, n) => {
    const m = /^# @missing: ([0-9A-F.]+); (\w+)$/.exec(line);
    if (!m) {
      if (line.includes("@missing:")) throw new Error(`DerivedBidiClass.txt:${n + 1}: ${line}`);
      return;
    }
    const [lo, hi] = range(m[1]!, `DerivedBidiClass.txt:${n + 1}`);
    const long = LONG[m[2]!];
    if (!long) throw new Error(`DerivedBidiClass.txt:${n + 1}: class ${m[2]}`);
    out.fill(index(long, ""), lo, hi + 1);
  });
  lines.forEach((line, n) => {
    const body = line.replace(/#.*$/u, "").trim();
    if (body === "") return;
    const m = /^([0-9A-F.]+)\s*;\s*(\w+)$/.exec(body);
    if (!m) throw new Error(`DerivedBidiClass.txt:${n + 1}: ${line}`);
    const [lo, hi] = range(m[1]!, `DerivedBidiClass.txt:${n + 1}`);
    out.fill(index(m[2]!, `DerivedBidiClass.txt:${n + 1}`), lo, hi + 1);
  });
  if (out.includes(255)) throw new Error("DerivedBidiClass.txt: a code point has no class");
  return out;
}

/** 対になる括弧：[開く括弧, 閉じる括弧] */
export function readBrackets(source: string): [number, number][] {
  const open = new Map<number, number>();
  const close = new Map<number, number>();
  source.split("\n").forEach((line, n) => {
    const body = line.replace(/#.*$/u, "").trim();
    if (body === "") return;
    const m = /^([0-9A-F]{4,6}); ([0-9A-F]{4,6}); ([oc])$/.exec(body);
    if (!m) throw new Error(`BidiBrackets.txt:${n + 1}: ${line}`);
    (m[3] === "o" ? open : close).set(parseInt(m[1]!, 16), parseInt(m[2]!, 16));
  });
  for (const [o, c] of open) if (close.get(c) !== o) throw new Error(`BidiBrackets.txt: ${o.toString(16)} has no closing bracket`);
  if (open.size !== close.size) throw new Error("BidiBrackets.txt: unpaired closing bracket");
  return [...open].sort(([a], [b]) => a - b);
}

/** 鏡に映した形の字：[字, 映した字]（元データのとおり、両方向に載る） */
export function readMirrors(source: string): [number, number][] {
  const out: [number, number][] = [];
  source.split("\n").forEach((line, n) => {
    const body = line.replace(/#.*$/u, "").trim();
    if (body === "") return;
    const m = /^([0-9A-F]{4,6}); ([0-9A-F]{4,6})$/.exec(body);
    if (!m) throw new Error(`BidiMirroring.txt:${n + 1}: ${line}`);
    out.push([parseInt(m[1]!, 16), parseInt(m[2]!, 16)]);
  });
  const map = new Map(out);
  for (const [a, b] of out) if (map.get(b) !== a) throw new Error(`BidiMirroring.txt: ${a.toString(16)} is not mirrored back`);
  return out.sort(([a], [b]) => a - b);
}

/** 元データの告知（書いた表の頭に残す）：LICENSE の、著作権の行から SPDX の行の手前まで */
function notice(license: string): string[] {
  const lines = license.replace(/\r/gu, "").split("\n");
  const from = lines.findIndex((l) => l.startsWith("COPYRIGHT AND PERMISSION NOTICE"));
  const to = lines.findIndex((l) => l.startsWith("SPDX-License-Identifier"));
  if (lines[0] !== "UNICODE LICENSE V3" || from < 0 || to < from) throw new Error("LICENSE: not the Unicode License V3");
  const body = lines.slice(from, to);
  while (body[body.length - 1] === "") body.pop();
  return ["UNICODE LICENSE V3", "", ...body];
}

/** src/text/data/bidi.ts の中身 */
export function generate(dir: string): string {
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  const classes = readClasses(read("DerivedBidiClass.txt"));
  const runs: number[] = [];
  for (let cp = 0; cp <= MAX; cp++) if (cp === 0 || classes[cp] !== classes[cp - 1]) runs.push(cp, classes[cp]!);
  const rows = (xs: readonly number[], per: number) => {
    const out: string[] = [];
    for (let i = 0; i < xs.length; i += per) out.push(`  ${xs.slice(i, i + per).join(", ")},`);
    return out.join("\n");
  };
  return [
    "// scripts/bidi-data.ts が、固定した版の Unicode の元データ（UCD 16.0.0）から作った表。手で直さない。",
    "// 元データ：https://github.com/unicode-org/unicodetools の dab2709cbea876ec702b6cb150921e8e611e4891、",
    "// unicodetools/data/ucd/16.0.0/ の extracted/DerivedBidiClass.txt・BidiBrackets.txt・BidiMirroring.txt。元の告知：",
    "//",
    ...notice(read("LICENSE")).map((l) => (l === "" ? "//" : `// ${l}`)),
    "",
    "/** 字の類（Bidi_Class。UAX #9 の表 4）の名前。BIDI_CLASS_RUNS の番号が指す */",
    `export const BIDI_CLASS_NAMES = ${JSON.stringify(CLASSES)} as const;`,
    "",
    "/** コードポイントの範囲ごとの類：[範囲の最初のコードポイント, 類の番号, …]。範囲は次の範囲の手前まで（最後は U+10FFFF まで） */",
    "// prettier-ignore",
    "export const BIDI_CLASS_RUNS: readonly number[] = [",
    rows(runs, 16),
    "];",
    "",
    "/** 対になる括弧（Bidi_Paired_Bracket）：[開く括弧, 閉じる括弧, …] */",
    "// prettier-ignore",
    "export const BIDI_BRACKET_PAIRS: readonly number[] = [",
    rows(readBrackets(read("BidiBrackets.txt")).flat(), 16),
    "];",
    "",
    "/** 鏡に映した形の字（Bidi_Mirroring_Glyph）：[字, 映した字, …]（両方向に載っている） */",
    "// prettier-ignore",
    "export const BIDI_MIRRORS: readonly number[] = [",
    rows(readMirrors(read("BidiMirroring.txt")).flat(), 16),
    "];",
    "",
  ].join("\n");
}

// ---- 取ってくる・書く ----

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
export const sourceDir = () => join(process.env.PDF_CORPUS_DIR ?? join(root, ".corpus"), "unicode");
const dataFile = join(here, "..", "src", "text", "data", "bidi.ts");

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
    throw new Error(`unicode sources: sha256 ${hash}, expected ${SOURCES_SHA256}\n${manifest(got)}`);
  }
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of got) writeFileSync(join(dir, name), body);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cmd = process.argv[2];
  if (cmd === "fetch") await fetchSources();
  else if (cmd === "write") {
    mkdirSync(dirname(dataFile), { recursive: true });
    writeFileSync(dataFile, generate(sourceDir()));
    console.log(dataFile);
  } else {
    console.error("usage: node scripts/bidi-data.ts fetch|write");
    process.exit(2);
  }
}
