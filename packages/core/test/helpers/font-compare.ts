// 埋め込みフォントのプログラムの読み取り（src/font/{sfnt,cff,type1}.ts）を、独立した実装 fontTools
// （test/tools/font_dump.py）と突き合わせる。fontTools が読めた部分だけを比べる。
// 比べるもの：TrueType・OpenType はグリフ数・unitsPerEm・各 cmap の対応（グリフ 0 を除く）・post のグリフ名・
// hmtx の送り幅、CFF は名前・グリフ数・ROS・文字集合・組み込みのエンコーディング、Type 1 は名前・組み込みの
// エンコーディング・CharStrings のグリフ名。
// fontTools の決まりのうち、こちらと違うもの（比べる前に、その分を戻す）：
// - グリフ名が重なると、2つ目から ".1" などを足す。名前のないグリフに "glyph00012" のような名前を作る
// - CFF のエンコーディング（形式 0）のコード 0 を捨てる（こちらと pdf.js は読む）
// - cmap の形式 4 の区間が重なると、後の区間で上書きする（こちらと pdf.js は仕様の探し方で最初の区間。
//   こちらが problems に "segments overlap" を残した表は比べない）
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PdfError, PdfStream, parseCff, parseSfnt, parseType1, type Cff, type PdfDocument } from "../../src";

interface Digest { count: number; hash: string }
interface DumpCff { name: string; numGlyphs: number; ros: [string, string, number] | null; charset: (string | number)[]; encoding: string[] | "Expert" | null; fsType?: number | null; outlines?: Digest }
export interface DumpFont {
  ref: [number, number];
  key: string;
  kind?: "sfnt" | "cff" | "type1";
  errors?: Record<string, string>;
  // sfnt
  numGlyphs?: number;
  unitsPerEm?: number;
  cmaps?: { platform: number; encoding: number; format: number; count: number; hash: string }[];
  names?: string[] | null;
  advances?: Digest;
  /** ライセンスの印（sfnt は OS/2、Type 1 は FontInfo）。null は印なし */
  fsType?: number | null;
  /** 輪郭の要約（--outlines のとき、CFF） */
  outlines?: Digest;
  /** TrueType の輪郭の要約（--tt-outlines のとき） */
  ttOutlines?: Digest;
  /** 可変フォントの、軸の位置での「gid:送り幅:輪郭」の行（--raw --var= のとき。はじめの 600 字形） */
  varOutlines?: string[];
  cff?: DumpCff;
  // cff
  name?: string | null;
  ros?: [string, string, number] | null;
  charset?: (string | number)[];
  encoding?: string[] | "Standard" | "Expert" | null;
  // type1
  glyphs?: string[];
}

export function fontToolsDump(paths: string[], pw: (path: string) => string, flags: string[] = []): Map<string, DumpFont[] | null> {
  const tool = fileURLToPath(new URL("../tools/font_dump.py", import.meta.url));
  const input = paths.map((p) => `${p}\t${pw(p)}\n`).join("");
  const r = spawnSync(process.env.PDF_EDITOR_PYTHON ?? "python3", [tool, ...flags], { input, maxBuffer: 1 << 30, timeout: 1_800_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`font_dump.py failed: ${r.stderr.toString().slice(0, 2000)}`);
  const out = new Map<string, DumpFont[] | null>();
  for (const line of r.stdout.toString().trim().split("\n")) {
    if (!line) continue;
    const j = JSON.parse(line) as { file: string; fonts?: DumpFont[] };
    out.set(j.file, j.fonts ?? null);
  }
  return out;
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");
const digest = (lines: string[]): Digest => ({ count: lines.length, hash: sha1(lines.join("\n")) });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface ProgramComparison {
  /** fontTools が何かを読めたプログラムの数 */
  compared: number;
  /** そのうち、こちらの読み取りと食い違うもの（こちらが読めなかったものを含む） */
  differ: number;
  details: string[];
}

export function compareFontPrograms(doc: PdfDocument, fonts: readonly DumpFont[]): ProgramComparison {
  const result: ProgramComparison = { compared: 0, differ: 0, details: [] };
  for (const f of fonts) {
    const read = Object.keys(f).some((k) => !["ref", "key", "kind", "errors"].includes(k));
    if (!read) continue;
    result.compared++;
    const differences: string[] = [];
    try {
      const stream = doc.getObject(f.ref[0], f.ref[1]);
      if (!(stream instanceof PdfStream)) throw new PdfError("not a stream");
      const data = doc.decodeStream(stream);
      if (f.kind === "sfnt") differences.push(...compareSfnt(data, f));
      else if (f.kind === "cff") differences.push(...compareCff(parseCff(data), f as DumpCff));
      else differences.push(...compareType1(data, f));
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      differences.push(`not read: ${e.message}`);
    }
    if (differences.length > 0) {
      result.differ++;
      result.details.push(`${f.ref[0]} ${f.ref[1]} ${f.key} ${f.kind}: ${differences.join("; ").slice(0, 400)}`);
    }
  }
  return result;
}

function compareSfnt(data: Uint8Array, f: DumpFont): string[] {
  const out: string[] = [];
  const s = parseSfnt(data);
  if (f.numGlyphs !== undefined && f.numGlyphs !== s.numGlyphs) out.push(`numGlyphs ${s.numGlyphs} / ${f.numGlyphs}`);
  if (f.unitsPerEm !== undefined && f.unitsPerEm >= 16 && f.unitsPerEm <= 16384 && f.unitsPerEm !== s.unitsPerEm) out.push(`unitsPerEm ${s.unitsPerEm} / ${f.unitsPerEm}`);
  if (f.cmaps) {
    const ours = s.cmaps.map((c) => ({ platform: c.platform, encoding: c.encoding, format: c.format, ...digest([...c.entries()].sort((a, b) => a[0] - b[0]).map(([code, gid]) => `${code}:${gid}`)) }));
    const overlapping = (c: { platform: number; encoding: number }) => s.problems.some((p) => p.startsWith(`cmap (${c.platform},${c.encoding}) format 4: segments overlap`));
    if (ours.length !== f.cmaps.length) out.push(`cmaps ${ours.map((c) => `(${c.platform},${c.encoding})`).join("")} / ${f.cmaps.map((c) => `(${c.platform},${c.encoding})`).join("")}`);
    else ours.forEach((c, i) => {
      if (!same(c, f.cmaps![i]) && !overlapping(c)) out.push(`cmap (${c.platform},${c.encoding}) format ${c.format}: ${c.count} entries / ${f.cmaps![i]!.count}`);
    });
  }
  if (f.names !== undefined) {
    const names = s.glyphNames;
    if ((names === null) !== (f.names === null)) out.push(`post names ${names === null ? "none" : names.length} / ${f.names === null ? "none" : f.names.length}`);
    else if (names && f.names) {
      // fontTools は maxp の数だけ名前を並べる（post に足りなければ作る）
      const k = firstDifference(names, f.names.slice(0, names.length));
      if (k >= 0) out.push(`post name of glyph ${k}: ${JSON.stringify(names[k])} / ${JSON.stringify(f.names[k])}`);
      if (f.names.length < names.length) out.push(`post names ${names.length} / ${f.names.length}`);
    }
  }
  if (f.advances) {
    const n = Math.min(s.numGlyphs, f.advances.count);
    const ours = digest(Array.from({ length: n }, (_, gid) => String(s.advance(gid))));
    if (!same(ours, f.advances)) out.push(`advances ${ours.count} / ${f.advances.count}`);
  }
  if (f.fsType !== undefined) {
    const os2 = s.table("OS/2");
    const ours = os2 && os2.length >= 10 ? (os2[8]! << 8) | os2[9]! : null;
    if (ours !== f.fsType) out.push(`fsType ${ours} / ${f.fsType}`);
  }
  if (f.cff) {
    const table = s.table("CFF ");
    if (!table) out.push("no CFF table");
    else out.push(...compareCff(parseCff(table), f.cff).map((d) => `CFF ${d}`));
  }
  return out;
}

/** 名前の並びの最初の違い（fontTools が重なる名前に足す ".1"・名前のないグリフに作る "glyph00012" は同じとみる） */
function firstDifference(ours: readonly string[], theirs: readonly string[]): number {
  const seen = new Set<string>();
  return theirs.findIndex((n, i) => {
    const o = ours[i];
    if (o === undefined) return true;
    const ok = n === o || (o === "" && /^glyph\d+$/.test(n)) || (seen.has(o) && n.startsWith(`${o}.`) && /^\d+$/.test(n.slice(o.length + 1)));
    seen.add(o);
    return !ok;
  });
}

function compareCff(c: Cff, f: DumpCff): string[] {
  const out: string[] = [];
  if (c.name !== f.name) out.push(`name ${c.name} / ${f.name}`);
  if (c.numGlyphs !== f.numGlyphs) out.push(`numGlyphs ${c.numGlyphs} / ${f.numGlyphs}`);
  const ros = c.ros ? [c.ros.registry, c.ros.ordering, c.ros.supplement] : null;
  if (!same(ros, f.ros)) out.push(`ROS ${JSON.stringify(ros)} / ${JSON.stringify(f.ros)}`);
  if (f.fsType !== undefined && c.fsType !== f.fsType) out.push(`fsType ${c.fsType} / ${f.fsType}`);
  const charset = c.cids ?? c.glyphNames;
  const k = c.glyphNames ? firstDifference(c.glyphNames, f.charset as string[]) : f.charset.findIndex((x, i) => x !== charset?.[i]);
  if (k >= 0 || charset?.length !== f.charset.length) out.push(`charset at ${k}: ${JSON.stringify(charset?.[k])} / ${JSON.stringify(f.charset[k])}`);
  if (Array.isArray(f.encoding)) {
    const ours = new Array<string>(256).fill("");
    for (const [code, gid] of c.encoding ?? []) if (code < 256) ours[code] = c.glyphNames?.[gid] ?? "";
    const e = f.encoding.findIndex((n, code) => n !== ours[code] && !(code === 0 && n === ""));
    if (e >= 0) out.push(`encoding of ${e}: ${JSON.stringify(ours[e])} / ${JSON.stringify(f.encoding[e])}`);
  } else if (f.encoding === null && c.encoding !== null) out.push("encoding of a CID-keyed font");
  return out;
}

function compareType1(data: Uint8Array, f: DumpFont): string[] {
  const out: string[] = [];
  const t = parseType1(data);
  if (f.name !== undefined && f.name !== null && t.name !== f.name) out.push(`name ${t.name} / ${f.name}`);
  if (f.fsType !== undefined && t.fsType !== f.fsType) out.push(`fsType ${t.fsType} / ${f.fsType}`);
  if (f.encoding !== undefined) {
    if (f.encoding === "Standard" || f.encoding === null || t.encoding === "Standard" || t.encoding === null) {
      if (t.encoding !== f.encoding && !(Array.isArray(t.encoding) && f.encoding === null)) out.push(`encoding ${JSON.stringify(t.encoding)?.slice(0, 40)} / ${JSON.stringify(f.encoding)?.slice(0, 40)}`);
    } else {
      const theirs = f.encoding as string[];
      const e = theirs.findIndex((n, code) => n !== (t.encoding as readonly string[])[code]);
      if (e >= 0) out.push(`encoding of ${e}: ${JSON.stringify((t.encoding as readonly string[])[e])} / ${JSON.stringify(theirs[e])}`);
    }
  }
  if (f.glyphs) {
    const ours = [...t.charStrings.keys()].sort();
    if (!same(ours, f.glyphs)) {
      const missing = f.glyphs.filter((g) => !t.charStrings.has(g));
      out.push(`glyphs ${ours.length} / ${f.glyphs.length}${missing.length ? ` (missing ${missing.slice(0, 3).join(" ")})` : ""}`);
    }
  }
  return out;
}
