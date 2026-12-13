// ISO 10918-1、PDF §7.4.8。DCT の係数には手を加えず、写真の向きだけを座標変換に移す。
import { check } from "./primitives";
import type { Raster } from "./image";

function orientation(bytes: Uint8Array): number {
  if (bytes.length < 14 || String.fromCharCode(...bytes.subarray(0, 6)) !== "Exif\0\0") return 1;
  const tiff = new DataView(bytes.buffer, bytes.byteOffset + 6, bytes.byteLength - 6);
  const le = tiff.getUint16(0) === 0x4949;
  if ((!le && tiff.getUint16(0) !== 0x4d4d) || tiff.getUint16(2, le) !== 42) return 1;
  const start = tiff.getUint32(4, le);
  if (start + 2 > tiff.byteLength) return 1;
  const count = tiff.getUint16(start, le);
  for (let i = 0; i < count; i++) {
    const at = start + 2 + i * 12;
    if (at + 12 > tiff.byteLength) break;
    if (tiff.getUint16(at, le) !== 274 || tiff.getUint16(at + 2, le) !== 3 || tiff.getUint32(at + 4, le) !== 1) continue;
    const value = tiff.getUint16(at + 8, le);
    if (value >= 1 && value <= 8) return value;
  }
  return 1;
}

export function jpeg(bytes: Uint8Array): Raster {
  const file = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2, width = 0, height = 0, n = 0, orient = 1;
  let scanned = false, adobe = false, tables = false, end = false;
  // APP1 等に位置情報や別画像が入る。符号化に要る印だけを残す。
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes.subarray(0, 2));
  let used = 2;
  while (at < bytes.length) {
    const start = at;
    check(bytes[at] === 255, "JPEG のマーカーが不正です。", "image");
    while (bytes[at] === 255) at++;
    const marker = bytes[at++]!;
    if (marker === 0xd9) {
      copy.set([255, marker], used);
      used += 2;
      end = true;
      break;
    }
    check(at + 2 <= bytes.length && marker >= 0xc0 && (marker < 0xd0 || marker > 0xd8),
      "JPEG の区間が不正です。", "image");
    const len = file.getUint16(at);
    check(len >= 2 && at + len <= bytes.length, "JPEG の区間が欠けています。", "image");
    const body = bytes.subarray(at + 2, at + len);
    let keep = true;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      check(!n && marker <= 0xc2 && len >= 11 && body[0] === 8, "JPEG は 8 ビットの DCT 形式が必要です。", "image");
      height = file.getUint16(at + 3);
      width = file.getUint16(at + 5);
      n = body[5]!;
      check(width && height && width * height <= 64_000_000 && [1, 3, 4].includes(n) && len === 8 + 3 * n,
        "JPEG の色・寸法が不正か、6,400 万画素を超えています。", "image");
    } else if (marker === 0xe1) {
      if (orient === 1) orient = orientation(body);
      keep = false;
    } else if (marker === 0xee && String.fromCharCode(...body.subarray(0, 5)) === "Adobe") {
      adobe = true;
    } else if (marker === 0xfe || (marker >= 0xe0 && marker <= 0xef)) {
      // JFIF は色の判定に必要な先頭だけ残し、サムネイルは捨てる。
      if (marker === 0xe0 && body.length >= 14 && String.fromCharCode(...body.subarray(0, 5)) === "JFIF\0") {
        copy.set([255, marker, 0, 16], used);
        copy.set(body.subarray(0, 12), used + 4);
        used += 18;
      }
      keep = false;
    } else if (marker === 0xdb) tables = true;
    at += len;
    if (marker === 0xda) {
      check(n && tables && body[0] && body[0] <= n && len === 6 + 2 * body[0], "JPEG の走査が不正です。", "image");
      const scan = at;
      while (at + 1 < bytes.length) {
        if (bytes[at] !== 255) { at++; continue; }
        const next = bytes[at + 1]!;
        if (next === 255) { at++; continue; }
        if (next === 0 || (next >= 0xd0 && next <= 0xd7)) { at += 2; continue; }
        break;
      }
      check(at > scan, "JPEG の画素がありません。", "image");
      scanned = true;
    }
    if (keep) {
      copy.set(bytes.subarray(start, at), used);
      used += at - start;
    }
  }
  check(end && scanned, "JPEG が途中で切れています。", "image");
  return {
    width, height, bits: 8, color: n === 1 ? "DeviceGray" : n === 3 ? "DeviceRGB" : "DeviceCMYK",
    invert: n === 4 && adobe, samples: copy.slice(0, used), dct: true, orientation: orient,
  };
}
