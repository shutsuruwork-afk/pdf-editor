// 双方向の文字の並び：Unicode の双方向アルゴリズム（UAX #9、Unicode 16.0）。
// 読む順（論理順）に並んだ字の類から、字ごとの水準（偶数は左から右、奇数は右から左）を求め（bidiLevels）、
// 見える順（左から右）に並べる（visualOrder）。字の表（src/text/data/bidi.ts）は scripts/bidi-data.ts が作る。
// PDF の字は見える位置しか持たないので、行の推定（layout.ts）は逆を使う（readingOrder）：見える順の字の列から、
// 「規則どおりに並べると、いま見えている並びになる」読む順を求める。
// gate が、Unicode の適合テスト（BidiTest.txt・BidiCharacterTest.txt）の全件で規則を確かめる（bidi.gate.test.ts）。

import { BIDI_BRACKET_PAIRS, BIDI_CLASS_NAMES, BIDI_CLASS_RUNS, BIDI_MIRRORS } from "./data/bidi";

/** 字の類（Bidi_Class）の名前 */
export type BidiClassName = (typeof BIDI_CLASS_NAMES)[number];

// 類の番号（BIDI_CLASS_NAMES の順）
const L = 0;
const R = 1;
const AL = 2;
const EN = 3;
const ES = 4;
const ET = 5;
const AN = 6;
const CS = 7;
const NSM = 8;
const BN = 9;
const B = 10;
const S = 11;
const WS = 12;
const ON = 13;
const LRE = 14;
const LRO = 15;
const RLE = 16;
const RLO = 17;
const PDF = 18;
const LRI = 19;
const RLI = 20;
const FSI = 21;
const PDI = 22;

/** 類の名前 → 番号 */
export const bidiClassIndex = (name: BidiClassName): number => BIDI_CLASS_NAMES.indexOf(name);

let starts: Int32Array | null = null;
let kinds: Uint8Array | null = null;

/** コードポイントの類（番号。名前は BIDI_CLASS_NAMES） */
export function bidiClass(codePoint: number): number {
  if (!starts || !kinds) {
    const n = BIDI_CLASS_RUNS.length >> 1;
    starts = new Int32Array(n);
    kinds = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      starts[i] = BIDI_CLASS_RUNS[2 * i]!;
      kinds[i] = BIDI_CLASS_RUNS[2 * i + 1]!;
    }
  }
  if (!(codePoint >= 0 && codePoint <= 0x10ffff)) return ON;
  let a = 0;
  let b = starts.length;
  while (b - a > 1) {
    const m = (a + b) >> 1;
    if (starts[m]! <= codePoint) a = m;
    else b = m;
  }
  return kinds[a]!;
}

let brackets: Map<number, { other: number; open: boolean }> | null = null;
let mirrors: Map<number, number> | null = null;

/** BD16：対の括弧の突き合わせでは、U+2329・U+232A を、正準等価な U+3008・U+3009 と同じに扱う */
const canonical = (cp: number) => (cp === 0x2329 ? 0x3008 : cp === 0x232a ? 0x3009 : cp);

function bracketOf(codePoint: number): { other: number; open: boolean } | undefined {
  if (!brackets) {
    brackets = new Map();
    for (let i = 0; i + 1 < BIDI_BRACKET_PAIRS.length; i += 2) {
      const [open, close] = [BIDI_BRACKET_PAIRS[i]!, BIDI_BRACKET_PAIRS[i + 1]!];
      brackets.set(open, { other: canonical(close), open: true });
      brackets.set(close, { other: canonical(open), open: false });
    }
  }
  return brackets.get(codePoint);
}

/** 鏡に映した形の字（Bidi_Mirroring_Glyph）。なければ null */
export function bidiMirror(codePoint: number): number | null {
  if (!mirrors) {
    mirrors = new Map();
    for (let i = 0; i + 1 < BIDI_MIRRORS.length; i += 2) mirrors.set(BIDI_MIRRORS[i]!, BIDI_MIRRORS[i + 1]!);
  }
  return mirrors.get(codePoint) ?? null;
}

const isIsolateInitiator = (t: number) => t === LRI || t === RLI || t === FSI;
/** X9 で取り除く字 */
const isRemoved = (t: number) => t === RLE || t === LRE || t === RLO || t === LRO || t === PDF || t === BN;
/** N1・N2 の、向きの決まっていない字（NI） */
const isNeutral = (t: number) => t === B || t === S || t === WS || t === ON || t === LRI || t === RLI || t === FSI || t === PDI;

/** X1：埋め込みの深さの上限 */
const MAX_DEPTH = 125;
/** BD16：括弧の突き合わせに使うスタックの大きさ */
const MAX_BRACKETS = 63;

export interface BidiOptions {
  /**
   * 読む順の候補を作るとき（readingOrder）だけ使う：数字（EN）は、前だけでなく後ろの最も近い強い字が L でも L にする
   * （W7 を両側に）。見える並びからは「PDF 2026」と「2026 PDF」のどちらを先に書いたかは分からないので、ラテン文字と
   * 数字のひと続きを1つの左から右のまとまりとして読む。
   */
  readonly symmetric?: boolean;
}

/**
 * 読む順に並んだ字（1段落）の、字ごとの水準。classes は類の番号（bidiClass）、base は段落の向き（0 は左から右、
 * 1 は右から左、"auto" は最初の強い字から：P2・P3）。codes は字のコードポイント（対の括弧 N0 に使う。なければ括弧の
 * 規則は当てはめない）。X9 で取り除く字（埋め込みの制御・BN）の水準は -1。行は1つとして L1 まで当てはめる。
 */
export function bidiLevels(classes: ArrayLike<number>, base: 0 | 1 | "auto", codes: ArrayLike<number> | null = null, options: BidiOptions = {}): { base: 0 | 1; levels: number[] } {
  const n = classes.length;
  // BD9：isolate の始まりと、対になる PDI
  const matching = new Int32Array(n).fill(-1);
  {
    const open: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = classes[i]!;
      if (isIsolateInitiator(t)) open.push(i);
      else if (t === PDI && open.length > 0) {
        const o = open.pop()!;
        matching[o] = i;
        matching[i] = o;
      }
    }
  }
  /** P2・P3：from から to の手前までの最初の強い字の向き（isolate の中は飛ばす）。なければ 0 */
  const firstStrong = (from: number, to: number): 0 | 1 => {
    for (let i = from; i < to; i++) {
      const t = classes[i]!;
      if (t === L) return 0;
      if (t === R || t === AL) return 1;
      if (isIsolateInitiator(t)) {
        if (matching[i]! < 0) return 0;
        i = matching[i]!;
      }
    }
    return 0;
  };
  const paragraph: 0 | 1 = base === "auto" ? firstStrong(0, n) : base;

  // X1〜X8：明示の埋め込み・上書き・isolate
  const types = new Uint8Array(n);
  const levels: number[] = new Array<number>(n).fill(paragraph);
  {
    // スタックの要素：水準・上書き（0 なし・1 左から右・2 右から左）・isolate か
    const stackLevel: number[] = [paragraph];
    const stackOverride: number[] = [0];
    const stackIsolate: boolean[] = [false];
    let overflowIsolates = 0;
    let overflowEmbeddings = 0;
    let validIsolates = 0;
    const top = () => stackLevel.length - 1;
    const push = (level: number, override: number, isolate: boolean) => {
      stackLevel.push(level);
      stackOverride.push(override);
      stackIsolate.push(isolate);
    };
    const pop = () => {
      stackLevel.pop();
      stackOverride.pop();
      stackIsolate.pop();
    };
    const overridden = (t: number) => (stackOverride[top()] === 1 ? L : stackOverride[top()] === 2 ? R : t);
    for (let i = 0; i < n; i++) {
      let t = classes[i]!;
      types[i] = t;
      if (t === RLE || t === LRE || t === RLO || t === LRO) {
        // X2〜X5
        levels[i] = stackLevel[top()]!;
        const odd = t === RLE || t === RLO;
        const next = odd ? (stackLevel[top()]! + 1) | 1 : (stackLevel[top()]! + 2) & ~1;
        if (next <= MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) push(next, t === RLO ? 2 : t === LRO ? 1 : 0, false);
        else if (overflowIsolates === 0) overflowEmbeddings++;
      } else if (isIsolateInitiator(t)) {
        // X5a〜X5c
        levels[i] = stackLevel[top()]!;
        types[i] = overridden(t);
        if (t === FSI) t = firstStrong(i + 1, matching[i]! < 0 ? n : matching[i]!) === 1 ? RLI : LRI;
        const next = t === RLI ? (stackLevel[top()]! + 1) | 1 : (stackLevel[top()]! + 2) & ~1;
        if (next <= MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) {
          validIsolates++;
          push(next, 0, true);
        } else overflowIsolates++;
      } else if (t === PDI) {
        // X6a
        if (overflowIsolates > 0) overflowIsolates--;
        else if (validIsolates > 0) {
          overflowEmbeddings = 0;
          while (!stackIsolate[top()]) pop();
          pop();
          validIsolates--;
        }
        levels[i] = stackLevel[top()]!;
        types[i] = overridden(t);
      } else if (t === PDF) {
        // X7
        levels[i] = stackLevel[top()]!;
        if (overflowIsolates > 0) {
          // 何もしない
        } else if (overflowEmbeddings > 0) overflowEmbeddings--;
        else if (!stackIsolate[top()] && stackLevel.length >= 2) pop();
      } else if (t === B) {
        // X8：段落の終わりで、すべて元に戻す
        stackLevel.length = 1;
        stackOverride.length = 1;
        stackIsolate.length = 1;
        overflowIsolates = 0;
        overflowEmbeddings = 0;
        validIsolates = 0;
        levels[i] = paragraph;
      } else {
        // X6
        levels[i] = stackLevel[top()]!;
        if (t !== BN) types[i] = overridden(t);
      }
    }
  }

  // X9：取り除く字を除いた並び。X10：水準のそろったひと続き（level run）を、isolate をまたいでつないだ列ごとに
  const kept: number[] = [];
  for (let i = 0; i < n; i++) if (!isRemoved(classes[i]!)) kept.push(i);
  const runStart = new Map<number, number>();
  const runs: [number, number][] = [];
  for (let k = 0; k < kept.length; ) {
    let e = k + 1;
    while (e < kept.length && levels[kept[e]!] === levels[kept[k]!]) e++;
    runStart.set(kept[k]!, runs.length);
    runs.push([k, e]);
    k = e;
  }
  const used = new Uint8Array(runs.length);
  /** 明示の埋め込みで決まった水準（列の両端の向き sos・eos は、これで決める） */
  const embedded = levels.slice();
  /** 取り除かない字の、kept の中の位置 */
  const place = new Int32Array(n).fill(-1);
  kept.forEach((i, k) => (place[i] = k));
  for (let r = 0; r < runs.length; r++) {
    if (used[r]) continue;
    const seq: number[] = [];
    for (let cur = r; ; ) {
      used[cur] = 1;
      for (let k = runs[cur]![0]; k < runs[cur]![1]; k++) seq.push(kept[k]!);
      const last = seq[seq.length - 1]!;
      const next = isIsolateInitiator(classes[last]!) && matching[last]! >= 0 ? runStart.get(matching[last]!) : undefined;
      if (next === undefined || used[next]) break;
      cur = next;
    }
    const first = seq[0]!;
    const last = seq[seq.length - 1]!;
    const level = embedded[first]!;
    const before = place[first]! > 0 ? embedded[kept[place[first]! - 1]!]! : paragraph;
    const after = isIsolateInitiator(classes[last]!) || place[last]! + 1 >= kept.length ? paragraph : embedded[kept[place[last]! + 1]!]!;
    const sos = Math.max(level, before) & 1 ? R : L;
    const eos = Math.max(level, after) & 1 ? R : L;
    resolve(seq, types, classes, codes, level, sos, eos, options.symmetric === true);
    // I1・I2
    for (const i of seq) {
      const t = types[i]!;
      if (level & 1) {
        if (t === L || t === EN || t === AN) levels[i] = level + 1;
      } else if (t === R) levels[i] = level + 1;
      else if (t === AN || t === EN) levels[i] = level + 2;
    }
  }

  // L1：区切り（S・B）と、その前・行の終わりの空白（isolate の制御も）は、段落の水準（元の類で見る）
  let trailing = true;
  for (let i = n - 1; i >= 0; i--) {
    const t = classes[i]!;
    if (isRemoved(t)) continue;
    if (t === S || t === B) {
      levels[i] = paragraph;
      trailing = true;
    } else if (trailing && (t === WS || isIsolateInitiator(t) || t === PDI)) levels[i] = paragraph;
    else trailing = false;
  }
  for (let i = 0; i < n; i++) if (isRemoved(classes[i]!)) levels[i] = -1;
  return { base: paragraph, levels };
}

/** W1〜W7・N0〜N2：isolate をまたいでつないだ列 seq（字の位置）の字の類 types を、L か R（と数）に決める */
function resolve(seq: readonly number[], types: Uint8Array, original: ArrayLike<number>, codes: ArrayLike<number> | null, level: number, sos: number, eos: number, symmetric: boolean): void {
  const m = seq.length;
  const at = (k: number) => types[seq[k]!]!;
  const set = (k: number, t: number) => void (types[seq[k]!] = t);
  // W1：結合する印（NSM）は、前の字の類。isolate の制御の後ろなら ON
  for (let k = 0; k < m; k++) {
    if (at(k) !== NSM) continue;
    if (k === 0) set(k, sos);
    else {
      const p = at(k - 1);
      set(k, isIsolateInitiator(p) || p === PDI ? ON : p);
    }
  }
  // W2：前の強い字が AL なら、EN は AN
  for (let k = 0, strong = sos; k < m; k++) {
    const t = at(k);
    if (t === L || t === R || t === AL) strong = t;
    else if (t === EN && strong === AL) set(k, AN);
  }
  // W3：AL は R
  for (let k = 0; k < m; k++) if (at(k) === AL) set(k, R);
  // W4：2つの数の間の、1つの区切り
  for (let k = 1; k + 1 < m; k++) {
    const t = at(k);
    if (t === ES && at(k - 1) === EN && at(k + 1) === EN) set(k, EN);
    else if (t === CS && at(k - 1) === at(k + 1) && (at(k - 1) === EN || at(k - 1) === AN)) set(k, at(k - 1));
  }
  // W5：EN に隣り合う ET の並びは EN
  for (let k = 0; k < m; ) {
    if (at(k) !== ET) {
      k++;
      continue;
    }
    let e = k;
    while (e < m && at(e) === ET) e++;
    if ((k > 0 && at(k - 1) === EN) || (e < m && at(e) === EN)) for (let j = k; j < e; j++) set(j, EN);
    k = e;
  }
  // W6：残った区切りは ON
  for (let k = 0; k < m; k++) {
    const t = at(k);
    if (t === ES || t === ET || t === CS) set(k, ON);
  }
  // W7：前の強い字が L なら、EN は L
  if (symmetric) {
    // 両側：後ろの最も近い強い字が L でも（BidiOptions.symmetric）
    const ahead = new Uint8Array(m);
    for (let k = m - 1, strong = eos; k >= 0; k--) {
      const t = at(k);
      if (t === L || t === R) strong = t;
      ahead[k] = strong;
    }
    for (let k = 0, strong = sos; k < m; k++) {
      const t = at(k);
      if (t === L || t === R) strong = t;
      else if (t === EN && (strong === L || ahead[k] === L)) set(k, L);
    }
  } else
    for (let k = 0, strong = sos; k < m; k++) {
      const t = at(k);
      if (t === L || t === R) strong = t;
      else if (t === EN && strong === L) set(k, L);
    }

  const embedding = level & 1 ? R : L;
  /** N0・N1 での強い向き：数（EN・AN）は R。そのほかは -1 */
  const strongOf = (t: number) => (t === L ? L : t === R || t === EN || t === AN ? R : -1);
  // N0：対になる括弧（BD16）は、中の強い字と、前の文脈から向きを決める
  if (codes) {
    const stack: { close: number; at: number }[] = [];
    const pairs: [number, number][] = [];
    for (let k = 0; k < m; k++) {
      if (at(k) !== ON) continue;
      const b = bracketOf(codes[seq[k]!]!);
      if (!b) continue;
      if (b.open) {
        if (stack.length >= MAX_BRACKETS) break;
        stack.push({ close: b.other, at: k });
      } else {
        const cp = canonical(codes[seq[k]!]!);
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s]!.close !== cp) continue;
          pairs.push([stack[s]!.at, k]);
          stack.length = s;
          break;
        }
      }
    }
    pairs.sort((x, y) => x[0] - y[0]);
    for (const [open, close] of pairs) {
      let inside = -1;
      for (let k = open + 1; k < close; k++) {
        const s = strongOf(at(k));
        if (s === embedding) {
          inside = embedding;
          break;
        }
        if (s >= 0) inside = s;
      }
      if (inside < 0) continue;
      let to = embedding;
      if (inside !== embedding) {
        let before = sos;
        for (let k = open - 1; k >= 0; k--) {
          const s = strongOf(at(k));
          if (s >= 0) {
            before = s;
            break;
          }
        }
        if (before === inside) to = inside;
      }
      for (const k of [open, close]) {
        set(k, to);
        // 括弧に続く、元は結合する印だった字も、括弧と同じ向き
        for (let j = k + 1; j < m && original[seq[j]!] === NSM; j++) set(j, to);
      }
    }
  }
  // N1：向きの決まっていない字の並びは、両側の強い字の向きが同じなら、その向き。N2：でなければ、埋め込みの向き
  for (let k = 0; k < m; ) {
    if (!isNeutral(at(k))) {
      k++;
      continue;
    }
    let e = k;
    while (e < m && isNeutral(at(e))) e++;
    const before = k > 0 ? strongOf(at(k - 1)) : sos;
    const after = e < m ? strongOf(at(e)) : eos;
    const to = before === after && before >= 0 ? before : embedding;
    for (let j = k; j < e; j++) set(j, to);
    k = e;
  }
}

/** levels の水準 from 以上のひと続きを、それぞれ逆順にする（seq は字の位置の並び） */
function reverseRuns(seq: number[], levels: ArrayLike<number>, from: number): void {
  for (let k = 0; k < seq.length; ) {
    if (levels[seq[k]!]! < from) {
      k++;
      continue;
    }
    let e = k;
    while (e < seq.length && levels[seq[e]!]! >= from) e++;
    for (let a = k, b = e - 1; a < b; a++, b--) [seq[a], seq[b]] = [seq[b]!, seq[a]!];
    k = e;
  }
}

/** 水準の最も高いものと、最も低い奇数（なければ highest + 1） */
function levelRange(levels: ArrayLike<number>): { highest: number; lowestOdd: number } {
  let highest = 0;
  let lowestOdd = Infinity;
  for (let i = 0; i < levels.length; i++) {
    const v = levels[i]!;
    if (v > highest) highest = v;
    if (v & 1 && v > 0 && v < lowestOdd) lowestOdd = v;
  }
  return { highest, lowestOdd: lowestOdd === Infinity ? highest + 1 : lowestOdd };
}

/**
 * L2：読む順の字（水準 levels。-1 は取り除いた字で、結果に入らない）を、見える順（左から右）に並べる。返すのは、
 * 見える順に並べた、読む順での位置。
 */
export function visualOrder(levels: ArrayLike<number>): number[] {
  const seq: number[] = [];
  for (let i = 0; i < levels.length; i++) if (levels[i]! >= 0) seq.push(i);
  const { highest, lowestOdd } = levelRange(levels);
  for (let v = highest; v >= lowestOdd; v--) reverseRuns(seq, levels, v);
  return seq;
}

/** readingOrder の結果 */
export interface ReadingOrder {
  /** 読む順に並べた、見える順での位置 */
  readonly order: number[];
  /** 字ごとの水準（見える順の位置で引く） */
  readonly levels: number[];
  /** 規則どおりに並べると、渡された見える順になることを確かめた */
  readonly verified: boolean;
}

/** 行の中の字として扱うときの類：見えない制御（埋め込み・isolate・BN）は向きのない字、段落・欄の区切りは空白 */
function inline(t: number): number {
  if (t === B || t === S) return WS;
  if (t === BN || t === LRE || t === LRO || t === RLE || t === RLO || t === PDF || t === LRI || t === RLI || t === FSI || t === PDI) return ON;
  return t;
}

/**
 * 見える順（左から右）に並んだ1行の字を、読む順に並べ直す。classes・codes は見える順の字の類とコードポイント、
 * base は行の向き（0 は左から右に読む行、1 は右から左に読む行）。shaped は、鏡に映る字（括弧など）のコードポイントが
 * 「見えている形」のものか（右から左の並びの中の括弧を、描いた字形から引いた文書。そうでなければ読む順の字そのまま）。
 *
 * 見える並びから読む順は1つに決まらないので、候補を作って確かめる：候補の水準で見える順を読む順に戻し（L2 の逆）、
 * その読む順に規則を当てはめて並べ直すと、渡された見える順になること。最初の候補の水準は、見える順のままの列に
 * 規則を当てはめたもの：左から右のまとまり（ラテン文字・数字と、その間の記号・括弧）は見える順が読む順なので、
 * まとまりの切れ目がそのまま分かる（数字とラテン文字は、どちらが先でも1つのまとまり：BidiOptions.symmetric）。
 * 確かめられなければ、候補の読む順から求めた水準でやり直す（3回まで）。それでも合わなければ、最初の候補を
 * verified: false で返す。
 */
export function readingOrder(classes: ArrayLike<number>, codes: ArrayLike<number>, base: 0 | 1, shaped = false): ReadingOrder {
  const n = classes.length;
  const kinds = Array.from({ length: n }, (_, i) => inline(classes[i]!));
  /** 読む順での字：見える形の字は、奇数の水準なら映し直す */
  const logical = (i: number, level: number) => (shaped && level & 1 ? (bidiMirror(codes[i]!) ?? codes[i]!) : codes[i]!);
  // 見える順のままの列での水準。左から右のまとまりの中の括弧（と、見える形の括弧）は、見える順で開く・閉じるの順に
  // 並ぶので、そのまま対にできる（N0）
  let levels = bidiLevels(kinds, base, codes, { symmetric: true }).levels;
  let first: ReadingOrder | null = null;
  for (let pass = 0; pass < 4; pass++) {
    // L2 の逆：低い水準から順に、ひと続きを逆順にする
    const next = Array.from({ length: n }, (_, i) => i);
    const { highest, lowestOdd } = levelRange(levels);
    for (let v = lowestOdd; v <= highest; v++) reverseRuns(next, levels, v);
    // 確かめる
    const real = bidiLevels(
      next.map((i) => kinds[i]!),
      base,
      next.map((i) => logical(i, levels[i]!)),
    ).levels;
    const shown = visualOrder(real);
    let ok = shown.length === n;
    for (let k = 0; ok && k < n; k++) ok = next[shown[k]!] === k;
    const found: number[] = new Array<number>(n).fill(base);
    next.forEach((i, k) => (found[i] = real[k]!));
    // 映し直した字の水準の偶奇が、映し直すと決めたときのものと同じこと
    if (ok && shaped) for (let i = 0; ok && i < n; i++) if (bidiMirror(codes[i]!) !== null) ok = (found[i]! & 1) === (levels[i]! & 1);
    const result = { order: next, levels: found, verified: ok };
    if (ok) return result;
    first ??= result;
    levels = found;
  }
  return first!;
}

/** 読む順に並んだ字の列で、開く・閉じるの順に対になる括弧の組の数（BD16 の突き合わせ。字の類は見ない） */
export function bracketPairs(codes: ArrayLike<number>): number {
  const stack: number[] = [];
  let pairs = 0;
  for (let k = 0; k < codes.length; k++) {
    const b = bracketOf(codes[k]!);
    if (!b) continue;
    if (b.open) {
      if (stack.length >= MAX_BRACKETS) break;
      stack.push(b.other);
    } else {
      const cp = canonical(codes[k]!);
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s] !== cp) continue;
        pairs++;
        stack.length = s;
        break;
      }
    }
  }
  return pairs;
}
