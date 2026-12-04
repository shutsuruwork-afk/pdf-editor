// テスト用の PDF を組み立てる。位置（オフセット）は書いたバイト数から正確に求める。
import { deflateSync } from "node:zlib";

export const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

export function concat(parts: (string | Uint8Array)[]): Uint8Array {
  const bufs = parts.map((p) => (typeof p === "string" ? enc(p) : p));
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of bufs) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}

/** PNG 予測子（Up）で行ごとに符号化する。 */
export function pngUp(data: Uint8Array, columns: number): Uint8Array {
  const rows = data.length / columns;
  const out = new Uint8Array(rows * (columns + 1));
  for (let r = 0; r < rows; r++) {
    out[r * (columns + 1)] = 2;
    for (let i = 0; i < columns; i++) {
      const cur = data[r * columns + i]!;
      const up = r > 0 ? data[(r - 1) * columns + i]! : 0;
      out[r * (columns + 1) + 1 + i] = (cur - up) & 0xff;
    }
  }
  return out;
}

export type Row = [type: number, f2: number, f3: number];

export class PdfBuilder {
  private parts: Uint8Array[] = [];
  length = 0;
  /** 番号 → 位置（今の版で書いたもの） */
  readonly offsets = new Map<number, number>();

  constructor(header: string | Uint8Array = "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n") {
    this.write(header);
  }

  write(x: string | Uint8Array): this {
    const b = typeof x === "string" ? enc(x) : x;
    this.parts.push(b);
    this.length += b.length;
    return this;
  }

  obj(num: number, body: string, gen = 0): this {
    this.offsets.set(num, this.length);
    return this.write(`${num} ${gen} obj\n${body}\nendobj\n`);
  }

  stream(num: number, dict: string, data: Uint8Array, opts: { length?: string } = {}): this {
    this.offsets.set(num, this.length);
    this.write(`${num} 0 obj\n<< ${dict} /Length ${opts.length ?? data.length} >>\nstream\n`);
    this.write(data);
    return this.write("\nendstream\nendobj\n");
  }

  /** オブジェクトストリーム（Flate）。objs は [番号, 本体] の並び。 */
  objStm(num: number, objs: [number, string][]): this {
    let header = "";
    let body = "";
    for (const [n, b] of objs) {
      header += `${n} ${body.length} `;
      body += `${b}\n`;
    }
    const data = enc(header + body);
    return this.stream(num, `/Type /ObjStm /N ${objs.length} /First ${header.length} /Filter /FlateDecode`, deflateSync(data));
  }

  /** 表形式の xref と trailer を書く。entries を省くと offsets から作る。戻り値は xref の位置。 */
  xrefTable(trailer: string, entries?: Map<number, [offset: number, gen: number, kind: "n" | "f"]>): number {
    const at = this.length;
    const e = entries ?? new Map([...this.offsets].map(([n, o]) => [n, [o, 0, "n"] as [number, number, "n"]]));
    if (!entries) e.set(0, [0, 65535, "f"]);
    const nums = [...e.keys()].sort((a, b) => a - b);
    let s = "xref\n";
    // 連続する番号ごとに小節を作る
    for (let i = 0; i < nums.length; ) {
      let j = i;
      while (j + 1 < nums.length && nums[j + 1] === nums[j]! + 1) j++;
      s += `${nums[i]} ${j - i + 1}\n`;
      for (let k = i; k <= j; k++) {
        const [o, g, kind] = e.get(nums[k]!)!;
        s += `${String(o).padStart(10, "0")} ${String(g).padStart(5, "0")} ${kind}\r\n`;
      }
      i = j + 1;
    }
    this.write(`${s}trailer\n${trailer}\nstartxref\n${at}\n%%EOF\n`);
    return at;
  }

  /** ストリーム形式の xref を書く（Flate + PNG Up 予測子、W [1 4 2]）。戻り値は xref の位置。 */
  xrefStream(num: number, dictExtra: string, rows: Map<number, Row>, opts: { startxref?: boolean } = {}): number {
    const at = this.length;
    rows.set(num, [1, at, 0]);
    const nums = [...rows.keys()].sort((a, b) => a - b);
    const raw = new Uint8Array(nums.length * 7);
    const index: number[] = [];
    nums.forEach((n, i) => {
      if (i === 0 || n !== nums[i - 1]! + 1) index.push(n, 0);
      index[index.length - 1]!++;
      const [t, f2, f3] = rows.get(n)!;
      const p = i * 7;
      raw[p] = t;
      raw[p + 1] = (f2 >>> 24) & 0xff;
      raw[p + 2] = (f2 >>> 16) & 0xff;
      raw[p + 3] = (f2 >>> 8) & 0xff;
      raw[p + 4] = f2 & 0xff;
      raw[p + 5] = (f3 >>> 8) & 0xff;
      raw[p + 6] = f3 & 0xff;
    });
    const size = Math.max(...nums) + 1;
    this.stream(
      num,
      `/Type /XRef /Size ${size} /Index [${index.join(" ")}] /W [1 4 2] /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >> ${dictExtra}`,
      deflateSync(pngUp(raw, 7)),
    );
    if (opts.startxref !== false) this.write(`startxref\n${at}\n%%EOF\n`);
    return at;
  }

  /** 今の offsets から xref ストリームの行を作る。 */
  rows(): Map<number, Row> {
    return new Map([...this.offsets].map(([n, o]) => [n, [1, o, 0] as Row]));
  }

  bytes(): Uint8Array {
    return concat(this.parts);
  }
}

/** カタログ・ページ木・2ページを書く（1〜4番）。 */
export function basicObjects(b: PdfBuilder): PdfBuilder {
  return b
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>");
}
