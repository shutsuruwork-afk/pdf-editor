// フォントの表（src/font/data/*.ts）が、固定した元データから scripts/font-data.ts で作ったものと同じで、
// pdf.js が別に書き写した表（コーパスと同じコミットの src/core/*.js）と、決まった違いを除いて食い違わないこと。
// 元データと pdf.js の表は scripts/corpus.sh が取る。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generate, sourceDir } from "../scripts/font-data";
import { EXPERT_CHARSET, EXPERT_ENCODING, EXPERT_SUBSET_CHARSET, STANDARD_ENCODING, STANDARD_STRINGS } from "../src/font/data/cff";
import { ENCODING_TABLES } from "../src/font/data/encodings";
import { AGL, ZAPF_DINGBATS } from "../src/font/data/glyphlist";
import { STANDARD14 } from "../src/font/data/standard14";
import { MAC_GLYPH_NAMES } from "../src/font/data/truetype";

const dataDir = fileURLToPath(new URL("../src/font/data", import.meta.url));
const pdfjsCore = join(process.env.PDF_CORPUS_DIR ?? fileURLToPath(new URL("../../../.corpus", import.meta.url)), "pdfjs/src/core");
const pdfjs = (file: string) => readFileSync(join(pdfjsCore, file), "utf8");

const table = (grid: string) => grid.trim().split(/\s+/).map((n) => (n === "-" ? "" : n));
const glyphs = (list: string) =>
  new Map(list.trim().split("\n").map((l) => {
    const [name, hex] = l.split(";") as [string, string];
    return [name, String.fromCodePoint(...hex.split(" ").map((h) => Number.parseInt(h, 16)))];
  }));

/** pdf.js の getLookupTableFactory(function (t) { t.name = value; ... }) の中身 */
function lookupTable(js: string, start: string): Map<string, string> {
  const from = js.indexOf(start);
  if (from < 0) throw new Error(`${start} not found`);
  const indent = js.slice(js.lastIndexOf("\n", from) + 1, from);
  const body = js.slice(from, js.indexOf(`\n${indent}});`, from));
  const out = new Map<string, string>();
  for (const m of body.matchAll(/^\s*t(?:\.([A-Za-z0-9_]+)|\["([^"]+)"\]) = ([^;\n]+);/gm)) out.set(m[1] ?? m[2]!, m[3]!);
  return out;
}

describe("font data", () => {
  it("is what scripts/font-data.ts makes from the pinned sources", () => {
    const made = generate(sourceDir());
    expect([...made.keys()].sort()).toEqual(["cff.ts", "encodings.ts", "glyphlist.ts", "standard14.ts", "truetype.ts"]);
    for (const [file, text] of made) expect(readFileSync(join(dataDir, file), "utf8"), file).toBe(text);
  });

  it("encodings agree with pdf.js, except the Mac OS characters pdf.js adds to MacRoman", () => {
    const js = pdfjs("encodings.js");
    const theirs = (name: string) => [...js.match(new RegExp(`const ${name} = \\[([^\\]]*)\\];`))![1]!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
    const differences: string[] = [];
    for (const [ours, name] of [
      ["Standard", "StandardEncoding"], ["WinAnsi", "WinAnsiEncoding"], ["MacRoman", "MacRomanEncoding"],
      ["MacExpert", "MacExpertEncoding"], ["Symbol", "SymbolSetEncoding"], ["ZapfDingbats", "ZapfDingbatsEncoding"],
    ] as const) {
      const a = table(ENCODING_TABLES[ours]);
      const b = theirs(name);
      expect(a.length).toBe(256);
      expect(b.length).toBe(256);
      for (let c = 0; c < 256; c++) if (a[c] !== b[c]) differences.push(`${ours} ${c.toString(8)} ${a[c] || "-"} ${b[c] || "-"}`);
    }
    // pdf.js の MacRoman は、Mac OS の Roman で足された字を含む（Annex D の MacRomanEncoding にはない）
    const macOS = table(ENCODING_TABLES.MacOSRoman);
    expect(differences).toEqual(
      [0o255, 0o260, 0o262, 0o263, 0o266, 0o267, 0o270, 0o271, 0o272, 0o275, 0o303, 0o305, 0o306, 0o327, 0o360]
        .map((c) => `MacRoman ${c.toString(8)} - ${macOS[c]}`),
    );
  });

  it("glyph names agree with pdf.js where both map to one code point", () => {
    const js = pdfjs("glyphlist.js");
    for (const [ours, start] of [[AGL, "const getGlyphsUnicode"], [ZAPF_DINGBATS, "const getDingbatsGlyphsUnicode"]] as const) {
      const theirs = lookupTable(js, start);
      const mine = glyphs(ours);
      let compared = 0;
      for (const [name, value] of theirs) {
        const u = mine.get(name);
        if (u === undefined) continue;
        expect(u, name).toBe(String.fromCodePoint(Number(value)));
        compared++;
      }
      // 多くの名前を突き合わせていること（読み取りの誤りで何も比べずに通ることがないように）
      const single = [...mine.values()].filter((u) => [...u].length === 1).length;
      expect(compared).toBeGreaterThan(single * 0.95);
    }
  });

  it("CFF tables and the Macintosh glyph names agree with pdf.js", () => {
    const array = (file: string, name: string) => [...pdfjs(file).match(new RegExp(`const ${name} = \\[([^\\]]*)\\];`))![1]!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
    const words = (s: string) => s.trim().split(/\s+/);
    const strings = words(STANDARD_STRINGS);
    expect(strings).toEqual(array("cff_parser.js", "CFFStandardStrings"));
    const names = (sids: string) => words(sids).map((sid) => strings[Number(sid)]!);
    expect(array("charsets.js", "ISOAdobeCharset")).toEqual(strings.slice(0, 229));
    expect(names(EXPERT_CHARSET)).toEqual(array("charsets.js", "ExpertCharset"));
    expect(names(EXPERT_SUBSET_CHARSET)).toEqual(array("charsets.js", "ExpertSubsetCharset"));
    // pdf.js のエンコーディングはグリフ名で、ないところは ""
    const encoding = (sids: string) => words(sids).map((sid) => (sid === "0" ? "" : strings[Number(sid)]!));
    expect(encoding(STANDARD_ENCODING)).toEqual(array("encodings.js", "StandardEncoding"));
    expect(encoding(EXPERT_ENCODING)).toEqual(array("encodings.js", "ExpertEncoding"));
    expect(words(MAC_GLYPH_NAMES)).toEqual(array("fonts_utils.js", "MacStandardGlyphOrdering"));
  });

  it("standard 14 widths agree with pdf.js", () => {
    const js = pdfjs("metrics.js");
    const fonts = Object.keys(STANDARD14);
    expect(fonts).toHaveLength(14);
    for (const font of fonts) {
      const mine = new Map<string, number>();
      const words = STANDARD14[font]!.widths.trim().split(/\s+/);
      for (let i = 0; i < words.length; i += 2) mine.set(words[i]!, Number(words[i + 1]));
      if (font.startsWith("Courier")) {
        // pdf.js は Courier の4書体を「どれも 600」とだけ持つ
        expect(js).toContain(`t${font.includes("-") ? `["${font}"]` : `.${font}`} = 600;`);
        expect(new Set(mine.values())).toEqual(new Set([600]));
        continue;
      }
      const start = font.includes("-") ? `t["${font}"] = getLookupTableFactory` : `t.${font} = getLookupTableFactory`;
      const theirs = lookupTable(js, start);
      expect(new Map([...theirs].map(([k, v]) => [k, Number(v)])), font).toEqual(mine);
    }
  });
});
