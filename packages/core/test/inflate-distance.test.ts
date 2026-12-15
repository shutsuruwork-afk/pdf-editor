// Flate：距離の符号と追加ビットが合計で 25 ビットを越すとき。圧縮器の符号選択に頼らずに作る。
import { inflateRawSync, inflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { deflate } from "../src/filters/deflate";
import { inflate } from "../src/filters/inflate";

/**
 * 32 KiB を無圧縮で置き、その後ろの動的なブロックで、遠くにある 3 バイトを 1 回だけ複写する。
 * 距離の符号の長さ・追加ビット数・符号の始まる位置を、それぞれ指定できるようにする。
 */
function distant(width: number, symbol: number, prefix: number): Uint8Array {
  const bits: number[] = [];
  const put = (value: number, n: number) => {
    for (let i = 0; i < n; i++) bits.push((value >> i) & 1);
  };
  put(5, 3); // BFINAL = 1、BTYPE = 10
  put(1, 5); // リテラル・長さ 258 個
  put(29, 5); // 距離 30 個
  put(15, 4); // 符号長の符号 19 個。0〜15 だけを等しく 4 ビットの符号にする
  for (let i = 0; i < 19; i++) put(i < 3 ? 0 : 4, 3);
  const code = (length: number) => {
    for (let i = 3; i >= 0; i--) put(length >> i, 1); // ハフマン符号は上位から
  };
  // A = 0、終わり = 10、長さ 3 = 11
  for (let i = 0; i < 258; i++) code(i === 65 ? 1 : i >= 256 ? 2 : 0);
  // 0、10、110、… と伸ばし、対象の記号に 1 だけの最長の符号を与える
  for (let i = 0; i < 30; i++) code(i < width ? i + 1 : i === symbol ? width : 0);
  put(0, prefix);
  put(3, 2);
  put(-1, width);
  put(-1, (symbol >> 1) - 1);
  // 終端用の別の読み方に切り替わる前に、上の組が出るよう、後ろにも字を置く
  for (let i = 0; i < 96; i++) put(0, 1);
  put(1, 2);

  const data = new Uint8Array(5 + 32768 + Math.ceil(bits.length / 8));
  data.set([0, 0, 128, 255, 127]); // BFINAL = 0、BTYPE = 00、LEN = 32768、NLEN = 32767
  for (let i = 0; i < 32768; i++) data[i + 5] = i >> 10;
  bits.forEach((b, i) => (data[5 + 32768 + (i >> 3)]! |= b << (i & 7)));
  return data;
}

it("reads the entire distance even across an extra byte, at every bit alignment", () => {
  for (const width of [13, 14, 15]) {
    for (const symbol of [24, 26, 29]) {
      for (let prefix = 0; prefix < 8; prefix++) {
        const input = distant(width, symbol, prefix);
        const expected = inflateRawSync(input);
        expect(expected.length).toBe(32768 + prefix + 3 + 96);
        expect(Buffer.compare(inflate(input), expected), [width, symbol, prefix].join("/")).toBe(0);
      }
    }
  }
});

it("round-trips clipped page contents with 10,000 rectangles and a changed first line", () => {
  let s = "q 10 0 520 250 re W* n\n";
  for (let i = 0; i < 10000; i++) s += `${20 + (i % 500)} ${10 + 10 * Math.floor(i / 500)} 1 1 re f\n`;
  s += "Q\nBT /F1 14 Tf 50 740 Td (RQQQQQQQQQQQs an ordinary article ) Tj -15 Ts [18283(with )] TJ 0 Ts ET\n";
  s += "BT /F1 14 Tf 50 725 Td [-2056(Row 1 This is an ordinary article with)] TJ ET\n";
  const raw = new TextEncoder().encode(s);
  const packed = deflate(raw, { fast: true });
  expect(Buffer.compare(inflateSync(packed), raw)).toBe(0);
  expect(Buffer.compare(inflate(packed), raw)).toBe(0);
});
