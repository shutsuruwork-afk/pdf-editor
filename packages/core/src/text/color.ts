// 色（§8.6）：塗り・線の色を、色空間の種類と成分の値で持つ。文字を書き換えるときに元の色を保つため。

import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfStream, type PdfObject } from "../objects";

export interface Color {
  /** 色空間の種類：DeviceGray・DeviceRGB・DeviceCMYK・CalGray・CalRGB・Lab・ICCBased・Indexed・Separation・DeviceN・Pattern */
  readonly space: string;
  /** cs・CS でリソースの名前から選んだなら、その名前 */
  readonly resource: string | null;
  /** 成分の値（Pattern では、色のないパターンの下の色空間の値） */
  readonly values: readonly number[];
  /** Pattern のとき、scn で選んだパターンの名前 */
  readonly pattern?: string;
}

/** 初期の色（§8.4.1 の表）：DeviceGray の黒 */
export const BLACK: Color = { space: "DeviceGray", resource: null, values: [0] };

/** 同じ色か（色空間・資源の名前・成分・パターンの名前） */
export function sameColor(a: Color, b: Color): boolean {
  return a === b || (a.space === b.space && a.resource === b.resource && a.pattern === b.pattern && a.values.length === b.values.length && a.values.every((v, i) => v === b.values[i]));
}

/** g・rg・k（と G・RG・K）：その装置の色空間を選び、色を決める */
export function deviceColor(operator: string, operands: readonly PdfObject[]): Color {
  const op = operator.toLowerCase();
  const space = op === "g" ? "DeviceGray" : op === "rg" ? "DeviceRGB" : "DeviceCMYK";
  const n = op === "g" ? 1 : op === "rg" ? 3 : 4;
  return { space, resource: null, values: numbers(operands).slice(0, n) };
}

/**
 * cs・CS（§8.6.8）：色空間を選び、色をその初期値にする。装置の色空間と Pattern は名前で直接、ほかはリソースの
 * /ColorSpace から。見つからなければ null。
 */
export function selectColorSpace(doc: PdfDocument, resources: PdfDict | null, name: string): Color | null {
  const direct = initial(doc, new PdfName(name));
  if (direct) return { ...direct, resource: null };
  const entry = asDict(doc.resolve(resources?.get("ColorSpace")))?.get(name);
  if (entry === undefined) return null;
  const found = initial(doc, entry);
  return found ? { ...found, resource: name } : null;
}

/** sc・scn（§8.6.8）：今の色空間のまま、成分の値（と Pattern ならその名前）を変える */
export function setColor(current: Color, operands: readonly PdfObject[]): Color {
  const last = operands[operands.length - 1];
  const pattern = last instanceof PdfName ? last.name : undefined;
  return { space: current.space, resource: current.resource, values: numbers(operands), ...(pattern !== undefined ? { pattern } : {}) };
}

/** 色空間の種類と、その初期の色（§8.6.4〜§8.6.6 の各節の終わりにある値） */
function initial(doc: PdfDocument, o: PdfObject): Omit<Color, "resource"> | null {
  const v = doc.resolve(o);
  if (v instanceof PdfName) {
    switch (v.name) {
      case "DeviceGray": return { space: v.name, values: [0] };
      case "DeviceRGB": return { space: v.name, values: [0, 0, 0] };
      case "DeviceCMYK": return { space: v.name, values: [0, 0, 0, 1] };
      case "Pattern": return { space: v.name, values: [] };
      default: return null;
    }
  }
  if (!Array.isArray(v) || v.length === 0) return null;
  const family = doc.resolve(v[0]);
  if (!(family instanceof PdfName)) return null;
  switch (family.name) {
    case "CalGray":
    case "Indexed":
      return { space: family.name, values: [0] };
    case "CalRGB":
    case "Lab":
      return { space: family.name, values: [0, 0, 0] };
    case "ICCBased": {
      const stream = doc.resolve(v[1]);
      const n = stream instanceof PdfStream ? doc.resolve(stream.dict.get("N")) : undefined;
      const count = typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 32 ? n : 3;
      return { space: family.name, values: new Array<number>(count).fill(0) };
    }
    case "Separation":
      return { space: family.name, values: [1] };
    case "DeviceN": {
      const names = doc.resolve(v[1]);
      const count = Array.isArray(names) && names.length >= 1 && names.length <= 32 ? names.length : 1;
      return { space: family.name, values: new Array<number>(count).fill(1) };
    }
    case "Pattern":
      return { space: family.name, values: [] };
    default:
      // 装置の色空間を配列に包んだもの（[/DeviceRGB] など）
      return v.length === 1 ? initial(doc, family) : null;
  }
}

const numbers = (a: readonly PdfObject[]) => a.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
const asDict = (o: PdfObject): PdfDict | null => (o instanceof PdfDict ? o : o instanceof PdfStream ? o.dict : null);
