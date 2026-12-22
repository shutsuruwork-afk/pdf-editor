// 行の編集モデル。行（layoutText の TextLine）を、行の向きに並ぶ要素の列として見る：
//   - セル：1つの字（グリフ）。太字に見せる重ね書きなど、同じ場所に重ねて描いた字は1つのセルにまとめる。
//   - 隙間：空白の字のない、語の区切り（TJ の数や、命令ごとの位置決めで空けたもの）。
// 編集は「要素の範囲を、文字列で置き換える」。置き換えた後の要素を行の始まりから並べ直し、各字のペンの位置を
// 決めて、書き戻し（patch.ts）に渡す。変えなかった隣どうしの字の間隔（字詰め）は、元のまま保つ。
// 同じ行の中の編集（Phase 2）なので、行は折り返さず、寄せの基準（始まり・中央・終わり）を保って伸び縮みする。

import { isFallbackFont, type FontGlyph, type PdfFont } from "../font/font";
import { bidiClass, bidiClassIndex } from "../text/bidi";
import { glyphAdvance, type Box, type ClipArea, type PageText, type TextChar, type TextRun } from "../text/extract";
import { drawsNothing, type TextLayout, type TextLine, type Vector } from "../text/layout";
import { sameDigitPlace } from "./digit";
import { codeBytes, type EncodedGlyph, type FontEncoders } from "./encode";
import { EditError, type PlacedGlyph } from "./patch";

export interface LineCell {
  readonly kind: "cell";
  /** 字（ページの chars の添字）。先頭が主で、残りは同じ場所への重ね書き。新しく入れるセルは空 */
  readonly chars: readonly number[];
  readonly text: string;
  /** 行の向きでの、字の原点の位置と送り */
  readonly start: number;
  readonly advance: number;
  /** 前の要素の終わりから、この字の原点までの間隔（字詰め）。前の要素が変われば 0 に戻る */
  readonly lead: number;
  /**
   * 字形が何も描かない（Unicode が何であっても、見ている人には空白。行の推定も、字として数えない）。語の区切りに
   * なり、これだけの行は作らない
   */
  readonly blank: boolean;
}

export interface LineGap {
  readonly kind: "gap";
  readonly start: number;
  readonly width: number;
}

export type LineElement = LineCell | LineGap;

/** 編集できない理由 */
export type LineLock =
  | "annotation" // 注釈の外観（フォームの欄など。値から作り直されるので、ここでは直さない）
  | "invisible" // 見えない字だけの行（スキャンした画像に重ねた文字認識の層、表示されないレイヤーの字など）
  | "direction" // 字が、行の向きに進まない（横書きの字を1字ずつ縦に積んだ行など）
  | "bidi" // 右から左に書く文字を含む
  | "metrics" // 字幅が分からない字を含む（字幅を書いていない書体・読めない書体・字幅が字の置き方と合わない行）。字の位置を決められない
  | "container" // 行の字が、複数のコンテンツ（ページとフォームなど）にまたがる
  | "damaged" // 内容のデータが壊れていて、推測で読んだ（書き直すと、ほかの閲覧ソフトでの見え方が変わりうる）
  | "incomplete" // ページの字を最後まで読めなかった
  | "restricted" // 文書の作成者が、内容の変更を禁じている（暗号化の権限。所有者パスワードで開けば編集できる）
  | "license"; // 行の字の書体が、ライセンスの印で編集を禁じている（表示・印刷のみ・埋め込み禁止）

export interface EditableLine {
  readonly line: TextLine;
  readonly elements: readonly LineElement[];
  /** 編集できない理由。編集できるなら null */
  readonly locked: LineLock | null;
  /** 字の進む向きと、行送りの向き（どちらもユーザー空間の単位ベクトル）。点は s × direction + t × normal */
  readonly direction: Vector;
  readonly normal: Vector;
  /** ベースライン（字の原点の並ぶ線）の、行送りの向きの座標 */
  readonly baseline: number;
  /** ベースラインから、字の上端（行送りの逆向き）・下端（行送りの向き）までの長さ */
  readonly ascent: number;
  readonly descent: number;
  /** 要素の境目（0 〜 elements.length）の、行の向きの座標。キャレットの止まる位置 */
  readonly stops: readonly number[];
}

/** 寄せの基準：編集で行の長さが変わるとき、動かない点 */
export type Anchor = "start" | "center" | "end";

export interface LineChange {
  /** 置き換える要素の範囲 [from, to) */
  readonly from: number;
  readonly to: number;
  /** 入れる文字列（改行は入れられない） */
  readonly text: string;
}

export interface PlannedEdit {
  /** 行が変わるか。入れる字に書けないものがあれば（rejected）、何も変えない。同じ字への置き換えも変えない */
  readonly changed: boolean;
  /** 書き換える命令の実行と、新しい字の並び */
  readonly patches: Map<TextRun, PlacedGlyph[]>;
  /** 入れられなかった字（この書体に字形がない） */
  readonly rejected: string[];
  /** 入れられなかった字を、どの書体が持たないか（手本の字の書体ごと。字形を足せば入れられる） */
  readonly missing: ReadonlyMap<PdfFont, readonly string[]>;
  /** 編集後の、入れた文字列の終わりの境目の番号と、行の向きの座標 */
  readonly caret: { readonly index: number; readonly position: number };
  /**
   * 編集後の行の終わりに残る隙間の幅（空白の字のない書体で行の終わりに打った空白、最後の語を消して残った語の区切り）。
   * 隙間は「次の字をどれだけ離すか」なので、あとに字がなければ文書には書けない。編集器が行の要素として覚えておき、
   * 続けて字を入れたときに、その字の前の隙間として書く（DocumentEditor.hold）。
   */
  readonly trailing: readonly number[];
  /** 終わりの隙間を除いた、編集後の行の最後の字：その命令と、命令の中での順番。字が残らなければ null */
  readonly last: { readonly run: TextRun; readonly index: number } | null;
  /**
   * 編集後の行の、字の前に並ぶ隙間（幅）と、そのすぐ後ろの字（patches の中の字）。文書から読み直すと、行の要素が
   * 違って読めることがある：隙間が2つ以上並べば1つの広い隙間に、行の頭の隙間は行の外に、狭い隙間は字の間隔に
   * （推定が、語の間と読むとは限らない）。編集器が、行の終わりの隙間と同じに覚える
   */
  readonly splits: readonly { readonly glyph: PlacedGlyph; readonly widths: readonly number[] }[];
  /** 編集の前と後の、行の字の範囲（行の向きの座標。始まりと、最後の字の送りの終わり）。変わらなければ無い */
  /** 行の字のある範囲（行の向き）：書き換えの前と後 */
  readonly extent?: { readonly before: readonly [number, number]; readonly after: readonly [number, number] };
}

/**
 * 文書に、行の要素のとおりには書けない隙間（空白の字のない書体の空白）。隙間は「次の字をどれだけ離すか」なので、
 * 文書に残るのは字の位置だけ：行の終わりの隙間は残らず、並んだ隙間は1つの広い隙間になる。打った空白の1つずつに
 * キャレットを立てられるように、編集器が次の編集まで覚えて、行の要素として見せる（DocumentEditor.hold）
 */
export interface HeldGap {
  /** 隙間の隣の字（ページの chars の番号） */
  readonly char: number;
  /** after：その字は行の最後の字で、隙間は行の終わりに続く。before：隙間は、その字のすぐ前に並ぶ */
  readonly side: "after" | "before";
  readonly widths: readonly number[];
}

const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1];

/** 書けなければ、字を置かずに隙間を空ける空白の字 */
export const isSpace = (ch: string): boolean => ch === " " || ch === "\u00a0" || ch === "\u3000";

/** 書体ごとの、コード（バイト列）が、ほかのコードの間に置いても同じに読めるか */
const delimited = new WeakMap<PdfFont, Map<string, boolean>>();

/**
 * 字を、書体 font で書くコード。書けなければ null。文字列の終わりでだけ1つの字に読めるコード（2バイトで符号化する
 * 書体の、1バイトだけの、途中で切れたコード：§9.7.6.3 の「合わないコード」）は、後ろにコードが続くと別の字に
 * 読まれるので、書けないものとする（同じコードを2つ続けて、2つとも同じに読めることを確かめる）。幅が 0 と書かれた
 * 空白で、文書が描いていないもの（語の間を字の位置で空ける文書）も、書けないものとする：書いても間が空かず、次の字と
 * 同じ所に来て並びも決まらない。空白の字のない書体と同じに、隙間を空ける
 */
export function encodeIn(encoders: FontEncoders, font: PdfFont, ch: string): EncodedGlyph | null {
  const encoder = encoders.of(font);
  const g = encoder.write(ch);
  if (!g) return null;
  if (g.glyph.width === 0 && !font.vertical && isSpace(ch) && !encoder.drawn(ch)) return null;
  let known = delimited.get(font);
  if (!known) delimited.set(font, (known = new Map()));
  const key = g.bytes.join(" ");
  let ok = known.get(key);
  if (ok === undefined) {
    const n = g.bytes.length;
    const twice = new Uint8Array(2 * n);
    twice.set(g.bytes);
    twice.set(g.bytes, n);
    const read = font.decode(twice);
    ok = read.length === 2 && read.every((r) => r.length === n && r.code === g.glyph.code);
    known.set(key, ok);
  }
  return ok ? g : null;
}

/**
 * 右から左に書く字（双方向の類が R・AL。UAX #9）を含むか。行の向きの推定（src/text/layout.ts）と同じ表で決める：
 * 文字体系の名前で数えると、補助面の右から左の文字（古ハンガリー文字・アドラム文字など）が漏れる
 */
const RTL_CLASSES = new Set([bidiClassIndex("R"), bidiClassIndex("AL")]);
function rightToLeft(text: string): boolean {
  if (text.length === 1) return RTL_CLASSES.has(bidiClass(text.charCodeAt(0)));
  for (const ch of text) if (RTL_CLASSES.has(bidiClass(ch.codePointAt(0)!))) return true;
  return false;
}

/**
 * 描いても見えない字：描画モードが「見えない」（3・7）、塗り・線の不透明度が 0、表示されない任意コンテンツの中。
 * ほかのものに隠れた字・切り抜きの外の字までは分からない（描画を持つまでの限界）。
 */
function invisible(c: TextChar): boolean {
  if (c.hidden || c.renderMode === 3 || c.renderMode === 7) return true;
  const strokes = c.renderMode === 1 || c.renderMode === 2 || c.renderMode === 5 || c.renderMode === 6;
  const fills = c.renderMode !== 1 && c.renderMode !== 5;
  return !(fills && c.fillAlpha > 0) && !(strokes && c.strokeAlpha > 0);
}

/**
 * 字の枠の角（ユーザー空間）：横書きは、送りの幅 × 書体の下の端〜上の端。縦書きは、字の幅（中心から左右に半分）×
 * 送りの長さ。切り抜きで字が見えるかを確かめるのに使う（段落の組み直し・行の中の編集で同じ測り方）
 */
export function charCorners(c: TextChar): [number, number][] {
  const m = c.matrix;
  return (c.font.vertical ? [[-0.5, 0], [0.5, 0]] : [[0, c.font.descent], [0, c.font.ascent]]).flatMap(([x, y]) => {
    const px = x! * m[0] + y! * m[2] + m[4];
    const py = x! * m[1] + y! * m[3] + m[5];
    return [[px, py], [px + c.advance[0], py + c.advance[1]]] as [number, number][];
  });
}

/** 点の、矩形 clip からのはみ出し（中なら 0） */
export function clipOverrun(clip: Box, px: number, py: number): number {
  return Math.max(0, clip[0] - px, px - clip[2], clip[1] - py, py - clip[3]);
}

/** 点が、直線で囲んだ範囲 area の中にあるか（§8.5.3.3） */
export function insideArea({ edges, evenOdd }: ClipArea, px: number, py: number): boolean {
  let [winding, crossings] = [0, 0];
  for (let i = 0; i + 3 < edges.length; i += 4) {
    const [x0, y0, x1, y1] = [edges[i]!, edges[i + 1]!, edges[i + 2]!, edges[i + 3]!];
    // 点から右へ引いた線と交わる辺
    if (y0 <= py === y1 <= py || x0 + ((py - y0) / (y1 - y0)) * (x1 - x0) <= px) continue;
    winding += y1 > y0 ? 1 : -1;
    crossings++;
  }
  return evenOdd ? crossings % 2 !== 0 : winding !== 0;
}

/** run のペンの進む向き（ユーザー空間。単位にしていない）：横書きは行列の x 軸、縦書きは y 軸 */
function penAxis(run: TextRun): Vector {
  return run.font.vertical ? [run.matrix[2], run.matrix[3]] : [run.matrix[0], run.matrix[1]];
}

/** ペンの座標 1 が、行の向きにどれだけ進むか */
export function penScale(run: TextRun, direction: Vector): number {
  return dot(penAxis(run), direction);
}

/**
 * どの行にも入らなかった重ね書き：行にある先の字 → その重ね書き。行の推定は、重ね書きを、内容の順で続く行に入れる。
 * 文をひととおり描いた後で、もう一度重ねて描いた字（別の色・別のレイヤーの重ね）は、先の字の行から離れていて、
 * どの行にも入らない。先の字のセルにまとめないと、直した・送った字の上に、元の字が残る
 */
const strays = new WeakMap<TextLayout, Map<number, number[]>>();
function strayCopies(layout: TextLayout): Map<number, number[]> {
  let out = strays.get(layout);
  if (out) return out;
  out = new Map();
  const placed = new Set<number>();
  for (const l of layout.lines) for (const c of l.chars) placed.add(c);
  for (const d of layout.duplicates.keys()) {
    if (placed.has(d)) continue;
    let p = d;
    for (let k = 0; k < 8 && !placed.has(p); k++) {
      const q = layout.duplicates.get(p);
      if (q === undefined) break;
      p = q;
    }
    if (!placed.has(p)) continue;
    const list = out.get(p);
    if (list) list.push(d);
    else out.set(p, [d]);
  }
  strays.set(layout, out);
  return out;
}

/** 行を、編集できる要素の列にする */
export function editableLine(text: Pick<PageText, "chars" | "executions" | "complete">, layout: TextLayout, line: TextLine): EditableLine {
  const { chars, complete } = text;
  /** 字のある内容か、それを描いた側（ページまで）のどれかを、推測で読んだ */
  const guessed = (execution: number): boolean => {
    // 描いた側の実行は、必ず前にある（番号が小さい）ので、辿れば終わる
    for (let e = text.executions[execution]; e; e = e.caller ? text.executions[e.caller.execution] : undefined) if (e.guessed !== null) return true;
    return false;
  };
  const d = line.direction;
  const n: Vector = [d[1], -d[0]];
  const gaps = new Set(line.gaps);
  const inLine = layout.duplicates.size ? new Set(line.chars) : null;
  // 重ね書きは、先に描いた字（同じ行にあるもの）のセルにまとめる
  const copies = new Map<number, number[]>();
  const primary = (i: number): number => {
    let p = i;
    for (let k = 0; k < 8; k++) {
      const q = layout.duplicates.get(p);
      if (q === undefined || !inLine?.has(q)) break;
      p = q;
    }
    return p;
  };
  if (inLine) {
    for (const i of line.chars) {
      const p = primary(i);
      if (p === i) continue;
      const list = copies.get(p);
      if (list) list.push(i);
      else copies.set(p, [i]);
    }
    // どの行にも入らなかった重ね書きは、先の字のセルに
    const stray = strayCopies(layout);
    for (const i of line.chars) {
      const far = stray.get(i);
      if (!far) continue;
      const p = primary(i);
      const list = copies.get(p);
      if (list) list.push(...far);
      else copies.set(p, [...far]);
    }
  }

  // 同じ順序で作るものを一緒に集める。重ね書きの字も鍵と高さの判断に使うが、
  // ベースラインの票は、セルの先頭の字だけ。
  const members: TextChar[] = [];
  const origins: number[] = [];
  const elements: LineElement[] = [];
  let end: number | null = null;
  for (const i of line.chars) {
    if (inLine && primary(i) !== i) continue;
    const c = chars[i]!;
    const start = c.matrix[4] * d[0] + c.matrix[5] * d[1];
    const advance = dot(c.advance, d);
    let lead = end === null ? 0 : start - end;
    if (end !== null && gaps.has(i) && lead > 0) {
      elements.push({ kind: "gap", start: end, width: lead });
      lead = 0;
    }
    const others = inLine ? copies.get(i) : undefined;
    const indices = others ? [i, ...others] : [i];
    elements.push({ kind: "cell", chars: indices, text: c.text, start, advance, lead, blank: drawsNothing(c) });
    for (const index of indices) members.push(chars[index]!);
    origins.push(c.matrix[4] * n[0] + c.matrix[5] * n[1]);
    end = start + advance;
  }

  let locked: LineLock | null = null;
  const execution = members[0]?.run.execution;
  let lastRun: TextRun | undefined;
  if (!complete) locked = "incomplete";
  else if (members.some((c) => c.source.fromAnnotation)) locked = "annotation";
  else if (members.some((c) => c.run.execution !== execution)) locked = "container";
  else if (execution !== undefined && guessed(execution)) locked = "damaged";
  else if (members.length > 0 && members.every(invisible)) locked = "invisible";
  else if (line.rtl || members.some((c) => rightToLeft(c.text))) locked = "bidi";
  else if (members.some((c) => !measurable(c))) locked = "metrics";
  else if (
    members.some((c) => {
      // ペンの向きは文字を見せる命令ごとに決まる。続けて同じ命令の字なら確かめてある。
      if (lastRun === c.run) return false;
      lastRun = c.run;
      const axis = penAxis(c.run);
      const length = Math.hypot(axis[0], axis[1]);
      // ペンが行の向き（前向き）に進むこと
      return !(length > 0) || dot(axis, d) / length < 0.99;
    })
  )
    locked = "direction";
  else if (crowded(elements)) locked = "metrics";

  // ベースライン：字の原点の、行送りの向きの座標の中央値
  if (origins.some((v) => !Object.is(v, origins[0]))) origins.sort((a, b) => a - b);
  const baseline = origins[origins.length >> 1] ?? line.position;
  // 上端・下端：字の枠（layoutText と同じ。横書きは書体の上下の範囲、縦書きは原点（上の中央）の左右に半分ずつ）を
  // 行送りの向きに測り、ベースラインからいちばん遠いところまで
  let top = baseline;
  let bottom = baseline;
  for (const c of members) {
    const m = c.matrix;
    const at = (x: number, y: number) => (x * m[0] + y * m[2] + m[4]) * n[0] + (x * m[1] + y * m[3] + m[5]) * n[1];
    const low = c.font.vertical ? at(-0.5, 0) : at(0, c.font.descent);
    const high = c.font.vertical ? at(0.5, 0) : at(0, c.font.ascent);
    if (low < top) top = low;
    if (low > bottom) bottom = low;
    if (high < top) top = high;
    if (high > bottom) bottom = high;
  }
  return { line, elements, locked, direction: d, normal: n, baseline, ascent: baseline - top, descent: bottom - baseline, stops: stopsOf(elements) };
}

/**
 * 字幅が、字の置き方と合わない行：字の送りに、行のふつうの字間（usualLead）を足すと、次の字が、その字の送りの
 * 半分より近くに来る。辞書の字幅が実際の字と違い、位置を1字ずつ直して描いてある文書（直す量は字ごとに違う）で、
 * 新しい字を置くと、隣の字に重なる（読み直すと、重ね書きに読める：重ね書きは、送りの半分より近い字）
 */
function crowded(elements: readonly LineElement[]): boolean {
  // 中央値は最も詰めた字間より小さくならない。それでも重ならなければ、語を選んで並べる必要はない。
  let least = 0;
  for (const e of elements) if (e.kind === "cell" && e.lead < least) least = e.lead;
  if (least === 0 || !elements.some((e) => e.kind === "cell" && e.advance > 0 && e.advance + least < 0.5 * e.advance)) return false;
  const usual = usualLead(elements);
  // 空白の字は何も描かないので、詰まっても重ならない（字詰めの強い行に打った空白で、行に鍵をかけていた：
  // text_layer_kerning の "AVAV" の後ろの空白。送り 11pt に、行のふつうの字間 −8pt）
  return usual < 0 && elements.some((e) => e.kind === "cell" && !e.blank && !WHITESPACE_TEXT.test(e.text) && e.advance > 0 && e.advance + usual < 0.5 * e.advance);
}

const WHITESPACE_TEXT = /^\s+$/u;

/**
 * 字の送り幅が、文書から決まるか。単純フォントは /Widths（か標準14書体の表）にあるコード。合成フォントは /W になければ
 * /DW と決まっている（§9.7.4.3）。決まらない字は、表示するソフトが代わりの書体の幅で送るので、位置が分からない。
 */
function measurable(c: TextChar): boolean {
  if (isFallbackFont(c.font)) return false;
  return c.font.kind === "Type0" || c.font.widthDeclared(c.glyph);
}

/**
 * 組んだ行を、組んだとおりの隙間で読む：隙間は、覚えた字（gaps）の前にだけある。覚えた字の前は、覚えた数の隙間に
 * 分け（withHeld の before と同じ）、ほかの字の前に読めた隙間は、字間に戻す。行の終わりの隙間は、そのまま
 */
export function withGaps(line: EditableLine, gaps: readonly { readonly char: number; readonly widths: readonly number[] }[]): EditableLine {
  if (gaps.length === 0 && !line.elements.some((e) => e.kind === "gap")) return line;
  const own = gaps.filter((g) => line.elements.some((e) => e.kind === "cell" && e.chars.includes(g.char)));
  const held = own.length > 0 ? withHeld(line, own.map((g) => ({ ...g, side: "before" as const }))) : line;
  const kept = new Set(own.map((g) => g.char));
  const elements: LineElement[] = [];
  /** 前の字の後ろに並ぶ隙間 */
  let pending: LineGap[] = [];
  let seen = false;
  let changed = false;
  for (const e of held.elements) {
    if (e.kind === "gap") {
      pending.push(e);
      continue;
    }
    if (pending.length > 0 && seen && !e.chars.some((c) => kept.has(c))) {
      elements.push({ ...e, lead: e.lead + pending.reduce((sum, g) => sum + g.width, 0) });
      changed = true;
    } else elements.push(...pending, e);
    pending = [];
    seen = true;
  }
  elements.push(...pending);
  return changed ? { ...held, elements, stops: stopsOf(elements) } : held;
}

/** 終わりの隙間を除いた、要素の数 */
function realLength(elements: readonly { readonly kind: string }[]): number {
  let n = elements.length;
  while (n > 0 && elements[n - 1]!.kind === "gap") n--;
  return n;
}

/**
 * 覚えた隙間（HeldGap）を、行の要素に当てた行。
 * - after：行の終わりに、まだ文書に書けていない隙間を足す。キャレットはその先に立てられ、隙間は選べて、消せる。
 *   続けて字を入れると、その字の前の隙間として文書に書かれる。
 * - before：字の前に空いている幅（読んだ隙間。隙間と読めていなければ、字の前の間隔。行の頭なら、覚えた幅）を、
 *   覚えた数の隙間に分ける（幅の比は、覚えた幅のとおり）。
 * 当たらないもの（その字が行にない・行の最後の字でない・字の前が空いていない）は、何もしない。
 */
export function withHeld(line: EditableLine, held: readonly HeldGap[]): EditableLine {
  let elements: LineElement[] | null = null;
  for (const h of held) {
    const list: readonly LineElement[] = elements ?? line.elements;
    const k = list.findIndex((e) => e.kind === "cell" && e.chars.includes(h.char));
    const total = h.widths.reduce((a, b) => a + b, 0);
    if (k < 0 || h.widths.length === 0 || !(total > 0)) continue;
    const cell = list[k] as LineCell;
    if (h.side === "after") {
      if (k !== list.length - 1) continue;
      elements = [...list];
      let end = cell.start + cell.advance;
      for (const width of h.widths) {
        elements.push({ kind: "gap", start: end, width });
        end += width;
      }
      continue;
    }
    const prev = list[k - 1];
    /** 分ける幅と、置き換える要素の範囲 [from, k) */
    let room: number;
    let from = k;
    if (!prev) room = total;
    else if (prev.kind === "gap") {
      if (h.widths.length < 2 || list[k - 2]?.kind === "gap") continue;
      room = prev.width;
      from = k - 1;
    } else room = cell.lead;
    if (!(room > 0)) continue;
    const gaps: LineGap[] = [];
    let at = cell.start - room;
    for (const width of h.widths) {
      const w = (room * width) / total;
      gaps.push({ kind: "gap", start: at, width: w });
      at += w;
    }
    elements = [...list.slice(0, from), ...gaps, { ...cell, lead: 0 }, ...list.slice(k + 1)];
  }
  return elements ? { ...line, elements, stops: stopsOf(elements) } : line;
}

function stopsOf(elements: readonly LineElement[]): number[] {
  const first = elements[0];
  const stops = [first ? first.start : 0];
  for (const e of elements) stops.push(e.kind === "cell" ? e.start + e.advance : e.start + e.width);
  return stops;
}

/** 行の字を、文字列として（隙間は空白1つ、Unicode の分からない字は U+FFFD） */
export function lineText(line: EditableLine): string {
  return line.elements.map(elementText).join("");
}

export function elementText(e: LineElement): string {
  return e.kind === "gap" ? " " : e.text === "" ? UNKNOWN : e.text;
}
const UNKNOWN = "�";

/**
 * 要素の列の from 〜 to を text に置き換えるときに、頭と終わりの、同じ字のまま残す所を除く（残りの範囲と、入れる字）。
 * textOf は要素の文字列、edge は切れ目（行・段落の切れ目）か：切れ目は、その両側の字が残るときだけ残す（片側だけなら、
 * 範囲に残す）。Unicode の分からない字（U+FFFD）は、どの字かが文字列からは分からない：範囲と text で数が同じとき
 * （どれも消していない）だけ、同じ字とみなす
 */
export function keepEnds(from: number, to: number, text: string, textOf: (i: number) => string, edge: (i: number) => boolean = () => false): { readonly from: number; readonly to: number; readonly text: string } {
  const unknowns = (s: string) => s.split(UNKNOWN).length - 1;
  let left = unknowns(text);
  for (let i = from; i < to && left >= 0; i++) left -= unknowns(textOf(i));
  const same = (t: string) => left === 0 || !t.includes(UNKNOWN);
  for (let i = from, rest = text; i < to; i++) {
    const t = textOf(i);
    if (!rest.startsWith(t) || !same(t)) break;
    rest = rest.slice(t.length);
    if (!edge(i)) [from, text] = [i + 1, rest];
  }
  for (let i = to - 1, rest = text; i >= from; i--) {
    const t = textOf(i);
    if (!rest.endsWith(t) || !same(t)) break;
    rest = rest.slice(0, rest.length - t.length);
    if (!edge(i)) [to, text] = [i, rest];
  }
  return { from, to, text };
}

interface NewCell {
  readonly kind: "new";
  readonly text: string;
  /** 行の向きでの送り（主の書体で） */
  readonly advance: number;
  /** 手本のセルの字（主と重ね書き）ごとの、書くコード */
  readonly glyphs: readonly { readonly bytes: Uint8Array; readonly glyph: FontGlyph }[];
  readonly blank: boolean;
}

type Planned = LineElement | NewCell;

/** 字間を空けて並ぶ「字」か（空白の字・何も描かない字・隙間ではない） */
const isLetter = (e: Planned | null | undefined): boolean => !!e && e.kind !== "gap" && !e.blank && !/^\s+$/u.test(e.text);

/** 語の字（文字・数字）。点線（目次の、見出しとページ番号の間に並べた点）などの記号は、語の字ではない */
const WORD = /[\p{L}\p{N}\p{M}]/u;
/** 和文などの、語の間を空けずに組む字（語ごとの字間はない：行のふつうの字間で組む） */
export const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
/** 語ごとの字間を持つ字の並びに入る字（和文の字でない、空白でない字） */
const spacedLetter = (e: Planned | null | undefined): boolean => isLetter(e) && !UNSPACED.test((e as LineCell | NewCell).text);

/** 行（複数なら、その全部）の、隣り合う字と字の間隔を小さい順に。語の字どうしの間があればそれだけ、なければすべての字の間 */
function letterLeads(lines: readonly (readonly LineElement[])[]): number[] {
  const words: number[] = [];
  const all: number[] = [];
  for (const elements of lines) {
    elements.forEach((e, i) => {
      const before = elements[i - 1];
      if (e.kind !== "cell" || !isLetter(e) || !before || before.kind !== "cell" || !isLetter(before)) return;
      all.push(e.lead);
      if (WORD.test(e.text) && WORD.test(before.text)) words.push(e.lead);
    });
  }
  const leads = words.length > 0 ? words : all;
  return leads.sort((a, b) => a - b);
}

/**
 * 行の字と字の間の、ふつうの間隔（字詰めの中央値）。字間を TJ の数で空けた行では、その字間。語の字（文字・数字）
 * どうしの間で測る：間を空けて並べた点線が行の大半を占めていても、その間隔を、語の字間と取り違えない。
 * 語の字が隣り合う所がなければ、すべての字の間で測る。行をいくつか渡せば、その全部で測る（段落のふつうの間隔）
 */
export function usualLead(...lines: readonly (readonly LineElement[])[]): number {
  const leads = letterLeads(lines);
  return leads[leads.length >> 1] ?? 0;
}

/**
 * 語ごとの字間：行の、字（文字・数字。和文の字は除く：語の間を空けない）が隙間・空白の字・記号をはさまずに2つ以上
 * 並ぶ所（語）の、字と字の間の中央値
 * （字詰めのばらつきを除いた、語の字間）。語の字 → その値。語に続く記号（「:」「,」）は、隣の語のうち、その語の字間に
 * 近い間で並んでいるほうの語の字。語の中に新しく隣り合う字の間は、その語の字間で組む：行のふつうの字間（中央値）は、
 * 字間を空けて並べた数（「1 2 3」）の多い行では、その数の間になる（監査役の pdf-editor#20）。元の字詰め（隣の字との
 * 組み合わせで決まる詰め）は、隣が変われば使わない
 */
export function wordLeads(elements: readonly LineElement[]): Map<LineElement, number> {
  const out = new Map<LineElement, number>();
  const run: LineCell[] = [];
  const flush = () => {
    if (run.length >= 2) {
      // 語の中の字間が揃っていれば、その値が中央値。違うときだけ並べて選ぶ。
      let middle = run[1]!.lead;
      for (let k = 2; k < run.length; k++) {
        if (Object.is(run[k]!.lead, middle)) continue;
        const leads = run.slice(1).map((e) => e.lead).sort((a, b) => a - b);
        middle = leads[leads.length >> 1]!;
        break;
      }
      for (const e of run) out.set(e, middle);
    }
    run.length = 0;
  };
  for (const e of elements) {
    if (e.kind === "cell" && spacedLetter(e) && WORD.test(e.text)) run.push(e);
    else flush();
  }
  flush();
  elements.forEach((e, i) => {
    if (e.kind !== "cell" || !spacedLetter(e) || WORD.test(e.text)) return;
    const [prev, next] = [elements[i - 1], elements[i + 1]];
    const before = prev && spacedLetter(prev) ? out.get(prev) : undefined;
    const after = next && next.kind === "cell" && spacedLetter(next) ? out.get(next) : undefined;
    const off = (w: number | undefined, lead: number) => (w === undefined ? Infinity : Math.abs(lead - w));
    const [a, b] = [off(before, e.lead), off(after, next?.kind === "cell" ? next.lead : 0)];
    if (a !== Infinity || b !== Infinity) out.set(e, a <= b ? before! : after!);
  });
  return out;
}

/**
 * 字の続く所（区切りのない字の並び）ごとに、隣り合う2字の間に使う語の字間：その並びの中で、2字にいちばん近い（同じ
 * 近さなら前の）字のうち、語の字間の分かるもの（known）の値。2字のうち後ろの字 → 値。分かる字がなければ、入れない。
 * 新しく並んだ字の字間を、手本の選び方（打つ順）によらず、並びの中の元の字から決める
 */
export function runLeads<T>(items: readonly T[], letter: (x: T) => boolean, known: (x: T) => number | undefined): Map<T, number> {
  const out = new Map<T, number>();
  for (let i = 0; i < items.length; ) {
    if (!letter(items[i]!)) {
      i++;
      continue;
    }
    let j = i;
    while (j < items.length && letter(items[j]!)) j++;
    const found: number[] = [];
    for (let k = i; k < j; k++) if (known(items[k]!) !== undefined) found.push(k);
    if (found.length > 0) {
      // 隣り合う2字 [k-1,k] に最も近い手本。区間が右に進めば、最も近い手本も右へしか進まない。
      // 手本の番号は整数なので、区間への距離の順は、中点 k-1/2 への距離の順と同じ。次の手本の方が近いのは、
      // 二つの手本の中点が区間の中点より厳密に左のときだけ。等距離で先に見つけた手本を変えない。
      let best = 0;
      for (let k = i + 1; k < j; k++) {
        while (best + 1 < found.length && found[best]! + found[best + 1]! < 2 * k - 1) best++;
        out.set(items[k]!, known(items[found[best]!]!)!);
      }
    }
    i = j;
  }
  return out;
}

/**
 * 行が、決まった字間で組んであれば（字と字の間の半分より多くが同じ間隔）、その字間。そうでなければ null。
 * 字間で行の幅をそろえた行（行ごとに字間が違う）では、その行の字間が要る。字の位置を装置の画素に丸めた文書では、
 * 間隔が字ごとに細かくばらつく：そういう行の中央値は、行にどの語があるかで変わる（語が次の行へ送られると変わる）
 * ので、行の値としては使わない（段落の全体で測る）
 */
export function steadyLead(elements: readonly LineElement[]): number | null {
  const leads = letterLeads([elements]);
  const middle = leads[leads.length >> 1];
  if (middle === undefined) return null;
  const near = leads.filter((v) => Math.abs(v - middle) <= 5e-4).length;
  return near * 2 > leads.length ? middle : null;
}

/**
 * 行の要素の範囲を文字列で置き換えたときの、命令ごとの新しい字の並びを決める。
 * - 置き換える前後で同じ字（範囲の頭と尻で、要素の文字列が入れる文字列と一致するところ）は、そのまま残す。
 * - 新しい字は、手本のセル（消す最初の字。消す字がなければ入れる位置の前の字、それもなければ後ろの字）と同じ命令に、
 *   同じ書体・大きさ・色で入る（手本が重ね書きなら、同じ重ね書きになる）。
 * - 入れる字に、手本の書体で書けないものが1つでもあれば、何も変えない（一部だけ入れて意味を変えない）。
 */
export function planLineEdit(chars: readonly TextChar[], line: EditableLine, change: LineChange, encoders: FontEncoders, anchor: Anchor = "start"): PlannedEdit {
  if (line.locked) throw new EditError(`the line cannot be edited (${line.locked})`);
  const elements = line.elements;
  let { from, to } = change;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to > elements.length) throw new EditError("the range to replace is outside the line");
  const d = line.direction;
  const stopAt = (i: number) => line.stops[Math.min(i, line.stops.length - 1)] ?? 0;
  const unchanged = (index: number, rejected: string[] = [], missing: ReadonlyMap<PdfFont, readonly string[]> = new Map()): PlannedEdit => ({
    changed: false,
    patches: new Map(),
    rejected,
    missing,
    caret: { index, position: stopAt(index) },
    trailing: [],
    last: null,
    splits: [],
  });

  // 同じ字は残す
  const ends = keepEnds(from, to, change.text.normalize("NFC"), (i) => elementText(elements[i]!));
  const suffix = to - ends.to;
  const text = ends.text;
  ({ from, to } = ends);
  if (from === to && text === "") return unchanged(to + suffix);

  // 手本のセル
  const isCell = (e: LineElement | undefined): e is LineCell => e?.kind === "cell";
  let model: LineCell | null = null;
  let side: "after" | "before" = "after";
  for (let i = from; i < to && !model; i++) if (isCell(elements[i])) model = elements[i] as LineCell;
  for (let i = from - 1; i >= 0 && !model; i--) if (isCell(elements[i])) model = elements[i] as LineCell;
  for (let i = to; i < elements.length && !model; i++) {
    if (isCell(elements[i])) {
      model = elements[i] as LineCell;
      side = "before";
    }
  }

  // 入れる要素
  const fresh: Planned[] = [];
  const rejected: string[] = [];
  const missing = new Map<PdfFont, string[]>();
  const widths = elements.filter((e): e is LineGap => e.kind === "gap").map((g) => g.width).sort((a, b) => a - b);
  for (const ch of text) {
    if (!model) throw new EditError("the line has no glyph to take the font from");
    const modelChars = model.chars.map((i) => chars[i]!);
    const glyphs = modelChars.map((c) => encodeIn(encoders, c.font, ch));
    if (glyphs.every((g) => g !== null)) {
      const c = modelChars[0]!;
      const g = glyphs[0]!.glyph;
      const [tx, ty] = glyphAdvance(g, c.font, c.run.fontSize, c.run.charSpacing, c.run.wordSpacing, c.run.hScale);
      fresh.push({ kind: "new", text: ch, advance: (c.font.vertical ? ty : tx) * penScale(c.run, d), glyphs: glyphs as NewCell["glyphs"], blank: drawsNothing({ font: c.font, glyph: g }) });
    } else if (isSpace(ch)) {
      // 空白の字のない書体：字を置かずに、隙間を空ける（行にある語の間隔の中央値。なければ字の大きさから）
      const width = ch === "\u3000" ? line.line.size : (widths[widths.length >> 1] ?? 0.28 * line.line.size);
      fresh.push({ kind: "gap", start: 0, width });
    } else if (!rejected.includes(ch)) {
      rejected.push(ch);
      modelChars.forEach((c, k) => {
        if (glyphs[k] !== null) return;
        const list = missing.get(c.font) ?? missing.set(c.font, []).get(c.font)!;
        if (!list.includes(ch)) list.push(ch);
      });
    }
  }
  if (rejected.length > 0) return unchanged(change.from, rejected, missing);

  const next: Planned[] = [...elements.slice(0, from), ...fresh, ...elements.slice(to)];
  const digit = to === from + 1 && fresh.length === 1 && model !== null && elements[from] === model
    && fresh[0]?.kind === "new" && sameDigitPlace(model, fresh[0]);

  // 並べ直す：行の始まりから順に。変えなかった隣どうしの間隔（字詰め）は保つ。新しく隣り合う字と字の間は、
  // 行のふつうの間隔（字詰めのない行では 0）
  const before = new Map<Planned, Planned | null>();
  elements.forEach((e, i) => before.set(e, elements[i - 1] ?? null));
  // 新しく隣り合う字と字の間：字の続く所の中のいちばん近い元の字の、語の字間。分からなければ、行のふつうの字間
  // （監査役の pdf-editor#20）
  const usual = usualLead(elements);
  const words = wordLeads(elements);
  const leadsInRuns = runLeads(next, spacedLetter, (e) => (e.kind === "new" ? undefined : words.get(e)));
  const position = new Map<Planned, number>();
  const origin = elements[0]?.start ?? 0;
  let cursor = origin;
  next.forEach((e, i) => {
    if (digit) {
      position.set(e, elements[i]!.start);
      return;
    }
    const previous = next[i - 1] ?? null;
    let lead = 0;
    if (e.kind === "cell" && previous && before.get(e) === previous) lead = e.lead;
    else if (previous && isLetter(e) && isLetter(previous)) lead = leadsInRuns.get(e) ?? usual;
    position.set(e, cursor + lead);
    cursor += lead + (e.kind === "gap" ? e.width : e.advance);
  });
  // 行の終わりの隙間：あとに字がないので、文書には書けない。行の長さ（寄せ）にも数えない
  const real = realLength(next);
  const lastCell = next[real - 1] ?? null;
  const trailing = next.slice(real).map((e) => (e as LineGap).width);
  const newEnd = lastCell ? position.get(lastCell)! + (lastCell as LineCell | NewCell).advance : origin;
  // 寄せ：元の行の終わり（または中央）を動かさない
  const oldEnd = line.stops[realLength(elements)] ?? origin;
  const shift = digit ? 0 : anchor === "end" ? oldEnd - newEnd : anchor === "center" ? (oldEnd - newEnd) / 2 : 0;

  // 命令ごとの字の並び
  const runs = new Set<TextRun>();
  for (const e of elements) if (e.kind === "cell") for (const i of e.chars) runs.add(chars[i]!.run);
  const kept = new Map<number, number>(); // 行に残る字（chars の添字）→ 行の向きの移動
  for (const e of next) if (e.kind === "cell") for (const i of e.chars) kept.set(i, position.get(e)! + shift - e.start);
  const removed = new Set<number>();
  for (let k = from; k < to; k++) {
    const e = elements[k]!;
    if (e.kind === "cell") for (const i of e.chars) removed.add(i);
  }
  const moved = (c: TextChar, along: number): [number, number] => {
    const k = penScale(c.run, d);
    return c.font.vertical ? [c.pen[0], c.pen[1] + along / k] : [c.pen[0] + along / k, c.pen[1]];
  };
  // 新しい字：手本の字（主・重ね書きそれぞれ）の命令の、その字の前か後ろに入れる
  const inserts = new Map<number, PlacedGlyph[]>();
  /** 編集後の行のセル（主の字）→ 書き戻す字 */
  const primary = new Map<Planned, PlacedGlyph>();
  const cellOf = new Map<number, LineCell>();
  for (const e of next) if (e.kind === "cell") cellOf.set(e.chars[0]!, e);
  if (model) {
    for (const e of fresh) {
      if (e.kind !== "new") continue;
      model.chars.forEach((i, k) => {
        const c = chars[i]!;
        // 手本のセルの始まりから新しいセルの始まりまでと同じだけ、手本の字（重ね書きはそれぞれ）から送る
        const placed: PlacedGlyph = { ...e.glyphs[k]!, pen: moved(c, position.get(e)! + shift - model.start), edited: true };
        if (k === 0) primary.set(e, placed);
        const list = inserts.get(i);
        if (list) list.push(placed);
        else inserts.set(i, [placed]);
      });
    }
  }
  const patches = new Map<TextRun, PlacedGlyph[]>();
  // 編集後の行の最後の字（新しい字なら、手本の主の字のところに入れた字の何番目か）
  const lastKept = lastCell?.kind === "cell" ? lastCell.chars[0]! : -1;
  const lastFresh = lastCell?.kind === "new" && model ? { at: model.chars[0]!, order: fresh.filter((e) => e.kind === "new").indexOf(lastCell) } : null;
  let final: PlannedEdit["last"] = null;
  for (const run of runs) {
    const glyphs: PlacedGlyph[] = [];
    for (let i = run.first; i < run.first + run.count; i++) {
      const c = chars[i]!;
      const added = inserts.get(i);
      const add = () => {
        if (!added) return;
        if (lastFresh?.at === i) final = { run, index: glyphs.length + lastFresh.order };
        glyphs.push(...added);
      };
      if (side === "before") add();
      if (!removed.has(i)) {
        const along = kept.get(i);
        const bytes = codeBytes(c.glyph.code, c.glyph.length);
        if (i === lastKept) final = { run, index: glyphs.length };
        const placed: PlacedGlyph = along === undefined ? { bytes, glyph: c.glyph, pen: c.pen, edited: false, source: i } : { bytes, glyph: c.glyph, pen: along === 0 ? c.pen : moved(c, along), edited: true, source: i };
        glyphs.push(placed);
        const cell = cellOf.get(i);
        if (cell) primary.set(cell, placed);
      }
      if (side === "after") add();
    }
    patches.set(run, glyphs);
  }

  const index = from + fresh.length + suffix;
  const at = next[index];
  const last = next[index - 1];
  const caret = last ? position.get(last)! + shift + (last.kind === "gap" ? last.width : last.advance) : at ? position.get(at)! + shift : origin + shift;
  // 字の前に並ぶ隙間
  const splits: { glyph: PlacedGlyph; widths: number[] }[] = [];
  let run: LineGap[] = [];
  next.forEach((e) => {
    if (e.kind === "gap") return void run.push(e);
    const glyph = primary.get(e);
    if (glyph && run.length > 0) splits.push({ glyph, widths: run.map((g) => g.width) });
    run = [];
  });
  // 字のある範囲（前後の空白の字・隙間は描かれない）：書き換えの前と後
  const inkOf = (list: readonly Planned[], at: (e: Planned) => number): readonly [number, number] => {
    const ink = list.filter(isLetter);
    if (ink.length === 0) return [origin + shift, origin + shift];
    return [Math.min(...ink.map(at)), Math.max(...ink.map((e) => at(e) + (e.kind === "gap" ? e.width : e.advance)))];
  };
  const extent = { before: inkOf(elements, (e) => (e.kind === "new" ? origin : e.start)), after: inkOf(next, (e) => position.get(e)! + shift) };
  return { changed: true, patches, rejected, missing: new Map(), caret: { index, position: caret }, trailing, last: final, splits, extent };
}

/**
 * 寄せの基準を、周りの行から推定する。段落の行の終わりがそろい始まりがそろわなければ「終わり」、中央がそろえば
 * 「中央」。1行だけの段落は、始まりのそろう行がほかになく、ページの中央にあれば「中央」、終わりのそろう行が
 * 2つ以上あれば「終わり」。ほかは「始まり」。
 */
export function inferAnchor(layout: TextLayout, line: TextLine, bounds?: readonly [number, number, number, number]): Anchor {
  const tolerance = 0.25 * line.size;
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  const center = (l: TextLine) => (l.start + l.end) / 2;
  const paragraph = layout.paragraphs.find((p) => p.lines.includes(line));
  const lines = paragraph?.lines ?? [line];
  if (lines.length >= 2) {
    if (lines.every((l) => near(l.start, line.start))) return "start";
    if (lines.every((l) => near(l.end, line.end))) return "end";
    if (lines.every((l) => near(center(l), center(line)))) return "center";
    return "start";
  }
  const others = layout.lines.filter((l) => l !== line && dot(l.direction, line.direction) > 0.995);
  const sameStart = others.filter((l) => near(l.start, line.start));
  // 同じ幅の行（表の欄の同じ桁の数）は、始まりも終わりもそろう：それだけでは決まらない。始まりだけがそろう行がなく、
  // 終わりだけがそろう行（幅の違う見出し・数）があれば、終わりぞろえ（pdf-editor#44：右寄せの数を始まりぞろえと
  // 読み、長くすると右へ伸びて欄の罫線を越えた）
  // 語の間のある行（目次の項目・本文の1行）は、そろって見えても欄の数ではない：1語の行に限る
  if (!/\s/u.test(line.text.trim()) && sameStart.length > 0 && sameStart.every((l) => near(l.end, line.end)) &&
      others.some((l) => near(l.end, line.end) && !near(l.start, line.start))) return "end";
  if (sameStart.length > 0) return "start";
  if (bounds) {
    const d = line.direction;
    const corners = [dot([bounds[0], bounds[1]], d), dot([bounds[2], bounds[1]], d), dot([bounds[0], bounds[3]], d), dot([bounds[2], bounds[3]], d)];
    const middle = (Math.min(...corners) + Math.max(...corners)) / 2;
    if (Math.abs(center(line) - middle) <= Math.min(tolerance, 1)) return "center";
  }
  if (others.filter((l) => near(l.end, line.end)).length >= 2) return "end";
  // 段の右の端（見立ての端：ページの左の余白と同じだけ右の端から離れた所）に終わりが届き、段の右半分にある1行
  // （日付・番号・署名）：終わりぞろえ。始まりぞろえの1行は、段の左の端（ほかの行の始まり）の近くから始まる
  // （監査役の pdf-editor#2：右寄せの和文の日付を、始まりぞろえと読み、字を足すと折り返していた）
  const frame = layout.rooms.get(line)?.frame ?? null;
  if (frame !== null && near(line.end, frame) && others.length > 0) {
    const left = Math.min(...others.map((l) => l.start));
    if (line.start - left > (frame - left) / 2) return "end";
  }
  return "start";
}

// 既存ページを手元のツールに渡すときも、同じ規則で明示的な不可視文字を除く。
export { invisible as invisibleForEditing };
