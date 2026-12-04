// 予測子（Predictor）の逆変換（ISO 32000-2 §7.4.4.4）。

import { PdfFilterError } from "../errors";

export interface PredictorParams {
  predictor: number;
  colors: number;
  bitsPerComponent: number;
  columns: number;
}

export function unpredict(data: Uint8Array, p: PredictorParams): Uint8Array {
  if (p.predictor <= 1) return data;
  const bitsPerPixel = p.colors * p.bitsPerComponent;
  const rowLen = Math.ceil((bitsPerPixel * p.columns) / 8);
  if (rowLen <= 0) throw new PdfFilterError("invalid predictor parameters");
  if (p.predictor === 2) return tiff(data, p, rowLen);
  if (p.predictor >= 10) return png(data, Math.max(1, Math.ceil(bitsPerPixel / 8)), rowLen);
  throw new PdfFilterError(`unsupported predictor ${p.predictor}`);
}

function png(data: Uint8Array, bpp: number, rowLen: number): Uint8Array {
  const rows = Math.floor((data.length + rowLen) / (rowLen + 1)); // 最後の欠けた行も含める
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  let outLen = 0;
  for (let src = 0; src < data.length; src += rowLen + 1) {
    const filter = data[src]!;
    const raw = data.subarray(src + 1, Math.min(src + 1 + rowLen, data.length));
    const cur = out.subarray(outLen, outLen + rowLen);
    for (let i = 0; i < raw.length; i++) {
      const a = i >= bpp ? cur[i - bpp]! : 0;
      const b = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      let x = raw[i]!;
      switch (filter) {
        case 1: x += a; break;
        case 2: x += b; break;
        case 3: x += (a + b) >> 1; break;
        case 4: {
          const pa = Math.abs(b - c);
          const pb = Math.abs(a - c);
          const pc = Math.abs(a + b - 2 * c);
          x += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        // 0 と未知の種類はそのまま
      }
      cur[i] = x;
    }
    outLen += raw.length;
    prev = cur;
  }
  return out.subarray(0, outLen);
}

function tiff(data: Uint8Array, p: PredictorParams, rowLen: number): Uint8Array {
  if (p.bitsPerComponent !== 8) throw new PdfFilterError(`unsupported TIFF predictor with ${p.bitsPerComponent} bits per component`);
  const out = new Uint8Array(data); // 複製（Buffer の slice() は複製しないため使わない）
  for (let row = 0; row < out.length; row += rowLen) {
    const end = Math.min(row + rowLen, out.length);
    for (let i = row + p.colors; i < end; i++) out[i] = out[i]! + out[i - p.colors]!;
  }
  return out;
}
