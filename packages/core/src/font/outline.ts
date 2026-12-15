// 字形の輪郭を、形式（TrueType の2次曲線・CFF の3次曲線）をまたいで写す（Phase 3：別の形式のフォントから字形を取る）。
//
// - 2次 → 3次は同じ曲線を3次で書ける（制御点は 2/3 の位置）。Type 2 の charstring には、座標を整数に丸めて書く
//   （0.5 単位まで。type2Charstring）。
// - 3次 → 2次は近似：3次の曲線を等分し、それぞれを1本の2次で近づける。近似の誤差は式で決まる（cubicToQuads）ので、
//   許容（QUADRATIC_TOLERANCE）以下になる最少の等分にする。TrueType の座標は整数なので、最後に丸める（0.5 単位まで）。

import { FontFormatError } from "./binary";
import type { Cff } from "./cff";
import type { Sfnt } from "./sfnt";
import { trueTypeOutline, type FixedTrueTypeGlyph, type Point } from "./truetype-write";
import { runType2, type PathSegment } from "./type2";
import { advanceDelta, glyphDeltas, normalizeLocation } from "./variation";

/** 輪郭の区切り（絶対座標）。quad は2次、curve は3次 */
export type OutlineSegment =
  | PathSegment
  | { readonly op: "quad"; readonly x1: number; readonly y1: number; readonly x: number; readonly y: number };

type Pt = readonly [number, number];

/**
 * 形式によらない字形：輪郭（絶対座標、グリフの単位）と送り幅。em は、グリフの単位での 1 em の大きさ。clockwise は
 * 外側の輪郭の向き：TrueType は時計回り、CFF（PostScript）は反時計回り。別の形式に書くときは向きを逆にする
 */
export interface GlyphOutline {
  readonly path: readonly OutlineSegment[];
  readonly advance: number;
  readonly em: number;
  readonly clockwise: boolean;
}

/**
 * 3次を2次に近づけるときの許容（1 em あたり）：1/2000 em。12pt の字を 400% で見て 0.03 画素、72pt の見出しを
 * 400% で見ても 0.2 画素。TrueType の座標の丸め（0.5 単位まで）がこれに加わる
 */
export const QUADRATIC_TOLERANCE = 1 / 2000;

/**
 * TrueType のグリフを、形式によらない字形に（描かれる位置：左の余白の分ずらした輪郭）。可変フォントは、軸の位置
 * location（ユーザーの値。書かない軸は既定）の字形と送り幅（位相点のずれ。variation.ts）
 */
export function trueTypeGlyphOutline(sfnt: Sfnt, gid: number, location?: Readonly<Record<string, number>>): GlyphOutline {
  const advance = sfnt.advance(gid);
  if (advance === null) throw new FontFormatError(`TrueType: glyph ${gid} has no advance`);
  const coords = location ? normalizeLocation(sfnt, location) : [];
  if (coords.every((c) => c === 0)) return { path: trueTypePath(sfnt, gid), advance, em: sfnt.unitsPerEm, clockwise: true };
  const { path, phantom } = trueTypeGlyphPoints(sfnt, gid, 0, coords);
  // 原点（位相点 1）と送り幅（位相点 2）のずれ
  const [d1, d2] = phantom ? [phantom[0]![0], phantom[1]![0]] : [0, 0];
  // 送り幅のずれは、HVAR があればそれ（OpenType・FreeType と同じ）、なければ位相点から
  const hvar = advanceDelta(sfnt, gid, coords);
  return { path: shiftPath(path, drawShift(sfnt, gid) - d1), advance: advance + (hvar ?? d2 - d1), em: sfnt.unitsPerEm, clockwise: true };
}

/** CFF のグリフを、形式によらない字形に（設計の単位：designEm）。字形を回す単位・ほかの字を重ねる字形（seac）は読まない */
export function cffGlyphOutline(cff: Cff, gid: number): GlyphOutline {
  const em = designEm(cff.fontMatrices[cff.fdOf(gid)] ?? cff.fontMatrix);
  const cs = cff.charStrings[gid];
  if (!cs) throw new FontFormatError(`CFF: no glyph ${gid}`);
  const p = cff.privates[cff.fdOf(gid)] ?? { localSubrs: [], defaultWidthX: 0, nominalWidthX: 0 };
  const run = runType2(cs, { localSubrs: p.localSubrs, globalSubrs: cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX });
  if (run.seac) throw new FontFormatError("CFF: the glyph is made of two other glyphs (seac)");
  return { path: run.path, advance: run.width, em, clockwise: false };
}

/**
 * フォントの単位（FontMatrix）から、字形の設計の単位での 1 em の大きさ（縦の倍率から）。横の倍率・傾き・ずれは、その
 * フォントのどの字形にも同じにかかる（細めた書体・傾けて作った斜体）ので、書き足す字形にも同じにかかるよう、写すときに
 * 戻さない（PDF の字幅は横の倍率で決める）。回すもの・裏返すもの（b ≠ 0、倍率が正でない）は扱わない
 */
export function designEm(matrix: readonly number[]): number {
  const [a, b, , d] = matrix;
  if (!(a! > 0 && d! > 0 && b === 0)) throw new FontFormatError("the font matrix rotates or mirrors the glyphs");
  return 1 / d!;
}

/** 字形を、em を単位 em の大きさに拡大・縮小する（送り幅も） */
export function scaleOutline(g: GlyphOutline, em: number): GlyphOutline {
  const k = em / g.em;
  if (k === 1) return g;
  const path = g.path.map((s): OutlineSegment =>
    s.op === "curve"
      ? { op: "curve", x1: s.x1 * k, y1: s.y1 * k, x2: s.x2 * k, y2: s.y2 * k, x: s.x * k, y: s.y * k }
      : s.op === "quad"
        ? { op: "quad", x1: s.x1 * k, y1: s.y1 * k, x: s.x * k, y: s.y * k }
        : { op: s.op, x: s.x * k, y: s.y * k },
  );
  return { ...g, path, advance: g.advance * k, em };
}

/** 輪郭の向きを逆に（同じ形）。それぞれの輪郭は始まりの点から、閉じる線を先にして逆にたどる */
export function reversePath(path: readonly OutlineSegment[]): OutlineSegment[] {
  const out: OutlineSegment[] = [];
  let contour: OutlineSegment[] = [];
  const flush = () => {
    if (contour.length === 0) return;
    const start = contour[0]!;
    const last = contour[contour.length - 1]!;
    out.push(start);
    if (last.x !== start.x || last.y !== start.y) out.push({ op: "line", x: last.x, y: last.y });
    for (let i = contour.length - 1; i >= 1; i--) {
      const s = contour[i]!;
      const p = contour[i - 1]!;
      if (s.op === "curve") out.push({ op: "curve", x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1, x: p.x, y: p.y });
      else if (s.op === "quad") out.push({ op: "quad", x1: s.x1, y1: s.y1, x: p.x, y: p.y });
      else out.push({ op: "line", x: p.x, y: p.y });
    }
    contour = [];
  };
  for (const s of path) {
    if (s.op === "move") flush();
    else if (contour.length === 0) throw new FontFormatError("outline: a segment before any move");
    contour.push(s);
  }
  flush();
  return out;
}

const F2DOT14 = (v: number) => (v > 0x7fff ? v - 0x10000 : v) / 16384;

/** hmtx の左の余白（グリフの単位）。なければ null */
export function leftSideBearing(sfnt: Sfnt, gid: number): number | null {
  const hmtx = sfnt.table("hmtx");
  const hhea = sfnt.table("hhea");
  if (!hmtx || !hhea || hhea.length < 36) return null;
  const n = (hhea[34]! << 8) | hhea[35]!;
  if (n === 0) return null;
  const at = gid < n ? gid * 4 + 2 : n * 4 + (gid - n) * 2;
  if (at + 2 > hmtx.length) return null;
  const v = (hmtx[at]! << 8) | hmtx[at + 1]!;
  return v > 0x7fff ? v - 0x10000 : v;
}

/**
 * TrueType のグリフの、描かれる輪郭（合成グリフは部品を変換して重ねる）。続く2つの off-curve の点の間には、中点の
 * on-curve の点がある（§ glyf）。描くソフト（FreeType・Acrobat）は、グリフの左端（xMin）が hmtx の左の余白に来るよう
 * 横にずらす（head の flags によらない）ので、その分ずらす（足す先が CFF など、余白を持たない形式のときに要る）。
 */
export function trueTypePath(sfnt: Sfnt, gid: number): OutlineSegment[] {
  return shiftPath(trueTypeGlyphPath(sfnt, gid, 0), drawShift(sfnt, gid));
}

/** 描くときに横にずらす量：左の余白 - 左端。合成グリフに USE_MY_METRICS（0x0200）の部品があれば、寸法はその部品のもの */
function drawShift(sfnt: Sfnt, gid: number): number {
  let o = trueTypeOutline(sfnt, gid);
  let metricsOf = gid;
  for (let depth = 0; o.kind === "composite" && depth < 16; depth++) {
    const own = o.components.find((c) => c.flags & 0x0200);
    if (!own) break;
    metricsOf = own.glyph;
    o = trueTypeOutline(sfnt, own.glyph);
  }
  const lsb = leftSideBearing(sfnt, metricsOf);
  return o.kind !== "empty" && lsb !== null ? lsb - o.bbox[0]! : 0;
}

function shiftPath(path: OutlineSegment[], shift: number): OutlineSegment[] {
  if (shift === 0) return path;
  return path.map((s) => (s.op === "curve" ? { ...s, x1: s.x1 + shift, x2: s.x2 + shift, x: s.x + shift } : s.op === "quad" ? { ...s, x1: s.x1 + shift, x: s.x + shift } : { ...s, x: s.x + shift }));
}

/** TrueType のグリフの輪郭を、glyf の座標のまま（左の余白に合わせてずらさない） */
export function trueTypeRawPath(sfnt: Sfnt, gid: number): OutlineSegment[] {
  return trueTypeGlyphPath(sfnt, gid, 0);
}

function trueTypeGlyphPath(sfnt: Sfnt, gid: number, depth: number): OutlineSegment[] {
  return trueTypeGlyphPoints(sfnt, gid, depth, []).path;
}

/**
 * 字形の輪郭（glyf の座標。合成グリフは部品を変換して重ねる）。coords（正規化した軸の座標）があれば、点と部品のずれに
 * 可変フォントのずれを足す。phantom は、この字形の位相点（4つ）のずれ（なければ null）
 */
function trueTypeGlyphPoints(sfnt: Sfnt, gid: number, depth: number, coords: readonly number[]): { path: OutlineSegment[]; phantom: [number, number][] | null } {
  if (depth > 16) throw new FontFormatError("TrueType: components nested too deeply");
  const o = trueTypeOutline(sfnt, gid);
  const varied = coords.some((c) => c !== 0);
  if (o.kind === "empty") {
    const d = varied ? glyphDeltas(sfnt, gid, coords, 0, null, null) : null;
    return { path: [], phantom: d };
  }
  if (o.kind === "composite") {
    const d = varied ? glyphDeltas(sfnt, gid, coords, o.components.length, null, null) : null;
    const out: OutlineSegment[] = [];
    o.components.forEach((c, k) => {
      if (!(c.flags & 0x0002)) throw new FontFormatError("TrueType: components placed by matching points are not converted");
      const t = c.transform.map(F2DOT14);
      const [a, b, cc, dd] = t.length === 1 ? [t[0]!, 0, 0, t[0]!] : t.length === 2 ? [t[0]!, 0, 0, t[1]!] : t.length === 4 ? (t as [number, number, number, number]) : [1, 0, 0, 1];
      const [arg1, arg2] = d ? [c.arg1 + d[k]![0], c.arg2 + d[k]![1]] : [c.arg1, c.arg2];
      // ずれは変換しない（SCALED_COMPONENT_OFFSET 0x0800 があれば、ずれも変換する）
      const [ox, oy] = c.flags & 0x0800 ? [a * arg1 + cc * arg2, b * arg1 + dd * arg2] : [arg1, arg2];
      const map = (x: number, y: number): Pt => [a * x + cc * y + ox, b * x + dd * y + oy];
      for (const s of trueTypeGlyphPoints(sfnt, c.glyph, depth + 1, coords).path) {
        if (s.op === "curve") {
          const [x1, y1] = map(s.x1, s.y1);
          const [x2, y2] = map(s.x2, s.y2);
          const [x, y] = map(s.x, s.y);
          out.push({ op: "curve", x1, y1, x2, y2, x, y });
        } else if (s.op === "quad") {
          const [x1, y1] = map(s.x1, s.y1);
          const [x, y] = map(s.x, s.y);
          out.push({ op: "quad", x1, y1, x, y });
        } else {
          const [x, y] = map(s.x, s.y);
          out.push({ op: s.op, x, y });
        }
      }
    });
    return { path: out, phantom: d ? d.slice(o.components.length) : null };
  }
  let contours = o.contours;
  let phantom: [number, number][] | null = null;
  if (varied) {
    const points = contours.flat();
    const ends: number[] = [];
    let end = -1;
    for (const c of contours) ends.push((end += c.length));
    const d = glyphDeltas(sfnt, gid, coords, points.length, ends, points.map((p) => [p.x, p.y] as const));
    if (d) {
      let k = 0;
      contours = contours.map((c) => c.map((p) => ({ x: p.x + d[k]![0], y: p.y + d[k++]![1], on: p.on })));
      phantom = d.slice(points.length);
    }
  }
  return { path: pathFromStoredPoints(contours), phantom };
}

/** 固定した TrueType の格納点から、表示に使う中点と左余白を得る。 */
export function fixedTrueTypeOutline(g: FixedTrueTypeGlyph): GlyphOutline {
  return { path: shiftPath(pathFromStoredPoints(g.outline.contours), g.lsb - g.outline.bbox[0]!),
    advance: g.advance, em: g.unitsPerEm, clockwise: true };
}

function pathFromStoredPoints(contours: readonly (readonly Point[])[]): OutlineSegment[] {
  const out: OutlineSegment[] = [];
  for (const contour of contours) {
    const n = contour.length;
    if (n === 0) continue;
    // 始まり：最初の on-curve の点。すべて off-curve なら、最後と最初の点の中点
    const s = contour.findIndex((p) => p.on);
    const first: Pt = s >= 0 ? [contour[s]!.x, contour[s]!.y] : [(contour[n - 1]!.x + contour[0]!.x) / 2, (contour[n - 1]!.y + contour[0]!.y) / 2];
    const order = s >= 0 ? [...contour.slice(s + 1), ...contour.slice(0, s)] : contour;
    out.push({ op: "move", x: first[0], y: first[1] });
    let control: Pt | null = null;
    for (const p of order) {
      if (p.on) {
        if (control) out.push({ op: "quad", x1: control[0], y1: control[1], x: p.x, y: p.y });
        else out.push({ op: "line", x: p.x, y: p.y });
        control = null;
      } else {
        if (control) out.push({ op: "quad", x1: control[0], y1: control[1], x: (control[0] + p.x) / 2, y: (control[1] + p.y) / 2 });
        control = [p.x, p.y];
      }
    }
    // 始まりに戻る曲線（線なら、輪郭は閉じているので書かない）
    if (control) out.push({ op: "quad", x1: control[0], y1: control[1], x: first[0], y: first[1] });
  }
  return out;
}

/** 2次を3次に（同じ曲線） */
export function toCubic(path: readonly OutlineSegment[]): PathSegment[] {
  const out: PathSegment[] = [];
  let [x, y] = [0, 0];
  for (const s of path) {
    if (s.op === "quad") {
      out.push({ op: "curve", x1: x + (2 / 3) * (s.x1 - x), y1: y + (2 / 3) * (s.y1 - y), x2: s.x + (2 / 3) * (s.x1 - s.x), y2: s.y + (2 / 3) * (s.y1 - s.y), x: s.x, y: s.y });
    } else out.push(s);
    [x, y] = [s.x, s.y];
  }
  return out;
}

/**
 * 3次を2次の並びに近づける：3次を等分し、それぞれを1本の2次（制御点は (3(b + c) - (a + d)) / 4）で。そのとき、
 * 3次と2次の同じ割合の点の差は、ちょうど D·t(t - 1/2)(t - 1)（D = d - 3c + 3b - a。等分すると、分ける数の3乗分の1）
 * なので、差の最大は |D|·√3/36。それが tolerance 以下になる、最も少ない等分にする（曲線どうしの距離はそれ以下）。
 * 返すのは2次の [制御点, 終わりの点] の並び
 */
export function cubicToQuads(p0: Pt, p1: Pt, p2: Pt, p3: Pt, tolerance: number): [Pt, Pt][] {
  const D = Math.hypot(p3[0] - 3 * p2[0] + 3 * p1[0] - p0[0], p3[1] - 3 * p2[1] + 3 * p1[1] - p0[1]);
  const error = (D * Math.sqrt(3)) / 36;
  if (!(tolerance > 0) || !Number.isFinite(error)) throw new FontFormatError("outline: a curve cannot be approximated");
  let n = Math.max(1, Math.ceil(Math.cbrt(error / tolerance)));
  while (error / n ** 3 > tolerance) n++;
  if (n > 1024) throw new FontFormatError("outline: a curve cannot be approximated");
  const at = (t: number): Pt => {
    const u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    return [a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]];
  };
  /** 微分の 1/3 */
  const slope = (t: number): Pt => {
    const u = 1 - t;
    return [u * u * (p1[0] - p0[0]) + 2 * u * t * (p2[0] - p1[0]) + t * t * (p3[0] - p2[0]), u * u * (p1[1] - p0[1]) + 2 * u * t * (p2[1] - p1[1]) + t * t * (p3[1] - p2[1])];
  };
  const quads: [Pt, Pt][] = [];
  for (let i = 0; i < n; i++) {
    const [t0, t1] = [i / n, (i + 1) / n];
    const h = t1 - t0;
    // [t0, t1] の部分の3次の制御点 a b c d
    const a = i === 0 ? p0 : at(t0);
    const d = i === n - 1 ? p3 : at(t1);
    const [s0, s1] = [slope(t0), slope(t1)];
    const b: Pt = [a[0] + s0[0] * h, a[1] + s0[1] * h];
    const c: Pt = [d[0] - s1[0] * h, d[1] - s1[1] * h];
    quads.push([[(3 * (b[0] + c[0]) - (a[0] + d[0])) / 4, (3 * (b[1] + c[1]) - (a[1] + d[1])) / 4], d]);
  }
  return quads;
}

/** 3次の輪郭を2次の輪郭に（tolerance の単位で近づける） */
export function toQuadratic(path: readonly OutlineSegment[], tolerance: number): OutlineSegment[] {
  const out: OutlineSegment[] = [];
  let at: Pt = [0, 0];
  for (const s of path) {
    if (s.op === "curve") {
      for (const [q, e] of cubicToQuads(at, [s.x1, s.y1], [s.x2, s.y2], [s.x, s.y], tolerance)) out.push({ op: "quad", x1: q[0], y1: q[1], x: e[0], y: e[1] });
    } else out.push(s);
    at = [s.x, s.y];
  }
  return out;
}

/** 輪郭を TrueType の点の並びに（2次と線だけ。座標は整数に丸める） */
export function toTrueTypeContours(path: readonly OutlineSegment[], scale = 1): { x: number; y: number; on: boolean }[][] {
  const contours: { x: number; y: number; on: boolean }[][] = [];
  let current: { x: number; y: number; on: boolean }[] | null = null;
  const r = (v: number) => Math.round(v * scale);
  for (const s of path) {
    if (s.op === "move") {
      current = [{ x: r(s.x), y: r(s.y), on: true }];
      contours.push(current);
    } else if (!current) throw new FontFormatError("outline: a segment before any move");
    else if (s.op === "line") current.push({ x: r(s.x), y: r(s.y), on: true });
    else if (s.op === "quad") current.push({ x: r(s.x1), y: r(s.y1), on: false }, { x: r(s.x), y: r(s.y), on: true });
    else throw new FontFormatError("outline: cubic curves must be approximated first");
  }
  // 閉じる点（始まりと同じ on-curve の点）は除く（TrueType の輪郭は閉じている）
  for (const c of contours) {
    const a = c[0]!;
    const b = c[c.length - 1]!;
    if (c.length > 1 && b.on && a.x === b.x && a.y === b.y) c.pop();
  }
  return contours.filter((c) => c.length > 0);
}

/**
 * 3次の輪郭を、Type 2 の charstring に（幅なし、ヒントなし）。座標は scale 倍して整数に丸める（0.5 単位まで）：
 * 16.16 の固定小数も規格どおりだが、FreeType（poppler など）はそれを描くと輪郭がずれていく（コーパスの、小数の座標を
 * 持つ CFF でも同じ。cross-format の gate で 1/1000 em ほど）。相対の数は丸めた位置どうしの差なので、誤差はたまらない
 */
export function type2Charstring(path: readonly PathSegment[], scale = 1): Uint8Array {
  const out: number[] = [];
  const num = (v: number) => {
    if (v >= -107 && v <= 107) out.push(v + 139);
    else if (v >= 108 && v <= 1131) out.push(((v - 108) >> 8) + 247, (v - 108) & 0xff);
    else if (v >= -1131 && v <= -108) out.push(((-v - 108) >> 8) + 251, (-v - 108) & 0xff);
    else if (v >= -32768 && v <= 32767) out.push(28, (v >> 8) & 0xff, v & 0xff);
    else throw new FontFormatError("outline: a coordinate is out of range");
  };
  let [x, y] = [0, 0];
  const rel = (nx: number, ny: number) => {
    const [ax, ay] = [Math.round(nx * scale), Math.round(ny * scale)];
    num(ax - x);
    num(ay - y);
    [x, y] = [ax, ay];
  };
  for (const s of path) {
    if (s.op === "move") {
      rel(s.x, s.y);
      out.push(21);
    } else if (s.op === "line") {
      rel(s.x, s.y);
      out.push(5);
    } else {
      rel(s.x1, s.y1);
      rel(s.x2, s.y2);
      rel(s.x, s.y);
      out.push(8);
    }
  }
  out.push(14);
  return Uint8Array.from(out);
}

/** 輪郭を折れ線に（em を 1 とする座標。曲線は 32 に分ける。輪郭ごと、閉じた点の並び） */
function polylines(g: GlyphOutline): Pt[][] {
  const out: Pt[][] = [];
  let contour: Pt[] = [];
  let [x, y] = [0, 0];
  const k = 1 / g.em;
  for (const s of g.path) {
    if (s.op === "move") {
      if (contour.length > 0) out.push(contour);
      contour = [[s.x * k, s.y * k]];
    } else if (s.op === "line") contour.push([s.x * k, s.y * k]);
    else {
      const [c1x, c1y, c2x, c2y] = s.op === "curve" ? [s.x1, s.y1, s.x2, s.y2] : [x + (2 / 3) * (s.x1 - x), y + (2 / 3) * (s.y1 - y), s.x + (2 / 3) * (s.x1 - s.x), s.y + (2 / 3) * (s.y1 - s.y)];
      for (let i = 1; i <= 32; i++) {
        const t = i / 32;
        const u = 1 - t;
        const [a, b, c, d] = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
        contour.push([(a * x + b * c1x + c * c2x + d * s.x) * k, (a * y + b * c1y + c * c2y + d * s.y) * k]);
      }
    }
    [x, y] = [s.x, s.y];
  }
  if (contour.length > 0) out.push(contour);
  return out.filter((c) => c.length > 1);
}

/**
 * 閉じた折れ線 a の上の点から、閉じた折れ線 b までの距離の最大。limit を超えたら Infinity（b の辺を limit の長さ以下に
 * 分けて limit の大きさの升目に振り分け、点のまわりの升目の辺だけを見る。辺の上の最も近い点は、まわりの升目のどれかにある）
 */
function directedDistance(a: Pt[][], b: Pt[][], limit: number): number {
  const cell = limit;
  const grid = new Map<string, [Pt, Pt][]>();
  const put = (p: Pt, q: Pt) => {
    for (const x of new Set([Math.floor(p[0] / cell), Math.floor(q[0] / cell)])) {
      for (const y of new Set([Math.floor(p[1] / cell), Math.floor(q[1] / cell)])) (grid.get(`${x},${y}`) ?? grid.set(`${x},${y}`, []).get(`${x},${y}`)!).push([p, q]);
    }
  };
  for (const contour of b) {
    for (let i = 0; i < contour.length; i++) {
      const p = contour[i]!;
      const q = contour[(i + 1) % contour.length]!;
      const pieces = Math.min(100_000, Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / cell)));
      for (let k = 0; k < pieces; k++) {
        const [s, t] = [k / pieces, (k + 1) / pieces];
        put([p[0] + (q[0] - p[0]) * s, p[1] + (q[1] - p[1]) * s], [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    }
  }
  let worst = 0;
  // a の辺の上の点（間は limit/8 以下：辺の途中で離れていても、limit/16 より小さく見誤らない）
  const points = function* (): Generator<Pt> {
    for (const contour of a) {
      for (let i = 0; i < contour.length; i++) {
        const p = contour[i]!;
        const q = contour[(i + 1) % contour.length]!;
        const pieces = Math.min(100_000, Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / (limit / 8))));
        for (let k = 0; k < pieces; k++) yield [p[0] + ((q[0] - p[0]) * k) / pieces, p[1] + ((q[1] - p[1]) * k) / pieces];
      }
    }
  };
  for (const [px, py] of points()) {
    let best = Infinity;
    const [cx, cy] = [Math.floor(px / cell), Math.floor(py / cell)];
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) {
        for (const [[ax, ay], [bx, by]] of grid.get(`${x},${y}`) ?? []) {
          const dx = bx - ax;
          const dy = by - ay;
          const l = dx * dx + dy * dy;
          const t = l === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l));
          const d = Math.hypot(px - ax - t * dx, py - ay - t * dy);
          if (d < best) best = d;
        }
      }
    }
    // まわりの升目に limit 以内の辺がなければ、limit より遠い
    if (!(best <= limit)) return Infinity;
    if (best > worst) worst = best;
  }
  return worst;
}

/**
 * 2つの字形の形の違い（em を 1 とする長さ）：一方の輪郭の上の点から、もう一方の輪郭までの距離の最大（両方向）。
 * 輪郭の向き・始まりの点・曲線の次数（2次・3次）によらない。送り幅は見ない。limit（em）を超えれば Infinity。
 * どちらも何も描かなければ 0、一方だけなら Infinity
 */
export function outlineDistance(a: GlyphOutline, b: GlyphOutline, limit = 0.01): number {
  const pa = polylines(a);
  const pb = polylines(b);
  if (pa.length === 0 || pb.length === 0) return pa.length === pb.length ? 0 : Infinity;
  return Math.max(directedDistance(pa, pb, limit), directedDistance(pb, pa, limit));
}
