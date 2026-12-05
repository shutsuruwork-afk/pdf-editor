// フォントの表（src/font/data/*.ts）を、固定した版の元データから作る。
//   node scripts/font-data.ts fetch   … 元データを .corpus/font-data/ に取る（版とハッシュを確かめる）
//   node scripts/font-data.ts write   … 取った元データから src/font/data/*.ts を書く
// 元データ：
// - グリフ名から Unicode：Adobe Glyph List（glyphlist.txt・zapfdingbats.txt、BSD-3-Clause）
// - エンコーディングの表（ISO 32000-2 Annex D）：Apache PDFBox による書き写し（Apache-2.0）
// - 標準14書体の字幅など：Adobe の Core 14 AFM（Adobe の告知を残す条件で再配布できる）
// - CFF の標準文字列・定義済みの文字集合とエンコーディング（CFF 仕様 Appendix A〜C）、TrueType の post 表の
//   Macintosh の標準のグリフ名（258 個）：Apache PDFBox の fontbox による書き写し（Apache-2.0）
// gate のテスト（test/font-data.gate.test.ts）が、書いた表がこの元データから作ったものと同じこと、
// pdf.js が別に書き写した表と食い違わないことを確かめる。

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AGL = "https://raw.githubusercontent.com/adobe-type-tools/agl-aglfn/4036a9ca80a62f64f9de4f7321a9a045ad0ecfd6";
const PDFBOX = "https://raw.githubusercontent.com/apache/pdfbox/6609e9856f7ef435fb15052651a34412de385fa9/pdfbox/src/main";
const ENC = `${PDFBOX}/java/org/apache/pdfbox/pdmodel/font/encoding`;
const AFM = `${PDFBOX}/resources/org/apache/pdfbox/resources/afm`;
const FONTBOX = "https://raw.githubusercontent.com/apache/pdfbox/6609e9856f7ef435fb15052651a34412de385fa9/fontbox/src/main/java/org/apache/fontbox";

export const FONTS = [
  "Courier", "Courier-Bold", "Courier-BoldOblique", "Courier-Oblique",
  "Helvetica", "Helvetica-Bold", "Helvetica-BoldOblique", "Helvetica-Oblique",
  "Times-Roman", "Times-Bold", "Times-BoldItalic", "Times-Italic",
  "Symbol", "ZapfDingbats",
] as const;

export const ENCODINGS = ["Standard", "WinAnsi", "MacRoman", "MacOSRoman", "MacExpert", "Symbol", "ZapfDingbats"] as const;

/** 取ってくるファイル：置く名前 → [URL, sha256] */
export const SOURCES: Record<string, readonly [string, string]> = {
  "glyphlist.txt": [`${AGL}/glyphlist.txt`, "a3b2f61ced9f3644cc0d4ecde5c59df34ca286c689d9484a43a710a81c466789"],
  "zapfdingbats.txt": [`${AGL}/zapfdingbats.txt`, "f6394e3cb8a447e84a1dad75d4baaf2aa7f45dc104faf369f4720e1a774ef2dc"],
  "StandardEncoding.java": [`${ENC}/StandardEncoding.java`, "60df279e7c0b0d2da230864b52a47e85c62b92c721c6619f441e9ac7cd156e60"],
  "WinAnsiEncoding.java": [`${ENC}/WinAnsiEncoding.java`, "3f490da5a07c01f3301e7ec418a434d36854182208216f42a30a61d31863019a"],
  "MacRomanEncoding.java": [`${ENC}/MacRomanEncoding.java`, "a6f2d5ec059119254b1b85311c5bcf7243507393fcd67dab7d328675ad5e0176"],
  "MacOSRomanEncoding.java": [`${ENC}/MacOSRomanEncoding.java`, "69d81596551e563e8246e70fe328132522698baeb9de97dca8505cba6221b594"],
  "MacExpertEncoding.java": [`${ENC}/MacExpertEncoding.java`, "c837b6b1bd6add722ec4b9cc5d3998e0dfb6c1feb2c92465cac5947f8ba6fc6f"],
  "SymbolEncoding.java": [`${ENC}/SymbolEncoding.java`, "ec97dafcd5bc6f3cc685ed5d7d9fe525a803904f47c233966332d673ef681184"],
  "ZapfDingbatsEncoding.java": [`${ENC}/ZapfDingbatsEncoding.java`, "cb6dc9970f852742569ea797b3c9373af1e0dc98164142139d68db41c2f7eb04"],
  "Courier.afm": [`${AFM}/Courier.afm`, "e72833dda79161e3aaf385adfeb59c61c89a4a3e184f27d21c178056eea30e17"],
  "Courier-Bold.afm": [`${AFM}/Courier-Bold.afm`, "1e86f0a949e316c08df32adc2fc2e2a92ed9902ffd54e3516e5a66a32db856da"],
  "Courier-BoldOblique.afm": [`${AFM}/Courier-BoldOblique.afm`, "e1349f5f306b16338972eaf7f43d7913535cc075a15189b5f3efc841aee3d02e"],
  "Courier-Oblique.afm": [`${AFM}/Courier-Oblique.afm`, "9e3494b4abb127a6586c095a377924514dd6956973f8f3b0bd7d6d00fcc89ea6"],
  "Helvetica.afm": [`${AFM}/Helvetica.afm`, "5654761eab868ccb3080122accf13b4fb79edf37af09e1c57a881c35c334ee03"],
  "Helvetica-Bold.afm": [`${AFM}/Helvetica-Bold.afm`, "59ac93091bc7e76eb6baf60210526a4df88fe107dd5e13eb0ae70c9fc6d91fb9"],
  "Helvetica-BoldOblique.afm": [`${AFM}/Helvetica-BoldOblique.afm`, "1f848276efd76c0e5020ef98ccb459005f5a022f56cb8579e52c98e33ffab03b"],
  "Helvetica-Oblique.afm": [`${AFM}/Helvetica-Oblique.afm`, "8c00ac46ca5963df22d4fc1153ea1246c8778475820378640c8d54d4fd3a46fe"],
  "Times-Roman.afm": [`${AFM}/Times-Roman.afm`, "b6dbde33196ff61f051f8468fb81a0dece63997a80b7fba058e8295f49480026"],
  "Times-Bold.afm": [`${AFM}/Times-Bold.afm`, "37efa084183acfb06f45ad73bd75f6dd09b20d1e498c66ce1b9aa72b00db4ac7"],
  "Times-BoldItalic.afm": [`${AFM}/Times-BoldItalic.afm`, "1bf83cee5300d4de1ce90681a2a2d70fd1876c664e91c1c4c6b6b5b12873b6da"],
  "Times-Italic.afm": [`${AFM}/Times-Italic.afm`, "2f34d3bc49530532daa690aec165b68368162d4c27d24fbe6a3fb24aae49a74a"],
  "Symbol.afm": [`${AFM}/Symbol.afm`, "13eeef80def2f9a8d3a31a980731376823e8b48340ff3891ffc1cc0299c0b4fe"],
  "ZapfDingbats.afm": [`${AFM}/ZapfDingbats.afm`, "d3e7b9f6366ab0df06acbb217c8586c5962ff2efbd4e1b5566c7eaf5b745dd41"],
  "MustRead.html": [`${AFM}/MustRead.html`, "b226bfc00e1b8b8a80c7b3cfbbc322d13b4b0401f94cdeafdd93b2210ad802eb"],
  "CFFStandardString.java": [`${FONTBOX}/cff/CFFStandardString.java`, "c403c90189ad5944fff00508df482caff7251341dbc699b11ac76545cd14766a"],
  "CFFISOAdobeCharset.java": [`${FONTBOX}/cff/CFFISOAdobeCharset.java`, "f1f0348d80b92490ee7e60e40886a1806b46e2d3c24375949eb927281149b076"],
  "CFFExpertCharset.java": [`${FONTBOX}/cff/CFFExpertCharset.java`, "bc47d7152bc3534587354310bed070f48fa87f014e485bd5ac30308d4ae791b5"],
  "CFFExpertSubsetCharset.java": [`${FONTBOX}/cff/CFFExpertSubsetCharset.java`, "5c63939932590c22b30dc95cde6874f2d51c0951d07a0046a74f2cbadabb08ba"],
  "CFFStandardEncoding.java": [`${FONTBOX}/cff/CFFStandardEncoding.java`, "c176f967efdd87073000c651b0baaeab90fcef49cf9d32de9b54aacff25e0bb1"],
  "CFFExpertEncoding.java": [`${FONTBOX}/cff/CFFExpertEncoding.java`, "e6d9d3816e2e5098b99b69dcbb190e7d12cbedd571fd9720c454948c542e2da9"],
  "WGL4Names.java": [`${FONTBOX}/ttf/WGL4Names.java`, "181c218a37f291b3a1a3fe96f42e30aa2772a4d9ab785afc52aa645d8c247b12"],
};

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const lines = (s: string) => s.split(/\r\n|\r|\n/).map((l) => l.trim()).filter((l) => l !== "");

// ---- 元データの読み取り ----

/** glyphlist.txt の "name;XXXX YYYY" の行 */
function readGlyphList(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const l of lines(text)) {
    if (l.startsWith("#")) continue;
    const m = /^([A-Za-z0-9._]+);([0-9A-F]{4}(?: [0-9A-F]{4})*)$/.exec(l);
    if (!m) throw new Error(`glyph list: unexpected line ${JSON.stringify(l)}`);
    out.push([m[1]!, m[2]!]);
  }
  return out;
}

/**
 * PDFBox の {0101, "A"} の表を、256 個の名前（ないところは ""）にする。base があれば、それへの差分の表として読む
 * （MacOSRoman は MacRoman に足し、currency を Euro に替えたもの）。
 */
function readEncoding(text: string, base?: readonly string[]): string[] {
  const table: string[] = base ? [...base] : new Array(256).fill("");
  const seen = new Set<number>();
  let n = 0;
  for (const m of text.matchAll(/\{\s*(0[0-7]*|\d+)\s*,\s*"([^"]+)"\s*\}/g)) {
    const code = m[1]!.startsWith("0") ? Number.parseInt(m[1]!, 8) : Number(m[1]);
    if (code > 255) throw new Error(`encoding: code ${code}`);
    // WinAnsi などでは同じ名前が複数のコードに出る。1つのコードに2つの名前は、作り方の誤り。
    if (seen.has(code) && table[code] !== m[2]) throw new Error(`encoding: code ${code} has ${table[code]} and ${m[2]}`);
    seen.add(code);
    table[code] = m[2]!;
    n++;
  }
  if (n < (base ? 10 : 100)) throw new Error("encoding: table not found");
  return table;
}

export interface Afm {
  name: string;
  copyright: string[];
  metrics: Record<string, number | boolean | number[]>;
  /** 組み込みのエンコーディング（AFM の C の番号） */
  encoding: string[];
  /** グリフ名 → 字幅（1/1000 em） */
  widths: [string, number][];
}

function readAfm(text: string): Afm {
  const metrics: Afm["metrics"] = {};
  const copyright: string[] = [];
  const encoding: string[] = new Array(256).fill("");
  const widths: [string, number][] = [];
  let name = "";
  let inMetrics = false;
  for (const l of lines(text)) {
    const [key, ...rest] = l.split(/\s+/);
    const value = rest.join(" ");
    if (key === "StartCharMetrics") { inMetrics = true; continue; }
    if (key === "EndCharMetrics") { inMetrics = false; continue; }
    if (inMetrics) {
      const f = Object.fromEntries(l.split(";").map((p) => p.trim()).filter((p) => p).map((p) => {
        const [k, ...v] = p.split(/\s+/);
        return [k!, v.join(" ")];
      }));
      const code = Number(f.C);
      const glyph = f.N;
      const wx = Number(f.WX);
      if (!glyph || !Number.isInteger(code) || !Number.isFinite(wx)) throw new Error(`afm: unexpected metrics ${l}`);
      if (code >= 0) encoding[code] = glyph;
      widths.push([glyph, wx]);
      continue;
    }
    switch (key) {
      case "FontName": name = value; break;
      case "Comment": if (/copyright/i.test(value)) copyright.push(value); break;
      case "Notice": copyright.push(value); break;
      case "FontBBox": metrics.FontBBox = rest.map(Number); break;
      case "IsFixedPitch": metrics.IsFixedPitch = value === "true"; break;
      case "ItalicAngle": case "CapHeight": case "XHeight": case "Ascender": case "Descender":
      case "UnderlinePosition": case "UnderlineThickness": case "StdHW": case "StdVW":
        metrics[key] = Number(value);
        break;
    }
  }
  if (!name || widths.length === 0) throw new Error("afm: no font");
  return { name, copyright: [...new Set(copyright)], metrics, encoding, widths };
}

/** Java の配列 `NAME = { "a", "b", ... };` の文字列 */
function readStringArray(text: string, name: string, count: number): string[] {
  const m = new RegExp(`${name}\\s*=\\s*\\{([^}]*)\\}`).exec(text);
  if (!m) throw new Error(`${name}: array not found`);
  const out = [...m[1]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]!);
  if (out.length !== count) throw new Error(`${name}: ${out.length} names, expected ${count}`);
  return out;
}

/** PDFBox の CFF の文字集合 `{SID, "name"}` を、SID の並び（グリフ番号の順）にする。名前が標準文字列と合うか確かめる。 */
function readCharset(text: string, strings: readonly string[], count: number): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\{\s*(\d+)\s*,\s*"([^"]+)"\s*\}/g)) {
    const sid = Number(m[1]);
    if (strings[sid] !== m[2]) throw new Error(`charset: SID ${sid} is ${strings[sid]}, not ${m[2]}`);
    out.push(sid);
  }
  if (out.length !== count) throw new Error(`charset: ${out.length} glyphs, expected ${count}`);
  return out;
}

/** PDFBox の CFF のエンコーディング `{code, SID}` を、256 個の SID（ないところは 0）にする */
function readCffEncoding(text: string): number[] {
  const out = new Array<number>(256).fill(-1);
  for (const m of text.matchAll(/\{\s*(\d+)\s*,\s*(\d+)\s*\}/g)) {
    const code = Number(m[1]);
    if (code > 255 || out[code] !== -1) throw new Error(`CFF encoding: code ${code}`);
    out[code] = Number(m[2]);
  }
  if (out.includes(-1)) throw new Error("CFF encoding: codes missing");
  return out;
}

// ---- 書き出し ----

const HEADER = "// このファイルは scripts/font-data.ts が作る。手で直さない。\n";

/** 256 個の名前を、16 個ずつの行の格子に（ないところは "-"） */
function grid(table: readonly string[]): string {
  const rows: string[] = [];
  for (let r = 0; r < 16; r++) rows.push(table.slice(r * 16, r * 16 + 16).map((n) => n || "-").join(" "));
  return rows.join("\n");
}

export function generate(dir: string): Map<string, string> {
  const read = (f: string) => readFileSync(join(dir, f), "latin1");
  const out = new Map<string, string>();

  const agl = readGlyphList(read("glyphlist.txt"));
  const zapf = readGlyphList(read("zapfdingbats.txt"));
  const aglLicense = read("glyphlist.txt").split(/\r?\n/).filter((l) => l.startsWith("#")).join("\n");
  out.set("glyphlist.ts", [
    HEADER,
    "// Adobe Glyph List（glyphlist.txt）と、ZapfDingbats のグリフ名の表（zapfdingbats.txt）。",
    "// https://github.com/adobe-type-tools/agl-aglfn の 4036a9ca80a62f64f9de4f7321a9a045ad0ecfd6。元の告知：",
    aglLicense.replace(/^#/gm, "//"),
    "",
    "/** 1行に1つ、\"グリフ名;Unicode（16進、空白区切り）\" */",
    `export const AGL = \`\n${agl.map(([n, u]) => `${n};${u}`).join("\n")}\n\`;`,
    "",
    `export const ZAPF_DINGBATS = \`\n${zapf.map(([n, u]) => `${n};${u}`).join("\n")}\n\`;`,
    "",
  ].join("\n"));

  const encodings: Record<string, string[]> = {};
  for (const e of ENCODINGS) {
    encodings[e] = readEncoding(read(`${e}Encoding.java`), e === "MacOSRoman" ? encodings.MacRoman : undefined);
  }
  const afms = FONTS.map((f) => readAfm(read(`${f}.afm`)));

  // Annex D の表の注（PDFBox の書き写しにはない）：WinAnsiEncoding では 240（8進）も space、255 も hyphen、
  // 40 より大きい空き番号はすべて bullet。MacRomanEncoding では 312 も space。
  const win = encodings.WinAnsi!;
  win[0o240] = "space";
  win[0o255] = "hyphen";
  for (let c = 0o41; c < 256; c++) if (win[c] === "") win[c] = "bullet";
  encodings.MacRoman![0o312] = "space";

  // 標準14書体の組み込みのエンコーディングは AFM の番号。文字の書体では StandardEncoding と同じはず。
  // Symbol・ZapfDingbats は書体ごとの表で、Annex D の書き写しは AFM の部分集合のはず（ZapfDingbats の
  // 128〜141 の括弧の飾りは AFM にしかない）。この2つの表は AFM のほうを使う。
  for (const afm of afms) {
    const symbolic = afm.name === "Symbol" || afm.name === "ZapfDingbats";
    const table = encodings[symbolic ? afm.name : "Standard"]!;
    for (let c = 0; c < 256; c++) {
      if (afm.encoding[c] === table[c] || (symbolic && table[c] === "")) continue;
      throw new Error(`${afm.name}: code ${c} is ${afm.encoding[c] || "none"} in the AFM, ${table[c] || "none"} in the table`);
    }
    if (symbolic) encodings[afm.name] = afm.encoding;
  }

  out.set("encodings.ts", [
    HEADER,
    "// 単純フォントのエンコーディング（ISO 32000-2 Annex D）。Apache PDFBox（Apache-2.0）の",
    "// 6609e9856f7ef435fb15052651a34412de385fa9 による書き写しに、Annex D の表の注（WinAnsi の 240・255 と空き番号の bullet、",
    "// MacRoman の 312）を足して作った。各表は 16×16 の格子で、ないところは \"-\"。",
    "// MacOSRoman は Mac OS の Roman（MacRoman に 15 字を足し、currency を Euro に替えたもの。TrueType の (1,0) の cmap に使う）。",
    "// Symbol・ZapfDingbats は、その書体の組み込みのエンコーディング（標準14書体の AFM の番号。Annex D の表を含む）。",
    "",
    "export const ENCODING_TABLES = {",
    ...ENCODINGS.map((e) => `  ${e}: \`\n${grid(encodings[e]!)}\n\`,`),
    "} as const;",
    "",
  ].join("\n"));

  // MustRead.html の本文の段落（白い文字の飾りを除く）。変えずに載せる（折り返しだけ）。
  const html = read("MustRead.html").replace(/<font color="white">[^<]*<\/font>/g, "");
  const notice = /<td width="300">([^<]*)<\/td>/.exec(html)?.[1]?.trim();
  if (!notice?.startsWith("This file and the 14 PostScript(R) AFM files")) throw new Error("MustRead.html: notice not found");
  // AFM の Notice は Comment の著作権表示に商標の告知を足したもの。両方あれば長いほうだけ残す。
  const copyrights = [...new Set(afms.flatMap((a) => a.copyright))];
  const kept = copyrights.filter((c) => !copyrights.some((d) => d !== c && d.startsWith(c)));
  out.set("standard14.ts", [
    HEADER,
    "// 標準14書体の字幅と寸法。Adobe の Core 14 AFM（Apache PDFBox 6609e9856f7ef435fb15052651a34412de385fa9 に同梱のもの）から、",
    "// 字幅（WX）と、FontBBox・ItalicAngle・CapHeight・XHeight・Ascender・Descender・IsFixedPitch・StdHW・StdVW だけを抜き出した",
    "// （この抜き出しは元の AFM ファイルの改変ではなく、元の AFM ファイルはここに含めない）。元の告知：",
    ...wrap(notice.split(" "), 110).trim().split("\n").map((l) => `//   ${l}`),
    "// AFM の著作権の告知：",
    ...kept.map((c) => `//   ${c}`),
    "",
    "export interface Standard14Data {",
    "  readonly metrics: Readonly<Record<string, number | boolean | readonly number[]>>;",
    "  /** \"グリフ名 字幅\" を空白で並べたもの（AFM の並び順） */",
    "  readonly widths: string;",
    "}",
    "",
    "export const STANDARD14: Readonly<Record<string, Standard14Data>> = {",
    ...afms.map((a) => [
      `  ${JSON.stringify(a.name)}: {`,
      `    metrics: ${JSON.stringify(a.metrics).replace(/"(\w+)":/g, "$1: ").replace(/,/g, ", ")},`,
      `    widths: \`${wrap(a.widths.map(([n, w]) => `${n} ${w}`), 100)}\`,`,
      "  },",
    ].join("\n")),
    "};",
    "",
  ].join("\n"));

  // CFF（Adobe Technical Note #5176 の Appendix A〜C）
  const strings = readStringArray(read("CFFStandardString.java"), "SID2STR", 391);
  const isoAdobe = readCharset(read("CFFISOAdobeCharset.java"), strings, 229);
  if (isoAdobe.some((sid, gid) => sid !== gid)) throw new Error("ISOAdobe charset is not SIDs 0 to 228 in order");
  const expert = readCharset(read("CFFExpertCharset.java"), strings, 166);
  const expertSubset = readCharset(read("CFFExpertSubsetCharset.java"), strings, 87);
  const standardEncoding = readCffEncoding(read("CFFStandardEncoding.java"));
  const expertEncoding = readCffEncoding(read("CFFExpertEncoding.java"));
  // CFF の Standard エンコーディングは、Annex D の StandardEncoding と同じ字のはず
  const standard = encodings.Standard!;
  for (let c = 0; c < 256; c++) {
    const name = standardEncoding[c] ? strings[standardEncoding[c]!] : "";
    if (name !== standard[c]) throw new Error(`CFF Standard encoding: code ${c} is ${name || "none"}, Annex D has ${standard[c] || "none"}`);
  }
  out.set("cff.ts", [
    HEADER,
    "// CFF の標準文字列（SID 0〜390）、定義済みの文字集合（Expert・ExpertSubset。ISOAdobe は SID 0〜228 の順）と",
    "// エンコーディング（Standard・Expert。コード → SID、0 はなし）。Adobe Technical Note #5176 の Appendix A〜C を",
    "// Apache PDFBox（Apache-2.0）6609e9856f7ef435fb15052651a34412de385fa9 が書き写したものから作った。",
    "",
    `export const STANDARD_STRINGS = \`${wrap(strings, 100)}\`;`,
    "",
    `export const EXPERT_CHARSET = \`${wrap(expert.map(String), 100)}\`;`,
    "",
    `export const EXPERT_SUBSET_CHARSET = \`${wrap(expertSubset.map(String), 100)}\`;`,
    "",
    `export const STANDARD_ENCODING = \`${wrap(standardEncoding.map(String), 100)}\`;`,
    "",
    `export const EXPERT_ENCODING = \`${wrap(expertEncoding.map(String), 100)}\`;`,
    "",
  ].join("\n"));

  // TrueType の post 表（形式 1・2）の Macintosh の標準のグリフ名
  const mac = readStringArray(read("WGL4Names.java"), "MAC_GLYPH_NAMES", 258);
  out.set("truetype.ts", [
    HEADER,
    "// TrueType の post 表の、Macintosh の標準の順の 258 個のグリフ名（形式 1 の全部、形式 2 の番号 0〜257）。",
    "// Apache PDFBox（Apache-2.0）6609e9856f7ef435fb15052651a34412de385fa9 の書き写しから作った。",
    "",
    `export const MAC_GLYPH_NAMES = \`${wrap(mac, 100)}\`;`,
    "",
  ].join("\n"));
  return out;
}

/** 名前と字幅の組を、1行が長くなりすぎないように改行で区切る */
function wrap(items: string[], width: number): string {
  const rows: string[] = [];
  let row = "";
  for (const it of items) {
    if (row && row.length + it.length + 1 > width) { rows.push(row); row = ""; }
    row = row ? `${row} ${it}` : it;
  }
  rows.push(row);
  return `\n${rows.join("\n")}\n`;
}

// ---- 取ってくる・書く ----

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
export const sourceDir = () => join(process.env.PDF_CORPUS_DIR ?? join(root, ".corpus"), "font-data");
const dataDir = join(here, "..", "src", "font", "data");

async function fetchSources(): Promise<void> {
  const dir = sourceDir();
  mkdirSync(dir, { recursive: true });
  for (const [file, [url, hash]] of Object.entries(SOURCES)) {
    const path = join(dir, file);
    if (existsSync(path) && sha256(readFileSync(path)) === hash) continue;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    const body = new Uint8Array(await res.arrayBuffer());
    const got = sha256(body);
    if (got !== hash) throw new Error(`${file}: sha256 ${got}, expected ${hash}`);
    writeFileSync(path, body);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const cmd = process.argv[2];
  if (cmd === "fetch") await fetchSources();
  else if (cmd === "write") {
    mkdirSync(dataDir, { recursive: true });
    for (const [file, text] of generate(sourceDir())) writeFileSync(join(dataDir, file), text);
  } else {
    console.error("usage: node scripts/font-data.ts fetch|write");
    process.exit(2);
  }
}
