// 描画命令への書き戻し：文字を描く命令（Tj・TJ・'・"）だけを、その場で書き換える。
//
// 考え方（§9.4）：行の行列（Tlm）を置く命令（BT・Td・TD・Tm・T*・'・"）から次のそれまでの間、ペンは文字を描く
// 命令をまたいで進み続ける。この「区間」の中では、どの字の位置も「行の行列からのペンの変位」1つで決まる。
// そこで、字を置きたいペンの位置を与えて、区間の中の命令を TJ の数（ペンの送り）で書き直す：
//   - 区間の中で最初に変わる命令から、区間の終わりまでを書き直す。変えない字は元のペンの位置に置く。
//   - 区間の外は、行の行列で位置が決まり、ペンに依らないので、1バイトも変えない。
//   - 文字を描く命令のほかは（書体・色・印つきコンテンツ・図形など）すべて元のまま。書き直した字は、元の命令と
//     同じグラフィックス状態・同じ描画順・同じ印の中に描かれる。
// ペンの送りは、抽出（src/text/extract.ts）と同じ式で計算する。書き直す前と同じ計算になる字は、位置が1ビットも
// 変わらない。
//
// 段落の組み直し（Phase 4）では、字が別の行・別の書体の命令へ移る。字は「元と同じ状態」で描かなければならないので、
// 書き換える命令の場所に、状態を設定する命令と、それを元に戻す命令も書く（PlacedGlyph.style）：
//   - 設定して戻せる状態（書体と大きさ Tf・横の倍率 Tz・立ち上がり Ts・描画モード Tr・色・行の行列 Tm）は、
//     その字の前で設定し、置き換えた範囲の終わりまでに、必ず元の値に戻す。範囲の後ろの命令は、前と同じ状態で動く。
//   - 戻せない状態（切り抜き・ExtGState・線の属性など。TextRun.context）が違う命令には、描かない（hostProblem）。
//   - 行の行列を戻すと、ペンは行の始まりに戻る。区間の残りの字は、そこからの TJ の数で元の位置に置く。
//   - 行の行列を置いて戻すのは、区間の行の行列が、絶対の位置（Tm・BT）で決まっているときだけ。相対の位置決め
//     （Td・TD・T*・'・"）を積み重ねて決まった行の行列は、表示するソフトが自分で計算した値で、こちらが数に書いて
//     戻すと、最後の桁が違いうる（後ろに続く、相対の位置決めの字が、すべてその分ずれる。画素の境目にいる字は、
//     描かれ方が変わる）。そこでは、行の行列に触らずに、別の行の字を立ち上がり（Ts）とペンの送りで置く：
//     立ち上がりは、戻すのに計算が要らない（元の数を書くだけ）。縦書きの書体と、向き・拡大の違う字には使えない
//     （行の行列を置いて戻す）。
//   - 文字を描く命令のほかで消すのは、置き換える命令の直前の、効果のなくなった Tm（すぐ次の Tm で上書きされるか、
//     字を描かずにテキストオブジェクトが終わる）と、何も書かなくなった命令の前の区切りの空白1つだけ。

import type { ContentOp } from "../content/parse";
import { PdfError } from "../errors";
import { deflate } from "../filters";
import type { FontGlyph } from "../font/font";
import { isDelimiter, isWhitespace } from "../lexer";
import { PdfDict, PdfName, PdfStream, PdfString, type PdfObject } from "../objects";
import { adjustAdvance, glyphAdvance, type TextChar, type TextRun } from "../text/extract";
import { sameColor, type Color } from "../text/color";
import { formatName, formatNumber, formatString } from "../writer";
import type { ContentEdit } from "./graphics";
import { codeBytes } from "./encode";

/** 編集できない・書き戻せないときの例外 */
export class EditError extends PdfError {
  override name = "EditError";
}

/** 命令の中に置く1字 */
export interface PlacedGlyph {
  /** 文字列に書くバイト列（1つのコード） */
  readonly bytes: Uint8Array;
  readonly glyph: FontGlyph;
  /**
   * 描く前のペンの座標（置く命令の run.matrix の空間）。命令のベースラインの上になくてもよい（別の行に置く字）：
   * そのときは、行の行列を置いて描き、後で戻す
   */
  readonly pen: readonly [number, number];
  /**
   * 編集した行の字か。編集した行の字の間の数は、小数4桁（字の大きさの 1000 万分の 1）に丸める。
   * 変えない字（同じ命令にいる、ほかの行の字）は、元の位置を丸めずに再現する。
   */
  readonly edited: boolean;
  /**
   * 別の実行（同じコンテンツの実行の、別の命令）の状態で描く字：その実行の書体・大きさ・横の倍率・立ち上がり・
   * 描画モード・色・字の向きと拡大（行の行列 × CTM の、移動を除いた部分）で描く。なければ、置く命令の状態。
   * 字間・語間は、置く命令のもののまま（字の位置は pen で決まる）。
   */
  readonly style?: TextRun;
  /** 元からある字なら、その番号（書き戻す前のページの chars の添字）。新しく入れる字にはない */
  readonly source?: number;
  /**
   * 行ごと運ぶ字（後ろに続く行を送る）：別のベースラインへ動かすが、行の中の字の並びは変えない。字の間の数は、
   * 変えない字と同じに、元の位置を丸めずに再現する（edited は false）
   */
  readonly carried?: boolean;
}

/** 命令の実行ごとの、新しい字の並び（描く順） */
export type RunPatches = ReadonlyMap<TextRun, readonly PlacedGlyph[]>;

type Item = Uint8Array | number;

/**
 * 書き換えたコンテンツのストリーム。辞書は元のものから、符号化に関わる項目を除いて Flate にする。展開したデータは
 * 文書に覚えさせる（doc.setDecoded）：書いた直後に、編集器が同じページを読み直す（ページを分けたページでは、原本と
 * 続きのページの写しを、編集のたびに読む）。圧縮したものを展開し直さない
 */
export function contentStream(doc: DecodedMemory, dict: PdfDict, data: Uint8Array): PdfStream {
  const map = new Map(dict.map);
  for (const key of ["Filter", "DecodeParms", "Length", "DL", "F", "FFilter", "FDecodeParms"]) map.delete(key);
  map.set("Filter", new PdfName("FlateDecode"));
  // 速い圧縮：字を打つたびに作り直すので（図形の多いページでは、ふつうの圧縮が編集1回の半分を占めた）
  const stream = new PdfStream(new PdfDict(map), deflate(data, { fast: true }), 0);
  doc.setDecoded(stream, data);
  // 覚えるのは、新しいものから KEEP_DECODED 個だけ（取り消しの履歴に残る古い内容は、読むときに展開し直す）
  let kept = recentlyMade.get(doc);
  if (!kept) recentlyMade.set(doc, (kept = []));
  kept.push(stream);
  if (kept.length > KEEP_DECODED) doc.forgetDecoded(kept.shift()!);
  return stream;
}

/** 展開したデータを覚えさせる文書（PdfDocument） */
interface DecodedMemory {
  setDecoded(stream: PdfStream, data: Uint8Array): void;
  forgetDecoded(stream: PdfStream): void;
}
/** 展開したデータを覚えておく、書き換えたコンテンツのストリームの数（文書ごと。1回の編集で、原本と続きのページの写し） */
const KEEP_DECODED = 16;
const recentlyMade = new WeakMap<DecodedMemory, PdfStream[]>();

/** 元の字を、そのままの位置に置く */
export function originalGlyphs(run: TextRun, chars: readonly TextChar[]): PlacedGlyph[] {
  const out: PlacedGlyph[] = [];
  for (let i = run.first; i < run.first + run.count; i++) {
    const c = chars[i]!;
    out.push({ bytes: codeBytes(c.glyph.code, c.glyph.length), glyph: c.glyph, pen: c.pen, edited: false, source: i });
  }
  return out;
}

/**
 * コンテンツ（ページの内容か、1つのフォーム）を書き直したバイト列を返す。
 * @param data コンテンツ（展開したもの）
 * @param ops data の命令の列（parseContent）
 * @param runs このコンテンツの1回の実行の、文字を描く命令の実行（実行した順）
 * @param chars ページの字（run.first・run.count が指すもの）
 * @param patches 書き換える実行と、その新しい字の並び
 * @param options.verbatim false にすると、書き直しても同じになる命令も、元のバイトを残さずに書き直す
 *   （書き出しそのものを確かめるためのもの。既定は true）
 * @param options.edits 一緒に当てる、字を描く命令の外の書き換え（図形・画像を動かす命令。graphics.ts の moveGraphics）
 */
export function patchContent(
  data: Uint8Array,
  ops: readonly ContentOp[],
  runs: readonly TextRun[],
  chars: readonly TextChar[],
  patches: RunPatches,
  options: { verbatim?: boolean; edits?: readonly ContentEdit[] } = {},
): Uint8Array {
  const verbatim = options.verbatim ?? true;
  const segments = new Map<number, TextRun[]>();
  for (const run of runs) {
    const list = segments.get(run.segment);
    if (list) list.push(run);
    else segments.set(run.segment, [run]);
  }
  const replacements: { start: number; end: number; bytes: Uint8Array }[] = [];
  for (const list of segments.values()) {
    const first = list.findIndex((r) => patches.has(r));
    if (first < 0) continue;
    let pen: readonly [number, number] = list[first]!.start;
    // 区間の行の行列が、絶対の位置（Tm・BT）で決まったか。相対の位置決めで決まったなら、置いて戻さない
    let absolute = false;
    for (let k = list[0]!.op; k >= 0; k--) {
      const o = ops[k]!.operator;
      if (o === "Tm" || o === "BT") absolute = true;
      if (LINE.has(o)) break;
    }
    /** 書き直した実行ごとの、書いたものの終わりでの立ち上がり（前の Ts を消して、分からなければ null）と、一緒に消した後ろの Ts（命令の番号） */
    const exits = new Map<TextRun, number | null>();
    let dropped = -1;
    for (let i = first; i < list.length; i++) {
      const run = list[i]!;
      const op = ops[run.op];
      if (!op || !SHOW.has(op.operator)) throw new EditError(`operation ${run.op} is not a text-showing operator`);
      const patch = patches.get(run);
      if (!patch && verbatim && pen[0] === run.start[0] && pen[1] === run.start[1]) {
        // 変えない命令で、始まりのペンも元のまま：何もしない
        pen = run.end;
        continue;
      }
      const { pieces, end } = place(run, patch ?? originalGlyphs(run, chars), pen, absolute);
      const only = pieces.length === 0 ? [] : pieces.length === 1 && "show" in pieces[0]! ? pieces[0].show : null;
      if (verbatim && only && sameItems(only, originalItems(op))) {
        // 元の命令と同じ字・同じ数になった：元のバイトのまま残す。ペンは、元の命令が送った分（終わりの数も含む）だけ進む
        pen = pen[0] === run.start[0] && pen[1] === run.start[1] ? run.end : [pen[0] + (run.end[0] - run.start[0]), pen[1] + (run.end[1] - run.start[1])];
        continue;
      }
      pen = end;
      // 効果のない行の行列を残さない（編集を重ねても、置いて戻す命令が溜まらない）：
      // - 終わりに置いた行の行列のすぐ後ろが Tm か ET なら、その行列は何にも効かない。書かない
      // - 直前の命令が Tm で、書くものも Tm から始まるか、何も書かずにすぐ後ろが Tm か ET なら、直前の Tm は何にも
      //   効かない。一緒に置き換えて消す
      const sets = (p: Piece | undefined) => !!p && "raw" in p && p.raw.endsWith(" Tm");
      const following = ops[run.op + 1];
      const over = following?.operator === "Tm" || following?.operator === "ET";
      if (over && sets(pieces[pieces.length - 1])) pieces.pop();
      let start = op.start;
      let stop = op.end;
      const previous = ops[run.op - 1];
      const nothing = pieces.every((p) => ("raw" in p ? p.raw === "" : p.show.length === 0));
      const plain = op.operator === "Tj" || op.operator === "TJ";
      if (plain && previous?.operator === "Tm" && (sets(pieces[0]) || (nothing && over))) start = previous.start;
      // 効果のない立ち上がり（Ts）も残さない（別の行へ動かした字を、また動かしても・消しても、命令が溜まらない）：
      // - 終わりに戻した立ち上がりのすぐ後ろが Ts なら、書かない
      // - 直前の命令が Ts で、書くものも Ts から始まるか、何も書かずにすぐ後ろが Ts なら、直前の Ts は何にも効かない。
      //   一緒に置き換えて消す。その前の立ち上がり（すぐ前が、同じ区間の字を描く命令なら分かる）と同じ値を設定する
      //   命令は、書かない
      // - 書いたものの終わりの立ち上がりと同じ値を設定する、すぐ後ろの Ts も、一緒に置き換えて消す
      const lifts = (p: Piece | undefined): p is { raw: string; rise: number } => !!p && "raw" in p && p.rise !== undefined;
      const lifted = following?.operator === "Ts" && typeof following.operands[0] === "number";
      if (lifted && lifts(pieces[pieces.length - 1])) pieces.pop();
      /** 書いたものの始まりでの立ち上がり（分からなければ null） */
      let entering: number | null = run.rise;
      if (plain && previous?.operator === "Ts" && dropped !== run.op - 1 && (lifts(pieces[0]) || (nothing && lifted))) {
        start = previous.start;
        const prior = list[i - 1];
        entering = prior && prior.op === run.op - 2 ? (exits.has(prior) ? exits.get(prior)! : prior.rise) : null;
        const head = pieces[0];
        if (lifts(head) && head.rise === entering) pieces.shift();
      }
      const set = pieces.filter(lifts);
      const leaving = set.length > 0 ? set[set.length - 1]!.rise : entering;
      if (lifted && leaving !== null && leaving === following.operands[0]) {
        stop = following.end;
        dropped = run.op + 1;
      }
      exits.set(run, leaving);
      const bytes = write(op, pieces);
      // 何も書かないなら、前の区切りの空白（0x20）も1つ消す。後ろに区切りが残るときだけ（空白は注釈を終わらせないので、
      // 消しても命令の読み方は変わらない）。入れた字を消すと、元のバイト列に戻る
      if (bytes.length === 0 && data[start - 1] === 0x20 && (stop >= data.length || isWhitespace(data[stop]!))) start--;
      replacements.push({ start, end: stop, bytes });
    }
  }
  // 図形・画像を動かす書き換え（graphics.ts）は、字を描く命令の外：同じ所から始まるものは、こちらを先に置く
  return splice(data, [...(options.edits ?? []), ...replacements]);
}

const SHOW = new Set(["Tj", "TJ", "'", '"']);
/** 行の行列を置く命令（区間の始まり） */
const LINE = new Set(["BT", "Td", "TD", "Tm", "T*", "'", '"']);

/** 書き換えた命令の場所に書くもの：字を描く命令（TJ の要素の並び）か、状態を設定する命令 */
type Piece = { readonly show: Item[] } | { readonly raw: string; /** 立ち上がりを設定する命令なら、その値 */ readonly rise?: number };

type Linear = readonly [number, number, number, number];
const linearOf = (m: readonly number[]): Linear => [m[0]!, m[1]!, m[2]!, m[3]!];
const sameLinear = (a: Linear, b: Linear) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

/** 命令で設定して戻せる状態が同じか（書体・大きさ・横の倍率・立ち上がり・描画モード・色） */
function sameStyle(a: TextRun, b: TextRun): boolean {
  return a === b || (a.font === b.font && a.fontSize === b.fontSize && a.scaling === b.scaling && a.rise === b.rise && a.renderMode === b.renderMode && sameColor(a.fill, b.fill) && sameColor(a.stroke, b.stroke));
}

/** 色を設定する命令。設定し直せない色（呼んだ側から受け継いだ、資源の名前で決まる色）なら例外 */
function colorOps(c: Color, local: boolean, stroke: boolean): string {
  if (!local) throw new EditError("a color inherited from the caller cannot be set again");
  const values = c.values.map(formatNumber).join(" ");
  if (c.resource === null && c.pattern === undefined) {
    const op = c.space === "DeviceGray" ? "g" : c.space === "DeviceRGB" ? "rg" : c.space === "DeviceCMYK" ? "k" : null;
    if (op !== null) return `${values} ${stroke ? op.toUpperCase() : op}`;
  }
  const select = `${formatName(c.resource ?? c.space)} ${stroke ? "CS" : "cs"}`;
  if (c.values.length === 0 && c.pattern === undefined) return select;
  return `${select} ${values}${values && c.pattern !== undefined ? " " : ""}${c.pattern !== undefined ? formatName(c.pattern) : ""} ${stroke ? "SCN" : "scn"}`;
}

/** 状態を from から to に変える命令の並び（立ち上がり Ts のほか：それは place が別に書く）。変えられなければ例外 */
function styleOps(from: TextRun, to: TextRun): string[] {
  const out: string[] = [];
  if (from.font !== to.font || from.fontSize !== to.fontSize) {
    if (to.fontName === null) throw new EditError("a font that is not set by a Tf operator of the same content cannot be set again");
    out.push(`${formatName(to.fontName)} ${formatNumber(to.fontSize)} Tf`);
  }
  if (from.scaling !== to.scaling) out.push(`${formatNumber(to.scaling)} Tz`);
  if (from.renderMode !== to.renderMode) {
    // 描画モード 4〜7 は、字の形を切り抜きに加える（§9.4.3）：設定して戻しても、切り抜きが変わる
    if (![0, 1, 2, 3].includes(from.renderMode) || ![0, 1, 2, 3].includes(to.renderMode)) throw new EditError("text that adds to the clipping path cannot be moved");
    out.push(`${formatNumber(to.renderMode)} Tr`);
  }
  if (!sameColor(from.fill, to.fill)) out.push(colorOps(to.fill, to.fillLocal, false));
  if (!sameColor(from.stroke, to.stroke)) out.push(colorOps(to.stroke, to.strokeLocal, true));
  return out;
}

/**
 * 実行 host の命令の場所に、実行 style の状態の字を描けない理由。描けるなら null。
 * 描けるのは：同じコンテンツの同じ実行で、戻せない状態（文脈）が同じで、状態を設定する命令と戻す命令が書けるとき。
 */
export function hostProblem(host: TextRun, style: TextRun): string | null {
  if (host === style) return null;
  if (host.execution !== style.execution) return "the glyphs are drawn by different content streams";
  if (host.context !== style.context) return "the glyphs are drawn under different clipping or graphics state parameters";
  if (host.fillAlpha !== style.fillAlpha || host.strokeAlpha !== style.strokeAlpha) return "the glyphs are drawn with different opacity";
  const c = host.ctm;
  if (!sameLinear(linearOf(host.matrix), linearOf(style.matrix)) && !(Math.abs(c[0] * c[3] - c[1] * c[2]) > 0)) return "the coordinate system cannot be inverted";
  try {
    styleOps(host, style);
    styleOps(style, host);
  } catch (e) {
    if (e instanceof EditError) return e.message;
    throw e;
  }
  return null;
}

/**
 * 字を、与えたペンの位置に置く：書くものの並び（字を描く命令と、状態・行の行列を設定して戻す命令）と、終わりのペン。
 * 置く命令のベースラインの上の、置く命令の状態の字だけなら、字を描く命令が1つ。
 */
function place(run: TextRun, glyphs: readonly PlacedGlyph[], start: readonly [number, number], absolute: boolean): { pieces: Piece[]; end: [number, number] } {
  const H = run.line;
  const pieces: Piece[] = [];
  let items: Item[] = [];
  const flush = () => {
    if (items.length > 0) pieces.push({ show: items });
    items = [];
  };
  /** 今の状態（どの実行のものか。立ち上がりで置いた字の後は、立ち上がりだけを替えたもの）と、今の行の行列（置く命令のものでなければ、その向きと拡大・原点） */
  let style = run;
  /** 状態を to に変える。立ち上がりを設定する命令は、ほかと分けて、頭では先・終わりでは後ろに書く（効果のないものを見分けて消せる） */
  const setStyle = (to: TextRun, closing: boolean) => {
    if (sameStyle(style, to)) return;
    flush();
    const rest = styleOps(style, to);
    const rise: Piece[] = style.rise !== to.rise ? [{ raw: `${formatNumber(to.rise)} Ts`, rise: to.rise }] : [];
    const others: Piece[] = rest.length > 0 ? [{ raw: rest.join(" ") }] : [];
    pieces.push(...(closing ? [...others, ...rise] : [...rise, ...others]));
    style = to;
  };
  let block: { linear: Linear; origin: readonly [number, number]; same: boolean } | null = null;
  /** 今の行の行列の空間でのペン */
  const pen: [number, number] = [start[0], start[1]];
  const hostLinear = linearOf(H);
  /** 置く命令の空間の点を、今の行の行列（block）の空間へ */
  const local = (p: readonly [number, number]): [number, number] => {
    const b = block!;
    const dx = p[0] - b.origin[0];
    const dy = p[1] - b.origin[1];
    if (b.same) return [dx, dy];
    // テキスト空間のベクトルにして、block の向きと拡大で戻す
    const vx = dx * H[0] + dy * H[2];
    const vy = dx * H[1] + dy * H[3];
    const [a, bb, c, d] = b.linear;
    const det = a * d - bb * c;
    return [(vx * d - vy * c) / det, (vy * a - vx * bb) / det];
  };
  const restoreLine = () => {
    flush();
    pieces.push({ raw: `${H.map(formatNumber).join(" ")} Tm` });
    block = null;
    pen[0] = pen[1] = 0;
  };
  for (const g of glyphs) {
    const s = g.style ?? run;
    const vertical = s.font.vertical;
    const axis: 0 | 1 = vertical ? 1 : 0;
    const other = vertical ? 0 : 1;
    // TJ の数 1000 あたりのペンの送り（符号は逆）
    const unit = vertical ? s.fontSize : s.fontSize * s.hScale;
    // 大きさ 0 の字：TJ の数でペンを送れず、こちらの計算では数に意味がない（表示するソフトが別の大きさで描くなら、
    // 数を落とすと位置が変わる）。書き直さない
    if (!(Math.abs(unit) > 0) || !Number.isFinite(unit)) throw new EditError("text of zero size cannot be rewritten");
    // 置く命令の行の上に、同じ向きと拡大で置く字か
    const plain = sameLinear(linearOf(s.matrix), linearOf(run.matrix));
    const tolerance = 1e-9 * Math.max(1, Math.abs(g.pen[other]));
    /** 立ち上がりで置く字の、置く命令のベースラインからの高さ */
    let lift = 0;
    // 置く命令の行（行の行列を戻した後は、ペンは行の始まり）のベースラインの上か
    if (plain && Math.abs(g.pen[other] - (block ? 0 : pen[other])) <= tolerance) {
      if (block) restoreLine();
    } else if (plain && !vertical && !absolute) {
      // 行の行列に触らずに、立ち上がりで別のベースラインへ
      if (s === run && !g.edited && !g.carried) throw new EditError("a glyph cannot be moved off its baseline within a text-showing operator");
      if (block) restoreLine();
      lift = g.pen[1] - pen[1];
    } else {
      if (s === run && !g.edited && !g.carried) throw new EditError("a glyph cannot be moved off its baseline within a text-showing operator");
      // 字の向きと拡大（テキスト空間）：CTM が同じ向きと拡大なら、その実行の行の行列のもの。違えば、CTM の分を戻す
      let linear = linearOf(s.line);
      if (!plain && !sameLinear(linearOf(s.ctm), linearOf(run.ctm))) {
        const m = s.matrix;
        const c = run.ctm;
        const det = c[0] * c[3] - c[1] * c[2];
        if (!(Math.abs(det) > 0) || !Number.isFinite(det)) throw new EditError("the coordinate system cannot be inverted");
        linear = [(m[0] * c[3] - m[1] * c[2]) / det, (m[1] * c[0] - m[0] * c[1]) / det, (m[2] * c[3] - m[3] * c[2]) / det, (m[3] * c[0] - m[2] * c[1]) / det];
      } else if (plain) linear = hostLinear;
      const current: typeof block = block;
      if (!current || !sameLinear(current.linear, linear) || !(Math.abs(local(g.pen)[other]) <= tolerance)) {
        // 行の行列を置く：原点は、置く命令の空間の点 g.pen（テキスト空間では g.pen × H）
        flush();
        const origin: [number, number] = [g.pen[0] * H[0] + g.pen[1] * H[2] + H[4], g.pen[0] * H[1] + g.pen[1] * H[3] + H[5]];
        if (!linear.every(Number.isFinite) || !origin.every(Number.isFinite)) throw new EditError("the position of a glyph cannot be written");
        pieces.push({ raw: `${[...linear, ...origin].map(formatNumber).join(" ")} Tm` });
        block = { linear, origin: g.pen, same: sameLinear(linear, hostLinear) };
        pen[0] = pen[1] = 0;
      }
    }
    setStyle(lift === 0 ? s : { ...s, rise: tidy(s.rise + lift) }, false);
    const target = block ? local(g.pen)[axis] : g.pen[axis];
    const along = target - pen[axis];
    const n = adjustment(along, target, pen[axis], unit, g.edited, (v) => adjustAdvance(v, vertical, s.fontSize, s.hScale)[axis]);
    if (n !== 0) {
      items.push(n);
      const [tx, ty] = adjustAdvance(n, vertical, s.fontSize, s.hScale);
      pen[0] += tx;
      pen[1] += ty;
    }
    const last = items[items.length - 1];
    if (last instanceof Uint8Array) items[items.length - 1] = concat(last, g.bytes);
    else items.push(g.bytes);
    // 字間・語間は、置く命令のもののまま
    const [tx, ty] = glyphAdvance(g.glyph, s.font, s.fontSize, run.charSpacing, run.wordSpacing, s.hScale);
    pen[0] += tx;
    pen[1] += ty;
  }
  flush();
  // 範囲の終わりまでに、状態と行の行列を元に戻す
  setStyle(run, true);
  if (block) restoreLine();
  return { pieces, end: pen };
}

/** 立ち上がりの数：短い数で（10 億分の 1 の範囲で）同じ高さになるなら、それを書く */
function tidy(v: number): number {
  const rounded = Math.round(v * 1e6) / 1e6 + 0;
  return Math.abs(rounded - v) <= 1e-9 * Math.max(1, Math.abs(v)) ? rounded : v;
}

/**
 * 編集した行の字の前に書く、ペンを along だけ送る TJ の数（小数4桁に丸める）。unit は TJ の数 1000 あたりの送り。
 * 書き直し（place）が書く数そのもの：書き直しを待たずに、同じ数で字を置いて見せる画面も、これで求める
 */
export function editedAdjustment(along: number, unit: number): number {
  const exact = (-along * 1000) / unit;
  if (!Number.isFinite(exact)) throw new EditError("text of zero size cannot be repositioned");
  return Math.round(exact * 1e4) / 1e4 + 0;
}

/** ペンを along だけ送って target に置くための TJ の数。要らなければ 0 */
function adjustment(along: number, target: number, current: number, unit: number, edited: boolean, advance: (n: number) => number): number {
  if (along === 0) return 0;
  const rounded = editedAdjustment(along, unit);
  if (edited) return rounded;
  // 変えない字：丸めた数で元の位置に（計算の誤差の範囲で）戻るなら、それを使う（元の命令の数がそのまま出る）。
  // 戻らなければ、丸めない数
  const tolerance = 1e-11 * Math.max(1, Math.abs(target));
  if (Math.abs(along) <= tolerance) return 0;
  if (Math.abs(current + advance(rounded) - target) <= tolerance) return rounded;
  return Number(formatNumber((-along * 1000) / unit));
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** 元の命令の要素（文字列と数）。続く文字列はつなぎ、0 の数は除く（place の出す形） */
function originalItems(op: ContentOp): Item[] | null {
  const a = op.operands;
  let raw: readonly PdfObject[];
  if (op.operator === "TJ") {
    if (!Array.isArray(a[0])) return null;
    raw = a[0];
  } else {
    const s = a[op.operator === '"' ? 2 : 0];
    raw = s === undefined ? [] : [s];
  }
  const out: Item[] = [];
  for (const x of raw) {
    if (typeof x === "number") {
      if (x !== 0) out.push(x);
    } else if (x instanceof PdfString) {
      if (x.bytes.length === 0) continue;
      const last = out[out.length - 1];
      if (last instanceof Uint8Array) out[out.length - 1] = concat(last, x.bytes);
      else out.push(x.bytes);
    } else return null; // 文字列でも数でもない要素（読むときは無視する）：書き直して除く
  }
  // 終わりの数は、区間の次の命令の字の位置にだけ効く。place は次の命令の側で送るので、ここでは比べない
  while (typeof out[out.length - 1] === "number") out.pop();
  return out;
}

function sameItems(a: readonly Item[], b: readonly Item[] | null): boolean {
  if (!b || a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    if (typeof x === "number" || typeof y === "number") return x === y;
    return x.length === y.length && x.every((v, k) => v === y[k]);
  });
}

/** 命令を書く。' と " は、行を送る部分（T*。" は語間・字間も）を先に書く */
function write(op: ContentOp, pieces: readonly Piece[]): Uint8Array {
  const hex = firstString(op)?.hex ?? false;
  let text = "";
  if (op.operator === "'") text = "T*";
  else if (op.operator === '"') {
    const [aw, ac] = op.operands;
    if (typeof aw === "number") text += `${formatNumber(aw)} Tw `;
    if (typeof ac === "number") text += `${formatNumber(ac)} Tc `;
    text += "T*";
  }
  const parts: Uint8Array[] = [];
  const put = (s: string) => parts.push(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  if (text) put(text);
  for (const piece of pieces) {
    if ("raw" in piece) {
      if (piece.raw === "") continue;
      if (parts.length > 0) put(" ");
      put(piece.raw);
      continue;
    }
    const items = piece.show;
    if (items.length === 0) continue;
    if (parts.length > 0) put(" ");
    if (items.length === 1 && items[0] instanceof Uint8Array) {
      parts.push(formatString(items[0], hex));
      put(" Tj");
    } else {
      put("[");
      for (const item of items) {
        if (typeof item === "number") put(formatNumber(item));
        else parts.push(formatString(item, hex));
      }
      put("] TJ");
    }
  }
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function firstString(op: ContentOp): PdfString | null {
  for (const x of op.operands) {
    if (x instanceof PdfString) return x;
    if (Array.isArray(x)) for (const y of x) if (y instanceof PdfString) return y;
  }
  return null;
}

/** data の範囲を置き換える。置き換えの前後が、隣の字句とつながらないようにする */
function splice(data: Uint8Array, replacements: { start: number; end: number; bytes: Uint8Array }[]): Uint8Array {
  if (replacements.length === 0) return data;
  replacements.sort((a, b) => a.start - b.start);
  const parts: Uint8Array[] = [];
  let at = 0;
  const regular = (c: number | undefined) => c !== undefined && !isWhitespace(c) && !isDelimiter(c);
  const SPACE = Uint8Array.of(0x20);
  for (const r of replacements) {
    if (r.start < at) throw new EditError("operations to rewrite overlap");
    parts.push(data.subarray(at, r.start));
    const before = r.start > 0 ? data[r.start - 1] : undefined;
    const after = data[r.end];
    if (r.bytes.length === 0) {
      // 命令を消す：前後の字句がつながらないように、空白を1つ残す
      if (regular(before) && regular(after)) parts.push(SPACE);
    } else {
      if (regular(before) && regular(r.bytes[0])) parts.push(SPACE);
      parts.push(r.bytes);
      if (regular(r.bytes[r.bytes.length - 1]) && regular(after)) parts.push(SPACE);
    }
    at = r.end;
  }
  parts.push(data.subarray(at));
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
