// 似た書体（Phase 3）：元の書体にない字を、同梱の自由な書体から、元の書体の形に合わせて作る。
//
// 元の書体の字（文書の書体のプログラムにある、英字と数字）を手本にして：
// 1. 候補を安く絞る：字ごとの送り幅の比と高さの比が、字によらず一定か（同じ骨組みの書体ほど一定）。書体の
//    ファイルを読まずに絞れるよう、比べる値は小さな目録（SimilarSignature）にしておける（rankSimilar）。
// 2. 絞った候補を合わせる：可変フォントは、幅の軸を送り幅の比が 1 になる位置に、太さの軸をインクの面積が同じになる
//    位置にする。それから縦横の倍率（高さ・送り幅の比の中央値）と、傾き（x' = x + k·y。いくつかの字の形の違いが
//    最も小さい k）。
// 3. 形の違い（outlineDifference：違う画素の面積 / 輪郭の長さ。em あたりの平均のずれ）の平均が最も小さい候補を選ぶ。
// 選んだ書体と合わせ方で、ない字を作る（similarGlyph）。形の違いは、知らせ方を決めるのに使う。
// コーパスで、ある字を隠して作ると（1つ抜き）、本物との違いは中央値 7/1000 em（docs/fonts.md・docs/decisions.md）。

import { FontFormatError } from "./binary";
import { trueTypeGlyphOutline, type GlyphOutline } from "./outline";
import type { Sfnt } from "./sfnt";
import { variationAxes, type VariationAxis } from "./variation";

type Pt = [number, number];

/**
 * 同梱の書体（1つのファイル。可変フォントは軸ごと）。書体を部分に分けて配るときは、まず土台（手本の英字・数字）を
 * 渡し、ほかの字は、その字を含む部分（Unicode の 128 字ごと：similarPart）を足す（addPart）
 */
export class SimilarFont {
  readonly axes: readonly VariationAxis[];
  private readonly parts: { readonly sfnt: Sfnt; readonly cmap: Sfnt["cmaps"][number] | undefined }[] = [];
  private readonly cache = new Map<string, GlyphOutline | null>();
  /** まだ足していない部分の番号（部分に分けていない書体なら空） */
  private readonly missing: Set<number>;

  constructor(
    /** 見分ける名前（目録と同じ。ファイルの名前など） */
    readonly id: string,
    /** 知らせに出す名前（書体のファミリーとスタイル） */
    readonly name: string,
    readonly sfnt: Sfnt,
    /** 部分に分けた書体の、土台のほかの部分の番号（similarPart）。なければ、sfnt が書体の全体 */
    parts: readonly number[] = [],
  ) {
    this.axes = variationAxes(sfnt);
    this.missing = new Set(parts);
    this.addSfnt(sfnt);
  }

  private addSfnt(sfnt: Sfnt): void {
    if (!sfnt.table("glyf")) throw new FontFormatError("similar: only TrueType outlines");
    const cmap = sfnt.cmaps.find((c) => c.platform === 3 && (c.encoding === 1 || c.encoding === 10)) ?? sfnt.cmaps.find((c) => c.platform === 0);
    this.parts.push({ sfnt, cmap });
  }

  /** 部分 part（similarPart の番号）を足す */
  addPart(part: number, sfnt: Sfnt): void {
    if (!this.missing.delete(part)) return;
    this.addSfnt(sfnt);
    this.cache.clear();
  }

  /** 字 ch を引くのに、まだ足していない部分が要るなら、その番号（要らない・書体にその部分がなければ null） */
  wantedPart(ch: string): number | null {
    const part = similarPart(ch.codePointAt(0)!);
    return this.missing.has(part) ? part : null;
  }

  /** 字 ch の字形（軸の位置 location で）。なければ null */
  glyph(ch: string, location?: Readonly<Record<string, number>>): GlyphOutline | null {
    const key = location ? `${ch}|${this.axes.map((a) => location[a.tag] ?? a.default).join(",")}` : ch;
    const known = this.cache.get(key);
    if (known !== undefined) return known;
    let g: GlyphOutline | null = null;
    for (const { sfnt, cmap } of this.parts) {
      const gid = cmap?.glyph(ch.codePointAt(0)!) ?? 0;
      if (gid <= 0 || gid >= sfnt.numGlyphs) continue;
      try {
        g = trueTypeGlyphOutline(sfnt, gid, location);
      } catch (e) {
        if (!(e instanceof FontFormatError)) throw e;
      }
      break;
    }
    if (this.cache.size > 4096) this.cache.clear();
    this.cache.set(key, g);
    return g;
  }
}

/** 同梱の書体を分けて配るときの、字（Unicode の値）の部分の番号：128 字ごと */
export const similarPart = (codepoint: number): number => codepoint >> 7;

/** 分けた書体の土台に入れる字：手本の英字・数字と空白 */
export const SIMILAR_BASE = [..." ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"];

/** 合わせ方：書体・軸の位置・縦横の倍率・傾き。difference は手本の字との形の違いの平均（em） */
export interface SimilarMatch {
  readonly font: SimilarFont;
  readonly location: Readonly<Record<string, number>> | undefined;
  readonly sx: number;
  readonly sy: number;
  readonly shear: number;
  readonly difference: number;
}

/** 手本にする字（英字・数字） */
export const isSampleCharacter = (ch: string) => /^[A-Za-z0-9]$/.test(ch);

const SAMPLE = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"];

/** 候補を安く絞るための目録：字ごとの [送り幅, 高さ]（em。既定の位置） */
export interface SimilarSignature {
  readonly id: string;
  readonly name: string;
  readonly glyphs: Readonly<Record<string, readonly number[]>>;
}

export function similarSignature(font: SimilarFont): SimilarSignature {
  const glyphs: Record<string, readonly [number, number]> = {};
  for (const ch of SAMPLE) {
    const g = font.glyph(ch);
    if (!g) continue;
    const box = bounds(polylines(g, 1, 1, 0));
    glyphs[ch] = [round4(g.advance / g.em), round4(box ? box[3] - box[1] : 0)];
  }
  return { id: font.id, name: font.name, glyphs };
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;

/** 手本の字：送り幅・高さ（em）・輪郭の折れ線と、元の書体の名前（分かれば） */
export interface SimilarSamples {
  readonly chars: readonly string[];
  readonly glyphs: ReadonlyMap<string, SimilarSample>;
  readonly name?: string;
}

const MAX_SEGMENTS = 400;

/**
 * 手本の字（元の書体の字形）をまとめる（英字・数字の 24 字まで、字の並びから等間隔に）。name は元の書体の名前（同じ形の
 * 書体だけを候補にする書体があるので：sameDesignOnly）。4字に満たなければ null
 */
export function similarSamples(glyphs: ReadonlyMap<string, GlyphOutline>, name?: string): SimilarSamples | null {
  // 区切りの極端に多い字形（画像をなぞった字など）は、比べるのに時間がかかるので手本にしない
  const all = [...glyphs.keys()].filter((ch) => isSampleCharacter(ch) && glyphs.get(ch)!.path.length <= MAX_SEGMENTS).sort();
  if (all.length < 4) return null;
  const chars = all.filter((_, i) => i % Math.ceil(all.length / 24) === 0);
  return { chars, glyphs: new Map(chars.map((ch) => [ch, prepare(glyphs.get(ch)!)])), ...(name !== undefined ? { name } : {}) };
}

/**
 * TeX の本文の書体の名前（Computer Modern：CMR10・CMBX12… と、その広げた版 EC・TC・cm-super の SF…、Latin Modern、CMU）。
 * 数式の書体（CMMI・CMSY・CMEX など。数式の斜体は、本文の斜体と字の形が違う）は除く。部分集合の印（ABCDEF+）は除いて見る
 */
export const isTeXFontName = (name: string): boolean => {
  const base = name.replace(/^[A-Z]{6}\+/, "");
  return /^(CM[A-Z]{1,5}\d+|EC[A-Z]{2}\d{3,4}|TC[A-Z]{2}\d{3,4}|SF[A-Z]{2}\d{3,4}|LM(Roman|Sans|Mono|Typewriter)|CMU)/.test(base) && !/^(CM(MI|MIB|SY|BSY|EX)\d|LMMath)/.test(base);
};

/**
 * 同じ形の書体にだけ使う同梱の書体（置き場所が cmu…/ のもの）：CMU（Computer Modern Unicode）は TeX の書体と同じ形。ほかの書体の候補にすると、
 * 合わせた残り（手本の字）では選ばれるのに、隠した字では本物から遠いことが多かった（コーパスで、TeX でない書体の
 * 21 字の選び方が変わり、14 字が悪くなった。docs/decisions.md 2026-12-08）
 */
const sameDesignOnly = (signature: SimilarSignature, samples: SimilarSamples) => !/^cmu[a-z]*\//.test(signature.id) || (samples.name !== undefined && isTeXFontName(samples.name));

/**
 * 目録で絞る候補の数（そのぶんの書体のファイルを読んで合わせる）。安い比べ方は太さを見ないので、少なすぎると、合わせれば
 * 最もよく合う書体を落とす（コーパスで、4 から 8 にすると本物との違いの平均が 11.3 から 11.1/1000 em に）
 */
export const SIMILAR_CANDIDATES = 8;

/** 目録で候補を安く絞る：骨組みの近い順に count 個の id */
export function rankSimilar(samples: SimilarSamples, signatures: readonly SimilarSignature[], count = SIMILAR_CANDIDATES): string[] {
  return signatures
    .filter((s) => sameDesignOnly(s, samples))
    .map((s) => ({ id: s.id, score: proportionScore(samples, s.glyphs) }))
    .filter((r) => Number.isFinite(r.score))
    .sort((a, b) => a.score - b.score)
    .slice(0, count)
    .map((r) => r.id);
}

/** 書体を手本に合わせ、形の違いの平均が最も小さいものを選ぶ。どれも合わせられなければ null */
export function matchSimilar(samples: SimilarSamples, fonts: readonly SimilarFont[]): SimilarMatch | null {
  let best: SimilarMatch | null = null;
  for (const font of fonts) {
    const m = fit(samples.glyphs, font);
    if (m && (!best || m.difference < best.difference)) best = m;
  }
  return best;
}

/** 合わせ方で作った字 ch の字形（書体の単位。送り幅も合わせたもの）。書体にその字がなければ null */
export function similarGlyph(match: SimilarMatch, ch: string): GlyphOutline | null {
  const g = match.font.glyph(ch, match.location);
  if (!g) return null;
  const { sx, sy, shear } = match;
  const map = (x: number, y: number): Pt => [sx * x + shear * sy * y, sy * y];
  const path = g.path.map((s) => {
    if (s.op === "curve") {
      const [x1, y1] = map(s.x1, s.y1);
      const [x2, y2] = map(s.x2, s.y2);
      const [x, y] = map(s.x, s.y);
      return { op: "curve" as const, x1, y1, x2, y2, x, y };
    }
    if (s.op === "quad") {
      const [x1, y1] = map(s.x1, s.y1);
      const [x, y] = map(s.x, s.y);
      return { op: "quad" as const, x1, y1, x, y };
    }
    const [x, y] = map(s.x, s.y);
    return { op: s.op, x, y };
  });
  // 倍率が負になることはない（比の中央値）ので、輪郭の向きは変わらない
  return { path, advance: g.advance * sx, em: g.em, clockwise: g.clockwise };
}

// ---- 形の比べ方 ---------------------------------------------------------------------

/** 手本の字：送り幅・高さ（em）・輪郭の折れ線（em を 1 とする座標） */
export interface SimilarSample {
  readonly advance: number;
  readonly height: number;
  readonly polys: Pt[][];
}

function prepare(g: GlyphOutline): SimilarSample {
  const polys = polylines(g, 1, 1, 0);
  const box = bounds(polys);
  return { advance: g.advance / g.em, height: box ? box[3] - box[1] : 0, polys };
}

/** 安い比べ方：送り幅の比・高さの比の対数のばらつき（小さいほど骨組みが同じ）。共通の字が半分に満たなければ Infinity */
function proportionScore(samples: SimilarSamples, glyphs: Readonly<Record<string, readonly number[]>>): number {
  const adv: number[] = [];
  const hgt: number[] = [];
  for (const [ch, t] of samples.glyphs) {
    const g = glyphs[ch];
    if (!g) continue;
    const [advance = 0, height = 0] = g;
    if (t.advance > 0 && advance > 0) adv.push(Math.log(t.advance / advance));
    if (t.height > 0.05 && height > 0.05) hgt.push(Math.log(t.height / height));
  }
  if (adv.length < samples.glyphs.size / 2) return Infinity;
  return spread(adv) + spread(hgt);
}

/** 候補を手本に合わせる */
function fit(target: ReadonlyMap<string, SimilarSample>, font: SimilarFont): SimilarMatch | null {
  const chars = [...target.keys()].filter((ch) => font.glyph(ch));
  if (chars.length < 4) return null;
  const sample = chars.filter((_, i) => i % Math.ceil(chars.length / 8) === 0);
  const ratios = (location: Record<string, number> | undefined) => {
    const adv: number[] = [];
    const hgt: number[] = [];
    for (const ch of chars) {
      const t = target.get(ch)!;
      const g = font.glyph(ch, location)!;
      if (g.advance > 0 && t.advance > 0) adv.push(t.advance / (g.advance / g.em));
      const box = bounds(polylines(g, 1, 1, 0));
      if (box && t.height > 0.05 && box[3] - box[1] > 0.05) hgt.push(t.height / (box[3] - box[1]));
    }
    return { sx: median(adv) ?? 1, sy: median(hgt) ?? 1 };
  };
  const ink = (polys: Pt[][]) => area(raster(polys, FIT_RESOLUTION));
  const targetInk = sample.reduce((s, ch) => s + ink(target.get(ch)!.polys), 0);
  let location: Record<string, number> | undefined;
  if (font.axes.length > 0) {
    location = Object.fromEntries(font.axes.map((a) => [a.tag, a.default]));
    const solve = (axis: VariationAxis, f: (v: number) => number) => {
      let [lo, hi] = [axis.min, axis.max];
      for (let k = 0; k < 6; k++) {
        const mid = (lo + hi) / 2;
        if (f(mid) > 0) hi = mid;
        else lo = mid;
      }
      return (lo + hi) / 2;
    };
    const wdth = font.axes.find((a) => a.tag === "wdth");
    const wght = font.axes.find((a) => a.tag === "wght");
    for (let round = 0; round < 2; round++) {
      // 幅：送り幅の比が 1 になる位置（幅を増やすと比は小さくなる）
      if (wdth) location.wdth = solve(wdth, (v) => 1 - ratios({ ...location, wdth: v }).sx);
      // 太さ：縦横を合わせたときのインクの面積が、手本と同じになる位置
      if (wght) {
        location.wght = solve(wght, (v) => {
          const at = { ...location, wght: v };
          const { sx, sy } = ratios(at);
          return sample.reduce((s, ch) => s + ink(polylines(font.glyph(ch, at)!, sx, sy, 0)), 0) - targetInk;
        });
      }
    }
  }
  const { sx, sy } = ratios(location);
  // 傾き：いくつかの字の形の違いの和が最も小さい k（0 から刻みを細かくして探す）
  const cost = (k: number) => sample.reduce((s, ch) => s + outlineDifference(target.get(ch)!.polys, polylines(font.glyph(ch, location)!, sx, sy, k), FIT_RESOLUTION), 0);
  let shear = 0;
  let best = cost(0);
  for (const step of [0.1, 0.04, 0.015]) {
    for (const dir of [-1, 1]) {
      for (let k = shear + dir * step, c = cost(k); c < best && Math.abs(k) <= 0.6; k += dir * step, c = cost(k)) {
        best = c;
        shear = k;
      }
    }
  }
  const difference = chars.reduce((s, ch) => s + outlineDifference(target.get(ch)!.polys, polylines(font.glyph(ch, location)!, sx, sy, shear), RESOLUTION), 0) / chars.length;
  return { font, location, sx, sy, shear, difference };
}

const RESOLUTION = 64;
const FIT_RESOLUTION = 40;

/** 輪郭を折れ線に（em を 1 とする座標に、x' = sx·x + k·sy·y・y' = sy·y で写す。曲線は 8 に分ける） */
function polylines(g: GlyphOutline, sx: number, sy: number, k: number): Pt[][] {
  const out: Pt[][] = [];
  let c: Pt[] = [];
  let [x, y] = [0, 0];
  const e = 1 / g.em;
  const t = (px: number, py: number): Pt => [(sx * px + k * sy * py) * e, sy * py * e];
  for (const s of g.path) {
    if (s.op === "move") {
      if (c.length > 1) out.push(c);
      c = [t(s.x, s.y)];
    } else if (s.op === "line") c.push(t(s.x, s.y));
    else {
      const [c1x, c1y, c2x, c2y] = s.op === "curve" ? [s.x1, s.y1, s.x2, s.y2] : [x + (2 / 3) * (s.x1 - x), y + (2 / 3) * (s.y1 - y), s.x + (2 / 3) * (s.x1 - s.x), s.y + (2 / 3) * (s.y1 - s.y)];
      for (let i = 1; i <= 8; i++) {
        const u = i / 8;
        const v = 1 - u;
        const [a, b, cc, d] = [v * v * v, 3 * v * v * u, 3 * v * u * u, u * u * u];
        c.push(t(a * x + b * c1x + cc * c2x + d * s.x, a * y + b * c1y + cc * c2y + d * s.y));
      }
    }
    [x, y] = [s.x, s.y];
  }
  if (c.length > 1) out.push(c);
  return out;
}

function bounds(polys: Pt[][]): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  for (const c of polys) for (const [x, y] of c) box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
  return box;
}

/** 塗った画素（非ゼロの規則）。範囲は em で x -0.5〜1.7、y -0.5〜1.3、resolution 画素 / em */
function raster(polys: Pt[][], resolution: number): Uint8Array {
  const [x0, x1, y0, y1] = [-0.5, 1.7, -0.5, 1.3];
  const w = Math.round((x1 - x0) * resolution);
  const h = Math.round((y1 - y0) * resolution);
  const img = new Uint8Array(w * h);
  const crossings: [number, number][] = [];
  for (let row = 0; row < h; row++) {
    const yy = y1 - (row + 0.5) / resolution;
    crossings.length = 0;
    for (const c of polys) {
      for (let i = 0; i < c.length; i++) {
        const [ax, ay] = c[i]!;
        const [bx, by] = c[(i + 1) % c.length]!;
        if ((ay <= yy && by > yy) || (by <= yy && ay > yy)) crossings.push([ax + ((yy - ay) / (by - ay)) * (bx - ax), by > ay ? 1 : -1]);
      }
    }
    crossings.sort((p, q) => p[0] - q[0]);
    let wind = 0;
    for (let i = 0; i < crossings.length; i++) {
      const before = wind;
      wind += crossings[i]![1];
      if (before === 0 || i === 0) continue;
      const from = Math.max(0, Math.ceil((crossings[i - 1]![0] - x0) * resolution - 0.5));
      const to = Math.min(w - 1, Math.floor((crossings[i]![0] - x0) * resolution - 0.5));
      for (let x = from; x <= to; x++) img[row * w + x] = 1;
    }
  }
  return img;
}

const area = (img: Uint8Array) => img.reduce((s, v) => s + v, 0);

const perimeter = (polys: Pt[][]) => polys.reduce((s, c) => s + c.reduce((t, p, i) => t + Math.hypot(c[(i + 1) % c.length]![0] - p[0], c[(i + 1) % c.length]![1] - p[1]), 0), 0);

/** 形の違い：違う画素の面積 / 輪郭の長さ（em あたりの、輪郭の平均のずれ） */
function outlineDifference(a: Pt[][], b: Pt[][], resolution: number): number {
  const ra = raster(a, resolution);
  const rb = raster(b, resolution);
  let d = 0;
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) d++;
  const length = (perimeter(a) + perimeter(b)) / 2;
  return length > 0 ? d / (resolution * resolution) / length : 0;
}

function median(v: number[]): number | null {
  if (v.length === 0) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function spread(v: number[]): number {
  if (v.length === 0) return 0;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
}

/** 2つの字形の形の違い（em あたりの、輪郭の平均のずれ。描かれる位置で比べる） */
export function glyphDifference(a: GlyphOutline, b: GlyphOutline): number {
  return outlineDifference(polylines(a, 1, 1, 0), polylines(b, 1, 1, 0), RESOLUTION);
}
