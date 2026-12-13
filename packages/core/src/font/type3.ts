// Type 3（§9.6.4）。辞書の文字コード → /Encoding の名前 → /CharProcs の描画命令。
// 字形を書き足すのに、前からの命令を解釈し直す必要はない。手本に使うときだけ、確かに輪郭として
// 読める字（塗った経路か小さな画像マスク）を読む。別の字や XObject を呼ぶ命令は、たどらない。
import { parseContent, type ContentOp } from "../content/parse";
import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { applyFilter } from "../filters";
import { PdfDict, PdfName, PdfStream } from "../objects";
import { formatNumber } from "../writer";
import { scaleOutline, toCubic, type GlyphOutline, type OutlineSegment } from "./outline";

interface Units {
  /** 字形の単位での 1 em と、上向きの符号 */
  readonly em: number;
  readonly up: number;
}

export interface Type3Program extends Units {
  name(code: number): string;
  /** 手本は画像マスクも使うが、自分で補った字は含めない。組み立てに渡すのは、輪郭として再利用できる字だけ */
  outline(code: number, sample?: boolean): GlyphOutline | null;
  byName(name: string): GlyphOutline | null;
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && Math.abs(x) < 1e8;
const positive = (x: unknown): x is number => finite(x) && x > 0;
const far = (a: number, b: number) => a > 4 * b || a < b / 4;

/** 字幅から決めた 1 em は、その書体に足す字すべてに共通。書いた字幅を平均に
 * 戻して推定し直すと、続けて打つほど大きさがずれる。Unicode の名前の変種（最初の
 * "." より後ろ）に、その輪郭をどの大きさで写したかを添える。例：uni0051.em1800。 */
export function type3GlyphName(text: string, em: number): string {
  const u = text.codePointAt(0)!;
  const name = u <= 0xffff ? "uni" + u.toString(16).toUpperCase().padStart(4, "0") : "u" + u.toString(16).toUpperCase();
  return name + ".em" + formatNumber(em);
}

function writtenUnits(procs: PdfDict, names: readonly string[], widths: readonly number[], estimate: number, design: number) {
  const added = new Set<number>();
  let common: number | null = null;
  for (const [code, name] of names.entries()) {
    if (!name || !name.includes(".em") || !procs.map.has(name) || !positive(widths[code])) continue;
    const m = /^(?:uni[0-9A-F]{4}|u[0-9A-F]{5,6})\.em(\d{1,8}(?:\.\d{1,24})?)(?:\.alt\d+)?$/.exec(name);
    if (!m) continue;
    const em = Number(m[1]);
    // 別の意味で同じ名前が付いていても、字幅とかけ離れた値・矛盾する値は採らない。
    if (!positive(em) || formatNumber(em) !== m[1] || (em !== design && (!far(em, design) || far(em, estimate)))) return null;
    if (common !== null && common !== em) return null;
    common = em;
    added.add(code);
  }
  return common === null ? null : { em: common, added };
}

/** 負の d を持つ下向きのグリフ空間もある。/FontMatrix が単位行列で、字幅が画素数のものは
 * 1 em が 1 ではない。そうしたときは type3Extent と同じく、正の字幅の平均の 2 倍で大きさを合わせる */
export function type3Program(doc: PdfDocument, procs: PdfDict, matrix: readonly number[], widths: readonly number[], names: readonly string[]): Type3Program | null {
  const [a, b, c, d, e, f] = matrix;
  // 平行移動は無視する閲覧ソフトもある。文字の原点がそろい、縦横が直交する場合だけ。
  if (!positive(a) || b !== 0 || c !== 0 || !finite(d) || !d || e !== 0 || f !== 0 || !matrix.every(finite)) return null;
  const advances = widths.filter(positive);
  const estimate = advances.length ? (2 * advances.reduce((s, w) => s + w, 0)) / advances.length : 0;
  const design = 1 / Math.abs(d);
  const implicit = estimate > 0 && far(estimate, design) ? estimate : design;
  const written = writtenUnits(procs, names, widths, estimate, design);
  const em = written?.em ?? implicit;
  if (!positive(em)) return null;
  const up = Math.sign(d);
  const seen = new Map<string, Drawing | null>();
  const read = (name: string, sample: boolean): GlyphOutline | null => {
    if (!name || name === ".notdef") return null;
    let known = seen.get(name);
    if (known === undefined) {
      known = null;
      try {
        const proc = doc.resolve(procs.get(name));
        if (proc instanceof PdfStream) {
          const data = doc.decodeStream(proc);
          if (data.length <= 128 * 1024) known = drawing(parseContent(data), { em, up });
        }
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
      if (seen.size < 256) seen.set(name, known);
    }
    return known && (sample || known.reusable) ? known.glyph : null;
  };
  return {
    em, up, name: (code) => names[code] ?? "",
    byName: (name) => read(name, false),
    outline(code, sample = false) {
      // 似た書体を合わせるときも、足した字を見本に含めると、保存して開くたびに合わせ方が変わる。
      if (sample && written?.added.has(code)) return null;
      const g = read(names[code] ?? "", sample);
      return g && Math.abs(g.advance - widths[code]!) < 0.001 * em ? g : null;
    },
  };
}

interface Drawing {
  glyph: GlyphOutline;
  reusable: boolean;
}

/** 1ビットの画像マスク（§8.9.6.2、§8.9.7）。同じ幅で縦に続く塗りを矩形にまとめる */
function mask(op: ContentOp, rectangle: (x: number, y: number, w: number, h: number) => void): boolean {
  const dict = op.operands[0];
  if (!(dict instanceof PdfDict) || !op.data) return false;
  const value = (key: string, short: string) => dict.get(key) ?? dict.get(short);
  const w = value("Width", "W"), h = value("Height", "H");
  if (value("ImageMask", "IM") !== true || (value("BitsPerComponent", "BPC") ?? 1) !== 1 ||
      !positive(w) || !positive(h) || !Number.isInteger(w) || !Number.isInteger(h) || w > 256 || h > 256) return false;
  const decode = value("Decode", "D") ?? [0, 1];
  if (!Array.isArray(decode) || decode.length !== 2 || !((decode[0] === 0 && decode[1] === 1) || (decode[0] === 1 && decode[1] === 0))) return false;
  const filter = value("Filter", "F");
  const stride = Math.ceil(w / 8);
  let data = op.data;
  if (filter !== undefined) {
    const notes: string[] = [];
    if (!(filter instanceof PdfName) || value("DecodeParms", "DP") != null) return false;
    data = applyFilter(filter.name, data, null, stride * h, notes);
    if (notes.length > 0) return false;
  }
  if (data.length !== stride * h) return false;
  const lines = new Map<number, number>();
  let count = 0;
  for (let y = 0; y <= h; y++) {
    const black = (x: number) => x < w && ((data[y * stride + (x >> 3)]! >> (7 - (x & 7))) & 1) === decode[0];
    const next = new Set<number>();
    if (y < h) for (let x = 0; x < w;) {
      if (!black(x)) { x++; continue; }
      const x0 = x;
      while (black(x)) x++;
      const key = x0 * 257 + x;
      next.add(key);
      if (!lines.has(key)) lines.set(key, y);
    }
    for (const [key, y0] of lines) if (!next.has(key)) {
      if (++count > 100) return false;
      const x0 = Math.floor(key / 257);
      rectangle(x0 / w, 1 - y / h, (key % 257 - x0) / w, (y - y0) / h);
      lines.delete(key);
    }
  }
  return count > 0;
}

/** 組み立てるときの輪郭の向き。最大の輪郭の符号付き面積から求める。
 * 3次は x dy - y dx の積分。全体を 10 倍しておく（制御点どうしの外積の係数は 6,3,1,3,3,6）。 */
function outer(path: readonly OutlineSegment[]): number {
  type Point = { x: number; y: number };
  const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x;
  let start: Point | undefined, p: Point | undefined;
  let largest = 0, area = 0;
  const close = () => {
    if (p && start) area += 10 * cross(p, start);
    if (Math.abs(area) > Math.abs(largest)) largest = area;
    area = 0;
  };
  for (const s of toCubic(path)) {
    if (s.op === "move") {
      close();
      start = s;
    } else if (!p) return 0;
    else if (s.op === "line") area += 10 * cross(p, s);
    else {
      const q = { x: s.x1, y: s.y1 }, r = { x: s.x2, y: s.y2 };
      area += 6 * (cross(p, q) + cross(r, s)) + 3 * (cross(p, r) + cross(q, r) + cross(q, s)) + cross(p, s);
    }
    p = s;
  }
  close();
  return largest;
}

/** 1つの塗り。線だけ・切り抜き・別の命令を呼ぶ字は扱わない */
function drawing(ops: readonly ContentOp[], units: Units): Drawing | null {
  const first = ops[0];
  if (!first || ops.length > 4096 || (first.operator !== "d0" && first.operator !== "d1")) return null;
  const width = first.operands[0];
  if (first.operands.length !== (first.operator === "d0" ? 2 : 6) || !positive(width) || first.operands[1] !== 0) return null;
  let [sx, sy, dx, dy] = [1, units.up, 0, 0] as [number, number, number, number];
  const stack: [number, number, number, number][] = [];
  const path: OutlineSegment[] = [];
  const point = (x: number, y: number) => ({ x: x * sx + dx, y: y * sy + dy });
  const rectangle = (x: number, y: number, w: number, h: number) => {
    path.push({ op: "move", ...point(x, y) }, { op: "line", ...point(x + w, y) }, { op: "line", ...point(x + w, y + h) }, { op: "line", ...point(x, y + h) });
  };
  let filled = false;
  let closed = false;
  let reusable = true;
  for (let i = 1; i < ops.length; i++) {
    const op = ops[i]!, k = op.operator;
    if (k === "q") {
      if (stack.length >= 32) return null;
      stack.push([sx, sy, dx, dy]);
    } else if (k === "Q") {
      if (!stack.length) return null;
      [sx, sy, dx, dy] = stack.pop()!;
    } else if (k === "BI") {
      if (filled || path.length || !mask(op, rectangle)) return null;
      filled = true;
      reusable = false;
    } else if (k === "w" || k === "d" || k === "J" || k === "j" || k === "M" ||
               (first.operator === "d1" && ["rg", "RG", "g", "G", "k", "K"].includes(k))) {
      // 線は描かない。d1 では色は字に従う
    } else {
      if (filled || !op.operands.every(finite)) return null;
      if ((k === "c" || k === "l") && closed) return null;
      if (k === "h" || k === "re") closed = true;
      if (k === "m") closed = false;
      const args = op.operands as number[];
      const [x, y, a, b, e, f] = args as [number, number, number, number, number, number];
      if (k === "cm" && args.length === 6 && y === 0 && a === 0) {
        dx += e * sx; dy += f * sy; sx *= x; sy *= b;
      } else if (k === "re" && args.length === 4) rectangle(x, y, a, b);
      else if (k === "m" && args.length === 2) path.push({ op: "move", ...point(x, y) });
      else if (k === "l" && path.length && args.length === 2) path.push({ op: "line", ...point(x, y) });
      else if (k === "c" && path.length && args.length === 6) {
        const p = point(x, y), q = point(a, b);
        path.push({ op: "curve", x1: p.x, y1: p.y, x2: q.x, y2: q.y, ...point(e, f) });
      } else if (k === "h" && path.length) continue;
      else if (k === "f" || k === "F" || k === "f*") {
        filled = true;
        reusable = k !== "f*"; // 偶奇で塗る字は、輪郭の向きで塗る部品には使わない
      } else return null;
    }
  }
  if (!filled || stack.length || path.length < 2 || path.some((s) => !finite(s.x) || !finite(s.y) ||
      (s.op === "curve" && ![s.x1, s.y1, s.x2, s.y2].every(finite)))) return null;
  const area = outer(path);
  return area ? { glyph: { path, em: units.em, advance: width, clockwise: area < 0 }, reusable } : null;
}

type Box = [number, number, number, number];

/** 書き足す字は、資源を参照しない、色を持たない字（§9.6.4.3）。辞書の幅と d1 の幅には同じ数を書く */
export function writeType3Glyph(glyph: GlyphOutline, units: Units): { width: number; box: Box; data: Uint8Array } {
  const scaled = scaleOutline(glyph, units.em);
  const width = round(scaled.advance);
  if (!positive(width) || !scaled.path.length || scaled.path[0]?.op !== "move") throw new PdfError("Type 3: unusable glyph");
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  function round(n: number) {
    if (!finite(n)) throw new PdfError("Type 3: invalid glyph dimensions");
    return Math.round(n * 1e6) / 1e6;
  }
  const point = (x: number, y: number) => {
    const px = round(x), py = round(units.up * y);
    x0 = Math.min(x0, px); y0 = Math.min(y0, py); x1 = Math.max(x1, px); y1 = Math.max(y1, py);
    return `${formatNumber(px)} ${formatNumber(py)}`;
  };
  const ops = toCubic(scaled.path).map((s) => s.op === "curve"
    ? `${point(s.x1, s.y1)} ${point(s.x2, s.y2)} ${point(s.x, s.y)} c`
    : `${point(s.x, s.y)} ${s.op === "move" ? "m" : "l"}`);
  if (!(x0 < x1 && y0 < y1)) throw new PdfError("Type 3: empty glyph");
  const box: Box = [x0, y0, x1, y1];
  const data = new TextEncoder().encode(`${[width, 0, ...box].map(formatNumber).join(" ")} d1\n${ops.join("\n")}\nf\n`);
  return { width, box, data };
}
