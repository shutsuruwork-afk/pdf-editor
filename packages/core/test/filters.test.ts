import { deflateRawSync, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  PdfDict, PdfFilterError, PdfName,
  ascii85Decode, asciiHexDecode, decodeStreamData, inflate, lzwDecode, runLengthDecode, unpredict,
} from "../src";
import { enc } from "./helpers/build";

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 圧縮が効く程度に偏ったデータ */
function sample(n: number, seed: number): Uint8Array {
  const r = rng(seed);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = r() < 0.5 && i > 8 ? out[i - 1 - Math.floor(r() * 8)]! : Math.floor(r() * 16) + 0x41;
  return out;
}

describe("inflate", () => {
  it("matches zlib for stored, fixed and dynamic blocks at every level", () => {
    for (const n of [0, 1, 100, 5000, 70000]) {
      const data = sample(n, n + 1);
      for (const level of [0, 1, 6, 9]) {
        expect(inflate(deflateSync(data, { level }))).toEqual(data);
        expect(inflate(deflateRawSync(data, { level }))).toEqual(data);
      }
    }
  });

  it("returns what it could decode from truncated data", () => {
    const data = sample(20000, 7);
    const z = deflateSync(data);
    const partial = inflate(z.subarray(0, Math.floor(z.length / 2)));
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(data.length);
    expect(partial).toEqual(data.subarray(0, partial.length));
  });

  it("refuses to inflate beyond the output limit", () => {
    const bomb = deflateSync(new Uint8Array(10_000_000));
    expect(() => inflate(bomb, 1_000_000)).toThrow(PdfFilterError);
  });
});

describe("predictors", () => {
  // 各 PNG フィルタで符号化する参照実装
  function pngEncode(data: Uint8Array, columns: number, bpp: number, filter: number): Uint8Array {
    const rows = data.length / columns;
    const out = new Uint8Array(rows * (columns + 1));
    for (let r = 0; r < rows; r++) {
      out[r * (columns + 1)] = filter;
      for (let i = 0; i < columns; i++) {
        const x = data[r * columns + i]!;
        const a = i >= bpp ? data[r * columns + i - bpp]! : 0;
        const b = r > 0 ? data[(r - 1) * columns + i]! : 0;
        const c = r > 0 && i >= bpp ? data[(r - 1) * columns + i - bpp]! : 0;
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]!;
        out[r * (columns + 1) + 1 + i] = (x - pred) & 0xff;
      }
    }
    return out;
  }

  it("undoes every PNG filter type", () => {
    const data = sample(12 * 10, 3); // 3色 × 4列 × 10行
    for (const filter of [0, 1, 2, 3, 4]) {
      const encoded = pngEncode(data, 12, 3, filter);
      expect(unpredict(encoded, { predictor: 15, colors: 3, bitsPerComponent: 8, columns: 4 })).toEqual(data);
    }
  });

  it("undoes the TIFF predictor", () => {
    const data = Uint8Array.of(10, 20, 30, 40, 50, 60);
    const encoded = Uint8Array.of(10, 10, 10, 40, 10, 10);
    expect(unpredict(encoded, { predictor: 2, colors: 1, bitsPerComponent: 8, columns: 3 })).toEqual(data);
  });
});

describe("simple filters", () => {
  it("ASCIIHexDecode ignores whitespace and pads an odd final digit", () => {
    expect(asciiHexDecode(enc("48 65\n6c6C 6f7>ignored"), 1 << 20)).toEqual(enc("Hellop"));
  });

  it("ASCII85Decode handles z and a partial final group", () => {
    // "Man " → 9jqo^、"sure" の一部を含む例と z
    expect(ascii85Decode(enc("9jqo^z~>"), 1 << 20)).toEqual(Uint8Array.of(77, 97, 110, 32, 0, 0, 0, 0));
    expect(ascii85Decode(enc("9jqo^F*2M7~>"), 1 << 20)).toEqual(enc("Man sure"));
    expect(ascii85Decode(enc("9jqo^F*.~>"), 1 << 20)).toEqual(enc("Man su"));
  });

  it("RunLengthDecode copies literal and repeated runs", () => {
    expect(runLengthDecode(Uint8Array.of(2, 1, 2, 3, 254, 9, 128, 7), 1 << 20)).toEqual(Uint8Array.of(1, 2, 3, 9, 9, 9));
  });

  it("LZWDecode decodes the example from ISO 32000-2 §7.4.4.2", () => {
    const encoded = Uint8Array.of(0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01);
    expect(lzwDecode(encoded, 1, 1 << 20)).toEqual(Uint8Array.of(45, 45, 45, 45, 45, 65, 45, 45, 45, 66));
  });

  it("applies a filter chain with decode parameters", () => {
    const data = enc("hello hello hello");
    const hex = enc(Buffer.from(deflateSync(data)).toString("hex") + ">");
    const dict = new PdfDict(new Map<string, PdfName | PdfName[]>([["Filter", [new PdfName("AHx"), new PdfName("FlateDecode")]]]));
    expect(decodeStreamData(dict, hex)).toEqual(data);
  });

  it("rejects unsupported filters", () => {
    const dict = new PdfDict(new Map([["Filter", new PdfName("JBIG2Decode")]]));
    expect(() => decodeStreamData(dict, new Uint8Array(4))).toThrow(PdfFilterError);
  });
});

// 形式に合わないデータは寛容に読むが、読み方は実装ごとに違う：推測で読んだことを notes に残す（編集はそれを書き直さない）。
describe("data that does not follow its format", () => {
  const notesOf = (decode: (notes: string[]) => unknown): string[] => {
    const notes: string[] = [];
    decode(notes);
    return notes;
  };
  const max = 1 << 20;

  it("says nothing about well-formed data, or data that merely ends early", () => {
    const z = deflateSync(sample(20000, 7));
    expect(notesOf((n) => inflate(z, max, n))).toEqual([]);
    expect(notesOf((n) => inflate(z.subarray(0, z.length >> 1), max, n))).toEqual([]);
    expect(notesOf((n) => inflate(z.subarray(0, z.length - 4), max, n))).toEqual([]); // チェックサムがない
    expect(notesOf((n) => asciiHexDecode(enc("48 65\n6c6C 6f7"), max, n))).toEqual([]);
    expect(notesOf((n) => ascii85Decode(enc("9jqo^ F*2M7"), max, n))).toEqual([]);
    expect(notesOf((n) => lzwDecode(Uint8Array.of(0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c), 1, max, n))).toEqual([]);
  });

  it("notes Flate data with an impossible code, and data without a zlib header", () => {
    // 固定ハフマンのブロックで、まだ何も出力していないのに「1つ前から3バイト写す」
    expect(notesOf((n) => expect(inflate(Uint8Array.of(0x78, 0x9c, 0x03, 0x02, 0x00, 0x00), max, n)).toEqual(new Uint8Array(0)))).toEqual(["FlateDecode: invalid data"]);
    const data = sample(500, 3);
    expect(notesOf((n) => expect(inflate(deflateRawSync(data), max, n)).toEqual(data))).toEqual(["FlateDecode: no zlib header"]);
  });

  it("notes characters that ASCIIHexDecode and ASCII85Decode do not allow", () => {
    expect(notesOf((n) => expect(asciiHexDecode(enc("48!65>"), max, n)).toEqual(enc("He")))).toEqual(["ASCIIHexDecode: invalid character"]);
    expect(notesOf((n) => ascii85Decode(enc("9jq\x7fo^~>"), max, n))).toEqual(["ASCII85Decode: invalid data"]);
    expect(notesOf((n) => ascii85Decode(enc("9jzqo^~>"), max, n))).toEqual(["ASCII85Decode: invalid data"]); // グループの途中の z
    expect(notesOf((n) => ascii85Decode(enc("9jqo^F~>"), max, n))).toEqual(["ASCII85Decode: invalid data"]); // 1字だけのグループ
    expect(notesOf((n) => ascii85Decode(enc("uuuuu~>"), max, n))).toEqual(["ASCII85Decode: invalid data"]); // 2^32 を超える
  });

  it("notes an LZW code that is not in the table yet", () => {
    // 9ビットの符号：256（クリア）、300（まだない）
    expect(notesOf((n) => lzwDecode(Uint8Array.of(0x80, 0x4b, 0x00), 1, max, n))).toEqual(["LZWDecode: invalid code"]);
  });

  it("passes the notes of every filter of a chain", () => {
    const dict = new PdfDict(new Map<string, PdfName[]>([["Filter", [new PdfName("ASCIIHexDecode"), new PdfName("FlateDecode")]]]));
    const hex = Buffer.from(deflateRawSync(enc("hello"))).toString("hex");
    expect(notesOf((n) => expect(decodeStreamData(dict, enc(`${hex.slice(0, 4)}?${hex.slice(4)}>`), undefined, undefined, n)).toEqual(enc("hello")))).toEqual([
      "ASCIIHexDecode: invalid character",
      "FlateDecode: no zlib header",
    ]);
  });
});
