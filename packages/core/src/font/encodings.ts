// 単純フォントのエンコーディング（§9.6.5・Annex D）と、標準14書体（§9.6.2.2）の表。

import { ENCODING_TABLES } from "./data/encodings";
import { STANDARD14 } from "./data/standard14";

export type EncodingTableName = keyof typeof ENCODING_TABLES;

const tables = new Map<EncodingTableName, readonly string[]>();

/** 256 個のグリフ名（ないところは ""） */
export function encodingTable(name: EncodingTableName): readonly string[] {
  let t = tables.get(name);
  if (!t) {
    t = ENCODING_TABLES[name].trim().split(/\s+/).map((n) => (n === "-" ? "" : n));
    tables.set(name, t);
  }
  return t;
}

/** /Encoding・/BaseEncoding の名前から表を選ぶ。StandardEncoding は仕様の値ではないが、書くソフトがあるので受け入れる。 */
export function namedEncoding(name: string): EncodingTableName | null {
  switch (name) {
    case "WinAnsiEncoding": return "WinAnsi";
    case "MacRomanEncoding": return "MacRoman";
    case "MacExpertEncoding": return "MacExpert";
    case "StandardEncoding": return "Standard";
    default: return null;
  }
}

export interface Standard14 {
  readonly name: string;
  readonly widths: ReadonlyMap<string, number>;
  readonly metrics: Readonly<Record<string, number | boolean | readonly number[]>>;
  /** 組み込みのエンコーディング（Symbol・ZapfDingbats はそれぞれの表、ほかは StandardEncoding） */
  readonly encoding: EncodingTableName;
}

const loaded = new Map<string, Standard14>();

// 標準14書体の別名。仕様の名前ではないが、埋め込まずにこの名前で参照するファイルが多い（Acrobat も同じ書体として扱う）。
const FAMILIES = new Map([
  ["Courier", "Courier"], ["CourierNew", "Courier"],
  ["Helvetica", "Helvetica"], ["Arial", "Helvetica"],
  ["Times", "Times"], ["TimesNewRoman", "Times"],
  ["Symbol", "Symbol"], ["ZapfDingbats", "ZapfDingbats"],
]);

/**
 * 書体名から標準14書体を引く。部分集合の接頭辞（"ABCDEF+"）と、別名・スタイルの書き方（",Bold"・"-BoldItalic"・
 * "PS-BoldMT" など）を正規化する。標準14書体でなければ null。
 */
export function standard14(baseFont: string): Standard14 | null {
  const name = canonicalStandard14(baseFont);
  if (!name) return null;
  let s = loaded.get(name);
  if (!s) {
    const data = STANDARD14[name]!;
    const widths = new Map<string, number>();
    const words = data.widths.trim().split(/\s+/);
    for (let i = 0; i + 1 < words.length; i += 2) widths.set(words[i]!, Number(words[i + 1]));
    s = { name, widths, metrics: data.metrics, encoding: name === "Symbol" || name === "ZapfDingbats" ? name : "Standard" };
    loaded.set(name, s);
  }
  return s;
}

export function canonicalStandard14(baseFont: string): string | null {
  const name = baseFont.replace(/^[A-Z]{6}\+/, "");
  if (Object.hasOwn(STANDARD14, name)) return name;
  const sep = name.search(/[,-]/);
  const family = FAMILIES.get((sep < 0 ? name : name.slice(0, sep)).replace(/(?:PS)?(?:MT)?$/, ""));
  const style = sep < 0 ? "" : name.slice(sep + 1).replace(/MT$/, "");
  if (!family || !/^(|Roman|Regular|Bold|Italic|Oblique|BoldItalic|BoldOblique)$/.test(style)) return null;
  const bold = style.startsWith("Bold");
  const slanted = /Italic|Oblique/.test(style);
  if (family === "Symbol" || family === "ZapfDingbats") return bold || slanted ? null : family;
  if (family === "Times") return `Times-${bold && slanted ? "BoldItalic" : bold ? "Bold" : slanted ? "Italic" : "Roman"}`;
  return `${family}${bold && slanted ? "-BoldOblique" : bold ? "-Bold" : slanted ? "-Oblique" : ""}`;
}
