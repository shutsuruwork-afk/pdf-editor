// 小さな CFF のフォントを組み立てる（テスト用）：名前で引くフォント（グリフ名はすべて String INDEX に）、組み込みの
// エンコーディングは StandardEncoding、Private DICT（defaultWidthX・nominalWidthX）つき。字形は絶対座標の線と曲線。
const u16 = (v: number) => [(v >> 8) & 255, v & 255];
const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

/** 字形の区切り（絶対座標の整数）：m は輪郭の始まり、l は線、c は3次の曲線 */
export type CffStep = ["m", number, number] | ["l", number, number] | ["c", number, number, number, number, number, number];

export interface CffGlyph {
  readonly name: string;
  readonly width: number;
  readonly path: readonly CffStep[];
}

/** Type 2 の整数 */
function num(v: number): number[] {
  if (!Number.isInteger(v)) throw new Error("integers only");
  if (v >= -107 && v <= 107) return [v + 139];
  if (v >= 108 && v <= 1131) return [((v - 108) >> 8) + 247, (v - 108) & 0xff];
  if (v >= -1131 && v <= -108) return [((-v - 108) >> 8) + 251, (-v - 108) & 0xff];
  return [28, (v >> 8) & 0xff, v & 0xff];
}

/** 字形の charstring（幅は nominalWidthX からの差。defaultWidthX と同じなら書かない） */
export function charstring(g: CffGlyph, defaultWidthX = 0, nominalWidthX = 0): number[] {
  const out = g.width === defaultWidthX ? [] : num(g.width - nominalWidthX);
  let [x, y] = [0, 0];
  for (const s of g.path) {
    if (s[0] === "m") out.push(...num(s[1] - x), ...num(s[2] - y), 21);
    else if (s[0] === "l") out.push(...num(s[1] - x), ...num(s[2] - y), 5);
    else out.push(...num(s[1] - x), ...num(s[2] - y), ...num(s[3] - s[1]), ...num(s[4] - s[2]), ...num(s[5] - s[3]), ...num(s[6] - s[4]), 8);
    [x, y] = s[0] === "c" ? [s[5], s[6]] : [s[1], s[2]];
  }
  out.push(14);
  return out;
}

/** INDEX（オフセットは4バイト） */
function index(items: readonly (readonly number[])[]): number[] {
  if (items.length === 0) return [0, 0];
  const offsets = [1];
  for (const it of items) offsets.push(offsets.at(-1)! + it.length);
  return [...u16(items.length), 4, ...offsets.flatMap(u32), ...items.flat()];
}

const int = (v: number) => [29, ...u32(v)];

/** DICT の実数 */
function real(text: string): number[] {
  const nibbles = [...text].map((ch) => (ch === "." ? 0xa : ch === "-" ? 0xe : Number(ch)));
  nibbles.push(0xf);
  if (nibbles.length % 2) nibbles.push(0xf);
  return [30, ...Array.from({ length: nibbles.length / 2 }, (_, i) => (nibbles[i * 2]! << 4) | nibbles[i * 2 + 1]!)];
}

/** 長方形の輪郭（反時計回り：CFF の外側の向き） */
export const rect = (x0: number, y0: number, x1: number, y1: number): CffStep[] => [["m", x0, y0], ["l", x1, y0], ["l", x1, y1], ["l", x0, y1]];

/** CFF のフォント。glyphs の最初は .notdef にする */
export function cffFont(o: { name?: string; glyphs: readonly CffGlyph[]; defaultWidthX?: number; nominalWidthX?: number; fontMatrix?: readonly string[] }): Uint8Array {
  const dw = o.defaultWidthX ?? 0;
  const nw = o.nominalWidthX ?? 0;
  const names = index([Array.from(o.name ?? "Test", (c) => c.charCodeAt(0))]);
  const custom = o.glyphs.slice(1).map((g) => Array.from(g.name, (c) => c.charCodeAt(0)));
  const strings = index(custom);
  const gsubrs = index([]);
  const charset = [0, ...o.glyphs.slice(1).flatMap((_, i) => u16(391 + i))];
  const charStrings = index(o.glyphs.map((g) => charstring(g, dw, nw)));
  const priv = [...int(dw), 20, ...int(nw), 21];
  const matrix = o.fontMatrix ? [...o.fontMatrix.flatMap(real), 12, 7] : [];
  const top = (charsetAt: number, charStringsAt: number, privateAt: number) => [...matrix, ...int(charsetAt), 15, ...int(charStringsAt), 17, ...int(priv.length), ...int(privateAt), 18];
  const topSize = index([top(0, 0, 0)]).length;
  const charsetAt = 4 + names.length + topSize + strings.length + gsubrs.length;
  const charStringsAt = charsetAt + charset.length;
  const privateAt = charStringsAt + charStrings.length;
  return Uint8Array.from([1, 0, 4, 4, ...names, ...index([top(charsetAt, charStringsAt, privateAt)]), ...strings, ...gsubrs, ...charset, ...charStrings, ...priv]);
}
