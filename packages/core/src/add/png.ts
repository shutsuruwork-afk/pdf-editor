// PNG (ISO 15948)。フィルタ解除は既存の PNG 予測子。色と透明度は混ぜずに別々に渡す。
import { PdfFilterError } from "../errors";
import { inflate, unpredict } from "../filters";
import { CannotAdd, check } from "./primitives";
import type { Raster } from "./image";

const signature = [137, 80, 78, 71, 13, 10, 26, 10];
const adam7 = [
  [0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2],
] as const;
const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});
const view = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.length);

function crc(bytes: Uint8Array): number {
  let n = -1;
  for (const b of bytes) n = (n >>> 8) ^ table[(n ^ b) & 255]!;
  return ~n >>> 0;
}

function unpack(data: Uint8Array, length: number): Uint8Array {
  check(length <= 96 * 1024 * 1024, "PNG の展開後の大きさが 96 MiB を超えます。", "image");
  check(data.length >= 6 && data[0]! < 128 && !(data[1]! & 32), "PNG の zlib ヘッダーが不正です。", "image");
  const notes: string[] = [];
  let raw: Uint8Array;
  try {
    raw = inflate(data, length, notes);
  } catch (e) {
    if (e instanceof PdfFilterError) throw new CannotAdd("image", "PNG のデータを展開できません。");
    throw e;
  }
  check(raw.length === length && !notes.length, "PNG のデータ長が合いません。", "image");
  let a = 1, b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  check(b * 65536 + a === view(data).getUint32(data.length - 4), "PNG の検査和が合いません。", "image");
  return raw;
}

function chunks(bytes: Uint8Array) {
  check(signature.every((v, i) => bytes[i] === v), "PNG または JPEG が必要です。", "image");
  const file = view(bytes);
  let header: Uint8Array | undefined, palette: Uint8Array | undefined, key: Uint8Array | undefined;
  let done = false, idatDone = false, size = 0;
  const parts: Uint8Array[] = [];
  for (let at = 8; at < bytes.length;) {
    check(!done && at + 12 <= file.byteLength, "PNG のチャンク境界が不正です。", "image");
    const n = file.getUint32(at);
    const end = at + 8 + n;
    check(end + 4 <= file.byteLength && crc(bytes.subarray(at + 4, end)) === file.getUint32(end),
      "PNG のチャンクが壊れています。", "image");
    const tag = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const payload = bytes.subarray(at + 8, end);
    check(header || tag === "IHDR", "PNG の先頭に IHDR がありません。", "image");
    if (tag !== "IDAT" && parts.length) idatDone = true;
    switch (tag) {
      case "IHDR":
        check(!header && n === 13, "PNG の IHDR が不正です。", "image");
        header = payload;
        break;
      case "PLTE":
        check(!palette && !key && !parts.length && n > 0 && n % 3 === 0 && n <= 768, "PNG の色表が不正です。", "image");
        palette = payload;
        break;
      case "tRNS":
        check(!key && !parts.length && n, "PNG の透明色が不正です。", "image");
        key = payload;
        break;
      case "IDAT":
        check(!idatDone && parts.length < 65536, "PNG の画像データが不正です。", "image");
        parts.push(payload);
        size += n;
        break;
      case "IEND":
        check(n === 0, "PNG の末尾が不正です。", "image");
        done = true;
        break;
      default:
        check((bytes[at + 4]! & 32) && tag !== "acTL", "この形式の PNG には対応していません。", "image");
    }
    at = end + 4;
  }
  check(header && done && size, "PNG の一部が欠けています。", "image");
  const packed = new Uint8Array(size);
  let p = 0;
  for (const part of parts) {
    packed.set(part, p);
    p += part.length;
  }
  return { header: view(header), palette, key, packed };
}

export function png(bytes: Uint8Array): Raster {
  const { header, palette, key, packed } = chunks(bytes);
  const width = header.getUint32(0), height = header.getUint32(4);
  check(width && height && width <= 65535 && height <= 65535 && width * height <= 24_000_000,
    "PNG の寸法が不正か、2,400 万画素を超えています。", "image");
  const depth = header.getUint8(8), type = header.getUint8(9), interlace = header.getUint8(12);
  const channels = [1, 0, 3, 1, 2, 0, 4][type];
  check(channels && (depth === 8 || (depth === 16 && type !== 3) || (channels === 1 && [1, 2, 4].includes(depth)))
    && header.getUint16(10) === 0 && interlace <= 1, "PNG の色または圧縮方式が不正です。", "image");
  const indexed = type === 3, gray = type === 0 || type === 4;
  check(!indexed || (palette && palette.length <= 3 * 2 ** depth), "PNG の色表を使えません。", "image");
  check(!gray || !palette, "グレースケールに色表は置けません。", "image");
  check(!key || (indexed ? key.length * 3 <= palette!.length : (type === 0 || type === 2) && key.length === channels * 2),
    "PNG の透明色と色形式が合いません。", "image");
  const passes = (interlace ? adam7 : [[0, 0, 1, 1] as const]).map(([x, y, dx, dy]) => {
    const w = Math.max(0, Math.ceil((width - x) / dx)), h = Math.max(0, Math.ceil((height - y) / dy));
    const row = Math.ceil(w * channels * depth / 8);
    return { x, y, dx, dy, w, h, row, size: w ? h * (row + 1) : 0 };
  });
  const raw = unpack(packed, passes.reduce((s, p) => s + p.size, 0));
  const colors = gray ? 1 : 3;
  const unit = depth === 16 ? 2 : 1;
  const samples = new Uint8Array(width * height * colors * unit);
  const alpha = key || type === 4 || type === 6 ? new Uint8Array(width * height * unit) : undefined;
  const max = 2 ** depth - 1, full = unit === 2 ? 65535 : 255;
  const transparent = key && !indexed ? Array.from({ length: colors }, (_, c) => view(key).getUint16(c * 2)) : null;
  const write = (dest: Uint8Array, i: number, v: number) => {
    if (unit === 2) dest[i * 2] = v >>> 8;
    dest[i * unit + unit - 1] = v;
  };
  let pos = 0;
  for (const pass of passes) {
    const { x, y, dx, dy, w, h, row, size } = pass;
    if (!size) continue;
    const block = raw.subarray(pos, pos + size);
    pos += size;
    for (let j = 0; j < h; j++) check(block[j * (row + 1)]! <= 4, "PNG の行フィルタが不正です。", "image");
    const data = unpredict(block, { predictor: 15, colors: channels, bitsPerComponent: depth, columns: w });
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const pixel = (y + j * dy) * width + x + i * dx;
        const start = j * row + Math.floor(i * channels * depth / 8);
        let opacity = full;
        if (depth < 8 || indexed) {
          const value = (data[start]! >>> (8 - depth - i * depth % 8)) & max;
          if (indexed) {
            check(value * 3 < palette!.length, "色表にない画素です。", "image");
            for (let c = 0; c < 3; c++) samples[pixel * 3 + c] = palette![value * 3 + c]!;
            opacity = key?.[value] ?? full;
          } else {
            samples[pixel] = value * 255 / max;
            if (transparent?.[0] === value) opacity = 0;
          }
        } else {
          let matches = !!transparent;
          for (let c = 0; c < channels; c++) {
            const k = start + c * unit;
            const value = unit === 2 ? data[k]! * 256 + data[k + 1]! : data[k]!;
            if (c === colors) opacity = value;
            else {
              write(samples, pixel * colors + c, value);
              if (matches && value !== transparent![c]) matches = false;
            }
          }
          if (matches) opacity = 0;
        }
        if (alpha) write(alpha, pixel, opacity);
      }
    }
  }
  check(!alpha || alpha.some(x => x !== 0), "すべての画素が透明です。", "image");
  return { width, height, samples, bits: unit * 8, color: gray ? "DeviceGray" : "DeviceRGB",
    alpha: alpha?.every(x => x === 255) ? undefined : alpha };
}
