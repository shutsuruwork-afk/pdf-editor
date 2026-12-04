// ストリームのフィルタの連鎖（ISO 32000-2 §7.4）。

import { PdfFilterError } from "../errors";
import { PdfDict, PdfName, type PdfObject } from "../objects";
import { DEFAULT_MAX_OUTPUT, inflate } from "./inflate";
import { unpredict } from "./predictor";
import { ascii85Decode, asciiHexDecode, lzwDecode, runLengthDecode } from "./simple";

export { DEFAULT_MAX_OUTPUT, inflate } from "./inflate";
export { unpredict, type PredictorParams } from "./predictor";
export { ascii85Decode, asciiHexDecode, lzwDecode, runLengthDecode } from "./simple";

// インライン画像で使われる略称（§8.9.7）
const ABBREVIATIONS: Record<string, string> = {
  AHx: "ASCIIHexDecode",
  A85: "ASCII85Decode",
  LZW: "LZWDecode",
  Fl: "FlateDecode",
  RL: "RunLengthDecode",
  CCF: "CCITTFaxDecode",
  DCT: "DCTDecode",
};

function intParam(parms: PdfDict | null, key: string, def: number): number {
  const v = parms?.get(key);
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : def;
}

function predicted(data: Uint8Array, parms: PdfDict | null): Uint8Array {
  return unpredict(data, {
    predictor: intParam(parms, "Predictor", 1),
    colors: Math.max(1, intParam(parms, "Colors", 1)),
    bitsPerComponent: intParam(parms, "BitsPerComponent", 8),
    columns: Math.max(1, intParam(parms, "Columns", 1)),
  });
}

/**
 * 1つのフィルタを適用する。parms の中の値は参照を解決済みであること。
 * 画像用のフィルタ（DCT・JPX・CCITT・JBIG2）は展開しない（呼び出し側が扱う）。
 */
export function applyFilter(name: string, data: Uint8Array, parms: PdfDict | null, max = DEFAULT_MAX_OUTPUT): Uint8Array {
  switch (ABBREVIATIONS[name] ?? name) {
    case "FlateDecode":
      return predicted(inflate(data, max), parms);
    case "LZWDecode":
      return predicted(lzwDecode(data, intParam(parms, "EarlyChange", 1), max), parms);
    case "ASCIIHexDecode":
      return asciiHexDecode(data, max);
    case "ASCII85Decode":
      return ascii85Decode(data, max);
    case "RunLengthDecode":
      return runLengthDecode(data, max);
    case "Crypt": {
      // 既定の Identity のみ。暗号化の解除は別の層で扱う。
      const n = parms?.get("Name");
      if (n === undefined || (n instanceof PdfName && n.name === "Identity")) return data;
      throw new PdfFilterError("Crypt filter other than Identity is not supported here");
    }
    default:
      throw new PdfFilterError(`unsupported filter ${name}`);
  }
}

/** ストリーム辞書の /Filter と /DecodeParms に従って展開する。resolve は参照の解決。 */
export function decodeStreamData(
  dict: PdfDict,
  raw: Uint8Array,
  resolve: (o: PdfObject | undefined) => PdfObject | undefined = (o) => o,
  max = DEFAULT_MAX_OUTPUT,
): Uint8Array {
  const f = resolve(dict.get("Filter"));
  const p = resolve(dict.get("DecodeParms"));
  const filters = f instanceof PdfName ? [f] : Array.isArray(f) ? f.map((x) => resolve(x)) : [];
  const parms = Array.isArray(p) ? p.map((x) => resolve(x)) : [p];
  let data = raw;
  filters.forEach((name, i) => {
    if (!(name instanceof PdfName)) throw new PdfFilterError("filter name is not a name");
    const pi = parms[i];
    data = applyFilter(name.name, data, pi instanceof PdfDict ? pi : null, max);
  });
  return data;
}
