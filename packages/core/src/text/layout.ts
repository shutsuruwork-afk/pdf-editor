// 行・段落の推定。字（コンテンツの順）の形（位置・大きさ・向き）から行を組み、行を段落にまとめる。
// 行の向きは書体の書字方向ではなく、実際の字の並びから決める（横書き用の書体の字を縦に積んだものは縦書きの行）。
// 段落は、行と行の関係から決める：大きさが変わる・行送りが広がる・字下げ（ぶら下げ）が変わる・
// 次の行の最初の語が前の行に収まったのに改行している（意図した改行）。
// 描いた図形（罫線・枠・塗り）があれば、それも使う：行をまたぐ線は欄の境目、行の間の線は段落の境目、
// 行の両脇の線はマスの幅（行の幅の限り）。
// 右から左に読む行（アラビア文字・ヘブライ文字の組み）は、鏡に映して（行の向きの位置の符号を変えて）同じ規則で読む：
// 行の始まりは右、字下げ・行の終わりの余りも左右が逆になるだけ。行の文字列は、読む順（bidi.ts）。
// 正解は、見ている人の読み取り・Chromium の組版（test/fixtures/layout）・コーパスの構造タグの段落で確かめる。

import type { PdfFont } from "../font/font";
import { bidiClass, bidiClassIndex, bidiMirror, bracketPairs, readingOrder, type ReadingOrder } from "./bidi";
import type { PageShape, TextChar } from "./extract";
import { centeredPair, fieldGap, fieldReading, type Neighbours } from "./fields";
import { pageRules } from "./rules";
import { measuredBy } from "./repeat";

export type Vector = readonly [number, number];

export interface TextLine {
  /**
   * 行の字（layoutText に渡した配列の添字）。行の向きに沿った順（見える順）で、語の間の空白の字・重ね書きの字も含む。
   * 右から左の文字を含む行では、text の字の順（読む順）とは違う
   */
  readonly chars: readonly number[];
  /**
   * 行の文字列（読む順）。空白の字と推定した語の区切りは1つの " " にし、前後の空白は落とす。右から左の文字は、見える
   * 並びになる読む順に並べ直す（bidi.ts の readingOrder）。右から左の並びの中の括弧が「見えている形」の字で入っている
   * 文書では、読む順の字（開く・閉じるが逆）に映し直す
   */
  readonly text: string;
  /**
   * 右から左に読む行（アラビア文字・ヘブライ文字の組み）：読み始めは end の側で、字下げ・行の終わりの余りは左右が逆。
   * direction・start・end・chars は、ほかの行と同じく見えている向き（左から右）のまま
   */
  readonly rtl: boolean;
  /** 字の進む向き（ユーザー空間の単位ベクトル。横書きは右、縦書きは下） */
  readonly direction: Vector;
  /** 字の大きさ（ユーザー空間の em。字数の最も多い大きさ） */
  readonly size: number;
  /** 行の向きへの射影で、字の並ぶ範囲 */
  readonly start: number;
  readonly end: number;
  /** 行送りの向き（direction を時計回りに 90°。横書きは下、縦書きは左）への、行の中心の射影 */
  readonly position: number;
  /** 語の区切りと推定した、空白の字のない隙間：この字（chars にある添字）の前 */
  readonly gaps: readonly number[];
}

export interface TextParagraph {
  readonly lines: readonly TextLine[];
}

/**
 * 隣り合う2行の間を、分けた・つないだ理由。
 * 分けた：size（字の大きさが変わる）・spacing（行送りが前後より広い）・rule（間に罫線、閉じたマス）・marker（項目の印：
 * チェックの枠・箇条の点から始まる）・branches（行ごとの枠）・room（次の行の最初の語が、この行に収まった）・
 * column（表の欄・独立した記入項目）・leader（点線で終わる行）・word（改行できる所のない行）・indent（字下げ・両端ぞろえの端が変わる）。
 * つないだ：full（行が埋まっていて、分ける理由がない）・sentence（収まった・欄に見えるが、一続きの文・注記・見出し）・
 * continued（段をまたいで続く）。段をまたぐ所で分けた：typeface（2つの段落の、いちばん多くの字の書体の系統が違う）。
 */
export type BreakReason = "size" | "spacing" | "rule" | "marker" | "branches" | "room" | "column" | "leader" | "word" | "indent" | "full" | "sentence" | "continued" | "typeface";

/**
 * 行の幅の限り（次の語が収まるかを測る相手）を、何から決めたか：lines（近くの行の終わり）・block（同じ組みの長い行の
 * 終わり）・cell（罫線のマス）・frame（ページの余白・隣の段・隣の字）・centered（中央寄せ：近くの最も長い行の幅）。
 */
export type WidthSource = "lines" | "block" | "cell" | "frame" | "centered";

/** 行と行の間の判断：after の行の次に before の行が続くとして、そこで段落を分けたか */
export interface TextBreak {
  /** 前の行と後ろの行（TextLayout.lines の添字） */
  readonly after: number;
  readonly before: number;
  readonly split: boolean;
  readonly reason: BreakReason;
  /** 行の幅の限りを何から決めたか（room・full・word・continued の判断の元） */
  readonly width: WidthSource;
  /**
   * 次の行の最初の語を置くのに、前の行の後ろに余った幅（em。負なら足りない）。room は 0 以上、full・continued は負。
   * 幅の限りが分からないときは null
   */
  readonly slack: number | null;
  /**
   * どちらとも言える切れ目：見えているものからは決まらない（判断の元が弱い）。使う側は、ここで別の読み方
   * （分ける ↔ つなぐ。rebreakText）にひと手間で切り替えられるようにする。そうなるのは：
   * - 次の語が収まったから分けたが、行の幅の限りが見立て（ページの余白・隣の段・隣の字まで、中央寄せの塊の幅）で、
   *   余りも 8em 未満：狭い欄の折り返しかもしれない（前の行がコロンで終わるなら、次は別の項目なので確か）
   * - 行が埋まっているからつないだが、幅の限りが同じ見立てで、文が続いているとも分からない：長さのそろった別々の
   *   行（住所・項目の並び）かもしれない。前の行がコロンで終わるときも（続くのが値か、次の見出しか）
   * - 1語だけの行の後で分けた
   * - 狭い欄・図で一続きと読んだ注記や見出し、幅の見立てに頼る項目の区切り、両端ぞろえの1行だけがわずかに短い所
   * - 段をまたいでつないだ、または中央に組んだ2行のラベルと読んで分けた
   */
  readonly open: boolean;
}

/**
 * 行の幅の限りの手がかり（行の向きの座標）。段落を組み直すとき、行をどこまで伸ばせるかを決めるのに使う。
 * 右から左に読む行では、読み終わりの側は座標の小さい側。
 */
export interface LineRoom {
  /** 行の読み始めの側・読み終わりの側の罫線（マスの端。行との間にほかの字がある線は入らない）。なければ null */
  readonly before: number | null;
  readonly after: number | null;
  /** 同じ組み（始まりのそろう行）の長い行が届いている、読み終わりの側の端。分からなければ null */
  readonly block: number | null;
  /**
   * 見立ての端：同じ高さの先に並ぶ行・罫線の手前か、読み始めの側の余白と同じだけページの端から離れた位置
   * （ページの範囲が分かるとき）。分からなければ null
   */
  readonly frame: number | null;
}

export interface TextLayout {
  /** 読む順（段落の順、段落の中は行の順） */
  readonly lines: readonly TextLine[];
  /** 読む順（コンテンツで最初の字が出る順） */
  readonly paragraphs: readonly TextParagraph[];
  /**
   * 上下に隣り合う行の間ごとの判断（before の順）。段をまたぐ続きの判断も含む。隣り合わない行の間
   * （別の段・別の欄の始まり）は、ここにない
   */
  readonly breaks: readonly TextBreak[];
  /** 重ね書き（太字に見せるなど、同じ字を同じ場所にもう一度描いたもの）：重ねた字の添字 → 先に描いた字の添字 */
  readonly duplicates: ReadonlyMap<number, number>;
  /** 行ごとの、幅の限りの手がかり */
  readonly rooms: ReadonlyMap<TextLine, LineRoom>;
}

/** 字の形。em は字の大きさ（ユーザー空間） */
interface Glyph {
  readonly index: number;
  /**
   * コンテンツの順。ふつうは index。鏡に映した字（右から左に読む行）では、左から右へ続けて描いた字の順を逆にしたもの
   * （見える順に描いた行は、鏡の中では読む順に描いた行になる）
   */
  readonly order: number;
  /** 字の類（bidi.ts の bidiClass。文字列の最初の字） */
  readonly bidi: number;
  readonly ink: boolean;
  readonly cjk: boolean;
  readonly size: number;
  /** 字の座標軸（単位ベクトル） */
  readonly x: Vector;
  readonly y: Vector;
  /** 横書き用の書体の字は、縦に積んでも行になる（直立した縦書き） */
  readonly vertical: boolean;
  /** 字の枠の4隅を座標の並びで持つ（x, y の順）。どの射影でも同じ4点を使う。 */
  readonly corners: readonly number[];
  /** 一度の推定の中で、断片・欄の境目・行が同じ向きへの射影を使う。鏡に映したときは捨てる。 */
  axis: Vector | null;
  range: [number, number] | null;
  readonly center: Vector;
  /** 前に描いた字と同じ字・同じ場所（太字に見せる重ね書き）。行には入るが、文字列と範囲には数えない */
  duplicate: boolean;
  /** 重ね書きなら、先に描いた字の添字 */
  duplicateOf: number | null;
}

const WHITESPACE = /^\s+$/u;
// 字の類（bidi.ts）：左から右の字・右から左の字（ヘブライ文字など・アラビア文字など）・アラビア文字の数字・結合する印
const [BIDI_L, BIDI_R, BIDI_AL, BIDI_AN, BIDI_NSM] = (["L", "R", "AL", "AN", "NSM"] as const).map(bidiClassIndex) as [number, number, number, number, number];
const rightToLeftChar = (g: Glyph) => g.bidi === BIDI_R || g.bidi === BIDI_AL;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-￯]/u;

const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1];
/** 最大・最小（大きな配列を引数に展開しない。空なら -Infinity・Infinity） */
function maxOf<T>(xs: readonly T[], f: (x: T) => number): number {
  let m = -Infinity;
  for (const x of xs) {
    const v = f(x);
    if (v > m) m = v;
  }
  return m;
}
function minOf<T>(xs: readonly T[], f: (x: T) => number): number {
  return -maxOf(xs, (x) => -f(x));
}
/** 昇順に並べた xs で、f(x) が lo 以上の最初の位置 */
function lowerBound<T>(xs: readonly T[], f: (x: T) => number, lo: number): number {
  let a = 0;
  let b = xs.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (f(xs[m]!) < lo) a = m + 1;
    else b = m;
  }
  return a;
}
/** 時計回りに 90° */
const clockwise = (d: Vector): Vector => [d[1], -d[0]];
const same = (a: Vector, b: Vector) => dot(a, b) > 0.995;
/** 向きを 1° ごとにまとめた鍵 */
const dirKey = (d: Vector) => String(Math.round((Math.atan2(d[1], d[0]) * 180) / Math.PI));
const corner = (m: TextChar["matrix"], x: number, y: number): Vector =>
  [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

/** 書体ごとの、何も描かない字形（文字コード → そうか） */
const blanks = new WeakMap<PdfFont, Map<number, boolean>>();

/** 字形が何も描かない字（Unicode が何であっても、見ている人には空白）。空白の字でないのに字形が空のものは、記号の書体の空白など */
export function drawsNothing(c: Pick<TextChar, "font" | "glyph">): boolean {
  let known = blanks.get(c.font);
  if (!known) blanks.set(c.font, (known = new Map()));
  const key = c.glyph.cid ?? c.glyph.code;
  let blank = known.get(key);
  if (blank === undefined) known.set(key, (blank = c.font.presence(c.glyph) === "empty"));
  return blank;
}

function glyphOf(c: TextChar, index: number): Glyph | null {
  const m = c.matrix;
  if (!m.every(Number.isFinite)) return null;
  // 字の大きさ：字の枠の高さ（Type 3 のほかは、字の大きさ 1 がそのまま高さ。Type 3 は書体の上下の範囲から）
  const tall = c.font.vertical ? 1 : c.font.ascent - c.font.descent;
  const yl = m[2] === 0 ? Math.abs(m[3]) : Math.hypot(m[2], m[3]);
  const size = yl * tall;
  const xl = m[1] === 0 ? Math.abs(m[0]) : Math.hypot(m[0], m[1]);
  if (!(size > 1e-6) || !(xl > 1e-6)) return null;
  const w = Math.max(0, c.glyph.width * (c.font.fontMatrix[0] ?? 0.001));
  // 字の枠（文字空間）：横書きは原点から送り幅・書体の下端から上端（ふつうはベースラインの下 0.2 から上 0.8）。
  // 縦書きは原点（上の中央）から下へ送りの分
  const [x0, x1, y0, y1] = c.font.vertical ? [-w / 2, w / 2, Math.min(0, (c.glyph.vertical?.w1 ?? -1000) / 1000), 0] : [0, w, c.font.descent, c.font.ascent];
  const corners = [
    x0 * m[0] + y0 * m[2] + m[4], x0 * m[1] + y0 * m[3] + m[5],
    x1 * m[0] + y0 * m[2] + m[4], x1 * m[1] + y0 * m[3] + m[5],
    x0 * m[0] + y1 * m[2] + m[4], x0 * m[1] + y1 * m[3] + m[5],
    x1 * m[0] + y1 * m[2] + m[4], x1 * m[1] + y1 * m[3] + m[5],
  ];
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return {
    index,
    order: index,
    bidi: bidiClass(c.text.codePointAt(0) ?? -1),
    ink: !WHITESPACE.test(c.text) && !drawsNothing(c),
    cjk: CJK.test(c.text),
    size,
    x: [m[0] / xl, m[1] / xl],
    y: [m[2] / yl, m[3] / yl],
    vertical: c.font.vertical,
    corners,
    axis: null,
    range: null,
    center: corner(m, cx, cy),
    duplicate: false,
    duplicateOf: null,
  };
}

/** 向き d への射影の範囲 */
function extent(g: Glyph, d: Vector): [number, number] {
  if (g.axis === d || (g.axis && Object.is(g.axis[0], d[0]) && Object.is(g.axis[1], d[1]))) return g.range!;
  let lo = Infinity;
  let hi = -Infinity;
  for (let k = 0; k < g.corners.length; k += 2) {
    const v = g.corners[k]! * d[0] + g.corners[k + 1]! * d[1];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  g.axis = d;
  return (g.range = [lo, hi]);
}

/** 字の進みうる向き：横書き用の書体は字の右（と、直立して積んだ縦書きの下）、縦書き用の書体は字の下 */
const primary = (g: Glyph): Vector => (g.vertical ? [-g.y[0], -g.y[1]] : g.x);
const upright = (g: Glyph): Vector | null => (g.vertical ? null : [-g.y[0], -g.y[1]]);
const goes = (g: Glyph, d: Vector) => same(primary(g), d) || (!g.vertical && same([-g.y[0], -g.y[1]], d));

/**
 * g が、向き d の行で prev に続くか。spaces は間の空白の字。gapLimit は隙間（空白の字の後ろの残り）の上限（em）：
 * 語の間に空白の字を書く文書では、空白の字で埋まらない広い隙間は語の区切りではなく、表の欄や段の境目。
 * ここではコンテンツの順で明らかに続くものだけをつなぎ、離れたものは mergeLines が段の境目を見て決める。
 */
function follows(prev: Glyph, g: Glyph, d: Vector, spaces: readonly Glyph[], gapLimit: number, strict = false): boolean {
  if (!goes(g, d)) return false;
  const em = Math.max(prev.size, g.size);
  if (Math.min(prev.size, g.size) * 3 < em) return false;
  const n = clockwise(d);
  if (Math.abs(dot(g.center, n) - dot(prev.center, n)) > (strict ? 0.25 : 0.5) * em) return false;
  const [a0, a1] = extent(prev, d);
  const [b0] = extent(g, d);
  if (strict) return b0 - a1 >= -0.3 * em && b0 - a1 <= 1 * em;
  let reach = a1;
  for (const w of spaces) {
    const [w0, w1] = extent(w, d);
    if (w0 >= a0 && w1 > reach && w1 <= b0 + 0.5 * em) reach = w1;
  }
  return b0 >= a0 - 0.2 * em && b0 - reach <= gapLimit * em;
}

/** 行の向きごとの罫線（rules.ts）を、行の座標（行の向きの位置と、行送りの向きの位置）で引けるようにしたもの */
class Ruled {
  /** 行をまたぐ罫線（行の向きに垂直）：at（行の向きの位置）の昇順。lo〜hi は行送りの向きの範囲 */
  private readonly across: { at: number; lo: number; hi: number; line: boolean }[] = [];
  /** 行に沿う罫線：position（行送りの向きの位置）の昇順。from〜to は行の向きの範囲 */
  private readonly along: { position: number; from: number; to: number }[] = [];

  /** mirror：鏡に映した字（右から左に読む行）のための罫線。行の向きの位置の符号を変える */
  constructor(shapes: readonly PageShape[], d: Vector, bounds: LayoutOptions["bounds"], mirror = false) {
    // rules.ts の縦の軸は、横の軸の反時計回り 90°：行送りの向き（時計回り 90°）の逆
    for (const r of pageRules(shapes, { axis: d, ...(bounds ? { bounds } : {}) })) {
      if (r.horizontal) this.along.push(mirror ? { position: -r.at, from: -r.to, to: -r.from } : { position: -r.at, from: r.from, to: r.to });
      else this.across.push({ at: mirror ? -r.at : r.at, lo: -r.to, hi: -r.from, line: r.kind === "line" });
    }
    this.across.sort((a, b) => a.at - b.at);
    this.along.sort((a, b) => a.position - b.position);
  }

  get empty(): boolean {
    return this.across.length === 0 && this.along.length === 0;
  }

  /**
   * 行の向きの from〜to の隙間に、行（行送りの向きの lo〜hi）をまたぐ線があるか。行の高さの半分以上に掛かる線で、
   * その行だけの短い線（字を囲む枠・記入欄の区切りの印）は、隙間が 1em を超えるときだけ。1字ごとのマスの区切り
   * （comb）は、区切りにしない。
   */
  bars(from: number, to: number, lo: number, hi: number, em: number): boolean {
    for (let k = lowerBound(this.across, (r) => r.at, from); k < this.across.length && this.across[k]!.at <= to; k++) {
      const r = this.across[k]!;
      if (!r.line || Math.min(r.hi, hi) - Math.max(r.lo, lo) < 0.5 * (hi - lo)) continue;
      if (r.hi - r.lo > 2 * em) return true;
      if (to - from > em && !this.comb(k)) return true;
    }
    return false;
  }

  /**
   * 1字ごとのマス（櫛形の記入欄：郵便番号・日付の枠など）の区切りか：同じ高さの線が両隣に同じ間隔で並び、
   * マスの幅が高さの 1.5 倍まで。マスの字は、1つの値として続けて読む。
   */
  private comb(k: number): boolean {
    const r = this.across[k]!;
    const h = r.hi - r.lo;
    const alike = (o: { lo: number; hi: number; line: boolean }) => o.line && Math.abs(o.lo - r.lo) <= 0.1 * h && Math.abs(o.hi - r.hi) <= 0.1 * h;
    const pitch = (step: number): number | null => {
      for (let i = k + step; i >= 0 && i < this.across.length; i += step) {
        const o = this.across[i]!;
        const away = Math.abs(o.at - r.at);
        if (away > 1.5 * h) break;
        if (away > 0.25 * h && alike(o)) return away;
      }
      return null;
    };
    const [before, after] = [pitch(-1), pitch(1)];
    return before !== null && after !== null && Math.abs(before - after) <= 0.1 * Math.max(before, after);
  }

  /**
   * 行 a と、その次の行 b の間に、2行を分ける罫線があるか：行に沿い、2行が重なる範囲の 8 割以上に掛かるもの。
   * 行の飾り（下線・字の地の色：その行の字の範囲に収まり、字の枠に掛かる）は、境目ではない。
   */
  separates(a: TextLine, b: TextLine): boolean {
    const [lo, hi] = [Math.max(a.start, b.start), Math.min(a.end, b.end)];
    if (!(hi > lo)) return false;
    for (let k = lowerBound(this.along, (r) => r.position, a.position); k < this.along.length && this.along[k]!.position < b.position; k++) {
      const r = this.along[k]!;
      if (Math.min(r.to, hi) - Math.max(r.from, lo) < 0.8 * (hi - lo)) continue;
      const within = (l: TextLine) => r.from > l.start - 0.3 * l.size && r.to < l.end + 0.3 * l.size;
      if (r.position < a.position + 0.6 * a.size && within(a)) continue;
      if (r.position > b.position - 0.6 * b.size && within(b)) continue;
      return true;
    }
    return false;
  }

  /**
   * 行 a と次の行 b の脇（行の向きの位置 at にある、行をまたぐ罫線）から、2行の間の高さに、外へ（after なら行の向きへ、
   * でなければその逆へ）伸びる罫線があるか：脇が、行ごとの枠（記入欄・チェックの枠・表の段）に分かれている。
   */
  branches(a: TextLine, b: TextLine, at: number, after: boolean): boolean {
    const em = Math.max(a.size, b.size);
    for (let k = lowerBound(this.along, (r) => r.position, a.position); k < this.along.length && this.along[k]!.position < b.position; k++) {
      const r = this.along[k]!;
      if (after ? Math.abs(r.from - at) <= 0.5 * em && r.to > at + 0.5 * em : Math.abs(r.to - at) <= 0.5 * em && r.from < at - 0.5 * em) return true;
    }
    return false;
  }

  /**
   * 行の始まりの手前の罫線（位置 at）が、その行だけの小さな枠（チェックの枠・選択の印）の端か：行の高さの 2 倍までの
   * 短い線で、その手前 2em までに、同じく短い線（枠の反対の端）がある。
   */
  marker(l: TextLine, at: number): boolean {
    const [lo, hi] = [l.position - 0.5 * l.size, l.position + 0.5 * l.size];
    const edge = (r: { lo: number; hi: number }) => Math.min(r.hi, hi) - Math.max(r.lo, lo) >= 0.5 * (hi - lo) && r.hi - r.lo <= 2 * l.size;
    let near = false;
    let far = false;
    for (let k = lowerBound(this.across, (r) => r.at, at - 2 * l.size); k < this.across.length && this.across[k]!.at <= at + 0.1 * l.size; k++) {
      const r = this.across[k]!;
      if (!edge(r)) continue;
      if (Math.abs(r.at - at) <= 0.1 * l.size) near = true;
      else if (r.at < at - 0.3 * l.size) far = true;
    }
    return near && far;
  }

  /** 行の向きの from〜to の間に、行（行送りの向きの lo〜hi）の高さの半分以上に掛かる罫線（面の境目も）があるか */
  crossed(from: number, to: number, lo: number, hi: number): boolean {
    for (let k = lowerBound(this.across, (r) => r.at, from); k < this.across.length && this.across[k]!.at <= to; k++) {
      const r = this.across[k]!;
      if (Math.min(r.hi, hi) - Math.max(r.lo, lo) >= 0.5 * (hi - lo)) return true;
    }
    return false;
  }

  /**
   * 行の先（after なら行送りの向き、でなければその逆）で、行の向きの from〜to の 8 割以上に掛かる、最も近い罫線の位置。
   * なければ null
   */
  lid(position: number, from: number, to: number, after: boolean): number | null {
    const k = lowerBound(this.along, (r) => r.position, position);
    const covers = (r: { from: number; to: number }) => Math.min(r.to, to) - Math.max(r.from, from) >= 0.8 * (to - from);
    if (after) {
      for (let i = k; i < this.along.length; i++) if (covers(this.along[i]!)) return this.along[i]!.position;
    } else for (let i = k - 1; i >= 0; i--) if (covers(this.along[i]!)) return this.along[i]!.position;
    return null;
  }

  /** 行の両脇の、行をまたぐ罫線（面の境目も）の位置：マスの左右。なければ null */
  cell(l: TextLine): { left: number | null; right: number | null } {
    const [lo, hi] = [l.position - 0.5 * l.size, l.position + 0.5 * l.size];
    const crosses = (r: { lo: number; hi: number }) => Math.min(r.hi, hi) - Math.max(r.lo, lo) >= 0.5 * (hi - lo);
    let left: number | null = null;
    let right: number | null = null;
    const from = lowerBound(this.across, (r) => r.at, l.start + 0.1 * l.size);
    for (let k = from - 1; k >= 0 && left === null; k--) if (crosses(this.across[k]!)) left = this.across[k]!.at;
    for (let k = lowerBound(this.across, (r) => r.at, l.end - 0.1 * l.size); k < this.across.length && right === null; k++) if (crosses(this.across[k]!)) right = this.across[k]!.at;
    return { left, right };
  }
}

/** 罫線を読む行の向きの数の上限 */
const MAX_RULED_DIRECTIONS = 8;

/** 行の向き → その向きの罫線（図形がなければ null） */
type RuledFor = (d: Vector) => Ruled | null;

interface Fragment {
  /** 字（glyphs の添字ではなく Glyph）。コンテンツの順 */
  readonly glyphs: Glyph[];
  dir: Vector | null;
  last: Glyph;
}

/** 重ね書きとして調べる距離の上限（字の大きさに対する割合） */
const DUPLICATE_DISTANCE = 0.15;

/**
 * 右へ進み、下へ移る字列で、先の字との間隔が必ず重ね書きの距離以上なら、升目を作る必要はない。
 * 同じ行のここまでの字とは横、既に終わった行のどの字とも縦で確かめる（ユーザー空間は上が正）。
 * 揃わないところが一つでもあれば、先頭から普通に調べる。文字の向きやフォントは仮定しない。
 */
function separated(glyphs: readonly Glyph[]): boolean {
  let right = -Infinity;
  let bottom = Infinity;
  let above = Infinity;
  for (const g of glyphs) {
    const [x, y] = g.center;
    const distance = DUPLICATE_DISTANCE * g.size;
    if (!(above - y >= distance)) return false;
    if (!(x - right >= distance)) {
      if (!(bottom - y >= distance)) return false;
      above = bottom;
    }
    right = x;
    bottom = Math.min(bottom, y);
  }
  return true;
}

/**
 * 太字に見せるための重ね書き（同じ字を、ほぼ同じ場所に、同じ大きさで）を見つける。何も描かない字（文字列ごと
 * 重ねて描けば、空白も重なる）は、重ねた先（duplicateOf）だけを残す：行の推定では、もともと字として数えない。
 * 重ね書きは、字の送りの半分より近い：続けて並べた同じ字（狭い字の「..」「ll」、字間を詰めた行、狭い空白）は、
 * 送り1つ分だけ離れているので、重ね書きと取り違えない。送りのない字（位置を1字ずつ決めて描く書体）は、字の
 * 大きさだけで決める（何も描かない字は、重ね書きにしない）
 */
function markDuplicates(chars: readonly TextChar[], glyphs: readonly Glyph[], check: { left: number; right: number; low: number; high: number; near: number } | null): void {
  if (separated(glyphs)) return;
  // 升目（横・縦の番号）ごとの字。鍵を数にする（文字列の鍵は、字の多いページで、字ごとに9つ作るのが重い）
  const cells = new Map<number, Map<number, Glyph[]>>();
  for (const g of glyphs) {
    // 前回の升目に入った字の部分列どうしは、新しく重ならない。変わった字を
    // 全部含む矩形から、どの字の重ね書きの距離よりも遠ければ、升目に入れなくてよい。
    if (check) {
      const [x, y] = g.center;
      if (check.left - x > check.near || x - check.right > check.near ||
          check.low - y > check.near || y - check.high > check.near) continue;
    }
    const text = chars[g.index]!.text;
    const advance = chars[g.index]!.advance;
    const step = Math.hypot(advance[0], advance[1]);
    const near = step > 0 || !g.ink ? Math.min(DUPLICATE_DISTANCE * g.size, 0.5 * step) : DUPLICATE_DISTANCE * g.size;
    if (text === "") continue;
    const cell = g.size * 0.5;
    const kx = Math.floor(g.center[0] / cell);
    const ky = Math.floor(g.center[1] / cell);
    let dup: Glyph | null = null;
    for (let dx = -1; dx <= 1 && !dup; dx++) {
      const column = cells.get(kx + dx);
      if (!column) continue;
      for (let dy = -1; dy <= 1 && !dup; dy++) {
        const nearCell = column.get(ky + dy);
        if (!nearCell) continue;
        for (const o of nearCell)
          if (
            chars[o.index]!.text === text &&
            o.ink === g.ink &&
            Math.abs(o.size / g.size - 1) < 0.05 &&
            Math.hypot(o.center[0] - g.center[0], o.center[1] - g.center[1]) < near &&
            same(o.x, g.x) &&
            same(o.y, g.y)
          ) {
            dup = o;
            break;
          }
      }
    }
    if (dup) {
      g.duplicate = g.ink;
      g.duplicateOf = dup.index;
    } else {
      let column = cells.get(kx);
      if (!column) cells.set(kx, (column = new Map()));
      const list = column.get(ky);
      if (list) list.push(g);
      else column.set(ky, [g]);
    }
  }
}

/** コンテンツの順に、続く字をつないだ断片 */
function fragments(glyphs: readonly Glyph[], gapLimit: number, ruled: RuledFor): Fragment[] {
  /** prev と g の間（向き d の行）を、線が区切っている */
  const barred = (prev: Glyph, g: Glyph, d: Vector) => {
    const r = ruled(d);
    if (!r) return false;
    const em = Math.max(prev.size, g.size);
    const [from, to] = [extent(prev, d)[1], extent(g, d)[0]];
    if (to - from < 0.1 * em) return false;
    const n = clockwise(d);
    const at = (dot(prev.center, n) + dot(g.center, n)) / 2;
    return r.bars(from, to, at - 0.5 * em, at + 0.5 * em, em);
  };
  const out: Fragment[] = [];
  let cur: Fragment | null = null;
  let pending: Glyph[] = [];
  const nextInk = (from: number) => {
    for (let i = from; i < glyphs.length; i++) if (glyphs[i]!.ink && !glyphs[i]!.duplicate) return glyphs[i];
    return undefined;
  };
  for (let k = 0; k < glyphs.length; k++) {
    const g = glyphs[k]!;
    if (!g.ink || g.duplicate) {
      pending.push(g);
      continue;
    }
    let ok = false;
    // 空白の字と重ね書きの字は、断片の行の高さにあるものだけ断片に入れる（ほかの行の空白を間に挟まない）
    const all = pending;
    if (pending.length) pending = cur ? pending.filter((p) => onLine(cur!, p)) : [];
    const before = cur?.dir ?? null;
    if (cur) {
      const spaced = pending.length ? pending.filter((p) => !p.ink) : pending;
      if (cur.dir) ok = follows(cur.last, g, cur.dir, spaced, gapLimit);
      else if (follows(cur.last, g, primary(cur.last), spaced, gapLimit)) {
        ok = true;
        cur.dir = primary(cur.last);
      } else {
        // 直立した縦書き：2字だけでは、1字の行の下に次の行が来たのと見分けられないので、その次の字も積まれていること
        const up = upright(cur.last);
        const next = up && follows(cur.last, g, up, spaced, gapLimit, true) && nextInk(k + 1);
        if (up && next && follows(g, next, up, [], gapLimit, true)) {
          ok = true;
          cur.dir = up;
        }
      }
    }
    if (ok && cur && barred(cur.last, g, cur.dir!)) {
      ok = false;
      cur.dir = before;
    }
    if (ok && cur) {
      for (const p of pending) cur.glyphs.push(p);
      cur.glyphs.push(g);
      cur.last = g;
    } else {
      if (cur) for (const p of pending) cur.glyphs.push(p);
      // 行の始まりの空白：前の断片に入らなかった空白の字のうち、この字の直前まで切れ目なく続くもの
      // （行の字として持つ。持たないと、行の前に取り残されて編集できない）
      cur = { glyphs: [...leading(all.filter((p) => !pending.includes(p)), g), g], dir: null, last: g };
      out.push(cur);
    }
    if (pending.length) pending = [];
  }
  if (cur) for (const p of pending) if (onLine(cur, p)) cur.glyphs.push(p);
  return out;
}

/** before（コンテンツの順）の終わりのほうの空白の字のうち、g の向きに、g の直前まで隙間なく続くもの */
function leading(before: readonly Glyph[], g: Glyph): Glyph[] {
  const d = primary(g);
  const n = clockwise(d);
  const out: Glyph[] = [];
  let next = g;
  for (let i = before.length - 1; i >= 0; i--) {
    const p = before[i]!;
    if (p.ink || p.duplicate || !same(primary(p), d)) break;
    const reach = 0.25 * Math.max(p.size, next.size);
    if (Math.abs(dot(p.center, n) - dot(next.center, n)) > 2 * reach) break;
    if (Math.abs(extent(next, d)[0] - extent(p, d)[1]) > reach) break;
    out.unshift(p);
    next = p;
  }
  return out;
}

function onLine(f: Fragment, g: Glyph): boolean {
  const n = clockwise(f.dir ?? primary(f.last));
  return Math.abs(dot(g.center, n) - dot(f.last.center, n)) <= 0.5 * Math.max(f.last.size, g.size);
}

interface Building {
  glyphs: Glyph[];
  /** 字の方向の順で、インクがある先の字。断片の端・段の切れ目・項目の印を調べるときに共用。 */
  readonly ink: readonly Glyph[];
  dir: Vector;
  size: number;
  start: number;
  end: number;
  /** 空白の字も含めた範囲 */
  reachStart: number;
  reachEnd: number;
  position: number;
  /** 項目の番号を、後ろの文につないだ行（joinEnumerators） */
  item?: boolean;
  /** 点線のない目次でも、ページ番号までを1項目とした */
  paged?: boolean;
  /** 選択肢と同じ位置に続いた問いを切り出したとき、その問いの始まり */
  prompt?: number;
}

function measure(glyphs: Glyph[], dir: Vector): Building {
  const n = clockwise(dir);
  const ink: Glyph[] = [];
  let start = Infinity;
  let end = -Infinity;
  let ordered = true;
  let right = -Infinity;
  let position = 0;
  let level = true;
  let size = 0;
  let counts: Map<number, number> | null = null;
  // すでに進む順に並び、高さも字の大きさも同じなら、並べ直しや分布の集計は要らない。
  for (const g of glyphs) {
    if (!g.ink || g.duplicate) continue;
    const [a, b] = extent(g, dir);
    if (a < start) start = a;
    if (b > end) end = b;
    if (!(a >= right)) ordered = false;
    right = a;
    const p = dot(g.center, n);
    const s = Math.round(g.size * 10) / 10;
    if (!ink.length) {
      position = p;
      size = s;
    } else if (!Object.is(position, p)) level = false;
    if (s !== size && !counts) counts = new Map([[size, ink.length]]);
    if (counts) counts.set(s, (counts.get(s) ?? 0) + 1);
    ink.push(g);
  }
  let reachStart = start;
  let reachEnd = end;
  for (const g of glyphs) {
    if (g.ink) continue;
    const [a, b] = extent(g, dir);
    if (a < reachStart) reachStart = a;
    if (b > reachEnd) reachEnd = b;
  }
  if (!level) position = ink.map((g) => dot(g.center, n)).sort((a, b) => a - b)[ink.length >> 1]!;
  if (counts) {
    let most = 0;
    for (const [s, c] of counts) if (c > most || (c === most && s > size)) [size, most] = [s, c];
  }
  if (!ordered) ink.sort((x, y) => extent(x, dir)[0] - extent(y, dir)[0]);
  return { glyphs, dir, ink, size, start, end, reachStart, reachEnd, position };
}

/**
 * 書体の系統を比べる形：部分の印（ABCDEF+）・太さや傾きの後ろ付け（-Bold・,Italic）・PostScript の後ろ付け（MT・PS）を
 * 除いた、小文字（"TimesNewRomanPS-BoldMT" と "TimesNewRomanPSMT" は同じ）
 */
const typefaceKey = (name: string): string =>
  name
    .replace(/^[A-Z]{6}\+/u, "")
    .split(/[-,]/u)[0]!
    .replace(/(?:PS)?MT$|PS$/u, "")
    .toLowerCase();

/** リーダー（目次・書式の点線）の字 */
const LEADER = /^[.\u00b7\u2024\u2025\u2026\u22ef_\-]$/u;
/** 文の途中で終わる行の、最後の字：字（結合する印も）・読点・語をつなぐ印（ハイフン・行末で切った語の印） */
const UNFINISHED = /[\p{L}\p{M},\u3001\uff0c\-\u00ad\u2010\u2011]$/u;
/** 小文字で始まる、字だけの語（中にアポストロフィ・ハイフン、後ろに句読点や閉じる括弧が付いてもよい） */
const LOWER_WORD = /^\p{Ll}[\p{L}\p{M}'\u2019\-\u00ad\u2010\u2011]*[.,;:!?)\]\u201d\u2019"]*$/u;
/** 箇条の印：点・四角・三角・矢印・チェックの印 */
const BULLET = /^[\u2022\u2023\u2043\u2219\u25aa\u25ab\u25a0\u25a1\u25cf\u25cb\u25e6\u25c6\u25c7\u25b6\u25b8\u25ba\u27a2\u27a4\u2756\u2713\u2714\uf0b7\uf0a7]$/u;
const DASH = /^[\-\u2013\u2014*]$/u;
/**
 * 項目の番号・記号：数字（3桁まで。点・ハイフンで続く節の番号、後ろに字1つの枝番も）、字1つ、ローマ数字に、括弧・点・
 * コロン・ハイフン（全角も）が付いたもの。丸で囲んだ数字。箇条の印・線。年や金額（4桁から）、語（字2つから）は、
 * そうではない
 */
const ENUMERATOR =
  /^(?:[(\[\uff08\uff3b]?(?:\p{Nd}{1,3}(?:[.\-]\p{Nd}{1,3})*\p{L}?|\p{L}|[ivxlc]{2,4}|[IVXLC]{2,4})[.)\]:\-\u2236\uff09\uff3d\uff0e\uff1a\u3001]{0,2}|[\u2460-\u24ff\u3251-\u325f\u32b1-\u32bf])$/u;
/**
 * 行の始まりの語が、項目の番号：括弧で囲んだ・閉じる括弧の付いた番号や字、点・ハイフン・コロンの付いた数字。
 * 字1つに点（A.）は、名前の頭文字と見分けられないので、ここには入れない（番号の後ろが広く空いていれば、行を作るときに
 * 項目と分かる）。
 */
const ITEM_HEAD =
  /^(?:[(\[\uff08\uff3b](?:\p{Nd}{1,3}|\p{L}|[ivxlc]{2,4}|[IVXLC]{2,4})[)\]\uff09\uff3d][.:]?|(?:\p{Nd}{1,3}(?:[.\-]\p{Nd}{1,3})*\p{L}?|\p{L}|[ivxlc]{2,4}|[IVXLC]{2,4})[)\uff09]|\p{Nd}{1,3}(?:\.\p{Nd}{1,3})*[.\-:\u2236\uff0e\uff1a\u3001]{1,2}|[\u2460-\u24ff\u3251-\u325f\u32b1-\u32bf])$/u;
/** 点線で終わる片 */
const LEADER_END = /(?:[.\u00b7\u2024\u2025_\-]\s*){3}$|[\u2026\u22ef]\s*$/u;
/** 数だけの片（金額・数量・日付・ページ番号）：数字と、数に付く記号だけ */
const NUMERIC = /^[\p{Nd}\p{Sc}\p{Pd}.,:;%+*/()\[\]\s]+$/u;

/**
 * 同じ行にある断片（コンテンツの順では離れていても）をまとめる。隙間（空白の字の後ろの残り）が 0.5em までなら
 * つなぎ、1.5em までなら、右の断片の始まりが段の境目（近くの行の断片の始まりとそろう）でなければつなぐ。
 * リーダー（リーダーの字が 3 つ以上続く点線。2em までの断片に分かれていてもよい）は、点線どうしと、その前の
 * 断片に 2em までつなぐ。点線の上下の点はそろうので、段の境目の規則ではつながらない。
 * まとめた後で、行の中の欄の境目で分け直し（splitColumns）、項目の番号を後ろの文につなぐ（joinEnumerators）。
 */
function mergeLines(frags: Fragment[], chars: readonly TextChar[], ruled: RuledFor, mirror = false): Building[] {
  return joinEnumerators(splitColumns(mergeRows(frags, chars, ruled), chars), chars, ruled, mirror);
}

/** mergeLines の前半：同じ行にある断片をまとめたもの（欄の境目で分け直す前） */
function mergeRows(frags: Fragment[], chars: readonly TextChar[], ruled: RuledFor): Building[] {
  const lines = frags.map((f) => measure(f.glyphs, f.dir ?? primary(f.glyphs.find((g) => g.ink)!)));
  const byStart = [...lines].sort((a, b) => a.start - b.start);
  const eachPair = (visit: (p: number, q: number, gap: number, em: number) => void) => rowPairs(lines, visit);
  const unionFind = () => {
    const parent = lines.map((_, i) => i);
    const find = (i: number): number => {
      while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
      return i;
    };
    return { find, union: (i: number, j: number) => void (parent[find(j)] = find(i)) };
  };

  // 各断片の、始まりと終わりに続くリーダーの字の数。リーダーの字だけの断片は、点線ひと続き（2em まで）の字の数
  const leader = (g: Glyph) => LEADER.test(chars[g.index]!.text);
  const ends = lines.map((l) => {
    const ink = l.ink;
    let head = 0;
    while (head < ink.length && leader(ink[head]!)) head++;
    let tail = 0;
    while (tail < ink.length && leader(ink[ink.length - 1 - tail]!)) tail++;
    const only = head === ink.length;
    return { head, tail, only, mark: only && ink.length ? chars[ink[0]!.index]!.text : "" };
  });
  const dots = unionFind();
  eachPair((p, q, gap, em) => {
    if (ends[p]!.only && ends[q]!.only && gap <= 2 * em) dots.union(p, q);
  });
  const run = new Map<number, number>();
  lines.forEach((_, i) => {
    if (ends[i]!.only) run.set(dots.find(i), (run.get(dots.find(i)) ?? 0) + ends[i]!.head);
  });
  const head = (i: number) => (ends[i]!.only ? run.get(dots.find(i))! : ends[i]!.head);
  const tail = (i: number) => (ends[i]!.only ? run.get(dots.find(i))! : ends[i]!.tail);

  // 同じ位置のほかの行で3字以上の点線になっている点。行末に1、2字分しか残らなかった点線の見本。
  const pattern = new Map<Building, string>();
  lines.forEach((l, i) => {
    const mark = ends[i]!.mark;
    if (mark && mark !== "-" && mark !== "_" && head(i) >= 3) pattern.set(l, mark);
  });
  const merged = unionFind();
  eachPair((pi, qi, gap, em) => {
    const [p, q] = [lines[pi]!, lines[qi]!];
    const gutter = (dot = false) => {
      for (let k = lowerBound(byStart, (r) => r.start, q.start - 0.1 * em); k < byStart.length && byStart[k]!.start <= q.start + 0.1 * em; k++) {
        const r = byStart[k]!;
        const away = Math.abs(r.position - q.position);
        if (r === p || r === q || !same(r.dir, q.dir) || away <= 0.5 * em || away > 5 * em) continue;
        if (!dot || pattern.get(r) === ends[qi]!.mark) return true;
      }
      return false;
    };
    const runOfDots = ends[pi]!.only && ends[qi]!.only ? head(qi) >= 3 : head(qi) >= 1 && tail(pi) + head(qi) >= 3;
    const dotted = runOfDots || (ends[qi]!.only && gap <= 2 * em && gutter(true));
    if (!(gap <= 0.5 * em || (dotted && gap <= 2 * em) || (gap <= 1.5 * em && !gutter()))) return;
    // 間を線が区切っていれば、別の欄
    const at = (p.position + q.position) / 2;
    if (q.start - p.end >= 0.1 * em && ruled(p.dir)?.bars(p.end, q.start, at - 0.5 * em, at + 0.5 * em, em)) return;
    merged.union(pi, qi);
  });
  // 結合がなければ、向きも字の並びも既に測ったものと同じ。
  if (lines.every((_, i) => merged.find(i) === i)) return lines;
  const groups = new Map<number, Glyph[]>();
  lines.forEach((l, i) => {
    const r = merged.find(i);
    const list = groups.get(r);
    if (list) list.push(...l.glyphs);
    else groups.set(r, [...l.glyphs]);
  });
  return [...groups.entries()].map(([r, glyphs]) => measure(glyphs, lines[r]!.dir));
}

/** 同じ行に並びうる片の組（p が先、q が後）と、その間の隙間（空白の字の後ろから） */
function rowPairs(lines: readonly Building[], visit: (p: number, q: number, gap: number, em: number) => void): void {
  const largest = Math.max(0, maxOf(lines, (l) => l.size));
  const order = lines.map((_, i) => i).sort((a, b) => lines[a]!.position - lines[b]!.position);
  for (let oi = 0; oi < order.length; oi++) {
    const a = lines[order[oi]!]!;
    for (let oj = oi + 1; oj < order.length; oj++) {
      const b = lines[order[oj]!]!;
      if (b.position - a.position > 0.5 * largest) break;
      if (!same(a.dir, b.dir)) continue;
      const em = Math.max(a.size, b.size);
      if (Math.min(a.size, b.size) * 3 < em) continue;
      if (Math.abs(b.position - a.position) > 0.5 * em) continue;
      if (Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0.3 * em) continue;
      const [p, q] = a.start <= b.start ? [order[oi]!, order[oj]!] : [order[oj]!, order[oi]!];
      visit(p, q, lines[q]!.start - Math.max(lines[p]!.end, lines[p]!.reachEnd), em);
    }
  }
}

/**
 * 片の字（インクのある字を行の向きの順に。空白は入れない）。鏡に映した片（右から左に読む行）は、読む順の文字列で、
 * 括弧が読む順の字のときと、見えている形の字のとき（映し直したもの）の2つ（どちらの文書かは、後で決まる）
 */
function inkTexts(b: Building, chars: readonly TextChar[], mirror: boolean): string[] {
  const inks = b.ink;
  if (!mirror) return [inks.map((g) => chars[g.index]!.text).join("")];
  const seen = seenOf(inks, chars, b.dir, true);
  const [plain, shaped] = [readSeen(seen, false).parts.join(""), readSeen(seen, true).parts.join("")];
  return plain === shaped ? [plain] : [plain, shaped];
}

/** 見える順（左から右）に並んだ行の字：字のまとまりと語の区切り。読む順に並べ直すときの単位 */
interface Seen {
  /** 字のまとまり（字と、それに重なる結合する印）の文字列。語の区切りは " " */
  readonly texts: string[];
  /** まとまりの字の類と、コードポイント（1字でなければ -1） */
  readonly classes: number[];
  readonly codes: number[];
  /** 行の向き：0 は左から右に読む行、1 は右から左に読む行 */
  readonly base: 0 | 1;
}

/**
 * tokens（行の向きの順の字。null は語の区切り）を、見える順のまとまりにする。mirror は鏡に映した行（行の向きの順が、
 * 見える順の逆）。結合する印（NSM）は、台の字のまとまりに入れる：印は台の字の上に描かれ、幅がないことも多いので、
 * 字の枠（送り幅）の左右の順からは、どちらの字の印か分からない（隣の字の枠や、語の間の空白の範囲に入ることもある）。
 * そこで、描いた順で決める（印は台の字に続けて描く）。続けて描いていなければ、字の枠の重なりの大きいほう。
 */
function seenOf(tokens: readonly (Glyph | null)[], chars: readonly TextChar[], d: Vector, mirror: boolean): Seen {
  const seq = mirror ? [...tokens].reverse() : tokens;
  const groups: { base: Glyph | null; marks: Glyph[] }[] = [];
  const groupOf = new Map<Glyph, { base: Glyph | null; marks: Glyph[] }>();
  const isMark = (g: Glyph | null): g is Glyph => g !== null && g.bidi === BIDI_NSM;
  const bases = seq.filter((g): g is Glyph => g !== null && !isMark(g));
  if (bases.length === 0) {
    // 台の字のない行（印だけ）：印を字として扱う
    for (const g of seq) groups.push({ base: g, marks: [] });
  } else {
    for (const g of seq) {
      if (isMark(g)) continue;
      const group = { base: g, marks: [] as Glyph[] };
      groups.push(group);
      if (g) groupOf.set(g, group);
    }
    const overlap = (a: Glyph, b: Glyph) => {
      const [a0, a1] = extent(a, d);
      const [b0, b1] = extent(b, d);
      return Math.min(a1, b1) - Math.max(a0, b0);
    };
    /** a が b の左に見える（鏡に映した行では、行の向きの位置が逆） */
    const leftOf = (a: Glyph, b: Glyph) => (mirror ? extent(a, d)[0] > extent(b, d)[0] : extent(a, d)[0] < extent(b, d)[0]);
    const drawn = [...bases].sort((x, y) => x.index - y.index);
    let before: Glyph | null = null;
    seq.forEach((g, i) => {
      if (!isMark(g)) {
        if (g) before = g;
        return;
      }
      // 印は台の字に続けて描く：すぐ前に描いた字が台。見える順に描いた右から左の文字（すぐ後に描いた字が右から左の
      // 字で、すぐ前に描いた字の右にある）では、印が台の字の前に入っているので、すぐ後に描いた字
      const k = lowerBound(drawn, (x) => x.index, g.index);
      const [earlier, later] = [drawn[k - 1] ?? null, drawn[k] ?? null];
      let base = later && rightToLeftChar(later) && (!earlier || leftOf(earlier, later)) ? later : (earlier ?? later!);
      // 続けて描いていない・離れている（印をまとめて後から描いた文書など）なら、両隣の字（語の区切りは飛ばす）の
      // うち、字の枠の重なりの大きいほう（重ならなければ、近いほう）
      if (Math.abs(base.index - g.index) > 3 || overlap(g, base) < -0.5 * g.size) {
        let after: Glyph | null = null;
        for (let n = i + 1; n < seq.length && !after; n++) if (seq[n] && !isMark(seq[n]!)) after = seq[n]!;
        base = before && after ? (overlap(g, after) > overlap(g, before) + 0.01 * g.size ? after : before) : (before ?? after!);
      }
      groupOf.get(base)!.marks.push(g);
    });
  }
  const texts: string[] = [];
  const classes: number[] = [];
  const codes: number[] = [];
  const ws = bidiClassIndex("WS");
  for (const { base, marks } of groups) {
    if (base === null) {
      texts.push(" ");
      classes.push(ws);
      codes.push(0x20);
      continue;
    }
    const text = chars[base.index]!.text;
    // 印は台の字の後ろに、コンテンツの順で台の字に近いものから（見える順に描いた右から左の文字では、印が台の字の前に、
    // 逆の順で入っている）
    const near = (m: Glyph) => Math.abs(m.index - base.index);
    texts.push(text + marks.sort((x, y) => near(x) - near(y)).map((m) => chars[m.index]!.text).join(""));
    classes.push(base.bidi);
    const cp = text.codePointAt(0) ?? -1;
    codes.push(cp >= 0 && text.length === String.fromCodePoint(cp).length ? cp : -1);
  }
  return { texts, classes, codes, base: mirror ? 1 : 0 };
}

/**
 * 見える順のまとまりを、読む順に並べる。shaped は、鏡に映る字（括弧など）が「見えている形」の字で入っている文書か：
 * そうなら、右から左の並び（奇数の水準）の中のものを、読む順の字に映し直す。
 */
function readSeen(seen: Seen, shaped: boolean): { parts: string[]; logical: number[]; reading: ReadingOrder } {
  const reading = readingOrder(seen.classes, seen.codes, seen.base, shaped);
  const parts: string[] = [];
  const logical: number[] = [];
  for (const i of reading.order) {
    const mirror = shaped && reading.levels[i]! & 1 && seen.codes[i]! >= 0 ? bidiMirror(seen.codes[i]!) : null;
    // まとまりの最初の字（括弧）だけを映し直す。後ろに付いた印はそのまま
    parts.push(mirror === null ? seen.texts[i]! : String.fromCodePoint(mirror) + seen.texts[i]!.slice(String.fromCodePoint(seen.codes[i]!).length));
    logical.push(mirror ?? seen.codes[i]!);
  }
  return { parts, logical, reading };
}

const isEnumerator = (text: string) => ENUMERATOR.test(text) || BULLET.test(text) || DASH.test(text);
/** 番号の後ろに続く文：字があり、それ自身は番号でも数でもない */
const isBody = (text: string) => /\p{L}/u.test(text) && !isEnumerator(text) && !NUMERIC.test(text);

/**
 * 行の中の欄の境目で、行を分ける。コンテンツの順で続いていた字（fragments がつないだもの）にも、同じ行の断片を
 * まとめたもの（mergeLines）にも、見えている並びから同じ判断をする：
 * - 字のない幅が 3em 以上（空白の字で埋めてあっても）：語の間ではなく、欄の間。
 * - 語の間より広い隙間（空白の字の後ろの残りが 0.6em 以上。CJK の字どうしは 1em 以上）で、その右の字の始まりが、
 *   近く（5em まで）のほかの行の片の始まりとそろう：そろった欄（見出しと値・線のない表・狭い段の間）。そろう相手は、
 *   行の始まりなら 2 行、行の中の同じような隙間の右も数えるなら 3 行（組みのゆるい文で、語の始まりがたまたま
 *   そろうのを欄にしない）。
 * - 同じく広い隙間で、その行のほかの語の間のどれよりも 1.5 倍以上広く、その左の片が 10em 以上の段の行で、終わりが
 *   近くのほかの 2 行の終わりとそろう：段の右の端の外に続く字（余白の注記。両端ぞろえの段の行は、どれも同じ所で
 *   終わる。その先に、語の間より広く空けて続く字は、段の行の続きではない：監査役の pdf-editor#17）。左の片が短い
 *   もの（終わりのそろった印・見出しの欄）は、ここでは分けない。
 * - 書体が変わる広い空きが項目の始まり（fieldGap）。狭い空きでも、手前の短い語が、
 *   近くのほかの2行で、それだけで同じ位置に並ぶ（選択肢）。
 * 点線の手前（点線は上下でそろう）では、分けない。項目の番号と文の間は、ここでは欄の境目（joinEnumerators がつなぐ）。
 */
function splitColumns(lines: Building[], chars: readonly TextChar[]): Building[] {
  interface Cut {
    readonly line: number;
    /** 右の字の始まり */
    readonly at: number;
    /** 左の字の終わり */
    readonly after: number;
    /** 字のない幅（左の字の終わりから右の字の始まりまで）と、その行のほかの字の間で最も広いもの */
    readonly gap: number;
    readonly widest: number;
    /** 左の片の幅（行の始まりから、左の字の終わりまで） */
    readonly width: number;
    readonly em: number;
    /** 語の間ほどの空き。独立して並ぶ選択肢と同じ字のときだけ分ける */
    readonly option?: string;
    readonly wide: boolean;
  }
  const cuts: Cut[] = [];
  lines.forEach((l, li) => {
    const at = (g: Glyph) => extent(g, l.dir);
    const inks = l.ink;
    let blanks: Glyph[] | null = null;
    // 字の間の、最も広いものと次に広いもの（隙間ごとに、ほかの字の間で最も広いものを見る）
    let [top, second] = [0, 0];
    for (let k = 1; k < inks.length; k++) {
      const g = at(inks[k]!)[0] - at(inks[k - 1]!)[1];
      if (g > top) [top, second] = [g, top];
      else if (g > second) second = g;
    }
    for (let k = 1; k < inks.length; k++) {
      const [p, q] = [inks[k - 1]!, inks[k]!];
      // 隙間は、小さいほうの字で測る（本文の行の後ろに、大きな字の見出しが続く所：大きい字で測ると語の間に見える）
      const em = Math.min(p.size, q.size);
      const [a0, a1] = at(p);
      const b0 = at(q)[0];
      // CJK の字どうしは、1em まで語の中（字を均等に割り付けた行・字の表）
      const least = (p.cjk && q.cjk ? 1 : 0.6) * em;
      const gap = b0 - a1;
      if (gap < 0.45 * em || LEADER.test(chars[q.index]!.text)) continue;
      const changed = chars[p.index]!.font !== chars[q.index]!.font;
      if (gap < least && !changed) continue;
      const next = inks[k + 1];
      const nextGap = next ? at(next)[0] - at(q)[1] : 0;
      const wide = gap >= 3 * Math.max(p.size, q.size) ||
        (changed && gap >= least && fieldGap(inks, chars, k, gap, nextGap, BULLET.test(chars[q.index]!.text)));
      const cut = { line: li, at: b0, after: a1, gap, widest: gap >= top ? second : top, width: a1 - l.start, em, wide };
      if (!wide) {
        blanks ??= l.glyphs.filter((g) => !g.ink).sort((x, y) => at(x)[0] - at(y)[0]);
        let reach = a1;
        for (let i = lowerBound(blanks, (w) => at(w)[0], a0); i < blanks.length && at(blanks[i]!)[0] <= b0; i++) {
          const w1 = at(blanks[i]!)[1];
          if (w1 > reach && w1 <= b0 + 0.5 * em) reach = w1;
        }
        if (b0 - reach < least) {
          if (!changed || k > 12 || cut.width > 5 * em) continue;
          const option = inks.slice(0, k).map((g) => chars[g.index]!.text).join("");
          if (/^\p{L}[\p{L}\p{M}]*$/u.test(option)) cuts.push({ ...cut, option });
          continue;
        }
      }
      cuts.push(cut);
    }
  });
  if (cuts.length === 0) return lines;
  // 片の始まり：行の始まりと、隙間の右。始まりの位置の升目（幅は、そろいの許す幅の最も広いもの）ごとに、行送りの
  // 向きの順に持つ（そろう相手を、近くの行からだけ探す：始まりのそろった行が何千あっても、1つの隙間に見るのは近くだけ）
  const cell = Math.max(1e-6, maxOf(cuts, (c) => 0.1 * c.em));
  const index = (pieces: readonly { at: number; line: number }[]) => {
    const map = new Map<number, { at: number; line: number }[]>();
    for (const piece of pieces) {
      const key = Math.floor(piece.at / cell);
      const list = map.get(key);
      if (list) list.push(piece);
      else map.set(key, [piece]);
    }
    for (const list of map.values()) list.sort((x, y) => lines[x.line]!.position - lines[y.line]!.position);
    return map;
  };
  const starts = index(lines.map((l, li) => ({ at: l.start, line: li })));
  const inner = index(cuts.filter((c) => !c.option).map((c) => ({ at: c.at, line: c.line })));
  const ends = index(lines.map((l, li) => ({ at: l.end, line: li })));
  /** c の隙間の右の字の始まり（左の字の終わり）とそろう片のある、近くのほかの行を found に足す（3 行あれば足りる） */
  const aligned = (c: Cut, among: ReadonlyMap<number, { at: number; line: number }[]>, found: Set<number>, at = c.at) => {
    const l = lines[c.line]!;
    const tolerance = 0.1 * c.em;
    for (let key = Math.floor((at - tolerance) / cell); key <= Math.floor((at + tolerance) / cell); key++) {
      const list = among.get(key);
      if (!list) continue;
      for (let i = lowerBound(list, (piece) => lines[piece.line]!.position, l.position - 5 * c.em); i < list.length && found.size < 3; i++) {
        const o = lines[list[i]!.line]!;
        if (o.position > l.position + 5 * c.em) break;
        if (list[i]!.line === c.line || Math.abs(list[i]!.at - at) > tolerance || !same(o.dir, l.dir) || Math.abs(o.position - l.position) <= 0.5 * c.em) continue;
        if (c.option && (Math.abs(o.end - c.after) > tolerance || inkTexts(o, chars, false)[0] !== c.option)) continue;
        found.add(list[i]!.line);
      }
    }
  };
  const chosen = new Map<number, number[]>();
  const prompts = new Map<number, number>();
  for (const c of cuts) {
    let cut = c.wide;
    if (c.option) {
      const rows = new Set<number>();
      aligned(c, starts, rows, lines[c.line]!.start);
      if (rows.size < 2) continue;
      prompts.set(c.line, c.at);
      cut = true;
    }
    if (!cut) {
      const rows = new Set<number>();
      aligned(c, starts, rows);
      if (rows.size >= 2) cut = true;
      else {
        aligned(c, inner, rows);
        cut = rows.size >= 3;
      }
    }
    if (!cut && c.gap >= 1.5 * c.widest && c.width >= 10 * c.em) {
      const rows = new Set<number>();
      aligned(c, ends, rows, c.after);
      cut = rows.size >= 2;
    }
    if (!cut) continue;
    const list = chosen.get(c.line);
    if (list) list.push(c.at);
    else chosen.set(c.line, [c.at]);
  }
  if (chosen.size === 0) return lines;
  const out: Building[] = [];
  lines.forEach((l, li) => {
    const at = chosen.get(li);
    if (!at) {
      out.push(l);
      return;
    }
    at.sort((a, b) => a - b);
    const parts: Glyph[][] = at.map(() => []);
    parts.push([]);
    for (const g of l.glyphs) {
      const s = extent(g, l.dir)[0];
      let k = 0;
      while (k < at.length && s >= at[k]! - 0.01 * g.size) k++;
      parts[k]!.push(g);
    }
    for (const part of parts) {
      const b = measure(part, l.dir);
      if (part === parts[0] && prompts.get(li) === at[0]) b.prompt = at[0]!;
      out.push(b);
    }
  });
  return out;
}

/**
 * 項目の番号・記号（ENUMERATOR・箇条の印）だけの片を、すぐ後ろの文（字のある片）に 3em までつなぐ。番号の後ろの文の
 * 始まりは上下でそろう（欄の境目に見える）が、番号は項目の最初の行の一部（読み手は、番号を項目の行に含めて読む）。
 * つながないのは：手前の片のほうが近い（数の並ぶ表）、コンテンツの順で続いていない（左の段の終わりの数と、右の段の
 * 文）、間に線がある、文の後ろに線で区切られた短い欄（10em 未満：番号・金額のマス）が続く（書式・表の行：番号も、
 * 見出しも、マスの1つ。線の先が長い行なら、段の間の線）。同じ並びの番号（文の始まりがそろう）は同じに扱う：
 * 1つでも書式の行なら、どれもつながない（2行の見出しの1行目には、マスが並ばない）。
 *
 * 点線（リーダーの字が 3 つ以上）で終わる片の、すぐ後ろの数だけの短い片（目次のページ番号）も、2em までつなぐ。
 * 同じく、コンテンツの順で続いていて、間に線がないとき（書式の点線の先の番号は、線の向こうのマス）。
 */
function joinEnumerators(lines: Building[], chars: readonly TextChar[], ruled: RuledFor, mirror = false): Building[] {
  const texts = new Map<Building, string[]>();
  const some = (b: Building, test: (text: string) => boolean) => {
    let t = texts.get(b);
    if (!t) texts.set(b, (t = inkTexts(b, chars, mirror)));
    return t.some(test);
  };
  const nearest = lines.map(() => ({ before: Infinity, after: Infinity, next: -1 }));
  rowPairs(lines, (p, q, gap) => {
    if (gap < nearest[p]!.after) [nearest[p]!.after, nearest[p]!.next] = [gap, q];
    if (gap < nearest[q]!.before) nearest[q]!.before = gap;
  });
  /** p を描いて、すぐに q を描いている（間にほかの字を描いていない。空白の字はあってよい） */
  const drawnNext = (p: Building, q: Building) => {
    const from = maxOf(p.glyphs, (g) => (g.ink ? g.order : -Infinity));
    const to = minOf(q.glyphs, (g) => (g.ink ? g.order : Infinity));
    return to > from && to - from <= 8;
  };
  const band = (l: Building): [number, number] => [l.position - 0.5 * l.size, l.position + 0.5 * l.size];
  /** 番号と文の組：cell は、文の後ろに線で区切られた短い欄が続く */
  const items: { p: number; q: number; cell: boolean }[] = [];
  /** 点線の後ろのページ番号：q → p */
  const pages = new Map<number, number>();
  lines.forEach((p, pi) => {
    const qi = nearest[pi]!.next;
    const q = lines[qi];
    if (!q || q.start <= p.end) return;
    const gap = nearest[pi]!.after;
    const em = Math.max(p.size, q.size);
    if (gap > 3 * em || nearest[qi]!.before < gap) return;
    const r = ruled(p.dir);
    if (p.end - p.start <= 6 * p.size && nearest[pi]!.before > gap) {
      if (!some(p, isEnumerator) || !some(q, isBody) || !drawnNext(p, q)) return;
      if (r?.crossed(p.end, q.start, ...band(q))) return;
      let cell = false;
      for (let i = qi, n = 0; r && n < 8; n++) {
        const [cur, after] = [lines[i]!, lines[nearest[i]!.next]];
        if (!after || after.start <= cur.end) break;
        if (r.crossed(cur.end, after.start, ...band(q))) {
          cell = after.end - after.start < 10 * after.size;
          break;
        }
        i = nearest[i]!.next;
      }
      items.push({ p: pi, q: qi, cell });
    } else if (gap <= 2 * em && q.end - q.start <= 4 * q.size) {
      if (!some(p, (t) => LEADER_END.test(t)) || !some(q, (t) => NUMERIC.test(t)) || !drawnNext(p, q)) return;
      if (r?.crossed(p.end, q.start, ...band(q))) return;
      pages.set(qi, pi);
    }
  });
  const into = new Map<number, number>();
  const cells = items.filter((i) => i.cell).map((i) => lines[i.q]!).sort((a, b) => a.start - b.start);
  for (const { p, q, cell } of items) {
    if (cell) continue;
    const l = lines[q]!;
    let alike = false;
    for (let k = lowerBound(cells, (c) => c.start, l.start - 0.1 * l.size); k < cells.length && cells[k]!.start <= l.start + 0.1 * l.size && !alike; k++) alike = same(cells[k]!.dir, l.dir);
    if (!alike) into.set(q, p);
  }
  // 目次で字下げした小項目だけに点線がある場合。番号を付けた項目の先で、数字の終わりが近くの
  // ほかの2つのページ番号と同じ位置にある。数字のそろいだけで、隣の欄の数字を取り込まない。
  if (pages.size >= 2 && into.size) {
    const numbers = [...pages.keys()].map((i) => lines[i]!).filter((l) => some(l, (t) => /^\p{Nd}+$/u.test(t))).sort((a, b) => a.position - b.position);
    for (const i of into.keys()) {
      const p = lines[i]!;
      const j = nearest[i]!.next;
      const q = lines[j];
      if (!q || pages.has(j) || !drawnNext(p, q) || !some(q, (s) => /^\p{Nd}+$/u.test(s)) || ruled(p.dir)?.crossed(p.end, q.start, ...band(q))) continue;
      let count = 0;
      for (let k = lowerBound(numbers, (x) => x.position, q.position - 5 * q.size); k < numbers.length; k++) {
        const r = numbers[k]!;
        if (r.position > q.position + 5 * q.size) break;
        if (same(q.dir, r.dir) && Math.abs(q.end - r.end) < 0.1 * q.size && ++count >= 2) {
          pages.set(j, i);
          break;
        }
      }
    }
  }
  if (into.size === 0 && pages.size === 0) return lines;
  // 行ごとに、つなぐ片を集める（番号 → 文 → ページ番号）
  const root = lines.map((_, i) => i);
  const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i]!)));
  for (const [q, p] of into) root[find(q)] = find(p);
  for (const [q, p] of pages) root[find(q)] = find(p);
  const groups = new Map<number, Glyph[]>();
  lines.forEach((l, i) => {
    const r = find(i);
    const list = groups.get(r);
    if (list) list.push(...l.glyphs);
    else groups.set(r, [...l.glyphs]);
  });
  const numbered = new Set([...into.values()].map(find));
  const paged = new Set([...pages.values()].map(find));
  return [...groups.entries()].map(([r, glyphs]) => {
    if (glyphs.length === lines[r]!.glyphs.length) return lines[r]!;
    const b = measure(glyphs, lines[r]!.dir);
    if (numbered.has(r)) b.item = true;
    if (paged.has(r)) b.paged = true;
    return b;
  });
}

interface Line extends TextLine {
  /** 繰り返す選択肢の後に付く問いの始まり（splitColumns） */
  readonly prompt?: number;
  /** 最初の語の、行の向きの長さ（意図した改行の判定に使う） */
  readonly firstWord: number;
  readonly cjkStart: boolean;
  /** 改行できる所（語の区切りと、CJK の字の間）があるか */
  readonly breakable: boolean;
  /**
   * 点線（リーダー）で終わる：行を次の字（番号や欄）まで埋めたので、項目はそこで終わる。点線の後ろは、何もないか、
   * 数字のある1語（目次のページ番号・金額）だけ。点線の後ろに文が続く行（文の途中の記入欄）は、そうではない
   */
  readonly leader: boolean;
  /** 文の途中で終わっている（最後の字が、字・読点・語をつなぐ印）。文の終わりの印・コロン・数字・記号では終わらない */
  readonly unfinished: boolean;
  /**
   * 小文字の語で始まる（文の途中から始まっている）。字だけの語：メールアドレス・URL・式・コードは、そうではない。
   * 1字だけの行（項目の記号 a・b）も、そうではない
   */
  readonly lower: boolean;
  /** コロンで終わる（次の行は、別の項目か値） */
  readonly colon: boolean;
  /** 項目の印で始まる：箇条の印（• など。線は、後ろに空白があるとき）、項目の番号（ITEM_HEAD、番号をつないだ行） */
  readonly bullet: boolean;
  /** コンテンツで最初・最後に出る字の順（Glyph.order） */
  readonly first: number;
  readonly last: number;
  /** コンテンツで最初に出る字の添字（段落を並べる順） */
  readonly begin: number;
}

/** 行の字の並びを読んだもの（scan）。文字列は、鏡に映る字の扱いが決まってから（finish） */
interface Scanned {
  readonly b: Building;
  /** 鏡に映した行（右から左に読む行） */
  readonly mirror: boolean;
  /** 行の向きの順の字（空白の字・重ね書きの字も） */
  readonly sorted: readonly Glyph[];
  readonly inks: readonly Glyph[];
  /** 行の向きの順の、字（重ね書きは除く）と語の区切り（null） */
  readonly tokens: readonly (Glyph | null)[];
  readonly gaps: readonly number[];
  readonly firstWord: number;
  readonly breakable: boolean;
  /** 最初の字の後ろに、語の区切りがある */
  readonly apartFromHead: boolean;
  readonly leader: boolean;
  /** 読む順に並べ直す：右から左に読む行と、右から左の文字を含む行。見える順のまとまり */
  readonly seen: Seen | null;
}

function scan(b: Building, chars: readonly TextChar[], mirror: boolean): Scanned {
  const d = b.dir;
  const at = (g: Glyph) => extent(g, d);
  const compare = (p: Glyph, q: Glyph) => at(p)[0] - at(q)[0] || p.order - q.order;
  const sorted = b.glyphs.some((g, k) => k > 0 && compare(g, b.glyphs[k - 1]!) < 0) ? [...b.glyphs].sort(compare) : b.glyphs;
  const inks = sorted.filter((g) => g.ink && !g.duplicate);
  // 空白の字のない行では、字の間の隙間から語の区切りを推定する。字間のふつうの隙間（中央値）より 0.1em 以上広く、
  // 0.15em 以上なら区切り。空白の字を字と字の間に書く行では、それより広い隙間（タブなど）だけ。行の端（初めの字の前・
  // 終わりの字の後ろ）にだけ空白の字のある行は、語の間を字の位置で空けている（#23）
  const firstInk = sorted.findIndex((g) => g.ink);
  let lastInk = -1;
  for (let k = sorted.length - 1; k >= 0 && lastInk < 0; k--) if (sorted[k]!.ink) lastInk = k;
  const explicit = sorted.some((g, k) => !g.ink && k > firstInk && k < lastInk);
  // 空白が明記されているとき、境目の判定は隙間の中央値を使わない。
  let usual = 0;
  if (!explicit) {
    // 結合する印（幅がなく、台の字の枠の中に置かれる）は、隙間に数えない
    const letters = inks.filter((g) => g.bidi !== BIDI_NSM);
    const gaps: number[] = [];
    for (let i = 1; i < letters.length; i++) {
      const p = letters[i - 1]!;
      const q = letters[i]!;
      if (p.cjk || q.cjk) continue;
      const gap = (at(q)[0] - at(p)[1]) / Math.max(p.size, q.size);
      if (gap >= 0 && gap < 1) gaps.push(gap);
    }
    gaps.sort((a, b) => a - b);
    usual = gaps.length > 0 ? gaps[gaps.length >> 1]! : 0;
  }
  const tokens: (Glyph | null)[] = [];
  let spaced = false;
  let prev: Glyph | null = null;
  /** prev の終わり（後ろに付いた印がその先まであれば、印の終わり） */
  let reach = -Infinity;
  let firstWordEnd: number | null = null;
  let breakable = false;
  let apartFromHead = false;
  const implied: number[] = [];
  for (const g of sorted) {
    if (g.duplicate) continue;
    if (!g.ink) {
      spaced = true;
      continue;
    }
    // 字の後ろの印は、前の字に付く：語の区切りにしない（印の位置から次の字までを、隙間に数えない）
    if (prev && !spaced && g.bidi === BIDI_NSM) {
      tokens.push(g);
      reach = Math.max(reach, at(g)[1]);
      continue;
    }
    if (prev) {
      const em = Math.max(prev.size, g.size);
      const gap = (at(g)[0] - reach) / em;
      const threshold = prev.cjk || g.cjk ? 1 : explicit ? 0.6 : Math.max(0.15, usual + 0.1);
      const space = spaced || gap > threshold;
      if (space || prev.cjk || g.cjk) breakable = true;
      if (firstWordEnd === null && (space || prev.cjk || g.cjk)) firstWordEnd = at(prev)[1];
      if (space) tokens.push(null);
      if (space && prev === inks[0]) apartFromHead = true;
      // 区切りは「この字の前」：見える順（左から右）で、隙間の後ろの字（鏡に映した行では、手前の字）
      if (space && !spaced) implied.push((mirror ? prev : g).index);
    }
    tokens.push(g);
    prev = g;
    reach = at(g)[1];
    spaced = false;
  }
  if (firstWordEnd === null) firstWordEnd = b.end;
  // 点線：同じリーダーの字が 4 つ以上、または間を空けて 3 つ以上続く（詰めた "..." は省略の記号）。
  // 行の最後の点線の後ろが、何もないか、数字のある1語だけなら、行は点線で終わる
  let dotted = -1;
  for (let i = 0, n = 0, apart = true; i < inks.length; i++) {
    const g = inks[i]!;
    const t = chars[g.index]!.text;
    const p = inks[i - 1];
    if (!LEADER.test(t)) n = 0;
    else if (n > 0 && p && chars[p.index]!.text === t) {
      n++;
      apart &&= (at(g)[0] - at(p)[1]) / Math.max(p.size, g.size) >= 0.1;
    } else [n, apart] = [1, true];
    if (n >= 4 || (n >= 3 && apart)) dotted = i;
  }
  let leader = false;
  if (dotted >= 0) {
    const rest = inks.slice(dotted + 1).filter((r) => !LEADER.test(chars[r.index]!.text));
    const one = rest.every((r, k) => k === 0 || (at(r)[0] - at(rest[k - 1]!)[1]) / Math.max(r.size, rest[k - 1]!.size) <= 0.6);
    // 記入用の点線の直後に付いた上付きの注番号は、項目のページ番号・金額ではない。
    const raised = rest.every((g) => g.size < 0.85 * b.size && dot(g.center, clockwise(d)) < b.position - 0.15 * b.size);
    leader = rest.length === 0 || (one && !raised && rest.some((r) => /\p{Nd}/u.test(chars[r.index]!.text)));
  }
  const bidi = mirror || inks.some((g) => rightToLeftChar(g) || g.bidi === BIDI_AN);
  return { b, mirror, sorted, inks, tokens, gaps: implied, firstWord: firstWordEnd - b.start, breakable, apartFromHead, leader, seen: bidi ? seenOf(tokens, chars, d, mirror) : null };
}

/**
 * 鏡に映る字（括弧など）が、この層では「見えている形」の字で入っているか：右から左の並びの中の括弧を、描いた字形
 * から引いた文書（Chromium など）。読む順に並べたとき、開く・閉じるの順に対になる括弧が多いほうに決める（同じなら、
 * 読む順の字そのまま）。
 */
function bracketsShaped(lines: readonly (Scanned | Line)[]): boolean {
  let plain = 0;
  let shaped = 0;
  for (const line of lines) {
    if (!("seen" in line)) continue;
    const { seen } = line;
    if (!seen || !seen.codes.some((c) => c >= 0 && bidiMirror(c) !== null)) continue;
    plain += bracketPairs(readSeen(seen, false).logical);
    shaped += bracketPairs(readSeen(seen, true).logical);
  }
  return shaped > plain;
}

function finish(s: Scanned, chars: readonly TextChar[], shaped: boolean): Line {
  const { b, inks } = s;
  let text: string;
  let head: string;
  let tail: string;
  if (s.seen) {
    // 読む順に並べ直す。最初・最後の字も、読む順で
    const parts = readSeen(s.seen, shaped).parts;
    text = parts.join("");
    const said = parts.filter((t) => t !== " ");
    head = said[0] ?? "";
    tail = said[said.length - 1] ?? "";
  } else {
    text = s.tokens.map((g) => (g ? chars[g.index]!.text : " ")).join("");
    head = inks[0] ? chars[inks[0].index]!.text : "";
    tail = inks.length > 0 ? chars[inks[inks.length - 1]!.index]!.text : "";
  }
  text = text.replace(/\s+/gu, " ").trim();
  return {
    chars: s.sorted.map((g) => g.index),
    text,
    rtl: s.mirror,
    direction: b.dir,
    size: b.size,
    start: b.start,
    end: b.end,
    position: b.position,
    gaps: s.gaps,
    firstWord: s.firstWord,
    cjkStart: inks[0]?.cjk ?? false,
    breakable: s.breakable,
    leader: s.leader || b.paged === true,
    ...(b.prompt !== undefined ? { prompt: b.prompt } : {}),
    unfinished: UNFINISHED.test(tail),
    lower: inks.length > 1 && LOWER_WORD.test(text.split(/\s/u, 1)[0]!),
    colon: /[:\uff1a]$/u.test(tail),
    bullet: inks.length > 1 && (BULLET.test(head) || (DASH.test(head) && s.apartFromHead) || b.item === true || (/\s/u.test(text) && ITEM_HEAD.test(text.split(/\s/u, 1)[0]!))),
    first: minOf(b.glyphs, (g) => g.order),
    last: maxOf(b.glyphs, (g) => g.order),
    begin: minOf(b.glyphs, (g) => g.index),
  };
}

/** 行の置かれ方（向き・大きさ・範囲・行送りの向きの位置） */
type Placed = Pick<TextLine, "direction" | "size" | "start" | "end" | "position">;

/** 次の行（行送りの向きに近く、行の向きに重なる）を、互いに最も近いものどうしで結ぶ */
function link<T extends Placed>(lines: readonly T[]): { next: (T | null)[]; prev: (T | null)[] } {
  const next: (T | null)[] = lines.map(() => null);
  const prev: (T | null)[] = lines.map(() => null);
  const index = new Map(lines.map((l, i) => [l, i]));
  const best = (a: T, b: T, cur: T | null): boolean => {
    if (!cur) return true;
    const pc = Math.abs(cur.position - a.position);
    const pb = Math.abs(b.position - a.position);
    if (Math.abs(pc - pb) > 0.05 * a.size) return pb < pc;
    return overlap(a, b) > overlap(a, cur);
  };
  const overlap = (a: T, b: T) => Math.min(a.end, b.end) - Math.max(a.start, b.start);
  const largest = Math.max(0, maxOf(lines, (l) => l.size));
  const order = lines.map((_, i) => i).sort((a, b) => lines[a]!.position - lines[b]!.position);
  for (let oi = 0; oi < order.length; oi++) {
    const a = lines[order[oi]!]!;
    for (let oj = oi + 1; oj < order.length; oj++) {
      const b = lines[order[oj]!]!;
      const pitch = b.position - a.position;
      if (pitch > 3 * largest) break;
      if (!same(a.direction, b.direction)) continue;
      if (pitch < 0.4 * Math.min(a.size, b.size) || pitch > 3 * Math.max(a.size, b.size)) continue;
      if (overlap(a, b) <= 0) continue;
      const i = index.get(a)!;
      const j = index.get(b)!;
      if (best(a, b, next[i]!)) next[i] = b;
      if (best(b, a, prev[j]!)) prev[j] = a;
    }
  }
  return {
    next: next.map((b, i) => (b && prev[index.get(b)!] === lines[i] ? b : null)),
    prev: prev.map((a, j) => (a && next[index.get(a)!] === lines[j] ? a : null)),
  };
}

/** 行の連なりを段落に分ける */
/** b の最初の語が a の後ろに入るのに要る長さ */
const need = (a: Line, b: Line) => (b.cjkStart ? b.firstWord + a.size : b.firstWord + 0.25 * a.size);

/** 行と行の間の判断（TextBreak の、行を添字でなく行そのもので持つもの） */
interface Decision {
  readonly a: Line;
  readonly b: Line;
  readonly split: boolean;
  readonly reason: BreakReason;
  readonly width: WidthSource;
  readonly slack: number | null;
  readonly open: boolean;
}

/**
 * 行の連なりを段落に分ける。frame は、行の幅が近くの行から分からないとき（どの2行も終わりがそろわない）に使う、
 * 行（の始まり）ごとの終わりの限り。beside は、同じ高さに離れて並ぶ行のある行（表の欄・書式の項目など）、within は
 * そのうち、並ぶ行との間に罫線がないもの。neighbours は、同じ高さに並ぶ最も近い行。ruled は、この向きの罫線。
 * end は、連なりの最後の行の幅の限り（分からなければ null。次の段への続きの判定に使う）。
 */
function paragraphsOf(
  chain: readonly Line[],
  frame: (start: number, right: number) => number | null,
  beside: ReadonlySet<Line>,
  within: ReadonlySet<Line>,
  neighbours: ReadonlyMap<Line, Neighbours>,
  ruled: Ruled | null,
  /** 同じ所から始まる、同じ向き・大きさの行（同じ欄）の、最も先の終わり */
  reach: (l: Line) => number,
): { paragraphs: Line[][]; end: number | null; decisions: Decision[]; rooms: Map<Line, LineRoom> } {
  const out: Line[][] = [];
  const decisions: Decision[] = [];
  /** 行のマス（両脇の罫線。行との間にほかの字がある線は、その行のマスの端ではない） */
  const cells = new Map<Line, { left: number | null; right: number | null }>();
  const cellOf = (l: Line) => {
    let c = cells.get(l);
    if (c) return c;
    c = ruled ? ruled.cell(l) : { left: null, right: null };
    const n = neighbours.get(l);
    if (n && c.left !== null && n.before !== null && n.before.end > c.left) c = { left: null, right: c.right };
    if (n && c.right !== null && n.after !== null && n.after.start < c.right) c = { left: c.left, right: null };
    cells.set(l, c);
    return c;
  };
  let para: Line[] = [chain[0]!];
  const pitch = (i: number) => chain[i + 1]!.position - chain[i]!.position;
  const similar = (a: Line, b: Line) => Math.max(a.size, b.size) <= 1.15 * Math.min(a.size, b.size);
  const long = (l: Line) => l.end - l.start > 10 * l.size;
  /** a と始まりがそろう行（同じ組み）のうち、長い行が3行以上、最も右の終わりから 3em 以内に届くなら、その終わり */
  const byStart = [...chain].sort((x, y) => x.start - y.start);
  const blocks = new Map<Line, number | null>();
  const blockRight = (a: Line) => {
    let found = blocks.get(a);
    if (found !== undefined) return found;
    const block: Line[] = [];
    for (let k = lowerBound(byStart, (l) => l.start, a.start - 0.5 * a.size); k < byStart.length && byStart[k]!.start < a.start + 0.5 * a.size; k++) block.push(byStart[k]!);
    const right = maxOf(block, (l) => l.end);
    found = block.filter((l) => long(l) && right - l.end < 3 * l.size).length >= 3 ? right : null;
    blocks.set(a, found);
    return found;
  };
  for (let i = 0; i + 1 < chain.length; i++) {
    const a = chain[i]!;
    const b = chain[i + 1]!;
    const em = Math.max(a.size, b.size);
    const tol = 0.5 * em;
    // 分けた理由（最初に当てはまったもの）
    let why: BreakReason | null = null;
    // 大きさが変わる
    if (!similar(a, b)) why = "size";
    // 行送りが前後の行送りより広い
    if (!why) {
      const around: number[] = [];
      if (i > 0 && similar(chain[i - 1]!, a)) around.push(pitch(i - 1));
      if (i + 2 < chain.length && similar(b, chain[i + 2]!)) around.push(pitch(i + 1));
      if (around.length > 0) {
        const ref = Math.min(...around);
        if (pitch(i) > ref * 1.1 && pitch(i) - ref > 0.15 * em) why = "spacing";
      }
    }
    // 字下げして始まる本文で、行末が正確にそろい、文が続く。少し広い行送りは上付きの注などでも起きる。
    const next = chain[i + 2];
    const spaced = why === "spacing" && next && para.length === 1 && long(a) && long(b) && a.start > b.start + tol &&
      a.breakable && a.unfinished && b.lower && pitch(i) < pitch(i + 1) * 1.25 && Math.abs(b.start - next.start) < 0.1 * em &&
      Math.abs(a.end - b.end) < 0.1 * em && Math.abs(b.end - next.end) < 0.1 * em;
    if (spaced) why = null;
    // この行の幅の手がかり：同じ段落の行と、次の行と、前後の行のうち始まりがそろうもの
    // （罫線の向こうの行は、別のマス：手がかりにしない）
    const scope = [...para, b];
    const apart = (l: Line) => ruled !== null && (l === chain[i - 1] ? ruled.separates(l, a) : ruled.separates(b, l));
    for (const l of [chain[i - 1], chain[i + 2]]) if (l && !scope.includes(l) && (Math.abs(l.start - a.start) < tol || Math.abs(l.start - b.start) < tol) && !apart(l)) scope.push(l);
    const startsAligned = Math.abs(a.start - b.start) < tol;
    const endsAligned = Math.abs(a.end - b.end) < tol;
    const centered = !startsAligned && !endsAligned && Math.abs((a.start + a.end) / 2 - (b.start + b.end) / 2) < tol;
    // 右寄せ：3行以上の終わりがそろい、始まりがどの隣どうしでもそろわない
    let right = maxOf(scope, (l) => l.end);
    const run = [...para, b];
    const rightAligned =
      run.length >= 3 && run.every((l) => right - l.end < tol) && run.every((l, k) => k === 0 || Math.abs(l.start - run[k - 1]!.start) >= tol);
    // 罫線：2行の間に線があれば、別のマス。両脇に線があれば、マスの幅が行の幅の限り（左の余白と同じだけ、
    // 右の線から離れた位置）
    if (!why && ruled?.separates(a, b)) why = "rule";
    const ca = cellOf(a);
    const cb = cellOf(b);
    const near = (x: number | null, y: number | null) => x !== null && y !== null && Math.abs(x - y) < 0.1 * em;
    const boxed = near(ca.left, cb.left) && near(ca.right, cb.right);
    // 小さな枠（チェックの枠）のすぐ後から始まる行は、新しい項目
    if (!why && ruled && cb.left !== null && b.start - cb.left < 1.5 * b.size && ruled.marker(b, cb.left)) why = "marker";
    // 箇条の印から始まる行も、新しい項目
    if (!why && b.bullet) why = "marker";
    // 2行の脇の線が、2行の間で枝分かれしている：脇が行ごとの枠（記入欄・チェックの枠）に分かれた、短い行どうし
    if (!why && ruled && a.end - a.start < 10 * a.size && b.end - b.start < 10 * b.size) {
      if (near(ca.right, cb.right) && ruled.branches(a, b, ca.right!, true)) why = "branches";
      else if (near(ca.left, cb.left) && ruled.branches(a, b, ca.left!, false)) why = "branches";
    }
    // 行の幅の限り：同じ組みの行の終わり（blockRight。右をそろえない組みでも、行は限りの近くまで埋まる）。
    // 分からず、近くの長い2行の終わりが 0.3em 以内でそろうのでもなければ、frame も見る
    const settled = blockRight(a);
    let width: WidthSource = "lines";
    const widen = (to: number, source: WidthSource) => {
      if (to > right) [right, width] = [to, source];
    };
    if (boxed) widen(ca.right! - (Math.min(a.start, b.start) - ca.left!), "cell");
    else if (settled !== null) widen(settled, "block");
    else {
      let limit = frame(a.start, right);
      // 右の線より先には書けない
      if (ca.right !== null && (limit === null || limit > ca.right - 0.25 * em)) limit = ca.right - 0.25 * em;
      // 同じ高さの先に並ぶ行（隣の欄）の手前まで
      const beyond = neighbours.get(a)?.after?.start ?? null;
      if (beyond !== null && (limit === null || limit > beyond - em)) limit = beyond - em;
      // 終わりのそろう長い2行は、行の幅の限りの手がかり。ただし、同じ所から始まる、同じ大きさのほかの行（同じ欄）が、
      // 次の語を置いてもまだ先まで届くなら、そろったのはたまたまかもしれない（等幅の和文で同じ字数の2行：宛名の会社名と氏名。
      // pdf-editor#43）。欄はもっと広い
      // 手がかりが、そろった2行だけのとき（段落の最初の2行で、その次の行は終わりがそろわない）に限る。3行目も
      // そろうなら、たまたまではない
      const alone = para.length === 1 && !(next && similar(next, b) && Math.abs(next.end - b.end) < 0.3 * b.size);
      const wider = alone && reach(a) > right + need(a, b) + tol;
      if (limit !== null && (wider || scope.filter((l) => long(l) && right - l.end < 0.3 * l.size).length < 2)) widen(limit, "frame");
    }
    // 次の行の最初の語が、この行に収まった（右寄せの行は終わりがそろうので、ここでは分からない）
    if (centered) width = "centered";
    const room = centered ? maxOf(scope, (l) => l.end - l.start) - (a.end - a.start) : right - a.end;
    const slack = (room - need(a, b) - 0.1 * em) / em;
    // ただし、文が続いている（前の行が文の途中で終わり、次の行が小文字で始まる）なら、収まったのに改行したのは
    // 作者が行を折った（題・図の中のことば・狭い欄）か、幅の限りの見立てが広すぎたか。どちらも同じ段落
    // 分けないのは、2行が折り返した行らしく並んでいるとき（始まりか終わりがそろう・中央寄せ）だけ：図の中に
    // 散らばることばは、小文字で始まっても続きではない
    const flows = a.breakable && a.unfinished && b.lower && a.text !== b.text;
    const sentence = flows && (startsAligned || endsAligned || centered);
    const roomy = need(a, b) + 0.1 * em <= room;
    /** 文が続いているので、分けなかった */
    let held = false;
    if (!why && roomy) {
      if (sentence) held = true;
      else why = "room";
    }
    // 表の欄：同じ高さに離れて短い行が並ぶ、短い（10em 未満の）行どうし。罫線で囲まれた同じマスの2行は、並ぶ行も
    // そのマスの中にあるときだけ（隣のマスの行が並ぶのは、マスの中の折り返しでも同じ）
    // （文が続いていれば、欄の中の折り返し）
    if (!why && beside.has(a) && beside.has(b) && (!boxed || (within.has(a) && within.has(b))) && a.end - a.start < 10 * a.size && b.end - b.start < 10 * b.size) {
      if (sentence) held = true;
      else why = "column";
    }
    // 点線で埋めた行（目次・書式の項目の最後の行）
    if (!why && a.leader) why = "leader";
    // 改行できる所のない行（1語だけ）の後の改行は、次の語が入らなかったと分かるのでなければ、意図した改行。
    // 入らなかったと分かるのは：語が長くて行が埋まっている。行の先の罫線（2行に共通で、間にほかの字がない）まで
    // 使っても入らない。中央寄せなら、マスの幅いっぱいに使っても入らない
    if (!why && !a.breakable) {
      const wall = near(ca.right, cb.right) ? ca.right! : null;
      const forced =
        centered && boxed
          ? a.end - a.start + need(a, b) > ca.right! - ca.left!
          : (a.end - a.start > 8 * a.size && right - a.end < need(a, b)) || (!centered && wall !== null && wall - a.end < need(a, b));
      if (!forced) why = "word";
    }
    // 字下げ：本文の行（2行目から）の次が、字下げ・字上げしている（最初の行の字下げとぶら下げは段落の中）
    if (!why && para.length >= 2 && !startsAligned && !centered && !rightAligned) why = "indent";
    // 行末だけでは区別できない欄の並び、欄の中の折り返し。罫線・項目の印などで決めた所は変えない。
    const source = width as WidthSource;
    const guessed = source === "frame" || source === "centered";
    const open =
      why === null ? !!spaced || (!held && ((guessed && !flows) || a.colon)) :
      why === "room" ? guessed && slack < 8 && !a.colon : why === "word";
    const field = (!held || !why) && fieldReading(chain, i, neighbours, beside, {
      why, first: para.length === 1, centered, boxed, sentence, flows, source, settled, slack,
    });
    const reading = field || { split: why !== null, reason: why ?? (held ? "sentence" : "full"), open };
    decisions.push({ a, b, width: source, slack, ...reading });
    if (reading.split) {
      out.push(para);
      para = [b];
    } else para.push(b);
  }
  out.push(para);
  const last = chain[chain.length - 1]!;
  const end = blockRight(last) ?? (para.length >= 2 ? maxOf(para, (l) => l.end) : null);
  // 行ごとの、幅の限りの手がかり（上の「行の幅の限り」と同じ材料：マスの線・同じ組みの行の終わり・見立て）
  const rooms = new Map<Line, LineRoom>();
  // 選択肢にだけ付く問いの位置。隣り合う数字・数式など、ただ同じ字が繰り返す列には使わない。
  const prompts = new Map<string, number>();
  for (const l of chain) if (l.prompt !== undefined) prompts.set(l.text, Math.min(l.prompt, prompts.get(l.text) ?? Infinity));
  for (const l of chain) {
    const c = cellOf(l);
    let limit = frame(l.start, l.end);
    if (c.right !== null && (limit === null || limit > c.right - 0.25 * l.size)) limit = c.right - 0.25 * l.size;
    const beyond = neighbours.get(l)?.after?.start ?? null;
    if (beyond !== null && (limit === null || limit > beyond - l.size)) limit = beyond - l.size;
    // 段間の見立てが、繰り返し収まった答えに食い込むなら、欄間の空きを折半する。
    // 途中に限りを置くと、編集では幅が不明とされ、次の行の文が折り返さずに続く。
    const next = prompts.get(l.text);
    if (limit !== null && limit < l.end && c.right === null && next !== undefined && next > l.end && next - l.end < 2 * l.size) {
      limit = (l.end + next) / 2;
    }
    rooms.set(l, { before: c.left, after: c.right, block: blockRight(l), frame: limit });
  }
  return { paragraphs: out, end, decisions, rooms };
}

/** 同じ高さ（0.3em 以内）に、重ならずに短い（10em 未満の）行が並ぶ行（表の欄・書式の項目）と、そのうち同じマスの中に並ぶもの */
function besideLines(lines: readonly Line[], ruled: RuledFor): { beside: Set<Line>; within: Set<Line> } {
  const out = new Set<Line>();
  /** そのうち、並ぶ行との間に罫線がない（同じマスの中に並ぶ）もの */
  const within = new Set<Line>();
  const order = [...lines].sort((a, b) => a.position - b.position);
  const largest = Math.max(0, maxOf(lines, (l) => l.size));
  for (let i = 0; i < order.length; i++) {
    const a = order[i]!;
    for (let j = i + 1; j < order.length; j++) {
      const b = order[j]!;
      if (b.position - a.position > 0.3 * largest) break;
      if (!same(a.direction, b.direction) || b.position - a.position > 0.3 * Math.max(a.size, b.size)) continue;
      if (Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0) continue;
      const [p, q] = a.start <= b.start ? [a, b] : [b, a];
      const em = Math.max(a.size, b.size);
      const at = (a.position + b.position) / 2;
      const apart = ruled(a.direction)?.crossed(p.end, q.start, at - 0.5 * em, at + 0.5 * em) ?? false;
      if (b.end - b.start < 10 * b.size) (out.add(a), apart || within.add(a));
      if (a.end - a.start < 10 * a.size) (out.add(b), apart || within.add(b));
    }
  }
  return { beside: out, within };
}

/** 同じ高さ（中心の差が 0.5em 以内）で、行の向きの手前と先に並ぶ、最も近い行 */
function rowNeighbours(lines: readonly Line[]): Map<Line, Neighbours> {
  const out = new Map<Line, Neighbours>(lines.map((l) => [l, { before: null, after: null }]));
  const order = [...lines].sort((a, b) => a.position - b.position);
  const largest = Math.max(0, maxOf(lines, (l) => l.size));
  for (let i = 0; i < order.length; i++) {
    const a = order[i]!;
    for (let j = i + 1; j < order.length; j++) {
      const b = order[j]!;
      if (b.position - a.position > 0.5 * largest) break;
      if (!same(a.direction, b.direction) || b.position - a.position > 0.5 * Math.max(a.size, b.size)) continue;
      const [p, q] = a.start <= b.start ? [a, b] : [b, a];
      const [np, nq] = [out.get(p)!, out.get(q)!];
      if (np.after === null || q.start < np.after.start) np.after = q;
      if (nq.before === null || p.end > nq.before.end) nq.before = p;
    }
  }
  return out;
}

/**
 * 右から左に読む行の字（字 → その行の向き）。右から左の文字がなければ null。
 *
 * 行の読む向きは、行の字だけでは決まらない（ヘブライ語の段落の中の、URL ばかりの行は右から左。英語の段落の中の、
 * ヘブライ語の語を含む行は左から右）。見ている人は、組み（ブロック）で読む：どの文字が多いかと、上下の行とどちらの
 * 端がそろっているか。そこで行（同じ高さの断片をまとめたもの）ごとに、
 * - 自分の語：右から左の字の語と左から右の字の語の、多いほうへ（片方だけなら 3、混ざっていれば 1〜3、同じ数か
 *   どちらもなければ 0）
 * - 上下に隣り合う行：その行の読み始めの側（右から左なら右端）がそろっていれば、その向きへ（そちらの端だけが
 *   そろえば 2、両端ともそろえば 1）
 * - 強い字のない行（数だけ・記号だけ）は、同じ高さに並ぶ最も近い行からも 1
 * を足して、多いほうに決める（決まらなくなるまで、4回まで）。それでも決まらない行は、層の字の多いほうの向き。
 */
function rightToLeft(layer: readonly Glyph[], chars: readonly TextChar[], gapLimit: number, ruled: RuledFor): Map<Glyph, Vector> | null {
  if (!layer.some(rightToLeftChar)) return null;
  const rows = mergeRows(fragments(layer, gapLimit, ruled), chars, ruled);
  const placed = rows.map((b) => ({ direction: b.dir, size: b.size, start: b.start, end: b.end, position: b.position }));
  const index = new Map(placed.map((l, i) => [l, i]));
  const { next, prev } = link(placed);
  // 自分の語：字の数でなく語の数で比べる（長い URL・メールアドレスは、1語）
  const own = rows.map((b) => {
    let r = 0;
    let l = 0;
    let word = 0;
    const close = () => {
      if (word > 0) r++;
      else if (word < 0) l++;
      word = 0;
    };
    const at = (g: Glyph) => extent(g, b.dir);
    let prev: Glyph | null = null;
    for (const g of [...b.glyphs].sort((p, q) => at(p)[0] - at(q)[0])) {
      if (g.duplicate) continue;
      if (!g.ink || (prev && at(g)[0] - at(prev)[1] > 0.25 * Math.max(prev.size, g.size))) close();
      if (!g.ink) continue;
      if (rightToLeftChar(g)) word++;
      else if (g.bidi === BIDI_L) word--;
      prev = g;
    }
    close();
    return { r, l, weight: r + l === 0 ? 0 : (1 + (2 * Math.abs(r - l)) / (r + l)) * Math.sign(r - l) };
  });
  // 同じ高さに並ぶ、最も近い行
  const beside: number[][] = rows.map(() => []);
  {
    const nearest = rows.map(() => ({ before: Infinity, after: Infinity, b: -1, a: -1 }));
    rowPairs(rows, (p, q, gap) => {
      if (gap < nearest[p]!.after) [nearest[p]!.after, nearest[p]!.a] = [gap, q];
      if (gap < nearest[q]!.before) [nearest[q]!.before, nearest[q]!.b] = [gap, p];
    });
    nearest.forEach((n, i) => {
      if (n.b >= 0) beside[i]!.push(n.b);
      if (n.a >= 0) beside[i]!.push(n.a);
    });
  }
  let state = own.map((o) => Math.sign(o.weight));
  for (let round = 0; round < 4; round++) {
    const after = state.map((cur, i) => {
      let score = own[i]!.weight;
      const a = placed[i]!;
      for (const n of [prev[i], next[i]]) {
        if (!n) continue;
        const j = index.get(n)!;
        if (state[j] === 0) continue;
        const tol = 0.5 * Math.max(a.size, n.size);
        const starts = Math.abs(a.start - n.start) < tol;
        const ends = Math.abs(a.end - n.end) < tol;
        // 隣の行の読み始めの側がそろっているか
        const lead = state[j]! > 0 ? ends : starts;
        const other = state[j]! > 0 ? starts : ends;
        if (lead) score += state[j]! * (other ? 1 : 2);
      }
      if (own[i]!.weight === 0) for (const j of beside[i]!) score += state[j]!;
      return score === 0 ? cur : Math.sign(score);
    });
    if (after.every((v, i) => v === state[i])) break;
    state = after;
  }
  let lean = 0;
  rows.forEach((_, i) => (lean += state[i]! * (own[i]!.r + own[i]!.l)));
  const out = new Map<Glyph, Vector>();
  rows.forEach((b, i) => {
    if (state[i]! > 0 || (state[i] === 0 && lean > 0)) for (const g of b.glyphs) out.set(g, b.dir);
  });
  return out.size > 0 ? out : null;
}

/**
 * 右から左に読む行の字を、鏡に映す：行の向き d に垂直な（原点を通る）線で折り返し、行の向きの位置の符号を変える。
 * 字の座標軸は変えない（鏡の中でも、字は左から右へ進む行に並ぶ）。コンテンツの順は、同じ高さに左から右へ続けて
 * 描いたひと続き（見える順に描いた行）ごとに逆にする：鏡の中では、読む順に描いた行になる。右から左へ描いた字
 * （読む順に描いた行）は、鏡の中で左から右へ進むので、そのまま。返す字は、鏡の中のコンテンツの順。
 */
function reflect(rtl: ReadonlyMap<Glyph, Vector>): Glyph[] {
  const out: Glyph[] = [];
  let run: Glyph[] = [];
  let last: { at: number; position: number; size: number; d: Vector } | null = null;
  const flush = () => {
    const orders = run.map((g) => g.order).reverse();
    run.forEach((g, k) => {
      const d = rtl.get(g)!;
      const flip = (p: Vector): Vector => {
        const t = 2 * dot(p, d);
        return [p[0] - t * d[0], p[1] - t * d[1]];
      };
      const corners: number[] = [];
      for (let i = 0; i < g.corners.length; i += 2) corners.push(...flip([g.corners[i]!, g.corners[i + 1]!]));
      out.push({ ...g, order: orders[k]!, corners, axis: null, range: null, center: flip(g.center) });
    });
    run = [];
    last = null;
  };
  // Map は入れた順（行ごと）なので、コンテンツの順に並べ直す
  for (const g of [...rtl.keys()].sort((x, y) => x.index - y.index)) {
    const d = rtl.get(g)!;
    if (g.ink && !g.duplicate) {
      const at = extent(g, d)[0];
      const position = dot(g.center, clockwise(d));
      if (last && (!same(last.d, d) || Math.abs(position - last.position) > 0.5 * Math.max(last.size, g.size) || at < last.at - 0.01 * g.size)) flush();
      last = { at, position, size: g.size, d };
    } else if (last && !same(last.d, d)) flush();
    run.push(g);
  }
  flush();
  return out.sort((x, y) => x.order - y.order);
}

export interface LayoutOptions {
  /** ページの範囲（ユーザー空間の矩形 [x0, y0, x1, y1]。CropBox など）。行の幅が字から分からないときの手がかり */
  readonly bounds?: readonly [number, number, number, number];
  /**
   * ページに描いた図形（TextExtractor の PageText.shapes）。罫線・枠・塗りを、欄・マスの境目として読む。
   * 字と同じ層（ページの内容・注釈ごとの外観）の図形だけを使う。記入欄（Widget）の図形は、ページの字にも使う
   */
  readonly shapes?: readonly PageShape[];
  /**
   * 推定に使う字（chars の添字）。なければ、すべて。字の添字を変えずに、一部の字だけで推定する（ページを分けてある
   * ページの、ページごとの推定：edit/pages.ts）
   */
  readonly only?: (index: number) => boolean;
}

// 行・段落の推定には、周りの行・重ね書き・欄外まで影響するので、毎回すべての字を渡す。
// その手前、字そのものの外形だけを、前回と実際に同じ行列・字形のときに使い回す。
// 先頭からの位置と末尾からの位置は候補を見つける手掛かりにすぎない。
type Reads = Map<readonly number[], { readonly b: Building; readonly line: Line }>;
const measured = new WeakMap<object, { chars: readonly TextChar[]; forms: (Glyph | null)[]; reads: Reads }>();

// 行が決まってから、その行だけで決まる読み（間の空白・語・行末など）を使い回す。
// 方向・見出しの印・重ね書きまで、同じ字形が同じ順で並ぶと確かめてから。
// 鏡の中の行や括弧の向きを周囲から決める行は、この表には入れない。
function readAgain(last: Reads | undefined, b: Building): Line | null {
  const head = b.glyphs[0];
  if (!last || !head) return null;
  const prior = last.get(head.corners);
  if (!prior) return null;
  const { b: a, line } = prior;
  if (a.glyphs.length !== b.glyphs.length || a.item !== b.item || a.paged !== b.paged || !Object.is(a.prompt, b.prompt) ||
      !Object.is(a.dir[0], b.dir[0]) || !Object.is(a.dir[1], b.dir[1]) || !Object.is(a.size, b.size) ||
      !Object.is(a.start, b.start) || !Object.is(a.end, b.end) || !Object.is(a.position, b.position)) return null;
  const delta = head.index - a.glyphs[0]!.index;
  for (let k = 0; k < b.glyphs.length; k++) {
    const x = a.glyphs[k]!, y = b.glyphs[k]!;
    if (x.corners !== y.corners || x.duplicate !== y.duplicate || x.index + delta !== y.index || x.order + delta !== y.order) return null;
  }
  const shift = (i: number) => i + delta;
  return {
    ...line, direction: b.dir, chars: line.chars.map(shift), gaps: line.gaps.map(shift),
    first: shift(line.first), last: shift(line.last), begin: shift(line.begin),
  };
}

function formsOf(chars: readonly TextChar[], owner: object | undefined, reads: Reads | undefined): Glyph[] {
  const last = owner && measured.get(owner);
  const forms: (Glyph | null)[] = [];
  const glyphs: Glyph[] = [];
  const delta = last ? last.chars.length - chars.length : 0;
  let prior = -1;
  const check = last ? { left: Infinity, right: -Infinity, low: Infinity, high: -Infinity, near: 0 } : null;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    let g: Glyph | null = null;
    let stable = false;
    if (last) {
      const j = c.matrix === last.chars[i]?.matrix ? i : i + delta;
      const previous = last.chars[j];
      if (previous && c.matrix === previous.matrix && c.advance === previous.advance && c.font === previous.font && c.glyph === previous.glyph && c.text === previous.text) {
        const known = last.forms[j];
        // 位置を基にした重ね書きの相手は、この版で改めて決める。前回の行やその番号は持ち越さない。
        if (known) {
          // 以前の判定で重ね書きではなかった字を、同じ順で取り出せたところだけ。
          // 以前に重ね書きだった字は、相手が消えたかもしれない。
          stable = known.duplicateOf === null && j > prior;
          if (stable) prior = j;
          g = { ...known, index: i, order: i, duplicate: false, duplicateOf: null };
        }
      }
    }
    g ??= glyphOf(c, i);
    if (owner) forms.push(g);
    if (g) {
      glyphs.push(g);
      if (check) {
        check.near = Math.max(check.near, DUPLICATE_DISTANCE * g.size);
        if (!stable) {
          check.left = Math.min(check.left, g.center[0]);
          check.right = Math.max(check.right, g.center[0]);
          check.low = Math.min(check.low, g.center[1]);
          check.high = Math.max(check.high, g.center[1]);
        }
      }
    }
  }
  markDuplicates(chars, glyphs, check);
  if (owner && reads) measured.set(owner, { chars: chars.slice(), forms, reads });
  return glyphs;
}

/**
 * 字の並びから行と段落を推定する。chars はページの字（TextExtractor の順）か、そのうち使う側が選んだもの。
 * 大きさの分からない字（行列が退化したもの）は、どの行にも入らない。
 */
export function layoutText(chars: readonly TextChar[], options: LayoutOptions = {}): TextLayout {
  // 一部の字だけで推定するときは、前回の読みを使い回さない（別の字の組の読み）
  const owner = options.only ? undefined : measuredBy.get(chars);
  if (owner) measuredBy.delete(chars);
  const last = owner && measured.get(owner)?.reads;
  const reads: Reads | undefined = owner ? new Map() : undefined;
  const only = options.only;
  const glyphs = only ? formsOf(chars, owner, reads).filter((g) => only(g.index)) : formsOf(chars, owner, reads);
  // 注釈の外観は、ページの内容とも、注釈どうしでも、別の層。図形も同じ：その層の字には、その層の図形だけが罫線
  // （ページの上に重ねた注釈の枠・印は、ページの文を区切らない）。ただし記入欄（Widget）の図形は書式の一部で、
  // ページの字にも罫線になる
  const layerOf = (s: { annotation: TextChar["source"]["annotation"]; fromAnnotation: boolean }) => (s.fromAnnotation ? `a${s.annotation ? `${s.annotation.num} ${s.annotation.gen}` : ""}` : "p");
  const layers = new Map<string, Glyph[]>();
  for (const g of glyphs) {
    const key = layerOf(chars[g.index]!.source);
    const list = layers.get(key);
    if (list) list.push(g);
    else layers.set(key, [g]);
  }
  const shapes = new Map<string, PageShape[]>();
  const give = (key: string, shape: PageShape) => {
    if (!layers.has(key)) return;
    const list = shapes.get(key);
    if (list) list.push(shape);
    else shapes.set(key, [shape]);
  };
  for (const shape of options.shapes ?? []) {
    give(layerOf(shape), shape);
    if (shape.fromAnnotation && shape.widget) give("p", shape);
  }
  const paragraphs: { lines: Line[]; first: number }[] = [];
  const decisions: Decision[] = [];
  const roomOf = new Map<Line, LineRoom>();
  for (const [name, layer] of layers) {
    // 行の向き（1° ごと）ごとの罫線。その向きを最初に使うときに求める。向きの数には上限を置く（字ごとに向きの違う
    // ページで、図形を向きの数だけ読み直さない）：超えた向きの行は、罫線なしで推定する
    const own = shapes.get(name) ?? [];
    const ruledIn = (mirror: boolean): RuledFor => {
      const rules = new Map<string, Ruled | null>();
      return (d) => {
        if (own.length === 0) return null;
        const key = dirKey(d);
        let r = rules.get(key);
        if (r === undefined) {
          const found = rules.size < MAX_RULED_DIRECTIONS ? new Ruled(own, d, options.bounds, mirror) : null;
          rules.set(key, (r = found && !found.empty ? found : null));
        }
        return r;
      };
    };
    const ruled = ruledIn(false);
    // 語の間に空白の字を書く文書か
    const spaces = layer.filter((g) => !g.ink).length;
    const gapLimit = spaces >= 0.05 * (layer.length - spaces) ? 0.8 : 1.5;
    // 右から左に読む行は、鏡に映して（行の向きの位置の符号を変えて）、左から右に読む行と同じ規則で読む。鏡の中と外は
    // 別の組み：行も段落も、またがない
    const rtl = rightToLeft(layer, chars, gapLimit, ruled);
    const worlds = rtl
      ? [
          { glyphs: layer.filter((g) => !rtl.has(g)), ruled, mirror: false },
          { glyphs: reflect(rtl), ruled: ruledIn(true), mirror: true },
        ]
      : [{ glyphs: layer, ruled, mirror: false }];
    const scanned = worlds.map((w) =>
      mergeLines(fragments(w.glyphs, gapLimit, w.ruled), chars, w.ruled, w.mirror).map((b) => {
        const known = !w.mirror && readAgain(last, b);
        if (!known) return scan(b, chars, w.mirror);
        reads!.set(b.glyphs[0]!.corners, { b, line: known });
        return known;
      }),
    );
    const shaped = bracketsShaped(scanned.flat());
    worlds.forEach((w, k) => {
      const lines = scanned[k]!.map((s) => {
        if (!("seen" in s)) return s;
        const line = finish(s, chars, shaped);
        const head = s.b.glyphs[0];
        if (reads && !s.seen && head) reads.set(head.corners, { b: s.b, line });
        return line;
      });
      arrange(lines, w.ruled, w.mirror);
    });
  }
  /** 行（1つの層の、鏡の中か外）を段落にまとめる */
  function arrange(lines: Line[], ruled: RuledFor, mirror: boolean): void {
    const { next, prev } = link(lines);
    const index = new Map(lines.map((l, i) => [l, i]));
    const { beside, within } = besideLines(lines, ruled);
    const neighbours = rowNeighbours(lines);
    const byStart = [...lines].sort((x, y) => x.start - y.start);
    const reach = (a: Line): number => {
      let out = -Infinity;
      for (let k = lowerBound(byStart, (l) => l.start, a.start - 0.5 * a.size); k < byStart.length && byStart[k]!.start < a.start + 0.5 * a.size; k++) {
        const l = byStart[k]!;
        if (same(l.direction, a.direction) && Math.max(l.size, a.size) <= 1.15 * Math.min(l.size, a.size)) out = Math.max(out, l.end);
      }
      return out;
    };
    // 向きごとの、最も手前に始まる行の始まり（ページの余白の手がかり）
    const margins = new Map<string, number>();
    for (const l of lines) {
      const key = dirKey(l.direction);
      margins.set(key, Math.min(margins.get(key) ?? Infinity, l.start));
    }
    // 段落ごとに：連なりの最初の段落か、最後の段落なら最後の行の幅の限り
    const found: { lines: Line[]; head: boolean; end: number | null | undefined; first: number; last: number }[] = [];
    /** 行 → その連なり（最初の行の番号） */
    const chainOf = new Map<Line, number>();
    lines.forEach((l, i) => {
      if (prev[i]) return;
      const chain = [l];
      for (let n = next[i]; n; n = next[index.get(n)!]) chain.push(n);
      for (const c of chain) chainOf.set(c, i);
      const { paragraphs: parts, end, decisions: made, rooms } = paragraphsOf(chain, frameOf(chain, lines, options.bounds, margins, mirror), beside, within, neighbours, ruled(l.direction), reach);
      decisions.push(...made);
      for (const [line, room] of rooms) roomOf.set(line, room);
      parts.forEach((p, k) =>
        found.push({ lines: p, head: k === 0, end: k === parts.length - 1 ? end : undefined, first: minOf(p, (l) => l.first), last: maxOf(p, (l) => l.last) }),
      );
    });
    /** 行が、罫線で閉じたマスの最後（after）・最初の行か */
    const closed = (l: Line, after: boolean) => {
      const r = ruled(l.direction);
      if (!r) return false;
      const { left, right } = r.cell(l);
      const n = neighbours.get(l)!;
      if (left === null || right === null || (n.before !== null && n.before.end > left) || (n.after !== null && n.after.start < right)) return false;
      const lid = r.lid(l.position, left, right, after);
      if (lid === null) return false;
      const [lo, hi] = after ? [l.position, lid] : [lid, l.position];
      return !lines.some((o) => o !== l && same(o.direction, l.direction) && o.position > lo && o.position < hi && o.start < right && o.end > left);
    };
    // 段をまたぐ段落：連なりの最後の行が埋まっていて、コンテンツの順で次の段落（この段落の字をすべて描いた後に
    // 始まる）が別の連なりの最初（上か右に始まり、字下げせず、大きさが同じ）なら、続き
    found.sort((a, b) => a.first - b.first);
    // （間にある大きさの違う段落、たとえば脚注・ページ番号は飛ばす）
    const similar = (a: Line, b: Line) => Math.max(a.size, b.size) <= 1.15 * Math.min(a.size, b.size);
    // 段落の書体：いちばん多くの字を描く書体の系統（太さ・傾きの違いは同じ系統）。段をまたいで続く段落は、書体が
    // 変わらない（右の段が別の書体の別の文章なら、続きではない：監査役の pdf-editor#3）
    const faceOf = (ls: readonly Line[]): string => {
      const count = new Map<string, number>();
      for (const l of ls) {
        for (const i of l.chars) {
          const c = chars[i];
          if (!c || /^\s*$/u.test(c.text)) continue;
          const key = typefaceKey(c.font.name);
          count.set(key, (count.get(key) ?? 0) + 1);
        }
      }
      let [best, most] = ["", 0];
      for (const [key, n] of count) if (n > most) [best, most] = [key, n];
      return best;
    };
    for (let i = 0; i < found.length; i++) {
      const p = found[i]!;
      for (;;) {
        const a = p.lines[p.lines.length - 1]!;
        let j = i + 1;
        while (j < found.length && j <= i + 3 && !similar(a, found[j]!.lines[0]!)) j++;
        const q = found[j];
        if (!q || !similar(a, q.lines[0]!)) break;
        const b = q.lines[0]!;
        const em = Math.max(a.size, b.size);
        const indented = q.lines.length >= 2 && b.start - q.lines[1]!.start > 0.5 * em;
        const elsewhere = b.position < a.position || b.start >= a.end;
        if (p.end === undefined || p.end === null || !q.head || q.first < p.last || indented || !elsewhere || a.leader || !same(a.direction, b.direction)) break;
        // 同じ連なりの上の行へは続かない（連なりの中で、もう分けると決めている）
        if (chainOf.get(a) === chainOf.get(b)) break;
        const slack = (p.end - a.end - need(a, b) - 0.1 * em) / em;
        const decide = (split: boolean, reason: BreakReason) =>
          decisions.push({ a, b, split, reason, width: "block", slack, open: reason === "continued" || reason === "column" });
        // 罫線で閉じたマス（両脇と、行の先に線があり、線までに字がない）の中の字は、マスの外へ続かない
        if (closed(a, true) || closed(b, false)) {
          decide(true, "rule");
          break;
        }
        const [fa, fb] = [faceOf(p.lines), faceOf(q.lines)];
        if (fa !== "" && fb !== "" && fa !== fb) {
          decide(true, "typeface");
          break;
        }
        if (need(a, b) + 0.1 * em <= p.end - a.end) {
          decide(true, "room");
          break;
        }
        // 正確に中央でそろうごく短い2行は、段の本文よりもその場所に付いたラベルに見える。
        // 段落の行ごとに1語ずつ並ぶ、隣の欄の印・番号は、本文の次の段ではない。
        const first = p.lines[0]!;
        const other = neighbours.get(a)?.after;
        const lane = q.lines.length === 1 && p.lines.length >= 2 && neighbours.get(first)?.after === b && other && other !== b &&
          !b.breakable && !other.breakable && Math.abs(other.start - b.start) < 0.15 * em && other.end - other.start < 10 * em;
        if (b.end - b.start < 10 * em && (lane || (p.lines.length === 2 && centeredPair(first, a)))) {
          decide(true, "column");
          break;
        }
        decide(false, "continued");
        p.lines.push(...q.lines);
        p.end = q.end;
        p.last = Math.max(p.last, q.last);
        found.splice(j, 1);
      }
      // 段落の順は、コンテンツで最初の字が出る順（鏡の中の順でなく、元の添字）
      paragraphs.push({ lines: p.lines, first: minOf(p.lines, (l) => l.begin) });
    }
  }
  paragraphs.sort((a, b) => a.first - b.first);
  // 鏡に映した行は、元の向きに戻す（字の順と範囲が逆）
  const strip = (l: Line): TextLine =>
    l.rtl
      ? { chars: [...l.chars].reverse(), text: l.text, rtl: true, direction: l.direction, size: l.size, start: -l.end, end: -l.start, position: l.position, gaps: l.gaps }
      : { chars: l.chars, text: l.text, rtl: false, direction: l.direction, size: l.size, start: l.start, end: l.end, position: l.position, gaps: l.gaps };
  // 幅の限りの手がかりも、鏡に映した行では元の向きに戻す
  const back = (v: number | null) => (v === null ? null : -v);
  const rooms = new Map<TextLine, LineRoom>();
  const result = paragraphs.map((p) => ({
    lines: p.lines.map((l) => {
      const line = strip(l);
      const room = roomOf.get(l);
      if (room) rooms.set(line, l.rtl ? { before: back(room.before), after: back(room.after), block: back(room.block), frame: back(room.frame) } : room);
      return line;
    }),
  }));
  const order = new Map(paragraphs.flatMap((p) => p.lines).map((l, i) => [l, i]));
  const breaks = decisions
    .map((d): TextBreak => ({ after: order.get(d.a)!, before: order.get(d.b)!, split: d.split, reason: d.reason, width: d.width, slack: d.slack, open: d.open }))
    .sort((x, y) => x.before - y.before || x.after - y.after);
  const duplicates = new Map<number, number>();
  for (const g of glyphs) if (g.duplicateOf !== null) duplicates.set(g.index, g.duplicateOf);
  return { lines: result.flatMap((p) => p.lines), paragraphs: result, breaks, duplicates, rooms };
}

/**
 * 連なりの行の終わりの限り：同じ高さの範囲で右（行の向きの先）に並ぶ行があれば、そのうち最も近いものの始まりの
 * 2em 手前（段の間）。なければ、行の始まりの側の余白と同じだけ、ページの端から離れた位置（ページの範囲が分かるとき）。
 */
function frameOf(
  chain: readonly Line[],
  lines: readonly Line[],
  bounds: LayoutOptions["bounds"],
  margins: ReadonlyMap<string, number>,
  mirror: boolean,
): (start: number, right: number) => number | null {
  const d = chain[0]!.direction;
  const size = maxOf(chain, (l) => l.size);
  const top = minOf(chain, (l) => l.position) - 0.5 * size;
  const bottom = maxOf(chain, (l) => l.position) + 0.5 * size;
  const end = maxOf(chain, (l) => l.end);
  let beside = Infinity;
  for (const l of lines) if (same(l.direction, d) && l.position >= top && l.position <= bottom && l.start >= end && l.start < beside) beside = l.start;
  if (beside < Infinity) return () => beside - 2 * size;
  if (!bounds) return () => null;
  const [x0, y0, x1, y1] = bounds;
  // 鏡に映した行では、ページの範囲も映す
  const along = [dot([x0, y0], d), dot([x1, y0], d), dot([x0, y1], d), dot([x1, y1], d)].map((v) => (mirror ? -v : v));
  const lo = Math.min(...along);
  const hi = Math.max(...along);
  // 行の始まりの側の余白と同じだけ離れた位置。それが行の終わりより手前なら（ページの右側の組み）、ページで最も
  // 左に始まる行の余白から
  const margin = (margins.get(dirKey(d)) ?? lo) - lo;
  return (start, right) => {
    const mirror = hi - (start - lo);
    return mirror > right ? mirror : hi - margin;
  };
}

/**
 * 別の読み方：切れ目の判断を changes（breaks の添字 → 分けるか）のとおりに変えたときの、行と段落。
 * 推定し直さない：変えた切れ目だけが変わり、ほかの切れ目はそのまま（ユーザーがひと手間で切り替えたとき、ほかの所が
 * 動かない）。行（TextLine）は同じもので、順は新しい段落の順。breaks は並びも添字も元のままで、行の添字
 * （after・before）と split だけが新しい読み方のもの（続けて別の切れ目を変えるときも、同じ添字が使える）。
 * 範囲の外の添字・今と同じ判断は、何も変えない。
 */
export function rebreakText(layout: TextLayout, changes: ReadonlyMap<number, boolean>): TextLayout {
  const lines = layout.lines;
  const split = layout.breaks.map((b, k) => changes.get(k) ?? b.split);
  // つないだ切れ目でつながる行の集まりが段落。その中の行の順は、前から続いていない行から、続く行をたどった順
  // （行 → 続く行は breaks の順。どの行にも前の行があるひと回りは、最初の行から）
  const parent = lines.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const next = new Map<number, number[]>();
  const continued = new Set<number>();
  layout.breaks.forEach((b, k) => {
    if (split[k] || b.after === b.before || b.after < 0 || b.before < 0 || b.after >= lines.length || b.before >= lines.length) return;
    const list = next.get(b.after);
    if (list) list.push(b.before);
    else next.set(b.after, [b.before]);
    continued.add(b.before);
    parent[find(b.before)] = find(b.after);
  });
  const seen = new Uint8Array(lines.length);
  const byGroup = new Map<number, number[]>();
  const walk = (start: number) => {
    if (seen[start]) return;
    const root = find(start);
    let group = byGroup.get(root);
    if (!group) byGroup.set(root, (group = []));
    const stack = [start];
    while (stack.length > 0) {
      const i = stack.pop()!;
      if (seen[i]) continue;
      seen[i] = 1;
      group.push(i);
      const after = next.get(i);
      if (after) for (let k = after.length - 1; k >= 0; k--) stack.push(after[k]!);
    }
  };
  for (let i = 0; i < lines.length; i++) if (!continued.has(i)) walk(i);
  for (let i = 0; i < lines.length; i++) walk(i);
  const groups = [...byGroup.values()];
  // 段落の順は、コンテンツで最初の字が出る順（layoutText と同じ）
  const first = lines.map((l) => {
    let min = Infinity;
    for (const c of l.chars) if (c < min) min = c;
    return min;
  });
  const keyed = groups.map((g) => ({ lines: g, first: g.reduce((m, i) => Math.min(m, first[i]!), Infinity) }));
  keyed.sort((a, b) => a.first - b.first);
  const place = new Map<number, number>();
  for (const g of keyed) for (const i of g.lines) place.set(i, place.size);
  const paragraphs = keyed.map((g) => ({ lines: g.lines.map((i) => lines[i]!) }));
  const breaks = layout.breaks.map((b, k): TextBreak => ({ ...b, after: place.get(b.after) ?? b.after, before: place.get(b.before) ?? b.before, split: split[k]! }));
  return { lines: paragraphs.flatMap((p) => p.lines), paragraphs, breaks, duplicates: layout.duplicates, rooms: layout.rooms };
}

/**
 * 使う側の知っている行と段落を、推定した読み方に当てる。groups の各組は1つの段落で、その行（字の添字の集まり。
 * 左から右に読む行）の並び。使う側が自分で組んだ行（src/edit/ の段落の組み直し）は、どの字がどの行かを知っている：
 * 推定は、語の間を広げた行を欄の並びと読んだり、行の終わりの空白の先の隣の字・重ねて描かれた別の行の字と
 * 1行に読んだりする。
 * - 組の行は、その字だけの1行になる（推定の行が同じ字だけなら、その行のまま）。組は、その行だけの段落で、
 *   場所は、組の字のある最初の行のあった所。推定がどの行にも入れなかった字（前の行に戻って描いた空白など）も、
 *   組の行の字。
 * - 組の字を除いて残った字は、別の行（1行だけの段落）：組の字の手前と先に分かれて残れば、別々の行。
 * - 組の字のあった段落は、その前後で分かれる。
 * - follows[g] が true の組は、前の組（groups[g - 1]）のすぐ後ろに続く段落（1つの段落を分けてできた段落の並び）。
 *   続く組は、ひとまとまりで、そのどれかの字のある最初の行のあった所に、渡した順で並ぶ（推定の読む順は、
 *   内容の順にもよる：行を下から描いた文書では、分けた後ろの段落が、前の段落より先に読まれてしまう）。
 * 返すのは、新しい読み方と、組の行ごとの行（字が1つも行になければ null）。当てる組がなければ、渡した layout のまま。
 */
export function relineText(
  layout: TextLayout,
  chars: readonly TextChar[],
  groups: readonly (readonly (readonly number[])[])[],
  follows: readonly boolean[] = [],
): { layout: TextLayout; rows: (TextLine | null)[][] } {
  /** 字 → 行（rows の通し番号） */
  if (groups.length === 0) return { layout, rows: [] };
  // 字の番号はこのページの chars の添字。組みの行の番号 + 1 を記し、0 はどの行にもない字。
  const owner = new Int32Array(chars.length);
  let any = false;
  const rows: { group: number; chars: number[]; line: TextLine | null }[] = [];
  groups.forEach((group, g) => {
    for (const row of group) {
      const id = rows.length;
      const own: number[] = [];
      for (const c of row) {
        if (owner[c] !== 0) continue; // 範囲外の番号も除く
        owner[c] = id + 1;
        any = true;
        own.push(c);
      }
      rows.push({ group: g, chars: own, line: null });
    }
  });
  const result = () => {
    const out: (TextLine | null)[][] = groups.map(() => []);
    for (const r of rows) out[r.group]!.push(r.line);
    return out;
  };
  if (!any) return { layout, rows: result() };

  const along = (c: number, d: Vector) => chars[c]!.matrix[4] * d[0] + chars[c]!.matrix[5] * d[1];
  const blank = (c: number) => chars[c]!.text !== "" && chars[c]!.text.trim() === "";
  /** 字の並び（見える順）から、行を作る。gaps は、元の行の「語の区切り」のうち、前の字も同じ行に残ったもの */
  const make = (list: readonly number[], gaps: readonly number[], like: TextLine): TextLine => {
    const d = like.direction;
    const gap = new Set(gaps);
    let start = Infinity;
    let end = -Infinity;
    let text = "";
    for (const c of list) {
      if (!layout.duplicates.has(c)) text += (gap.has(c) ? " " : "") + chars[c]!.text;
      if (blank(c)) continue;
      const a = along(c, d);
      const b = a + chars[c]!.advance[0] * d[0] + chars[c]!.advance[1] * d[1];
      start = Math.min(start, a, b);
      end = Math.max(end, a, b);
    }
    if (!(start <= end)) [start, end] = [like.start, like.end];
    return { chars: [...list], text: text.replace(/\s+/gu, " ").trim(), rtl: false, direction: d, size: like.size, start, end, position: like.position, gaps: [...gaps] };
  };

  /** 推定が、どれかの行に入れた字 */
  const lined = new Uint8Array(chars.length);
  // 推定の行ごとに、字を、組の行のものと、残りに分ける
  const parts = rows.map(() => [] as { line: TextLine; chars: number[]; gaps: number[] }[]);
  const rest = new Map<TextLine, { chars: number[]; gaps: number[] }>();
  /** 推定の行 → その字のある組の行（字の出てくる順） */
  const touched = new Map<TextLine, number[]>();
  for (const line of layout.lines) {
    // すべての字の持ち主が同じなら、この行を字ごとに分解して探し直す必要はない。
    const owner0 = line.chars.length ? owner[line.chars[0]!] : 0;
    let mixed = false;
    for (const c of line.chars) {
      lined[c] = 1;
      if (owner[c] !== owner0) mixed = true;
    }
    if (line.rtl || (!mixed && !owner0)) continue;
    const gap = new Set(line.gaps);
    if (!mixed && owner0) {
      const id = owner0 - 1;
      const gaps = gap.size ? line.chars.filter((c, i) => i > 0 && gap.has(c)) : [];
      parts[id]!.push({ line, chars: [...line.chars], gaps });
      touched.set(line, [id]);
      continue;
    }
    const ids: number[] = [];
    const free = { chars: [] as number[], gaps: [] as number[] };
    let before: number | undefined;
    for (const c of line.chars) {
      const id = owner[c]! - 1;
      // 語の区切りは、前の字が同じ側に残ったときだけ
      const kept = gap.has(c) && before !== undefined && owner[before] === owner[c];
      if (id < 0) {
        free.chars.push(c);
        if (kept) free.gaps.push(c);
      } else {
        let part = parts[id]!.find((x) => x.line === line);
        if (!part) {
          parts[id]!.push((part = { line, chars: [], gaps: [] }));
          ids.push(id);
        }
        part.chars.push(c);
        if (kept) part.gaps.push(c);
      }
      before = c;
    }
    touched.set(line, ids);
    if (free.chars.length > 0) rest.set(line, free);
  }
  if (touched.size === 0) return { layout, rows: result() };

  const rooms = new Map<TextLine, LineRoom>();
  /** 組の行を除いて残った字の行（推定の行ごと） */
  const pieces = new Map<TextLine, TextLine[]>();
  for (const [line, ids] of touched) {
    const free = rest.get(line);
    const room = layout.rooms.get(line);
    if (!free) continue;
    // 組の字の範囲（この行の中）。残りの字が、その手前と先にだけあれば、別々の行
    const d = line.direction;
    let lo = Infinity;
    let hi = -Infinity;
    for (const id of ids) {
      for (const c of parts[id]!.find((x) => x.line === line)!.chars) {
        if (blank(c)) continue;
        lo = Math.min(lo, along(c, d));
        hi = Math.max(hi, along(c, d));
      }
    }
    const ink = free.chars.filter((c) => !blank(c));
    const inside = ink.some((c) => along(c, d) > lo && along(c, d) < hi);
    const sides = inside || !(lo <= hi) ? [free.chars] : [free.chars.filter((c) => along(c, d) <= lo), free.chars.filter((c) => along(c, d) > lo)];
    const made: TextLine[] = [];
    sides.forEach((list, n) => {
      if (!list.some((c) => !blank(c))) return;
      const member = new Set(list);
      const piece = make(list, free.gaps.filter((c) => member.has(c) && c !== list[0]), line);
      made.push(piece);
      const first = sides.length === 2 && n === 0;
      rooms.set(piece, {
        before: sides.length === 1 || first ? (room?.before ?? null) : null,
        after: first ? null : (room?.after ?? null),
        block: null,
        frame: first && Number.isFinite(lo) ? lo - 2 * line.size : (room?.frame ?? null),
      });
    });
    pieces.set(line, made);
  }

  // 組の行
  rows.forEach((row, id) => {
    const from = parts[id]!;
    if (from.length === 0) return;
    const main = from.reduce((a, b) => (b.chars.length > a.chars.length ? b : a)).line;
    /** 推定が、どの行にも入れなかった字 */
    const strays = row.chars.filter((c) => !lined[c]);
    if (from.length === 1 && strays.length === 0 && !rest.has(main) && touched.get(main)!.length === 1 && main.chars.length === from[0]!.chars.length) {
      // 推定の行が、同じ字だけ：その行のまま
      row.line = main;
      const room = layout.rooms.get(main);
      if (room) rooms.set(main, room);
      return;
    }
    const d = main.direction;
    // 字は、見える順（推定の行ごとの順を保って、行の向きの位置で並べる）
    const list = [...from.flatMap((x) => x.chars), ...strays].map((c, n) => ({ c, n, at: along(c, d) }));
    list.sort((a, b) => a.at - b.at || a.n - b.n);
    const source = new Map<number, TextLine>();
    for (const x of from) for (const c of x.chars) source.set(c, x.line);
    const gaps = from.flatMap((x) => x.gaps);
    // 別々の行に読まれていた字の間は、前の字が空白でなければ、語の区切り
    for (let n = 1; n < list.length; n++) {
      const [a, b] = [list[n - 1]!.c, list[n]!.c];
      if (source.get(a) !== source.get(b) && !blank(a) && !blank(b)) gaps.push(b);
    }
    row.line = make(list.map((x) => x.c), gaps.filter((c) => c !== list[0]!.c), main);
    // 幅の限り：読み始めの側は最初の片、読み終わりの側は最後の片のもの。先に残りの字があれば、その手前まで
    const byStart = [...from].sort((a, b) => a.line.start - b.line.start);
    const [first, last] = [byStart[0]!.line, byStart[byStart.length - 1]!.line];
    const beyond = (pieces.get(last) ?? []).find((piece) => piece.start >= row.line!.end);
    rooms.set(row.line, {
      before: layout.rooms.get(first)?.before ?? null,
      after: beyond ? null : (layout.rooms.get(last)?.after ?? null),
      block: null,
      frame: beyond ? beyond.start - 2 * main.size : (layout.rooms.get(last)?.frame ?? null),
    });
  });

  // 段落：組は、その字のある最初の行のあった所に。組の字のあった段落は、その前後で分かれる
  const paragraphs: TextParagraph[] = [];
  const placed = new Set<number>();
  /** 組 → 続く組のまとまり（渡した順） */
  const chains: number[][] = [];
  const chainOf = groups.map((_, g) => {
    if (g > 0 && follows[g]) chains[chains.length - 1]!.push(g);
    else chains.push([g]);
    return chains[chains.length - 1]!;
  });
  /** 推定の行 → 新しい読み方での行（組の行になった行は、その字の最も多い組の行） */
  const now = new Map<TextLine, TextLine>();
  for (const p of layout.paragraphs) {
    let current: TextLine[] = [];
    const flush = () => {
      if (current.length > 0) paragraphs.push({ lines: current });
      current = [];
    };
    for (const line of p.lines) {
      const ids = touched.get(line);
      if (!ids) {
        current.push(line);
        now.set(line, line);
        const room = layout.rooms.get(line);
        if (room) rooms.set(line, room);
        continue;
      }
      flush();
      for (const id of ids) {
        for (const g of chainOf[rows[id]!.group]!) {
          if (placed.has(g)) continue;
          placed.add(g);
          const own = rows.filter((r) => r.group === g && r.line).map((r) => r.line!);
          if (own.length > 0) paragraphs.push({ lines: own });
        }
      }
      for (const piece of pieces.get(line) ?? []) paragraphs.push({ lines: [piece] });
      const most = ids.reduce((a, b) => (parts[b]!.find((x) => x.line === line)!.chars.length > parts[a]!.find((x) => x.line === line)!.chars.length ? b : a));
      const target = rows[most]!.line ?? pieces.get(line)?.[0];
      if (target) now.set(line, target);
    }
    flush();
  }
  const lines = paragraphs.flatMap((p) => p.lines);
  const place = new Map<TextLine, number>(lines.map((l, i) => [l, i]));
  const paragraphOf = new Map<TextLine, number>();
  paragraphs.forEach((p, i) => p.lines.forEach((l) => paragraphOf.set(l, i)));
  const seen = new Set<string>();
  const breaks: TextBreak[] = [];
  for (const b of layout.breaks) {
    const [x, y] = [layout.lines[b.after], layout.lines[b.before]];
    const [a, c] = [x && now.get(x), y && now.get(y)];
    const [after, before] = [a && place.get(a), c && place.get(c)];
    if (after === undefined || before === undefined || after === before || seen.has(`${after} ${before}`)) continue;
    seen.add(`${after} ${before}`);
    // 組の行に当たる判断は、新しい段落のとおりに
    const moved = touched.has(x!) || touched.has(y!);
    breaks.push({ ...b, after, before, split: moved ? paragraphOf.get(a!) !== paragraphOf.get(c!) : b.split });
  }
  return { layout: { lines, paragraphs, breaks, duplicates: layout.duplicates, rooms }, rows: result() };
}
