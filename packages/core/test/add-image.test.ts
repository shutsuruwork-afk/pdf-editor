import { deflateSync, crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  addToPage, PdfDict, PdfDocument, PdfName, PdfStream, rewriteWithAdditions, type AddedImage,
} from "../src";
import { basicObjects, PdfBuilder } from "./helpers/build";

function sample() {
  const b = basicObjects(new PdfBuilder());
  b.xrefTable("<< /Root 1 0 R /Size 5 >>");
  return PdfDocument.load(b.bytes());
}

function int(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value);
  return b;
}

function chunk(id: string, bytes: Uint8Array): Buffer {
  const data = Buffer.concat([Buffer.from(id), bytes]);
  return Buffer.concat([int(bytes.length), data, int(crc32(data))]);
}

function png(type: number, depth: number, data: number[], opts: {
  width?: number; height?: number; palette?: number[]; key?: number[]; interlace?: boolean;
} = {}): Uint8Array {
  const ihdr = Buffer.concat([int(opts.width ?? 2), int(opts.height ?? 1), Buffer.from([depth, type, 0, 0, opts.interlace ? 1 : 0])]);
  const parts = [Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr)];
  if (opts.palette) parts.push(chunk("PLTE", Buffer.from(opts.palette)));
  if (opts.key) parts.push(chunk("tRNS", Buffer.from(opts.key)));
  const packed = deflateSync(Buffer.from(data));
  return Buffer.concat([...parts, chunk("IDAT", packed.subarray(0, 4)), chunk("IDAT", packed.subarray(4)), chunk("IEND", Buffer.alloc(0))]);
}

// 2×1 の赤と緑を JPEG にしたもの（4:4:4）。
const jpg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAABAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAABP/EABsQAAAHAQAAAAAAAAAAAAAAAAACBAUGNnWz/8QAFAEBAAAAAAAAAAAAAAAAAAAACP/EAB8RAAAEBwEAAAAAAAAAAAAAAAADBnQCBAUHNjeztP/aAAwDAQACEQMRAD8AfA6OzZKfkUBBaZjUnB3SIGu8m3lE+m/QYP/Z", "base64");
const image = (bytes: Uint8Array): AddedImage => ({ kind: "image", bytes, x: 30, y: 80, width: 50, height: 20 });

function render(bytes: Uint8Array) {
  const r = rewriteWithAdditions(sample(), [{ page: 0, items: [image(bytes), image(bytes)] }]);
  if (!r.ok) throw Error(r.message);
  const doc = PdfDocument.load(r.bytes);
  const streams = [...doc.reachableObjects()].map(([n, g]) => doc.getObject(n, g)).filter((x): x is PdfStream => x instanceof PdfStream);
  const images = streams.filter(s => (s.dict.get("Subtype") as PdfName)?.name === "Image" && !streams.some(x => doc.resolve(x.dict.get("SMask")) === s));
  expect(images).toHaveLength(1);
  const im = images[0]!;
  const forms = streams.filter(s => s.dict.get("Resources") instanceof PdfDict);
  expect(forms).toHaveLength(2);
  const mask = doc.resolve(im.dict.get("SMask")) as PdfStream | null;
  return { doc, im, mask, commands: new TextDecoder().decode(doc.decodeStream(forms[0]!)) };
}

describe("added pictures", () => {
  it("separates PNG alpha before painting, without changing color samples", () => {
    const { doc, im, mask } = render(png(6, 8, [1, 240, 20, 5, 0, 1, 2, 3, 128]));
    expect(im.dict.get("ColorSpace")).toEqual(new PdfName("DeviceRGB"));
    expect(doc.decodeStream(im)).toEqual(Uint8Array.of(240, 20, 5, 241, 22, 8));
    expect(mask!.dict.get("ColorSpace")).toEqual(new PdfName("DeviceGray"));
    expect(doc.decodeStream(mask!)).toEqual(Uint8Array.of(0, 128));
  });
  it("handles packed palette indexes and partial tRNS", () => {
    const { doc, im, mask } = render(png(3, 1, [0, 0x80], { palette: [31, 10, 42, 0, 77, 9], key: [80] }));
    expect(doc.decodeStream(im)).toEqual(Uint8Array.of(0, 77, 9, 31, 10, 42));
    expect(doc.decodeStream(mask!)).toEqual(Uint8Array.of(255, 80));
  });
  it("resets row filters on each nonempty Adam7 pass and retains 16-bit samples", () => {
    const { doc, im, mask } = render(png(0, 16, [2, 0, 21, 2, 1, 21, 2, 1, 5, 0, 12],
      { height: 2, interlace: true, key: [1, 21] }));
    expect(im.dict.get("BitsPerComponent")).toBe(16);
    expect(doc.decodeStream(im)).toEqual(Uint8Array.of(0, 21, 1, 21, 1, 5, 0, 12));
    expect(doc.decodeStream(mask!)).toEqual(Uint8Array.of(255, 255, 0, 0, 255, 255, 255, 255));
  });
  it("reuses JPEG scan data and applies Exif rotation without leaking the Exif header", () => {
    const exif = Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex");
    const { im, commands } = render(Buffer.concat([jpg.subarray(0, 2), exif, Buffer.from("ffe10005584d50", "hex"), jpg.subarray(2)]));
    expect(im.dict.get("Filter")).toEqual(new PdfName("DCTDecode"));
    expect(im.dict.get("Width")).toBe(2);
    expect(im.dict.get("Height")).toBe(1);
    expect(Buffer.from(im.raw).equals(jpg)).toBe(true);
    expect(commands).toContain("0 -20 50 0 30 100 cm");
  });
  it("rejects unsupported, invisible, truncated, oversized, or malformed data atomically", () => {
    const broken = png(0, 8, [0, 2, 3]);
    broken[broken.length - 1]! ^= 1;
    for (const data of [
      Buffer.from("not an image"), jpg.subarray(0, -2), Buffer.from("ffd8ffd9", "hex"), broken,
      png(4, 8, [0, 2, 0, 0, 0]), png(0, 8, [7, 2, 3]), png(2, 8, [0, 90, 90]),
      png(3, 8, [0, 0, 1], { palette: [0, 32, 50] }), png(0, 8, [0, 2, 3], { width: 99999999 }),
    ]) {
      const doc = sample();
      expect(addToPage(doc, 0, [image(jpg), image(data)])).toMatchObject({ ok: false, reason: "image" });
      expect(doc.hasChanges).toBe(false);
    }
  });
});
