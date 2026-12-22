// 文書の編集：行の文字を書き換え、文書（PdfDocument）に書き戻す。
//
// 変わるのは、触った行だけ。ほかのページ・同じページのほかの場所は、同じストリームを共有していても変えない：
// - ページの内容を変えるときは、そのページのための新しいストリームを作り、ページの /Contents をそれに替える。
// - フォーム XObject の中の字を変えるときは、ページからそのフォームまでの道筋を複製する：字のあるフォームを
//   書き換えた複製を作り、それを描いていた Do が複製を指すように、呼んだ側（フォームなら、その複製）の資源を
//   書き換える。最後にページの /Resources（と、必要なら /Contents）を替える。元のフォームはそのまま残るので、
//   同じフォームを描いているほかの場所（ほかのページのレターヘッドなど）は変わらない。
// - 書き戻すたびに、ページを読み直して確かめる：変えていない字はすべて元の位置に、書き換えた字は決めた位置に、
//   元の書体である。そうでなければ文書を元に戻して EditError を投げる（壊れた結果を残さない）。
// - 取り消し・やり直しは、替えたオブジェクトの前後の値を覚えて戻す。
// - 行が増えて、ページの本文に収まらない分は、すぐ後ろに足した続きのページに載せる（pages.ts・sheets.ts）。編集器は、
//   元のページと続きのページを、縦に続く1枚のページとして読み、直す。文書では、どちらのページも、原本（内容の
//   すべてを持つページのオブジェクト。ページ木の外）から、載らないものを消した写し：編集のたびに、原本を書き換え、
//   写しを作り直して、読み直して確かめる。ページの番号（DocumentEditor.page の index）は、元のページのもの：
//   ページが増えても変わらない。

import { pageContent } from "../content/page";
import { parseContent } from "../content/parse";
import { editingReader, pageProgram } from "../content/program";
import type { ChangeMark, PageEntry, PdfDocument } from "../document";
import { PdfError } from "../errors";
import { isFallbackFont } from "../font/font";
import { forbidsEditing, inspectFonts, type ForbiddingFont } from "../font/license";
import { parseSfnt } from "../font/sfnt";
import { SimilarFont, similarFontFrom, similarScript, type SimilarFit, type SimilarScript, type SimilarSignature } from "../font/similar";
import { PdfDict, PdfName, PdfRef, PdfStream, type PdfObject } from "../objects";
import { pageAnnotations, redrawnAnnotation, reshapedAnnotation, shiftedAnnotation, type PlacedAnnotation, type RedrawnBlock } from "./annotations";
import { drawsNothing } from "../text/cutout";
import { TextExtractor, inherited, type Box, type PageShape, type PageText, type TextChar, type TextExecution, type TextRun } from "../text/extract";
import { formatName } from "../writer";
import { BLACK, sameColor, type Color } from "../text/color";
import { layoutText, relineText, type TextLayout, type TextLine, type Vector } from "../text/layout";
import { FontEncoders } from "./encode";
import { GlyphSources, familyOf, type SimilarJob } from "./sources";
import { extendFont, unwrittenWidths, writeWidths, type FontAddition } from "./supplement";
import type { PdfFont } from "../font/font";
import { measuredLines } from "./measured";
import { charCorners, clipOverrun, elementText, inferAnchor, insideArea, lineText, planLineEdit, withGaps, withHeld, type Anchor, type EditableLine, type HeldGap, type LineChange, type PlannedEdit } from "./line";
import { clipped, flowBelow, glyphBox, graphicMarks, jointShifts, lineMarks, pinnedGraphics, pinnedLines, type FlowOrigin, type FlowProp, type FlowRef, type FlowStop, type PageMarks } from "./flow";
import { pageGraphics } from "./picture";
import { carrierShift, moveGraphics, readGraphics, redrawPath, stretchPath, type PageGraphics } from "./graphics";
import { authoredBodyLines, bodyPage, bodyRange, charRanges, charSheets, pageGround, pageSpot, relistPages, sheetLookup, spreadLayout, tallAnnotations, tallGraphics, tallText, type AuthoredLine, type PageBody, type SheetLookup, type Spread } from "./pages";
import { attachedDecor, flowMatches, grownRoom, jointHome, jointOf, lacksRoom, lineLift, offsetOf, pageText, planParagraphEdit, positionAt, sheetHomes, stuckDecor, textBetween, waitingExtent, widestPlan, type FlowEntry, type WaitingParagraph, type ComposedLine, type Composition, type DecorMemory, type FlowMemory, type MovedBlock, type PagePaging, type ParagraphPlan, type PlannedDecor, type Position, type ReflowProblem } from "./paragraph";
import { EditError, contentStream, patchContent, type PlacedGlyph } from "./patch";
import { fillChanges, readForm, type FieldValue, type FormFallback, type FormField, type FormReading } from "./form";
import { deriveSheet, verifySheet, type SheetKeep } from "./sheets";
import { linePoint, locateLine, nearestStop, neighbourLine, paragraphIndex, type ViewSheets } from "./view";

/** 字に付いた注釈の外観を、元の描き方のまま作り直せない：編集を断る（EditResult.refused の "decor"） */
class DecorRefused extends EditError {
  constructor() {
    super("the appearance of an annotation cannot be redrawn as it was drawn");
  }
}

/** オブジェクトの置き換え（取り消しの単位） */
export interface Change {
  readonly ref: PdfRef;
  readonly before: PdfObject;
  readonly after: PdfObject;
  /** フォントのオブジェクトの置き換え（当てたら、読んだフォントを読み直す） */
  readonly font?: boolean;
}

export interface EditResult {
  /** 文書が変わったか。入れる字に書けないものがあれば（rejected）、何も変えない。同じ字への置き換えも変えない */
  readonly changed: boolean;
  /** 入れられなかった字（元の書体に字形がない） */
  readonly rejected: readonly string[];
  /** 編集後のキャレットの位置（ユーザー空間の点。入れた文字列の終わりの、ベースラインの上）。変えなかったときは元の行での位置 */
  readonly caret: Vector;
  /** 編集後の行の要素での、キャレットの境目の番号（行が、決めた並びのとおりに読み直されたときに合う） */
  readonly index: number;
  /** 書体に字形を足して入れた字（同じ文書の同じ書体か、パソコンの同じ書体か、似た書体から取った） */
  readonly supplied?: readonly string[];
  /** そのうち、似た書体から形を合わせて作った字（画面は小さく知らせる）。difference は手本の字との形の違い（em） */
  readonly similar?: readonly SimilarUse[];
  /** 似た書体で補えたが、その書体がまだ渡されていない：画面は、この id の同梱の書体を addSimilarFont で渡し、やり直せる */
  readonly wantedSimilar?: readonly string[];
  /**
   * 入れられなかった字の書体のうち、字形を足せる（TrueType か CFF の輪郭を埋め込んだ）ものの名前（部分集合の印を除く）。
   * 画面は、この名前のフォントをパソコンから読んで addFontSource で渡し、編集をやり直せる
   */
  readonly wantedFonts?: readonly string[];
  /**
   * 編集後のキャレットの位置（edit で書き戻した後のページの、行と境目）。字のない所にあれば null：終わりに続く空の
   * 段落（open が 1 以上）か、編集した範囲に字が残らなかった（emptied。キャレットの点は caret）
   */
  readonly position?: Position | null;
  /**
   * 編集した範囲（段落。行の中だけの編集なら、その行）に、字が残らなかった：行はもう文書にない。続けて打つ字は、
   * 呼ぶ側が、この編集を取り消して、消した範囲を置き換えて入れる（手本になる字が、文書に残っていない）
   */
  readonly emptied?: boolean;
  /** 段落として組み直したとき：この編集で足した行（文書の元の行の場所でない行）の数 */
  readonly added?: number;
  /**
   * 足した行が収まらないので、編集を断った（refused が "room"。何も変えていない）：足した行（文書の元の行の場所で
   * ない行。前の編集で足して、後ろを送れていないものも）が、ほかの字や図形に重なる（overlap）・ページの範囲に
   * 収まらない（outside）。後ろに続くものを送れなかった理由は held。書き戻した編集では、どちらも立たない
   */
  readonly overlap?: boolean;
  readonly outside?: boolean;
  /** refused が "room" で、見えていた字が、ページの外の行へつながるか、後ろの行として送られて、ページの外へ移って見えなくなる（outside も立つ） */
  readonly lost?: boolean;
  /**
   * 後ろに続くもの（同じ流れの、段落より下の行）を送った長さ（行送りの向き。下へが正。送っていなければ 0。層ごとに
   * 違うときは、いちばん大きいもの）。足した行の後ろを送りきれなかったときは、held に、流れを止めたもの（送れた分
   * だけ送り、残りの行は、空いた所に収まっている：収まらなければ、編集を断る）。"unwritable" は、送る行を描いて
   * いる命令が、行ごと運ぶ書き戻しに合わず、何も送れなかった
   */
  readonly sent?: number;
  readonly held?: FlowStop | "unwritable";
  /**
   * 後ろへ送ったかたまり：見えるものを囲む矩形（編集の前の位置。ユーザー空間の4点）と、送った向きと長さ。矩形の中に
   * 見えるものは、すべて同じだけ動いた。画面は、ページの画のその矩形を移せば、描き直さずに送った後を見せられる
   */
  readonly moved?: readonly MovedBlock[];
  /**
   * 送ったものを、かたまり（moved）で言い表せない：ほかの段落の流れのものも動いた（ページの流れの帳簿。層の床が
   * 動いた・空いた所へ、ほかの段落の待っていた行が落ち着いた）・1つのかたまりの中で、動いた長さが違う。画面は、
   * 描き直すまで、送った後の画を作れない（即時の映しをしない）
   */
  readonly scattered?: true;
  /**
   * 字と一緒に動かした、見える飾り（段落の中の語に付いた下線・取り消し線・地の色と、蛍光ペンなどの見える注釈。
   * decor.ts）：編集の前と後の範囲（ユーザー空間の四角。線の太さを含む。字が残らずに消した飾りは、後が空）と、
   * 塗り・線の色。plain なら、画面は、ページの画の前の範囲を周りの色で埋めて、後の範囲を塗れば、描き直さずに
   * 動かした後を見せられる
   */
  readonly decorated?: readonly DecoratedShape[];
  /**
   * 字と一緒に動かしきれなかった飾りの数：元の所に残して字から外した（四角が2つ以上の外観を持つ書き込み・切り抜きの
   * 外へ出る図形・書き戻しが決めたとおりにならなかった）か、字の一部にだけ付いている（外観を持つ書き込みの字が、
   * 2行に分かれている間）
   */
  readonly left?: number;
  /**
   * 終わりに続く空の段落の数：字のない行は文書に書けないので、呼ぶ側が覚えておき、続けて入れる文字列の前に
   * その数の "\n" を付けて、anchor（空の段落の手前の、最後の字の終わり）に入れる
   */
  readonly open?: number;
  readonly anchor?: Position | null;
  /**
   * 断った理由（何も変えていない）。段落として編集できない（行をまたぐ編集・改行を断ったとき）か、"room"：行が
   * 増えて、足した行が収まらない（overlap・outside・held に、収まらない様子）。ページをまたぐ流れができるまで、
   * 送ると物がページの外へ出る編集・足した行がほかのものに重なる編集は、断って理由を出す（ユーザーの決定、
   * 2026-12-11。docs/decisions.md の「収まらない編集は断る」）。"hidden" は、行の中の編集で入れた字・動かした字が、
   * 切り抜き（行を囲むフォームの /BBox など）の外へ出て紙面に見えない：見えない字を文書に残さないよう、書き戻さずに
   * 断った（docs/decisions.md の「見えなくなる字は入れない」）
   */
  readonly refused?: ReflowProblem | "room" | "hidden";
  /**
   * ページを分けてあるページ（行が増えて、本文に収まらない分を、すぐ後ろに足した続きのページに載せた：pages.ts）の、
   * ページの数（元のページと、続きのページ）：編集の前と後。前も後も分けていなければ、ない。数が変われば、文書の
   * ページが増えた・減った（画面は、ページの並びを取り直す。警告は出さない：ページが増えることで分かる）
   */
  readonly sheets?: { readonly before: number; readonly after: number };
}

/** 字と一緒に動かした飾り（図形・見える注釈）の、編集の前後の範囲と見た目 */
export interface DecoratedShape {
  readonly from: readonly (readonly [Vector, Vector, Vector, Vector])[];
  readonly to: readonly (readonly [Vector, Vector, Vector, Vector])[];
  /** 塗りの色（塗らない図形は、線の色）と不透明度。破線か */
  readonly color: Color;
  readonly alpha: number;
  readonly dashed: boolean;
  /** 線で描いている（塗っていない） */
  readonly line: boolean;
  /** 段落の字より後に描かれている（字の上に重なる） */
  readonly over: boolean;
  /**
   * 注釈（蛍光ペン・下線・取り消し線・波線・外観を持つもの）：どう見えるかは、表示するソフトが決める（色・不透明度・
   * 破線か・線か・字との前後は、当てにならない。範囲は、注釈の四角）
   */
  readonly annotation: boolean;
  /**
   * 前の範囲を周りの色で埋め、後の範囲を color で塗れば、描き直した画と同じになる：不透明な一色（模様でない）を、
   * ふつうの重ね方で、切り抜かれずに、破線でなく描いた図形で、変わる範囲（前にも後にもある四角は除く）の周り
   * （PLAIN_MARGIN の幅）に、ほかの見えるものの境目がない（図形・画像・注釈がないか、範囲ごと覆う、先に描いた
   * 一色の矩形の中にある）。同じ編集で動くほかの飾りは、変わる範囲どうしが重ならなければよい（端が続いていても
   * よい）。行の字は見ない：字を描き直さない行に掛かるかは、画面が見る
   */
  readonly plain: boolean;
  /**
   * from の四角ごとの、周りの色（紙か、範囲ごと覆う地の色）だけが見える所（ユーザー空間の四角）。そのまま残る四角・
   * 見つからない四角は null、plain でなければ空。四角のすぐ外（PAPER_REACH の内）で、字のインク（字形の輪郭を囲む
   * 矩形。輪郭の分からない字・塗りのほかの描き方の字は、広めの枠）がなく、四角からそこまでの間に、ほかの見える
   * ものの境目がない。画面は、そこの画素の色で、前の範囲を埋める（どこが空いているかを、画素から決めない）
   */
  readonly paper: readonly ((readonly [Vector, Vector, Vector, Vector]) | null)[];
}

/**
 * DecoratedShape.plain の、周りを見る幅（ユーザー空間）。画面は、飾りを画素に合わせて消して塗る：消す矩形の丸めと、
 * すぐ外のものの縁のぼかしが、重ならないだけの幅が要る（画素 3 つ。実寸の表示では 1pt が 1.33 画素）
 */
export const PLAIN_MARGIN = 2.5;

/** DecoratedShape.paper を探す幅（四角の縁から。ユーザー空間）：広い方から試す */
const PAPER_REACH = [4, 3, 2];

/** 行の場所（位置で覚える。字が変わっても、同じ場所の行に当たる） */
export interface LineKey {
  readonly direction: Vector;
  /** ベースライン（行送りの向きの座標）と、字の範囲（行の向きの座標） */
  readonly baseline: number;
  readonly start: number;
  readonly end: number;
}

/** 覚えた読み方：行 a の次の行 b が、同じ段落の続きか（split が false）、別の段落の始まりか */
export interface Pin {
  readonly a: LineKey;
  readonly b: LineKey;
  readonly split: boolean;
}

/**
 * 覚えた組み：組み直した段落の行と、そのときの形・選んだ切れ目。行は、その字（ページの chars の番号）で覚える：
 * 位置では、重ねて描かれたほかの行・同じ高さの隣の字と見分けられない。ページの内容を書き換えるたびに、番号を
 * 書き換えた後のものに付け直す（番号は、覚えたときの内容でだけ正しい。取り消しでは、内容と一緒に戻る）。
 * 次の編集でも、同じ行・同じ形で組む
 */
export interface Composed extends Composition {
  readonly rows: readonly (readonly number[])[];
  /**
   * 行ごとの、組んだときのベースライン。字の原点から読むベースライン（中央値）は、行にどの字があるかで変わる
   * （小さい字を少し下げて混ぜた行）：組んだ行は、置いた高さを行の高さとして読む
   */
  readonly baselines: readonly number[];
  /**
   * 組んだ行の、語の間の隙間（空白の字のない所）：隙間のすぐ後ろの字と、並ぶ隙間の幅。隙間かどうかの推定は、行の
   * ほかの字にもよる（別の行へ動かした字間が隙間に読めたり、隙間が字間に読めたりする）：組んだ行は、組んだとおりに読む
   */
  readonly gaps: readonly { readonly char: number; readonly widths: readonly number[] }[];
  /**
   * 組んだ行の終わり（組みが折った切れ目の前）の、文書に書けない隙間のうち、切れ目では代わりにならないもの
   * （ParagraphPlan.trails）：行の最後の字と、その後ろに並ぶ隙間の幅。読むたびに、行の要素に足す
   */
  readonly trails?: readonly { readonly char: number; readonly widths: readonly number[] }[];
  /**
   * 並びの前の項目の段落の、すぐ後ろに続く段落（1つの編集で組んだ段落の並び：改行で分けた2つの段落など）。
   * 読む順は、覚えた並びのとおり（推定の読む順は内容の順にもよるので、分けた段落の順が入れ替わることがある）
   */
  readonly follows: boolean;
  /**
   * 覚えた流れ（paragraph.ts の FlowMemory）：この段落の後ろに続くものを、送ってあるとき。送った行は、その字
   * （ページの chars の番号）で覚える。流れは、送ってあるものを元の位置に戻した配置で読む（送った後の配置から
   * 読み直さない）
   */
  readonly flow?: StoredFlow;
  /**
   * 足したままの行が、場所を待っている：後ろを送る場所がなくて、落ち着かなかった（送ると読み方が変わると分かって
   * 残した行・送らずに組み直した行は、待たない：この段落を直すときに、確かめ直す）。ほかの段落の編集で場所が空いたら、
   * この段落を組み直して落ち着かせる（PageEditor の ease）
   */
  readonly waits?: boolean;
  /**
   * 場所を待っている段落に、覚えた流れ（flow）がないとき（落ち着いた行は、元のまま）：行を残したときに読んだ流れ
   * （送る長さは、どの層も 0）。場所が空いて落ち着かせるのは、この流れが今も同じに読め、今度は収まるときだけ
   * （ユーザーが見ていない段落を、今の配置から読み直した流れで動かさない）
   */
  readonly stalled?: StoredFlow;
  /**
   * 覚えた飾り（decor.ts）：組んだときに、段落の字に付いていた図形・注釈（ページの番号）と、飾りの字のうち、覆えな
   * かったもの（ページの chars の番号）。次の編集では、覚えた飾りだけが、この段落の字に付く（字が動いた後の配置から、
   * 付いているかを決め直さない）
   */
  readonly decor?: DecorMemory;
}

/** 覚えた流れ：行を、字（ページの chars の番号）で持つ */
export interface StoredFlow {
  /** 流れの始まり（own は空。段落の行は、字で own に持つ） */
  readonly origin: FlowOrigin;
  readonly own: readonly number[];
  readonly rest: number;
  readonly descent: number;
  /** FlowMemory と同じ。行の名前（FlowRef の "line"）は、その行の字（ページの chars の番号）で持つ */
  readonly settled: number;
  readonly limit: number;
  readonly stop: FlowStop;
  readonly limitOf: FlowRef | "origin" | null;
  readonly tiers: readonly StoredTier[];
}

/** 覚えた流れの層（paragraph.ts の FlowMemoryTier）。行は、その字（chars・borne）で持つ */
export interface StoredTier {
  readonly by: number;
  readonly floor: number;
  readonly props: readonly FlowProp[];
  readonly slack: number;
  readonly bottom: number;
  readonly up: number;
  readonly down: number;
  readonly chars: readonly number[];
  readonly borne: readonly number[];
  readonly shapes: readonly number[];
  readonly images: readonly number[];
  readonly annotations: readonly number[];
  readonly stretched: readonly { readonly shape: number; readonly level: number }[];
}

/**
 * 覚えた流れの、行の字の番号を付け直す（to が負なら、その字は消えた：名前は、動かないものにする）。
 *
 * grown は、いま直した段落：直す前の字 had（前の番号）と、組んだ後の字 now（後の番号）。層が、直す前の段落を丸ごと
 * 持っていれば、組んだ後の字も、その層のもの（段落は、行が増えても減っても、流れの中の同じ1つのもの：新しく
 * 打った字だけの行も、段落と一緒に動く）。名前にしていた字が消えたら、段落の最初の字を名前にする
 */
function renumberFlow(flow: StoredFlow, to: (char: number) => number, grown?: { readonly had: ReadonlySet<number>; readonly now: readonly number[] }): StoredFlow {
  const list = (chars: readonly number[]) => {
    const out = chars.map(to).filter((c) => c >= 0);
    if (!grown || grown.had.size === 0 || grown.now.length === 0) return out;
    const held = new Set(chars);
    for (const c of grown.had) if (!held.has(c)) return out;
    const seen = new Set(out);
    return [...out, ...grown.now.filter((c) => !seen.has(c))];
  };
  const ref = <T extends FlowRef | "origin" | null>(r: T): T | null => {
    if (r === null || r === "origin" || r.kind !== "line") return r;
    const c = to(r.index);
    if (c >= 0) return { kind: "line", index: c } as T;
    return grown && grown.had.has(r.index) && grown.now.length > 0 ? ({ kind: "line", index: grown.now[0]! } as T) : null;
  };
  return { ...flow, own: flow.own.map(to).filter((c) => c >= 0), limitOf: ref(flow.limitOf), tiers: flow.tiers.map((t) => ({ ...t, chars: list(t.chars), borne: t.borne.map(to).filter((c) => c >= 0), props: t.props.map((p) => ({ bottom: p.bottom, ref: ref(p.ref) })) })) };
}

/** 覚えた流れの、図形・注釈の番号を付け直す */
function reindexFlow(flow: StoredFlow, shape: (i: number) => number, annotation: (i: number) => number): StoredFlow {
  const ref = <T extends FlowRef | "origin" | null>(r: T): T => (r === null || r === "origin" ? r : r.kind === "shape" || r.kind === "stretched" ? ({ kind: r.kind, index: shape(r.index) } as T) : r.kind === "annotation" ? ({ kind: r.kind, index: annotation(r.index) } as T) : r);
  return { ...flow, limitOf: ref(flow.limitOf), tiers: flow.tiers.map((t) => ({ ...t, shapes: t.shapes.map(shape), annotations: t.annotations.map(annotation), stretched: t.stretched.map((x) => ({ ...x, shape: shape(x.shape) })), props: t.props.map((p) => ({ bottom: p.bottom, ref: ref(p.ref) })) })) };
}

/** ページの、覚えた読み方：行の続き・切れ目と、組み直した段落の形 */
export interface Reading {
  readonly pins: readonly Pin[];
  readonly composed: readonly Composed[];
  /** 段落として組み直せずに、行の中で書き換えた行の、最初の書き換えの前の帯（LineHome） */
  readonly lines?: readonly LineHome[];
  /** ページを分けてあるとき（pages.ts）：原本と続きのページ・ページごとのずれ・ものの載るページ。取り消しと一緒に戻る */
  readonly spread?: Spread;
}

/**
 * 行の中で書き換えた行（PageEditor.replace）の、最初の書き換えの前の帯：伸びた所（ほかのものに重なれば断る）は、この帯の
 * 外で見る。今の帯で見ると、前の打鍵で伸びた所が次の打鍵では元の場所になり、まとめて入れれば断る重なりまで、1字ずつなら
 * 打てる（#51：issue13447）。行は、その字（ページの chars の番号）で覚え、書き換えるたびに付け直す。取り消しでは、内容と
 * 一緒に戻る。行の中の書き換えのほかの編集（段落の組み直し）は、覚えを捨てる（段落の編集は、段落の場所を自分で覚える）
 */
export interface LineHome {
  readonly chars: readonly number[];
  readonly baseline: number;
  /** 字のインクの範囲と、行の範囲（字のない終わりの空白も含む）。どちらも行の向きの座標 */
  readonly ink: readonly [number, number];
  readonly line: readonly [number, number];
}

/** 縦に続く1枚の読み取り（pages.ts）：原本の読み取り real の、続きのページのものを、そのページのずれだけ移したもの */
interface TallRead {
  readonly spread: Spread;
  readonly at: SheetLookup;
  readonly real: PageText;
  readonly text: PageText;
  readonly layout: TextLayout;
}

/**
 * ページ分けを、文書に映せなかった（ページごとの写しを作れない・読み直すと合わない・ページ木に足せない）。編集は、
 * ページを分け直さない計画でやり直す
 */
class SheetError extends EditError {}

/**
 * 作り直す飾りの頂点を、ページでの位置に：計画の頂点は、縦に続く1枚の上のもの。続きのページに載る飾りは、その
 * ページのずれ（PlannedDecor.lift）を引く
 */
function decorOnSheets(decor: PlannedDecor, normal: Vector): Pick<PlannedDecor, "shapes" | "annotations" | "redrawn"> {
  if (decor.lift.shapes.size + decor.lift.annotations.size === 0) return decor;
  const lower = (points: readonly number[], by: number) => (by === 0 ? points : points.map((v, k) => v - by * normal[k % 2]!));
  return {
    shapes: new Map([...decor.shapes].map(([i, parts]) => [i, parts.map((x) => ({ like: x.like, points: lower(x.points, decor.lift.shapes.get(i) ?? 0) }))])),
    annotations: new Map([...decor.annotations].map(([i, quads]) => [i, quads.map((q) => lower(q, decor.lift.annotations.get(i) ?? 0))])),
    redrawn: decor.redrawn,
  };
}

/**
 * 書き戻した後の、ものの載るページ（番号は、書き戻す前のもの。字は、書き戻す前の字ごと。新しく置く字は placed）と、
 * ページごとのずれ。body は、本文の範囲（ページを分け直していなければ null：前からのまま）
 */
interface SheetPlan {
  readonly normal: Vector;
  readonly body: PageBody | null;
  readonly offsets: readonly number[];
  readonly chars: ArrayLike<number>;
  readonly placed: ReadonlyMap<PlacedGlyph, number>;
  readonly shapes: ReadonlyMap<number, number>;
  readonly images: ReadonlyMap<number, number>;
  readonly annotations: ReadonlyMap<number, number>;
}

/** 続きのページに、元のページから受け継がせない項目（§7.7.3.3）：縮小画・記事の糸の区切り・ページを開閉したときの動作 */
const HOME_ONLY = ["Thumb", "B", "AA"];

const UNREAD: Reading = { pins: [], composed: [] };
/** 送ると読み方が変わると分かって、落ち着かせる行を減らしてやり直す回数の限り（1回ごとに、書き戻して読み直す） */
const RESEND = 4;

/** 取り消しの単位：オブジェクトの置き換えと、覚えた読み方の変化 */
/** ページ page の、文書に書けていない隙間 */
interface HeldGaps {
  readonly page: number;
  readonly gaps: readonly HeldGap[];
}
/**
 * 文書に書かずに覚えた直しの後の、ページ page の文（DocumentEditor.textAfter）。from は、覚える前の文書の文（分からなければ
 * null）
 */
interface UnwrittenText {
  readonly page: number;
  readonly from: string | null;
  readonly text: string;
}
/** 文書に書けていない分：隙間と、それを当てた文。いつも組で戻す（隙間だけを戻すと、続く編集が、直す前の文を辿れない） */
interface Held {
  readonly gaps: HeldGaps | null;
  readonly text: UnwrittenText | null;
}
const NOTHING_HELD: Held = { gaps: null, text: null };

interface Step {
  readonly changes: Change[];
  readonly reading: { readonly page: number; readonly before: Reading; readonly after: Reading }[];
  /** 文書の変更の記録の、編集の前と後の印（取り消すと、編集で作ったオブジェクトも記録から消える） */
  readonly marks: { readonly before: ChangeMark; readonly after: ChangeMark };
  /**
   * 編集の前と、取り消したときの、文書に書けていない分：文書の変更の記録には載らないので、取り消し・やり直しでは、
   * ここから戻す。after は、取り消すまで分からない（編集の後に打った空白も入る）
   */
  readonly held: { readonly before: Held; readonly after: Held };
  /** ページの文を直した編集の、直す前と後の文（DocumentEditor.settle が比べる） */
  readonly text?: StepText;
}

/**
 * 編集の前と後のページの文（pageText）。続けて同じページの文を直している間は、ユーザーが直したとおりの文（前の編集の後の
 * 文に、この編集の置き換えを当てたもの。読み方の変化を含まない）：足した行で下の段落の読み方が変わっても（段落の切れ目
 * が増える）、打った語を消せば、前の文と同じになる
 */
interface StepText {
  readonly page: number;
  /**
   * 編集の前の文書の文（文書に書かずに覚えた直し：行の終わりに打った空白などを、含まない）。続けて直してきた文の前の
   * 編集の後の文と同じものなら、そこから辿れる。分からなければ null
   */
  readonly from: string | null;
  /** 編集の前の文（文書に書かずに覚えた直しも含む） */
  readonly before: string;
  readonly after: string;
  /** 編集の後の文（after）での、キャレットの所：入れた文字列の終わり */
  readonly caret: number;
  /** 編集の前に読んだ文 */
  readonly real: string;
  /** 編集の後の、足した行の様子（重なり・ページの外・送れなかった理由）。戻した先の様子として返す */
  readonly state: SettledState;
}

/** 足した行（前の編集で足したものも）の様子：EditResult の overlap・outside・held */
export interface SettledState {
  readonly overlap: boolean;
  readonly outside: boolean;
  readonly held?: FlowStop | "unwritable";
}
/** 文の直し：文（pageText）の at 字目から removed を除き、inserted を入れる */
export interface TextEdit {
  readonly at: number;
  readonly removed: string;
  readonly inserted: string;
}

/**
 * 字が同じか（空白と段落の切れ目を除いた字の、数ごと。並びは見ない：組みが変わると、読む順も変わる。行が隣の字と
 * 1行に読まれるなど）：ユーザーが直してきたとおりの文の数え違いで、字の違う文書に戻さないための確かめ
 */
const sameInk = (a: string, b: string) => {
  const ink = (s: string) => [...s.replace(/\s+/gu, "")].sort().join("");
  return a.length === b.length ? a.replace(/\s+/gu, "") === b.replace(/\s+/gu, "") || ink(a) === ink(b) : ink(a) === ink(b);
};

/**
 * 文 from の at 字目の手前と同じ所の、文 to での字の数。2つの文は、字が同じで、空白だけが違いうる（文書に書かずに覚えた、
 * 行の終わりの空白など）：前にある字の数で探し、すぐ前の空白は、to にある分だけ進む
 */
function sameSpot(from: string, at: number, to: string): number {
  const before = from.slice(0, at);
  let ink = before.replace(/\s+/gu, "").length;
  let spaces = before.length - before.trimEnd().length;
  let i = 0;
  for (; i < to.length && ink > 0; i++) if (!/\s/u.test(to[i]!)) ink--;
  for (; i < to.length && spaces > 0 && /\s/u.test(to[i]!); i++) spaces--;
  return i;
}

/**
 * ユーザーが直してきたとおりの文 base に、今読んだ文 real での直し edit を当てる。real と base が違う所（読み方の変化）は、
 * 直す範囲の前か後ろでなければならない。返すのは、直した文と、入れた文字列の終わり（caret）。当てられなければ null
 */
function applyEdit(base: string, real: string, edit: TextEdit): { readonly text: string; readonly caret: number } | null {
  let at = edit.at;
  if (base !== real) {
    let p = 0;
    while (p < base.length && p < real.length && base[p] === real[p]) p++;
    let q = 0;
    while (q < base.length - p && q < real.length - p && base[base.length - 1 - q] === real[real.length - 1 - q]) q++;
    const end = edit.at + edit.removed.length;
    at = end <= p ? edit.at : edit.at >= real.length - q ? base.length - (real.length - edit.at) : -1;
  }
  if (at < 0 || !base.startsWith(edit.removed, at)) return null;
  return { text: base.slice(0, at) + edit.inserted + base.slice(at + edit.removed.length), caret: at + edit.inserted.length };
}

/** 似た書体から作った字 */
export interface SimilarUse {
  readonly char: string;
  /** 似た書体の名前 */
  readonly typeface: string;
  /** 元の書体の字（手本）との形の違い（em あたりの輪郭の平均のずれ） */
  readonly difference: number;
  /** 似た書体から取ったのはアクセントだけ（é の e は元の書体のもの） */
  readonly accentOnly?: boolean;
}

interface ExtractedPage {
  readonly text: PageText;
  /** 推定した行・段落（要るときに作る） */
  layout?: TextLayout;
  /** ページを分けてあるページの、縦に続く1枚の読み取り（分け方ごと） */
  tall?: TallRead;
}

/** 文書のある版で確かめた、ページの抽出結果。覚えた読み方、隙間、編集器自体は含めない。 */
interface ReadAtMark {
  readonly mark: ChangeMark;
  readonly index: number;
  readonly page: PdfDict;
  readonly read: ExtractedPage;
}

/** 文書を編集する。ページごとの PageEditor を作り、取り消しの履歴を持つ */
export class DocumentEditor {
  extractor: TextExtractor;
  encoders = new FontEncoders();
  /** 足す字形の取り寄せ元（フォントが変われば作り直す） */
  private sources: GlyphSources;
  /** 直前に字形を足せなかった理由（足せたら null） */
  supplementProblem: string | null = null;
  /** 外から渡されたフォント（取り寄せ元を作り直すときに渡し直す） */
  private readonly external: Uint8Array[] = [];
  /** 似た書体の目録と、渡された同梱の書体（取り寄せ元を作り直すときに渡し直す） */
  private similarIndex: readonly SimilarSignature[] = [];
  private readonly similarFonts: SimilarFont[] = [];
  /** 直前に似た書体で補おうとして、まだ渡されていなかった書体の id */
  private wantedSimilar: string[] = [];

  get wantedSimilarFonts(): readonly string[] {
    return this.wantedSimilar;
  }
  /** 版ごとの、フォントで描かれているコード */
  /**
   * ページごとの、字のフォント（参照 "番号 世代"）ごとのコード（そのページを最後に読んだときのもの）。字形を足すとき、
   * 文書で使っているコードを避けるのに使う。編集は、書いたページを書いた後に読み直すので、そのページの値が新しくなる。
   * 取り消し・やり直しは、読まずにページを替えるので、すべてを捨てて読み直す。編集のたびに文書のすべてのページを
   * 読み直していた（166 ページの文書で、1字足すのに 0.5 秒）のを、まだ読んでいないページだけを読む形にした
   */
  private readonly pageCodes = new Map<number, readonly TextChar[] | Map<string, Set<number>>>();
  /** 版：文書が変わる（編集・取り消し・やり直し）たびに増える */
  revision = 0;
  private readonly done: Step[] = [];
  /** 文書の変更の記録の、最後の編集（取り消し・やり直し）の後の印。次の編集の「前」になる */
  private mark: ChangeMark;
  /**
   * 文書の変更の記録が、印 mark のときのものそのままだったときの、記録を変えた回数（PdfDocument.changeCount）。今の回数と
   * 同じなら、文書の中身は印のときのまま（contentPoint）。分からなければ -1
   */
  private markedAt: number;
  private readonly undone: Step[] = [];
  /**
   * 文書に書かずに覚えた直し（覚えた隙間：行の終わりに打った空白など）の後の文と、その直しの前の文書の文
   * （StepText.from）。次の編集の前の文になる。文書が変わると（編集・取り消し・やり直し）忘れる
   */
  private unwritten: UnwrittenText | null = null;
  /**
   * ページごとの、覚えた読み方。段落を組み直した・改行で分けた・つないだ結果を、行の位置で覚え、書き戻した後に
   * 推定し直した読み方に当て直す（組み直した段落が、次の編集でも同じ段落で、同じ形に組まれるように）。
   * 取り消し・やり直しで戻る
   */
  private readonly readings = new Map<number, Reading>();
  private pages: PageEntry[];
  private readonly editors = new Map<number, PageEditor>();
  /**
   * ページの字と、推定した行（覚えた読み方を当てる前）。文書の内容だけで決まる：読み方・覚えた隙間だけが変わった
   * ときは、読み直さない（1つの編集で、ページの編集器は3回作り直す：書き戻しの確かめ・読み方を覚えた後・隙間を
   * 覚えた後。内容の解析と字の抽出が、その時間の大半）
   */
  private readonly extracted = new Map<number, ExtractedPage>();
  /** 直前の一手の反対側の読み。続けて打った字をまとめるまでは、その前の一手の始まりも残す。 */
  private previousRead: ReadAtMark | undefined;
  private groupRead: ReadAtMark | undefined;
  /**
   * ページの行の、本文の範囲を読むための覚え（pages.ts の bodyRange）と、ページの範囲：ページを初めて読んだとき
   * （まだ何も直していない）のもの。読めないページは null
   */
  private readonly authoredBody = new Map<number, { readonly lines: readonly AuthoredLine[]; readonly bounds: readonly [number, number, number, number] } | null>();
  /**
   * 行の終わりの、まだ文書に書けていない隙間（空白の字のない書体で、行の終わりに打った空白など）。
   * char はその行の最後の字（ページの chars の添字）。文書が次に変わるまで覚えていて、その行の要素として見せる。
   */
  private pending: HeldGaps | null = null;
  /**
   * 今の印（mark）の文書での、書けていない分。文書を置き換えると pending は消えるが、これは、編集を履歴に入れる
   * （commit）まで残る：書き戻しをやめたら、ここから戻す
   */
  private heldHere: Held = NOTHING_HELD;
  /** ページ（の辞書）ごとの、行の場所と文：隣のページと比べて、どのページにも同じ所にある行を見分ける。ページが変わるまで使い回す */
  private readonly marks = new WeakMap<PdfDict, PageMarks>();

  /**
   * 編集を禁じるフォント（ライセンスの印が「表示・印刷のみ」か「埋め込み禁止」）の1つ。あれば、そのフォントの字を含む行は
   * 編集させず（LineLock "license"）、そのフォントには字形を足さない。文書を開いたときに知らせるのに使う
   */
  readonly license: ForbiddingFont | null;

  constructor(readonly doc: PdfDocument) {
    this.mark = doc.changeMark();
    this.markedAt = doc.changeCount;
    const checked = inspectFonts(doc);
    this.license = checked.license;
    this.extractor = editingReader(new TextExtractor(doc));
    this.extractor.fonts.reuseInspection(checked.programs);
    this.sources = new GlyphSources(doc, this.extractor.fonts, this.encoders);
    this.pages = doc.getPages();
  }

  get pageCount(): number {
    return this.pages.length;
  }

  /** ページ（0 から）の編集器。文書が変わるまで同じものを返す */
  page(index: number): PageEditor {
    let e = this.editors.get(index);
    if (!e) {
      const entry = this.pages[index];
      if (!entry) throw new EditError(`page ${index + 1} does not exist`);
      e = new PageEditor(this, index, entry);
      this.editors.set(index, e);
      if (!this.authoredBody.has(index)) this.authoredBody.set(index, { lines: e.bodyLines(), bounds: e.bounds });
    }
    return e;
  }

  /**
   * ページ（0 から）の、何も直していないときの行（本文の範囲を読む）と、ページの範囲。ページがない・読めなければ null
   * （隣のページが読めないことで、このページの編集を止めない）
   */
  authoredBodyOf(index: number): { readonly lines: readonly AuthoredLine[]; readonly bounds: readonly [number, number, number, number] } | null {
    if (!this.pages[index]) return null;
    if (!this.authoredBody.has(index)) {
      try {
        this.page(index);
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        this.authoredBody.set(index, null);
      }
    }
    return this.authoredBody.get(index) ?? null;
  }

  /** 元のページ index の、ページの数（元のページと、続きのページ：pages.ts。分けていなければ 1） */
  sheetCount(index: number): number {
    return this.reading(index).spread?.offsets.length ?? 1;
  }

  /** 文書のページ（ページ木の順）ごとの、元のページの番号と、その何枚目か（0 は元のページ） */
  documentPages(): { readonly page: number; readonly sheet: number }[] {
    const out: { page: number; sheet: number }[] = [];
    this.pages.forEach((_, page) => {
      for (let sheet = 0; sheet < this.sheetCount(page); sheet++) out.push({ page, sheet });
    });
    return out;
  }

  /** ページ（0 から）の、今の辞書（ページを分けてあるページは、原本） */
  entryOf(index: number): PageEntry | undefined {
    return this.pages[index];
  }

  /**
   * 作ってあるページの編集器（作らない）。読み方・覚えた隙間・文書が変わると、編集器は作り直される：前に受け取った
   * ものと違えば、行・段落が変わったかもしれない（画面のページの写しを取り直す目印）
   */
  peek(index: number): PageEditor | undefined {
    return this.editors.get(index);
  }

  /**
   * 書き戻した後の確かめに要る、ページの字と注釈。ページの編集器（すべての行の、編集できる行）は作らない：編集の
   * あとは読み方を覚えてから編集器を作るので、確かめのために作ると、1回の編集で2度作ることになる（字の多いページで重い）
   */
  written(index: number): { readonly text: PageText; readonly annotations: readonly PlacedAnnotation[] } {
    const entry = this.pages[index];
    if (!entry) throw new EditError(`page ${index + 1} does not exist`);
    return { text: this.extract(index, entry.dict).text, annotations: pageAnnotations(this.doc, entry.dict) };
  }

  /** ページ（0 から）の字。文書が変わるまで同じものを返す */
  private extract(index: number, page: PdfDict): ExtractedPage {
    let e = this.extracted.get(index);
    if (!e) {
      const text = this.extractor.page(page);
      for (const c of text.chars) this.encoders.of(c.font).observe(c.glyph);
      // コードは、字形を足すときに集める（打つたびに読むページで、字を数えない）
      this.pageCodes.set(index, text.chars);
      e = { text };
      this.extracted.set(index, e);
    }
    return e;
  }

  /** ページ（0 から）の字と、推定した行・段落。文書が変わるまで同じものを返す */
  read(index: number, page: PdfDict, bounds: readonly [number, number, number, number]): { readonly text: PageText; readonly layout: TextLayout } {
    const e = this.extract(index, page);
    e.layout ??= layoutText(e.text.chars, { bounds, shapes: e.text.shapes });
    return { text: e.text, layout: e.layout };
  }

  /**
   * ページを分けてあるページ（0 から。page は原本）の、縦に続く1枚の読み取り（pages.ts）と、その行・段落。文書と
   * 分け方が変わるまで同じものを返す
   */
  tall(index: number, page: PdfDict, bounds: readonly [number, number, number, number], spread: Spread): TallRead {
    const e = this.extract(index, page);
    if (e.tall?.spread !== spread) {
      const at = sheetLookup(spread, e.text.chars.length);
      const text = tallText(e.text, at);
      e.tall = { spread, at, real: e.text, text, layout: spreadLayout(text, bounds, at, spread.body, spread.normal) };
    }
    return e.tall;
  }

  /** Local identity of the committed object mark. The core owns its lifetime
   * through undo/redo; the caller can attach non-document serialization data
   * with a WeakMap, without keeping another copy of the edit history. */
  get historyPoint():object { return this.mark; }

  /**
   * 文書の中身の印：文書の変更の記録が、履歴の点（historyPoint）のときのものそのままなら、その点。違う・分からない
   * （点の後に記録を変えた・読み直した文書）なら null。同じ点の中身は、書き直すと（ID の後ろ半分のほか）同じバイト列。
   * 読むだけの値（編集の判断には使わない）
   */
  get contentPoint(): object | null {
    return !this.doc.recovered && this.doc.changeCount === this.markedAt ? this.mark : null;
  }

  /** 取り消すと戻る履歴の点（取り消したあとの historyPoint。読み直した文書でなければ contentPoint も）。取り消すものがなければ null。読むだけ */
  get undoPoint(): object | null {
    return this.done.at(-1)?.marks.before ?? null;
  }

  /** やり直すと戻る履歴の点（やり直したあとの historyPoint。読み直した文書でなければ contentPoint も）。やり直すものがなければ null。読むだけ */
  get redoPoint(): object | null {
    return this.undone.at(-1)?.marks.after ?? null;
  }

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /**
   * 取り消しの前後で、版の印（番号ではなくオブジェクトそのもの）とページが一致したときだけ、読んだ字と行を戻す。
   * 新しい書き戻しの検証には使わない。フォントを読み直す場合は、同じ版でも字の参照先が変わるので捨てる。
   * 履歴の長さとともにメモリが増えないよう、直近の編集ページに限り、極端に大きなページは普通に読み直す。
   */
  private remember(index: number | undefined): ReadAtMark | undefined {
    if (index === undefined || this.doc.recovered) return;
    const page = this.pages[index]?.dict;
    const read = this.extracted.get(index);
    if (!page || !read || !read.text.complete) return;
    const { chars, runs, shapes, images, executions, clips } = read.text;
    if (chars.length + runs.length + shapes.length + images.length + executions.length + clips.length > 32_768) return;
    let coordinates = 0;
    for (const s of shapes) if ((coordinates += s.lines.length) > 262_144) return;
    return { index, mark: this.mark, page, read };
  }

  private restorePage(step: Step, leaving: ReadAtMark | undefined): void {
    this.refresh(step.changes);
    this.restoreHeld();
    const target = this.previousRead;
    this.groupRead = undefined;
    this.previousRead = step.changes.some((c) => c.font) ? undefined : leaving;
    if (target && target.mark === this.mark && target.page === this.pages[target.index]?.dict && !this.doc.recovered) {
      this.extracted.set(target.index, target.read);
      this.pageCodes.set(target.index, target.read.text.chars);
    }
  }

  /** 直前の編集を取り消す。取り消すものがなければ false */
  undo(): boolean {
    const step = this.done.pop();
    if (!step) return false;
    const leaving = this.remember(step.text?.page);
    this.pageCodes.clear();
    const changes = step.changes;
    // 文書は、変更の記録の印で戻す：印は、その時の記録の全部（置き換えた値も、作ったオブジェクトも）。置き換えを
    // 1つずつ戻さない：まとめた編集（settle）は、前の編集で作ったオブジェクト（ページを分けた原本・続きのページ）を
    // 記録から消している。それを置き換えた編集を1つずつ戻そうとすると、ないオブジェクトに当たる
    this.restoreMark(step.marks.before);
    for (let i = step.reading.length - 1; i >= 0; i--) this.readings.set(step.reading[i]!.page, step.reading[i]!.before);
    this.undone.push({ ...step, held: { before: step.held.before, after: this.heldHere } });
    this.heldHere = step.held.before;
    this.restorePage(step, leaving);
    return true;
  }

  /** 取り消した編集をやり直す */
  redo(): boolean {
    const step = this.undone.pop();
    if (!step) return false;
    const leaving = this.remember(step.text?.page);
    this.pageCodes.clear();
    const changes = step.changes;
    this.restoreMark(step.marks.after);
    for (const r of step.reading) this.readings.set(r.page, r.after);
    this.done.push(step);
    this.heldHere = step.held.after;
    this.restorePage(step, leaving);
    return true;
  }

  /**
   * 編集を行い、文書が変わったら（または版・変更の記録が進んだら）、外に見せる前に beforeAccept を呼ぶ（復旧用コピーを
   * 消してから編集を受け入れる：画面の復旧。apps/web の docs/recovery.md）。何も変えなかった編集では呼ばない。
   * beforeAccept が失敗したら、文書・履歴・版を、編集の前のとおりに戻して、その失敗を投げる。checkpoint が false なら
   * （失敗しえないとき）前の状態を覚えない。
   */
  guardedEdit<T extends { readonly changed: boolean }>(edit: () => T, beforeAccept: () => void, checkpoint: boolean): T {
    const revision = this.revision;
    const mark = this.mark;
    const exact = this.doc.changeCount === this.markedAt;
    const saved = checkpoint
      ? {
          document: this.doc.changeMark(), done: this.done.slice(), undone: this.undone.slice(), readings: new Map(this.readings),
          unwritten: this.unwritten, pending: this.pending, heldHere: this.heldHere, wanted: this.wantedSimilar, supplement: this.supplementProblem,
        }
      : null;
    try {
      const result = edit();
      if (result.changed || this.revision !== revision || this.mark !== mark) beforeAccept();
      return result;
    } catch (error) {
      if (saved) {
        this.doc.restoreChanges(saved.document);
        this.mark = mark;
        // 戻した記録は、編集の前のもの：その時に印のままだったなら、今も印のまま
        this.markedAt = exact ? this.doc.changeCount : -1;
        this.done.length = this.undone.length = 0;
        for (const step of saved.done) this.done.push(step);
        for (const step of saved.undone) this.undone.push(step);
        this.readings.clear();
        for (const [page, reading] of saved.readings) this.readings.set(page, reading);
        this.pageCodes.clear();
        // 読んだフォント・ページの読みも作り直す（戻した文書と食い違わせない）
        this.refresh([], true);
        this.unwritten = saved.unwritten;
        this.pending = saved.pending;
        this.heldHere = saved.heldHere;
        this.wantedSimilar = saved.wanted;
        this.supplementProblem = saved.supplement;
        this.revision = revision;
      }
      throw error;
    }
  }

  /** オブジェクトを置き換える（まだ履歴には入れない） */
  apply(changes: readonly Change[]): void {
    const first = changes[0];
    // まとめられるのは直前の一手だけ。取り消し後に別の編集を始めたら、やり直し側の図形を保持しない。
    const prior = this.done.at(-1);
    this.groupRead = prior && this.previousRead?.mark === prior.marks.before ? this.previousRead : undefined;
    this.previousRead = undefined;
    if (first && !first.font) {
      for (const index of this.extracted.keys()) {
        if (this.pages[index]?.dict !== first.before) continue;
        this.previousRead = this.remember(index);
        break;
      }
    }
    for (const c of changes) this.doc.setObject(c.ref, c.after);
    this.refresh(changes);
  }

  /** 文書の記入欄（src/edit/form.ts）。保存していない記入も入れて読む */
  form(): FormReading {
    return readForm(this.doc);
  }

  /**
   * 記入欄 name に value を入れる：取り消しの1つの単位・1つの版（字の編集と同じ履歴）。今と同じ値なら何も変えず
   * changed は false。入れられなければ FillError（文書は変えない。作りかけた外観も消す）。proceed：入れられると
   * 分かってから、文書を変える直前に呼ぶ。false なら変えない（確かめるだけ。changed は false）
   */
  fill(name: string, value: FieldValue, proceed?: () => boolean, fallback: readonly string[] = []): { readonly changed: boolean; readonly field: FormField; readonly fallback?: FormFallback; readonly hidden?: string } {
    let made: { changes: Change[]; field: FormField; fallback?: FormFallback; hidden?: string };
    const count = this.doc.changeCount;
    // 作りかけた外観を消す（何も作っていなければ、記録に触らない：記録が印のときのままか、を変えない）
    const undoMade = () => {
      if (this.doc.changeCount !== count) this.restoreMark(this.mark);
    };
    try {
      // 欄の書体で書けない字は、同梱の書体 fallback（先のものから。addSimilarFont で渡したもの）の字形で書く
      made = fillChanges(this.doc, name, value, fallback.length ? (ch) => this.sources.plainGlyph(fallback, ch) : undefined);
    } catch (e) {
      undoMade();
      throw e;
    }
    if (made.changes.length === 0 || (proceed && !proceed())) {
      undoMade();
      return { changed: false, field: made.field };
    }
    this.unwritten = null;
    this.pageCodes.clear();
    this.apply(made.changes);
    this.commit(made.changes);
    return { changed: true, field: made.field, ...(made.fallback && { fallback: made.fallback }), ...(made.hidden && { hidden: made.hidden }) };
  }

  /**
   * apply の続き：同じ編集の中で、さらにオブジェクトを置き換える（ページごとの写しとページ木：ページの内容は
   * 変わらない）。版は進めない。続けて commit すること（元のページの並びは、commit が読み直す）
   */
  extend(changes: readonly Change[]): void {
    for (const c of changes) this.doc.setObject(c.ref, c.after);
  }

  /** 版を revision に戻す：1つの編集の中で、書いて戻してから、計画を替えてやり直すとき（途中の版は、外から見えていない） */
  rewind(revision: number): void {
    this.revision = revision;
  }

  /** 今の印の文書での、書けていない分を戻す（読み直した後に呼ぶ） */
  private restoreHeld(): void {
    ({ gaps: this.pending, text: this.unwritten } = this.heldHere);
  }

  /** apply した置き換えを戻す（確かめて合わなかったとき） */
  revert(changes: readonly Change[]): void {
    for (let i = changes.length - 1; i >= 0; i--) this.doc.setObject(changes[i]!.ref, changes[i]!.before);
    this.refresh(changes);
    this.restoreHeld();
  }

  /** 直前の編集を、やり直しに残さずに戻す（字形を足したが、続く書き換えができなかったとき） */
  discardLast(): void {
    const step = this.done.pop();
    if (!step) return;
    this.pageCodes.clear();
    for (let i = step.reading.length - 1; i >= 0; i--) this.readings.set(step.reading[i]!.page, step.reading[i]!.before);
    this.heldHere = step.held.before;
    this.revert(step.changes);
    this.restoreMark(step.marks.before);
  }

  /**
   * apply した置き換えを、なかったことにする：戻して、文書の変更の記録（作ったオブジェクトも）と版も、置き換えの前に
   * 戻す（書き戻して読み直した確かめで断った編集。途中の版は、外から見えていない）
   */
  abandon(changes: readonly Change[], revision: number): void {
    this.revert(changes);
    this.restoreMark(this.mark);
    this.revision = revision;
  }

  /**
   * 編集 edit をする。できずに例外になったら、書き戻しを試した跡（版・使われなかったオブジェクト）を残さない：
   * 文書は変わっていないのに、版だけが進む・保存に何も指さないオブジェクトが入る、がないように
   */
  attempt<T>(edit: () => T): T {
    const { revision, mark } = this;
    const exact = this.doc.changeCount === this.markedAt;
    try {
      return edit();
    } catch (e) {
      // 印が替わっていれば、途中までが履歴に入っている：触らない
      if (exact && this.mark === mark && this.doc.changeCount !== this.markedAt) this.restoreMark(mark);
      if (this.mark === mark) this.revision = revision;
      throw e;
    }
  }

  /** 文書の変更の記録を、印の時に戻し、次の編集の前の印にする */
  private restoreMark(mark: ChangeMark): void {
    this.doc.restoreChanges(mark);
    this.mark = mark;
    this.markedAt = this.doc.changeCount;
  }

  /**
   * 直前の編集を、なかったことにする：やり直しに残さずに戻し、版も編集の前（revision）に戻す。1つの編集の中で、
   * 書いて読み直してから、書き方を変えてやり直すときに使う（途中の版は、外から見えていない）
   */
  retract(revision: number): void {
    this.discardLast();
    this.revision = revision;
  }

  /**
   * 直前の編集を、その前の編集とまとめ（joinLast。足した行の様子は、前のもの）、版を revision に戻す：1つの編集の
   * 中で、続けて文書を直したとき（空いた所へ、ほかの段落の行を落ち着かせた）。途中の版は、外から見えていない
   */
  absorb(revision: number): void {
    this.joinLast(true);
    this.revision = revision;
  }

  /**
   * 書体に足りない字の字形を、取り寄せ元から書体に足し、取り消せる編集として履歴に入れる（続く書き換えと joinLast で
   * まとめる）。どれか1字でも取り寄せられなければ、何も変えずに null。
   */
  supplement(missing: ReadonlyMap<PdfFont, readonly string[]>, options: { similar?: boolean } = {}): { supplied: string[]; similar: SimilarUse[] } | null {
    const plans: { ref: PdfRef; font: PdfFont; additions: FontAddition[] }[] = [];
    /** 字形は足りていて、辞書の字幅だけを直す書体（0 と書いてある字） */
    const widths: { ref: PdfRef; font: PdfFont; codes: ReadonlyMap<number, number>; chars: readonly string[] }[] = [];
    const similar: SimilarUse[] = [];
    this.wantedSimilar = [];
    const give = (why: string) => {
      this.supplementProblem = why;
      return null;
    };
    /** 選んだ似た書体の、まだ加えていない部分（その字を含むもの）：すべての字を見てから、まとめて頼む */
    const parts = new Set<string>();
    for (const [font, chars] of missing) {
      const ref = this.extractor.fonts.refOf(font);
      if (!ref) return give("the font is not an indirect object");
      // 印が編集を禁じる書体には、字形を足さない（その書体の行は編集させないので、ふつうは来ない）
      if (forbidsEditing(font.permission)) return give("the font's licence forbids editing documents with it");
      const codes = unwrittenWidths(font, chars);
      if (codes) {
        widths.push({ ref, font, codes, chars });
        continue;
      }
      const additions: FontAddition[] = [];
      for (const ch of chars) {
        // 同じ書体（文書の中・パソコン）を先に。なければ同じ書体の部品から組み立て（é = e + ´）、それもできなければ、
        // 頼まれたときだけ似た書体から
        let source = this.sources.find(ref, ch) ?? this.sources.compose(ref, ch);
        if (!source && options.similar) {
          source = this.sources.findSimilar(ref, ch);
          if (!source) {
            const wanted = this.sources.similarWanted(ref, ch);
            if (wanted.length > 0) {
              this.wantedSimilar = wanted;
              return give("the similar typefaces are not given yet");
            }
            const part = this.sources.similarPartWanted(ref, ch);
            if (part !== null) {
              parts.add(part);
              continue;
            }
          }
        }
        if (!source) return give(`no source for ${JSON.stringify(ch)}`);
        additions.push({ text: ch, glyph: source });
        if (source.kind === "similar") similar.push({ char: ch, typeface: source.typeface ?? "", difference: source.difference ?? 0, ...(source.accentOnly ? { accentOnly: true } : {}) });
      }
      plans.push({ ref, font, additions });
    }
    if (parts.size > 0) {
      this.wantedSimilar = [...parts];
      return give("parts of the similar typeface are not given yet");
    }
    const changes: Change[] = [];
    try {
      for (const p of plans) {
        const extended = extendFont(this.doc, p.ref, p.additions, this.codesInUse(p.font));
        changes.push(...extended.changes.map((c) => ({ ...c, font: true })));
      }
      for (const w of widths) changes.push(...writeWidths(this.doc, w.ref, w.codes, this.codesInUse(w.font)).map((c) => ({ ...c, font: true })));
    } catch (e) {
      if (e instanceof EditError) return give(e.message);
      throw e;
    }
    if (changes.length === 0) return give("nothing to change");
    this.supplementProblem = null;
    // 行の終わりの書けていない隙間は、字形を足しても字の番号が変わらないので、覚えたままにする
    const pending = this.pending;
    this.apply(changes);
    this.pending = pending;
    this.commit(changes);
    return { supplied: [...plans.flatMap((p) => p.additions.map((a) => a.text)), ...widths.flatMap((w) => w.chars)], similar };
  }

  /**
   * 似た書体の目録（同梱の書体ごとの、絞るための値：font/similar.ts の similarSignature）。目録があれば、書体の
   * ファイルを読まずに候補を絞り、要る書体だけを wantedSimilar で頼む
   */
  setSimilarIndex(index: readonly SimilarSignature[]): void {
    this.similarIndex = index;
    this.sources.setSimilarIndex(index);
    for (const f of this.similarFonts) this.sources.addSimilarFont(f);
  }

  /**
   * 同梱の似た書体のファイル（TrueType の輪郭のもの。可変フォントも）を渡す。id は目録の id、name は知らせに出す名前。
   * 書体を部分に分けて配るときは、data は土台（font/similar.ts の SIMILAR_BASE の字）で、parts は書体にあるほかの
   * 部分の番号（要る字の部分は wantedSimilar の "<id>#<番号>" で頼むので、addSimilarPart で渡す）。読めなければ false
   */
  addSimilarFont(id: string, name: string, data: Uint8Array, parts: readonly number[] = []): boolean {
    const font = similarFontFrom(id, name, data, parts);
    if (!font) return false;
    this.similarFonts.push(font);
    this.sources.addSimilarFont(font);
    return true;
  }

  /** 似た書体 id の部分 part（addSimilarFont の parts の1つ）を渡す。書体がまだない・読めなければ false */
  addSimilarPart(id: string, part: number, data: Uint8Array): boolean {
    const font = this.similarFonts.find((f) => f.id === id);
    if (!font) return false;
    try {
      font.addPart(part, parseSfnt(data));
    } catch (e) {
      if (e instanceof PdfError) return false;
      throw e;
    }
    return true;
  }

  /**
   * パソコンに入っているフォントのファイル（TrueType・OpenType・Collection）を、字形の取り寄せ元に加える。
   * 使えるフォントの数を返す（輪郭が TrueType でないもの・ライセンスが埋め込みを許さないものは数えない）
   */
  addFontSource(data: Uint8Array): number {
    const n = this.sources.addFont(data, "installed");
    if (n > 0) this.external.push(data);
    return n;
  }

  /**
   * 手が空いたときの下ごしらえ：まだ読んでいないページを1つ読み、使っているコードを覚える。書体にない字の1字目で、
   * 字形を足すフォントの使っているコードを知るのに、すべてのページを読むのを待たせない（166 ページの文書で 0.8 秒）。
   * 読んだら true。読むページがもうない（読めないページに当たったときも）なら false。結果は codesInUse と同じ
   */
  prepare(): boolean {
    const i = this.pages.findIndex((_, k) => !(this.pageCodes.get(k) instanceof Map));
    if (i < 0) return false;
    try {
      // 覚えたコード（Map）のページは、上で除いた：あるのは、読んだときの字（read）か、まだ何もないか
      const known = this.pageCodes.get(i) as readonly TextChar[] | undefined;
      this.pageCodes.set(i, this.codesOf(known ?? this.extractor.page(this.pages[i]!.dict).chars));
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return false;
    }
    return true;
  }

  /**
   * 先読み（似た書体）：ページ index（編集器を作ったページだけ）の行 line の書体に、似た書体で字を補うときに使う候補の
   * うち、まだ加えていないものの id（同梱の書体の土台。読んで addSimilarFont で渡す）。行の字の書き方（欧文・かな・漢字）
   * のうち多いもので選ぶ。書体にない字の1字目で、候補の書体を読みに行くのを待たせない。計算は手本と目録の比べだけ
   * （文書も、合わせ方も変えない）。ch を渡せば、行の多い書き方の代わりに ch の書き方で（欧文の行に、これから和文を
   * 打つ：IME の変換が始まったときなど）
   */
  similarWantedAt(index: number, line: number, ch?: string): readonly string[] {
    const at = this.similarScriptAt(index, line);
    return at ? this.sources.similarWanted(at.ref, ch ?? at.ch) : [];
  }

  /**
   * 先回り（似た書体）：ページ index の行 line の書体に似た書体で字を補うときの、合わせ方を求める頼み（手本と、候補の
   * 書体の id。まだ渡していない候補も）。まだ合わせていないときだけ。別の流れで fitSimilar（font/similar.ts）を求め、
   * 候補をすべて渡してから rememberSimilarFit で渡すと、書体にない字の1字目で、候補を合わせる（100〜200ms）のを待たせない。
   * ch は similarWantedAt と同じ（その字の書き方で）
   */
  similarJobAt(index: number, line: number, ch?: string): SimilarJob | null {
    const at = this.similarScriptAt(index, line);
    return at ? this.sources.similarJob(at.ref, ch ?? at.ch) : null;
  }

  /** similarJobAt の頼みに、別の流れで求めた合わせ方 fit を渡す（その間に候補が変わった・もう合わせてあれば、使わない） */
  rememberSimilarFit(job: SimilarJob, fit: SimilarFit | null): boolean {
    return this.sources.rememberSimilar(job, fit);
  }

  /** 行の字の書き方（欧文・かな・漢字）のうち多いものの字と、その書体（似た書体で補えない行・書体なら null） */
  private similarScriptAt(index: number, line: number): { ref: PdfRef; ch: string } | null {
    const row = this.editors.get(index)?.lines[line];
    if (!row || row.locked) return null;
    const page = this.editors.get(index)!;
    const counts = new Map<SimilarScript, { n: number; ch: string; font: PdfFont }>();
    for (const c of row.line.chars) {
      const ch = page.text.chars[c]!;
      if ([...ch.text].length !== 1 || ch.text.trim() === "") continue;
      const script = similarScript(ch.text);
      const known = counts.get(script);
      if (known) known.n++;
      else counts.set(script, { n: 1, ch: ch.text, font: ch.font });
    }
    const top = [...counts.values()].sort((a, b) => b.n - a.n)[0];
    const ref = top ? this.extractor.fonts.refOf(top.font) : null;
    if (!top || !ref || forbidsEditing(top.font.permission)) return null;
    return { ref, ch: top.ch };
  }

  /** 文書の中で、このフォントで描かれているコード（すべてのページ・フォーム・注釈の外観） */
  private codesInUse(font: PdfFont): Set<number> {
    this.pages.forEach((page, i) => {
      const known = this.pageCodes.get(i);
      if (!(known instanceof Map)) this.pageCodes.set(i, this.codesOf(known ?? this.extractor.page(page.dict).chars));
    });
    const ref = this.extractor.fonts.refOf(font);
    const out = new Set<number>();
    if (!ref) return out;
    const key = `${ref.num} ${ref.gen}`;
    for (const byFont of this.pageCodes.values()) if (byFont instanceof Map) for (const code of byFont.get(key) ?? []) out.add(code);
    return out;
  }

  /** 字のコードを、フォントの参照ごとに */
  private codesOf(chars: readonly TextChar[]): Map<string, Set<number>> {
    const out = new Map<string, Set<number>>();
    for (const c of chars) {
      const ref = this.extractor.fonts.refOf(c.font);
      if (!ref) continue;
      const key = `${ref.num} ${ref.gen}`;
      (out.get(key) ?? out.set(key, new Set()).get(key)!).add(c.glyph.code);
    }
    return out;
  }

  /**
   * apply した置き換えを、取り消せる編集として履歴に入れる。reading は、ページの覚えた読み方を替える
   * （文書は変わらず、読み方だけが変わる編集もある：そのときも版を進め、ページの編集器を作り直す）。
   * 版は、1つの編集で1つ進む（置き換えがあれば apply が進めている）
   */
  commit(changes: Change[], reading?: { readonly page: number } & Omit<Reading, "spread"> & { readonly spread?: Spread | null }, edited?: { readonly page: number; readonly real: string; readonly edit: TextEdit; readonly held: boolean; readonly state: SettledState }): void {
    // ページの分け方（spread）は、渡さなければ、前からのまま。null なら、分けるのをやめた
    const before = reading ? this.reading(reading.page) : null;
    const spread = reading && before ? (reading.spread === undefined ? before.spread : (reading.spread ?? undefined)) : undefined;
    const after: Reading | null = reading ? { pins: reading.pins, composed: reading.composed, ...(reading.lines && reading.lines.length > 0 ? { lines: reading.lines } : {}), ...(spread ? { spread } : {}) } : null;
    const marks = { before: this.mark, after: this.doc.changeMark() };
    const markedAt = this.doc.changeCount;
    const text = edited ? { ...this.textAfter(edited.page, edited.real, edited.edit, edited.held), state: edited.state } : undefined;
    this.unwritten = null;
    this.mark = marks.after;
    this.markedAt = markedAt;
    const step: Step = { changes, reading: reading && after && before ? [{ page: reading.page, before, after }] : [], marks, held: { before: this.heldHere, after: NOTHING_HELD }, ...(text ? { text } : {}) };
    this.heldHere = { gaps: this.pending, text: null };
    if (reading && after && before) {
      this.readings.set(reading.page, after);
      if (changes.length === 0) this.revision++;
      this.editors.delete(reading.page);
      // ページの分け方が変わった：元のページの並びを読み直す（続きのページは、元のページに数えない）
      if (after.spread !== before.spread) this.pages = this.originals();
    }
    this.done.push(step);
    this.undone.length = 0;
  }

  /** ページの、覚えた読み方 */
  reading(page: number): Reading {
    return this.readings.get(page) ?? UNREAD;
  }

  /**
   * 直前の2つの編集を、取り消しの1つの単位にまとめる（続けて打った字を、まとめて取り消せるように）。
   * 編集が2つなければ false。
   */
  joinLast(keep = false): boolean {
    if (this.done.length < 2) return false;
    const last = this.done.pop()!;
    const first = this.done[this.done.length - 1]!;
    // 直した文：どちらも同じページの文を続けて直したなら、前のものの前から後のものの後。前のものが文を変えない編集
    // （字形を足した）なら、後のもの。keep なら、足した行の様子は、前のもの（後のものは、ほかの段落を落ち着かせた
    // だけ：ユーザーが直した段落の様子ではない）
    const [a, b] = [first.text, last.text];
    const text = a && b ? (a.page === b.page && b.from === a.after ? { ...a, after: b.after, caret: b.caret, state: keep ? a.state : b.state } : undefined) : !a && first.reading.length === 0 ? b : undefined;
    if (this.groupRead?.mark === first.marks.before) this.previousRead = this.groupRead;
    this.groupRead = undefined;
    this.done[this.done.length - 1] = { changes: [...first.changes, ...last.changes], reading: [...first.reading, ...last.reading], marks: { before: first.marks.before, after: last.marks.after }, held: { before: first.held.before, after: NOTHING_HELD }, ...(text ? { text } : {}) };
    return true;
  }

  /**
   * 編集の前と後の文：直前の編集が同じページの文を直したものなら、その後の文（ユーザーが直したとおりの文。後に文書に
   * 書かずに覚えた直しがあれば、それも当てたもの）を、この編集で直す。辿れなければ、今読んだ文 real から始め直す
   * （held：そのとき覚えた隙間があった。あれば、編集の前の文書の文は分からない）
   */
  private textAfter(page: number, real: string, edit: TextEdit, held: boolean): Omit<StepText, "state"> {
    const top = this.done[this.done.length - 1]?.text;
    const chain = top?.page === page ? top.after : null;
    const pending = this.unwritten?.page === page ? this.unwritten : null;
    const before = pending ? pending.text : chain;
    const after = before !== null ? applyEdit(before, real, edit) : null;
    if (before !== null && after !== null) return { page, from: pending ? pending.from : chain, before, after: after.text, caret: after.caret, real };
    const fresh = applyEdit(real, real, edit) ?? { text: real, caret: edit.at };
    return { page, from: held ? null : real, before: real, after: fresh.text, caret: fresh.caret, real };
  }

  /** 文書に書かずに覚えた直し（行の終わりに打った空白など）を、次の編集の前の文として覚える */
  noteUnwritten(page: number, real: string, edit: TextEdit, held: boolean): void {
    const t = this.textAfter(page, real, edit, held);
    this.unwritten = { page, from: t.from, text: t.after };
    this.heldHere = { ...this.heldHere, text: this.unwritten };
  }

  /**
   * ページ page の文が read() になった（直前の編集の後）。続けてこのページの文を直してきた編集（取り消しの単位。ほかの
   * 編集をはさまないもの）のどれかの前の文と同じなら、そのうち最も前のものの前の文書に戻し、直前の編集とまとめて
   * 1つの取り消しの単位にする。文が同じなら、そのときの組み（作者の組みか、そこまでの編集で組んだもの）が正しい
   * 組み：打った語を消すと、元の組みに戻る（監査役の pdf-editor#18）。戻したら、戻した先の足した行の様子と、その文・文でのキャレットの所。戻さなければ
   * null
   */
  settle(page: number, read: () => string): { readonly state: SettledState; readonly text: string; readonly caret: number } | null {
    const top = this.done[this.done.length - 1]?.text;
    // 今の文：直前の編集の後の文（文書に書かずに覚えた直しがあれば、それも当てたもの）
    const pending = this.unwritten?.page === page ? this.unwritten : null;
    const current = pending ? pending.text : top?.page === page ? top.after : null;
    if (current === null || top?.page !== page) return null;
    /** 読み直した文（戻す先の候補があるときだけ読む） */
    let text: string | undefined;
    let target = -1;
    for (let i = this.done.length - 1; i >= 0; i--) {
      const t = this.done[i]!.text;
      if (!t || t.page !== page) break;
      // ユーザーが直してきたとおりの文が、編集の前の文書の文と同じで、字も読んだ文と同じ（読み方のほかは違わない）。
      // 読んだ文が同じだけでは足りない：文を変えずに組みだけを変える編集もある（作者が選んだ行の切れ目を、行の頭での
      // 後退で消す）
      if (t.from !== null && t.from === current && sameInk(t.real, (text ??= read()))) target = i;
      // 続けて直してきた文が、ここで途切れる（前の編集の後の文から、この編集の前の文書の文を辿れなかった）
      const prev = this.done[i - 1]?.text;
      if (!prev || prev.page !== page || t.from !== prev.after) break;
    }
    if (target < 0) return null;
    const steps = this.done.slice(target);
    const mark = steps[0]!.marks.before;
    // 戻すオブジェクト：戻す先の時にあったもの（後で作ったものは、変更の記録の印で消える）の、最初の値
    const first = new Map<number, Change>();
    const now = new Map<number, PdfObject>();
    const font = new Set<number>();
    const existed = (num: number) => mark.changes.has(num) || (this.doc.entries.get(num)?.type ?? 0) !== 0;
    for (const step of steps) {
      for (const c of step.changes) {
        if (!existed(c.ref.num)) continue;
        if (!first.has(c.ref.num)) first.set(c.ref.num, c);
        now.set(c.ref.num, c.after);
        if (c.font) font.add(c.ref.num);
      }
    }
    const changes: Change[] = [...first.values()].map((c) => ({ ref: c.ref, before: now.get(c.ref.num)!, after: c.before, ...(font.has(c.ref.num) ? { font: true } : {}) }));
    const was = steps.flatMap((s) => s.reading).find((r) => r.page === page)?.before;
    const reading = was ? [{ page, before: this.reading(page), after: was }] : [];
    for (const c of changes) this.doc.setObject(c.ref, c.after);
    const marks = { before: this.mark, after: mark };
    this.restoreMark(mark);
    if (was) this.readings.set(page, was);
    // 戻した先の、足した行の様子：その前の編集の後のもの（このページの文を直した編集でなければ、足した行はない）
    const prior = this.done[target - 1]?.text;
    const state: SettledState = prior?.page === page ? prior.state : { overlap: false, outside: false };
    this.done.push({ changes, reading, marks, held: { before: this.heldHere, after: NOTHING_HELD }, text: { page, from: top.after, before: current, after: steps[0]!.text!.from!, caret: top.caret, real: text!, state } });
    this.heldHere = NOTHING_HELD;
    this.undone.length = 0;
    this.unwritten = null;
    // 字形を足したフォントが戻る（作ったフォントのオブジェクトだけが消えても）：読んだフォントを作り直す。版は、直前の
    // 編集とまとめて1つ（1つの編集で1つ進む：戻す前の版は、外から見えていない）
    const revision = this.revision;
    this.refresh(changes, steps.some((s) => s.changes.some((c) => c.font)));
    this.revision = revision;
    this.joinLast();
    return { state, text: current, caret: top.caret };
  }

  /**
   * 文書に、行の要素のとおりには書けない隙間（行の終わりの隙間・並んだ隙間。HeldGap）を、次の編集まで覚える
   * （空なら忘れる）。前に覚えたものは忘れる。そのページの PageEditor は取り直すこと
   */
  hold(page: number, gaps: readonly HeldGap[]): void {
    const kept = gaps.filter((g) => g.char >= 0 && g.widths.length > 0);
    const next = kept.length > 0 ? { page, gaps: kept } : null;
    this.heldHere = { ...this.heldHere, gaps: next };
    if (!next && !this.pending) return;
    if (this.pending) this.editors.delete(this.pending.page);
    if (next) this.editors.delete(next.page);
    this.pending = next;
  }

  /**
   * ページ index の、隣のページと比べるもの（行の場所と文・見える図形と画像の場所）。ページがなければ null。
   * 読めないページは、何もないものとして扱う（隣のページが読めないことで、このページの編集を止めない）。
   * 同じページは一度だけ読む：画面は、手の空いたときに先に呼んでおける
   */
  marksOf(index: number): PageMarks | null {
    const entry = this.pages[index];
    if (!entry) return null;
    let marks = this.marks.get(entry.dict);
    if (!marks) {
      try {
        const page = this.page(index);
        marks = { lines: lineMarks(page.lines), graphics: graphicMarks(page.text) };
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        marks = { lines: [], graphics: [] };
      }
      this.marks.set(entry.dict, marks);
    }
    return marks;
  }

  /** ページ page の、覚えた隙間 */
  held(page: number): readonly HeldGap[] {
    return this.pending?.page === page ? this.pending.gaps : [];
  }

  /**
   * 元のページ（ページ木の順）。続きのページ（pages.ts）は数えず、ページを分けてある元のページは、その原本（内容の
   * すべてを持つ）で読む：ページの番号は、ページが増えても変わらない
   */
  private originals(): PageEntry[] {
    const all = this.doc.getPages();
    const spreads = [...this.readings.values()].map((r) => r.spread).filter((x): x is Spread => x !== undefined);
    if (spreads.length === 0) return all;
    const key = (r: PdfRef) => `${r.num} ${r.gen}`;
    const continued = new Set(spreads.flatMap((x) => x.pages.map(key)));
    const masters = new Map(spreads.map((x) => [key(x.home), x.master]));
    const out: PageEntry[] = [];
    for (const e of all) {
      if (e.ref && continued.has(key(e.ref))) continue;
      const master = e.ref ? masters.get(key(e.ref)) : undefined;
      const dict = master ? this.doc.resolve(master) : null;
      out.push(master && dict instanceof PdfDict ? { ref: master, dict } : e);
    }
    return out;
  }

  private refresh(changes: readonly Change[] = [], fonts = changes.some((c) => c.font)): void {
    if (fonts) {
      this.previousRead = this.groupRead = undefined;
      // フォントが変わった：読んだフォント・書き方・取り寄せ元を作り直す
      this.extractor = editingReader(new TextExtractor(this.doc));
      this.encoders = new FontEncoders();
      this.sources = new GlyphSources(this.doc, this.extractor.fonts, this.encoders, this.sources.memories);
      for (const data of this.external) this.sources.addFont(data, "installed");
      this.sources.setSimilarIndex(this.similarIndex);
      for (const f of this.similarFonts) this.sources.addSimilarFont(f);
    }
    this.revision++;
    this.pages = this.originals();
    this.editors.clear();
    this.extracted.clear();
    this.pending = null;
  }
}

/** 1ページの字・行と、その編集 */
export class PageEditor {
  /**
   * ページの字・図形・画像。ページを分けてあるページ（pages.ts）では、縦に続く1枚の上のもの：続きのページのものは、
   * そのページのずれ（sheetVector）だけ先にある。行・段落・注釈・図形の運び手も、同じ
   */
  readonly text: PageText;
  /** 原本の読み取り（文書での、実際の位置。書き戻しと確かめは、これで行う）。分けていなければ、text と同じもの */
  private readonly real: PageText;
  /** ページの分け方（分けていなければ null）と、ものの載るページ */
  private readonly spread: Spread | null;
  private readonly at: SheetLookup | null;
  /** 行と段落の読み方：推定に、覚えた読み方（DocumentEditor.reading）を当てたもの */
  readonly layout: TextLayout;
  /** 行（読む順。layout.lines と同じ並び） */
  readonly lines: readonly EditableLine[];
  /** 段落ごとの行（lines の番号。読む順で、続き番号） */
  readonly paragraphs: readonly (readonly number[])[];
  /** ページの範囲（CropBox、なければ MediaBox。ユーザー空間の [x0, y0, x1, y1]） */
  readonly bounds: readonly [number, number, number, number];
  private words: Set<string> | null = null;
  private charLine: Int32Array | null = null;
  private fixed: Set<number> | null = null;
  private displaced: { lines: Map<number, number>; shapes: Map<number, [number, number]>; images: Map<number, [number, number]> } | null = null;
  private ledger: FlowEntry[] | null = null;
  private idle: (WaitingParagraph & { paragraph: number })[] | null = null;
  /** 実行ごとの、動かせる図形・画像（読めなければ null）と、そのうち、どのページにも同じ所にあるもの */
  private readonly drawn = new Map<number, PageGraphics | null>();
  private readonly drawnReal = new Map<number, PageGraphics | null>();
  private readonly fixedGraphics = new Map<number, ReadonlySet<number>>();
  /** 注釈（縦に続く1枚の上のもの）と、文書での実際の位置のもの */
  private readonly placed: readonly PlacedAnnotation[];
  private readonly placedReal: readonly PlacedAnnotation[];
  private pager: PagePaging | null | undefined;
  private readonly bodies = new Map<string, PageBody | null>();
  /** 段落（paragraphs の番号）ごとの、覚えた組みの形と、その項目（覚えた読み方の composed の番号） */
  private readonly compositions = new Map<number, Composition>();
  /** 段落 → 覚えた、行の終わりの隙間（Composed.trails） */
  private readonly trailsOf = new Map<number, NonNullable<Composed["trails"]>>();
  /** ページの文（fullText） */
  private wholeText: { readonly text: string; readonly starts: readonly number[] } | null = null;
  private readonly entries = new Map<number, number>();

  constructor(
    private readonly editor: DocumentEditor,
    readonly index: number,
    private readonly entry: PageEntry,
  ) {
    const doc = editor.doc;
    this.bounds = pageBounds(doc, entry.dict);
    // 注釈は、文書が変わる前に読んでおく（辞書は、後の編集で置き換わる）
    this.placedReal = pageAnnotations(doc, entry.dict);
    const reading = editor.reading(index);
    this.spread = reading.spread ?? null;
    let read: { readonly text: PageText; readonly layout: TextLayout };
    if (this.spread) {
      // ページを分けてある：原本（entry）を、縦に続く1枚として読む
      const tall = editor.tall(index, entry.dict, this.bounds, this.spread);
      [read, this.real, this.at] = [tall, tall.real, tall.at];
      this.placed = tallAnnotations(this.placedReal, tall.at);
    } else {
      read = editor.read(index, entry.dict, this.bounds);
      [this.real, this.at, this.placed] = [read.text, null, this.placedReal];
    }
    this.text = read.text;
    // 組み直した行は、どの字がどの行かを覚えている：推定が別の読み方をしていても（語の間を広げた行を欄の並びに・
    // 行の終わりの空白の先の隣の字や、重ねて描かれた行の字と1行に）、覚えた行のとおりに読む
    const known = relineText(
      read.layout,
      this.text.chars,
      reading.composed.map((c) => c.rows),
      reading.composed.map((c) => c.follows),
    );
    const inferred = known.layout;
    /** 覚えた隙間（文書に、行の要素のとおりには書けないもの）：隣の字ごと */
    const held = new Map<number, HeldGap[]>();
    for (const g of editor.held(index)) (held.get(g.char) ?? held.set(g.char, []).get(g.char)!).push(g);
    const lines = measuredLines(editor.extractor, this.text, inferred).map((found) => {
      // 書体のライセンスの印が編集を禁じる字（表示・印刷のみ・埋め込み禁止の書体）を含む行は、編集させない
      const locked = !doc.mayModify ? "restricted" : found.line.chars.some((c) => forbidsEditing(this.text.chars[c]!.font.permission)) ? "license" : null;
      const line: EditableLine = locked ? { ...found, locked } : found;
      if (held.size === 0 || line.locked) return line;
      const own: HeldGap[] = [];
      for (const e of line.elements) if (e.kind === "cell") for (const c of e.chars) {
        const found = held.get(c);
        if (found) for (const gap of found) own.push(gap);
      }
      return own.length > 0 ? withHeld(line, own) : line;
    });
    const grouped = regroup(inferred, lines, reading.pins);
    this.layout = grouped.layout;
    const placed = [...grouped.lines];
    let at = 0;
    this.paragraphs = this.layout.paragraphs.map((p) => p.lines.map(() => at++));
    // 覚えた組みの形：段落が、覚えた行のとおり（同じ行が、同じ順）のときにだけ当てる
    reading.composed.forEach((c, g) => {
      const rows = known.rows[g]!.map((l) => (l ? this.layout.lines.indexOf(l) : -1));
      if (rows.length === 0 || rows.some((i) => i < 0)) return;
      const p = this.paragraphOf(rows[0]!);
      const own = this.paragraphs[p];
      if (own && own.length === rows.length && own.every((l, i) => l === rows[i])) {
        this.compositions.set(p, c);
        if (c.trails) this.trailsOf.set(p, c.trails);
        this.entries.set(p, g);
        rows.forEach((l, k) => {
          const gapped = placed[l]!.locked ? placed[l]! : withGaps(placed[l]!, c.gaps);
          const line = c.trails && !gapped.locked ? withHeld(gapped, c.trails.map((t) => ({ ...t, side: "after" as const }))) : gapped;
          const baseline = c.baselines[k] ?? line.baseline;
          const off = baseline - line.baseline;
          placed[l] = off !== 0 ? { ...line, baseline, ascent: line.ascent + off, descent: line.descent - off } : line;
        });
      }
    });
    this.lines = placed;
  }

  /** 段落を前に組み直したときの形（覚えていなければ null） */
  composition(paragraph: number): Composition | null {
    return this.compositions.get(paragraph) ?? null;
  }

  /** ページの注釈（後ろを送るときに、流れのものとして扱う）。この編集器を作ったときの文書のもの */
  annotations(): readonly PlacedAnnotation[] {
    return this.placed;
  }

  /** 本文の範囲を読むための、行の覚え（DocumentEditor が、何も直していないときに覚える：pages.ts） */
  bodyLines(): AuthoredLine[] {
    const chars = this.text.chars;
    return authoredBodyLines(this.lines, (l) => l.line.chars.length > 0 && l.line.chars.every((c) => chars[c]!.source.fromAnnotation));
  }

  /** ページの数（元のページと、続きのページ。分けていなければ 1） */
  get sheetCount(): number {
    return this.spread?.offsets.length ?? 1;
  }

  /** 行（lines の番号）の載るページ（0 は元のページ） */
  sheetOf(line: number): number {
    const { at } = this;
    if (!at) return 0;
    for (const e of this.lines[line]?.elements ?? []) if (e.kind === "cell" && e.chars.length > 0) return at.char(e.chars[0]!);
    return 0;
  }

  /**
   * ページ sheet のずれ（ユーザー空間）：続きのページのもの（行・字・注釈）は、この編集器では、そのページでの位置から、
   * この分だけ先にある。画面は、この分を引いて、続きのページに描く
   */
  sheetVector(sheet: number): Vector {
    return this.at?.vector(sheet) ?? [0, 0];
  }

  /**
   * ページを分けてあるページの、行の載るページ（画面の写しに渡す：view.ts の ViewSheets）。分けていなければ null
   */
  sheets(): ViewSheets | null {
    if (this.sheetView === undefined) {
      const { spread, at } = this;
      if (!spread || !at || at.count <= 1) this.sheetView = null;
      else {
        const n = spread.normal;
        // 元のページの行が、続く並びの中にあるか：最初に分けた所より上（ベースラインで比べる。分けた所のすぐ上の行は、
        // ベースラインが、分けた所にほぼ重なる：字の大きさの 1/4 までは、上とみなす。分けた所より下に残る行
        // ――ページ番号・下の柱――は、本文の下の端より下に、行の高さだけ離れている）
        const cut = spread.body.top + (spread.offsets[1] ?? Infinity);
        const lines = this.lines.map((_, i) => this.sheetOf(i));
        const flowing = this.lines.map((l, i) => {
          if (lines[i]! > 0) return true;
          const p = linePoint(l, (l.stops[0]! + l.stops[l.stops.length - 1]!) / 2, l.baseline);
          return p[0] * n[0] + p[1] * n[1] < cut + 0.25 * l.line.size;
        });
        // 字だけのページ：図形・画像・注釈が1つも載らず、ページの地もない、続きのページ
        const ground = pageGround(this.real, spread.body, n, this.editor.authoredBodyOf(this.index)?.lines ?? [], { shape: (i) => at.shape(i) > 0, image: (i) => at.image(i) > 0 });
        const busy = new Set<number>();
        this.real.shapes.forEach((_, i) => busy.add(at.shape(i)));
        this.real.images.forEach((_, i) => busy.add(at.image(i)));
        // 外観のないリンクは、範囲だけ（何も描かない）：数えない
        this.annotations().forEach((a, i) => (a.visible && (a.drawn || a.subtype !== "Link") ? busy.add(at.annotation(i)) : busy));
        const grounded = ground.shapes.size + ground.images.size > 0;
        const plain = spread.offsets.map((_, k) => k > 0 && !grounded && !busy.has(k));
        this.sheetView = { lines, vectors: spread.offsets.map((_, k) => this.sheetVector(k)), flowing, plain };
      }
    }
    return this.sheetView;
  }
  private sheetView: ViewSheets | null | undefined;

  /**
   * ページ分けに要るもの（paragraph.ts の PagePaging）。続きのページを足せないページは null：内容を最後まで、推測
   * なしに読めていて（写しを作るには、内容を書き直す）、ページ木の中の場所が分かること
   */
  paging(): PagePaging | null {
    if (this.pager === undefined) {
      const { spread, at, real } = this;
      const ref = this.entry.ref;
      const able = spread !== null || (ref !== null && real.complete && !real.executions.some((e) => e.guessed) && pageSpot(this.editor.doc, ref) !== null);
      this.pager = !able
        ? null
        : {
            body: (normal) => this.body(normal),
            offsets: spread?.offsets ?? [0],
            vector: (sheet) => this.sheetVector(sheet),
            line: (i) => this.sheetOf(i),
            char: (i) => at?.char(i) ?? 0,
            shape: (i) => at?.shape(i) ?? 0,
            image: (i) => at?.image(i) ?? 0,
            annotation: (i) => at?.annotation(i) ?? 0,
          };
    }
    return this.pager;
  }

  /**
   * 本文の範囲（行送りの向き normal の位置）。ページを分けてあれば、分けたときのもの（向きが違えば null）。まだなら、
   * 何も直していないときの行から読む（pages.ts の bodyRange：このページと、前後2ページまで。直した後の行から
   * 読まない：打つ順で変わる）。本文より下の、どのページにも同じ所にある図形・画像（柱の罫線・ロゴ）は、越えない
   */
  private body(normal: Vector): PageBody | null {
    const { spread, editor } = this;
    if (spread) return spread.normal[0] * normal[0] + spread.normal[1] * normal[1] > 0.9999 ? spread.body : null;
    const key = `${normal[0]} ${normal[1]}`;
    let found = this.bodies.get(key);
    if (found === undefined) {
      found = null;
      const own = editor.authoredBodyOf(this.index);
      const others = [-2, -1, 1, 2].map((k) => editor.authoredBodyOf(this.index + k)).filter((x) => x !== null);
      const range = own ? bodyRange(bodyPage(own.lines, own.bounds, normal), others.map((o) => bodyPage(o.lines, o.bounds, normal))) : null;
      if (range) {
        let bottom = range.bottom;
        const graphics = this.graphics(0);
        if (graphics) {
          for (const k of this.pinnedGraphics(0)) {
            const box = graphics.carriers[k]?.box;
            if (!box) continue;
            const top = Math.min(...[[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]].map(([x, y]) => x! * normal[0] + y! * normal[1]));
            if (top >= range.depth) bottom = Math.min(bottom, top);
          }
        }
        if (bottom > range.top) found = { top: range.top, bottom };
      }
      this.bodies.set(key, found);
    }
    return found;
  }

  /** 画像 i（text.images の番号）が、紙面の範囲 area に何も描かないと分かるか（paragraph.ts の ParagraphPage） */
  imageClear(i: number, area: Box): boolean {
    const image = this.text.images[i];
    return !!image?.box && drawsNothing(this.editor.doc, image.cutout, image.box, area);
  }

  /**
   * ページを分けてあるページ：字 char の載るページのずれ − その字の命令の切り抜きを移してあるずれ（flow.ts の FlowPage）。
   * 切り抜きは、命令の最初の字のページのずれだけ移してある（pages.ts の tallText）
   */
  clipLift(char: number): Vector | null {
    const { at } = this;
    const c = this.text.chars[char];
    if (!at || !c || c.run.count === 0) return null;
    const [a, b] = [at.vector(at.char(char)), at.vector(at.char(c.run.first))];
    return a[0] === b[0] && a[1] === b[1] ? null : [a[0] - b[0], a[1] - b[1]];
  }

  /**
   * どのページにも同じ所にある行（柱・ページ番号。lines の番号）：前後2ページまでのどれかの同じ所に、数のほかは同じ
   * 文の行がある。後ろを送るときに、動かさない。隣のページを読むので、最初の1回は時間がかかる：画面は、手の空いた
   * ときに先に呼んでおく
   */
  pinned(): ReadonlySet<number> {
    if (!this.fixed) {
      const others = [-2, -1, 1, 2].map((k) => this.editor.marksOf(this.index + k)).filter((m): m is PageMarks => m !== null);
      const sent = this.sent().lines;
      this.fixed = pinnedLines(this.lines, others.map((m) => m.lines), (i) => sent.get(i) ?? 0);
    }
    return this.fixed;
  }

  /**
   * 送ってある行（lines の番号 → その行の行送りの向きの長さ）・図形・画像（PageText の番号 → ユーザー空間の向きと
   * 長さ）の、元の位置からの動き：このページの、覚えた流れのすべてを足したもの
   */
  private sent(): NonNullable<PageEditor["displaced"]> {
    if (!this.displaced) {
      const out: NonNullable<PageEditor["displaced"]> = { lines: new Map(), shapes: new Map(), images: new Map() };
      const memories = this.flows().map((e) => e.memory);
      const shifts = memories.length > 0 ? jointShifts(memories.map((m) => jointOf(m, this.lines))) : null;
      const n = memories[0]?.origin.normal ?? [0, -1];
      if (shifts) {
        for (const [i, by] of shifts.lines) {
          const l = this.lines[i];
          if (l) out.lines.set(i, by * (l.normal[0] * n[0] + l.normal[1] * n[1]));
        }
        for (const [i, by] of shifts.shapes) out.shapes.set(i, [by * n[0], by * n[1]]);
        for (const [i, by] of shifts.images) out.images.set(i, [by * n[0], by * n[1]]);
      }
      this.displaced = out;
    }
    return this.displaced;
  }

  /** 段落（paragraphs の番号）の、覚えた飾り。組み直したことのない段落は null */
  decorMemory(paragraph: number): DecorMemory | null {
    const g = this.entries.get(paragraph);
    return g === undefined ? null : (this.editor.reading(this.index).composed[g]?.decor ?? null);
  }

  /** 段落（paragraphs の番号）の、覚えた流れ。送った行は、今の lines の番号で */
  flowMemory(paragraph: number): FlowMemory | null {
    return this.flows().find((e) => e.paragraph === paragraph)?.memory ?? null;
  }

  /**
   * 場所を待っている段落（足したままの行が、後ろを送る場所を待っている：Composed.waits）の、行と、落ち着いた行の範囲。
   * ほかの段落の流れは、これらの足したままの行を、場所を持たないものとして読む
   */
  waiting(): readonly (WaitingParagraph & { readonly paragraph: number })[] {
    if (!this.idle) {
      const out: (WaitingParagraph & { paragraph: number })[] = [];
      for (const [paragraph, c] of this.compositions) {
        const { waits, stalled } = c as Composed;
        if (!waits) continue;
        const lines = this.paragraphs[paragraph]!;
        const extent = waitingExtent(lines, lines.filter((_, k) => !c.added[k]).map((i) => this.lines[i]!));
        if (extent) out.push({ ...extent, paragraph, memory: stalled ? this.memoryOf(stalled) : null });
      }
      this.idle = out;
    }
    return this.idle;
  }

  /** 覚えた流れ（字の番号で持つ）を、今の lines の番号にする */
  private memoryOf(stored: StoredFlow): FlowMemory {
    const linesOf = (chars: readonly number[]) => [...new Set(chars.map((c) => this.lineOf(c)))].filter((i) => i >= 0);
    const ref = <T extends FlowRef | "origin" | null>(r: T): T | null => {
      if (r === null || r === "origin" || r.kind !== "line") return r;
      const i = this.lineOf(r.index);
      return i >= 0 ? ({ kind: "line", index: i } as T) : null;
    };
    const tiers = stored.tiers.map((t) => ({ by: t.by, floor: t.floor, props: t.props.map((p) => ({ bottom: p.bottom, ref: ref(p.ref) })), slack: t.slack, bottom: t.bottom, up: t.up, down: t.down, lines: linesOf(t.chars), borne: linesOf(t.borne), shapes: t.shapes, images: t.images, annotations: t.annotations, stretched: t.stretched }));
    return { origin: { ...stored.origin, own: new Set(linesOf(stored.own)) }, rest: stored.rest, descent: stored.descent, settled: stored.settled, limit: stored.limit, stop: stored.stop, limitOf: ref(stored.limitOf), tiers };
  }

  /** ページの、覚えた流れのすべて（ページの流れの帳簿）。送った行は、今の lines の番号で */
  flows(): readonly FlowEntry[] {
    if (!this.ledger) {
      const of = new Map([...this.entries].map(([paragraph, g]) => [g, paragraph]));
      const out: FlowEntry[] = [];
      this.editor.reading(this.index).composed.forEach((c, g) => {
        if (c.flow) out.push({ key: g, paragraph: of.get(g) ?? -1, memory: this.memoryOf(c.flow) });
      });
      this.ledger = out;
    }
    return this.ledger;
  }

  /**
   * 実行 execution（ページの内容か、ページが描くフォームの1回）の、動かせる図形・画像（graphics.ts）。
   * 内容を読めなければ null
   */
  graphics(execution: number): PageGraphics | null {
    let found = this.drawn.get(execution);
    if (found === undefined) {
      const real = this.realGraphics(execution);
      found = real && this.at ? tallGraphics(real, this.real, this.at) : real;
      this.drawn.set(execution, found);
    }
    return found;
  }

  /** graphics と同じ。文書での、実際の位置のもの（書き戻しは、これで行う） */
  private realGraphics(execution: number): PageGraphics | null {
    let found = this.drawnReal.get(execution);
    if (found === undefined) {
      found = null;
      const at = this.real.executions[execution];
      try {
        if (execution === 0) found = pageGraphics(this.editor.extractor, this.real, pageProgram(this.editor.extractor, this.content()));
        else if (at?.stream && at.caller && !at.fromAnnotation) found = readGraphics(this.real, parseContent(this.decode(at.stream)), execution);
      } catch (e) {
        if (!(e instanceof EditError)) throw e;
      }
      this.drawnReal.set(execution, found);
    }
    return found;
  }

  /** 実行 execution の図形・画像のうち、どのページにも同じ所にあるもの（柱の罫線・ロゴ。graphics の運び手の番号） */
  pinnedGraphics(execution: number): ReadonlySet<number> {
    let found = this.fixedGraphics.get(execution);
    if (!found) {
      const graphics = this.graphics(execution);
      const others = [-2, -1, 1, 2].map((k) => this.editor.marksOf(this.index + k)).filter((m): m is PageMarks => m !== null);
      const sent = this.sent();
      found = graphics ? pinnedGraphics(this.text, graphics, others.map((m) => m.graphics), (i) => sent.shapes.get(i), (i) => sent.images.get(i)) : new Set<number>();
      this.fixedGraphics.set(execution, found);
    }
    return found;
  }

  /** 行のある段落の番号 */
  paragraphOf(line: number): number {
    return paragraphIndex(this.paragraphs, line);
  }

  /** ページにある語（小文字）。行の終わりのハイフンで分けた語が、ほかの所でつながって出てくるかを見る */
  vocabulary(): ReadonlySet<string> {
    if (!this.words) {
      this.words = new Set();
      for (const l of this.lines) for (const w of lineText(l).toLowerCase().split(/[^\p{L}\p{M}]+/u)) if (w) this.words.add(w);
    }
    return this.words;
  }

  /**
   * 点（ユーザー空間）に最も近い行と、その行でいちばん近い境目。行の枠（字の上端から下端、行の始まりから終わり）
   * から reach より離れた行は選ばない（view.ts。画面の写しも同じ関数で答える）。sheet があれば、そのページ（0 は
   * 元のページ）に載る行だけから選ぶ：ページを分けてあるページでは、点は、縦に続く1枚の上の位置で、別のページの行が
   * 同じ所にありうる
   */
  locate(point: Vector, reach = 0, sheet?: number): { line: number; index: number } | null {
    return locateLine(this.lines, point, reach, sheet === undefined || !this.at ? undefined : (i) => this.sheetOf(i) === sheet);
  }

  /** 行の中で、点にいちばん近い境目 */
  nearestStop(line: number, point: Vector): number {
    return nearestStop(this.lines[line]!, point);
  }

  /**
   * 行送りの向きに隣の行（step が 1 なら次、-1 なら前）と、その行で座標 s（行の向き）にいちばん近い境目。
   * 同じ向きの行のうち、s の真上・真下にあるものを優先して、いちばん近いもの。なければ null。
   */
  neighbour(line: number, step: 1 | -1, s: number): { line: number; index: number } | null {
    return neighbourLine(this.lines, line, step, s, this.sheets());
  }

  /** 行の向きの座標 s・行送りの向きの座標 t の点（ユーザー空間） */
  static point(line: EditableLine, s: number, t: number): Vector {
    return linePoint(line, s, t);
  }

  /**
   * 行の要素の範囲を文字列で置き換え、文書に書き戻す。書き戻した後、この PageEditor は古い：
   * DocumentEditor.page() で取り直すこと。
   */
  replace(lineIndex: number, change: LineChange, options: { anchor?: Anchor; supplement?: boolean; similar?: boolean } = {}): EditResult {
    return this.counted(() => this.replaceOnce(lineIndex, change, options));
  }

  /** 編集の結果に、ページの数（EditResult.sheets）を付ける：編集の前か後に、ページを分けてあるとき */
  private counted(edit: () => EditResult): EditResult {
    const before = this.editor.sheetCount(this.index);
    const result = this.editor.attempt(edit);
    const after = this.editor.sheetCount(this.index);
    return before > 1 || after > 1 ? { ...result, sheets: { before, after } } : result;
  }

  /**
   * 行 lineIndex を、行の中の編集の計画 plan で書き換えると、伸びた所がほかの字・図形・画像に重なるか、ページの外へ
   * 出るか（段落の組み直しと同じ判定。監査役の pdf-editor#30・#44、#50：段落として組み直せない行が、伸びて隣の欄・
   * ページの端を越えた）。伸びた所は、この行を最初に書き換える前の帯の外で見る（LineHome：1字ずつ打っても、まとめて
   * 入れても同じ判定）。伸びた所がなければ null。replace と、キャレットの見本（caretRoom の lineRefused）が使う
   */
  private lineRoom(lineIndex: number, plan: PlannedEdit): { overlap: boolean; outside: boolean } | null {
    const line = this.lines[lineIndex];
    if (!line || !plan.extent) return null;
    const { remembered, stops, home } = this.lineHomeOf(line, plan);
    if (!home) return null;
    return grownRoom(this, { baseline: line.baseline, ascent: line.ascent, descent: line.descent, start: home.ink[0], end: home.ink[1] }, [Math.min(...plan.extent.after), Math.max(...plan.extent.after)], line.direction, line.normal, new Set([lineIndex]), new Set(), { beside: this.sheetBeside(lineIndex) }, [], [], stops || remembered ? [home.line] : undefined, lineLift(this, lineIndex));
  }

  /**
   * 行 line の、最初に書き換える前の帯（LineHome。覚えていなければ、今の行の帯：計画 plan の書き換える前の範囲と、
   * 字の並びの端）と、行の字
   */
  private lineHomeOf(line: EditableLine, plan: PlannedEdit) {
    const chars = new Set(line.elements.flatMap((e) => (e.kind === "cell" ? e.chars : [])));
    const tol = 0.05 * Math.abs(line.ascent + line.descent);
    const remembered = this.editor.reading(this.index).lines?.find((h) => Math.abs(h.baseline - line.baseline) <= tol && h.chars.some((c) => chars.has(c)));
    const stops = line.stops.length > 0 ? ([Math.min(line.stops[0]!, line.stops[line.stops.length - 1]!), Math.max(line.stops[0]!, line.stops[line.stops.length - 1]!)] as const) : null;
    const home = remembered ?? (plan.extent ? { baseline: line.baseline, ink: [Math.min(...plan.extent.before), Math.max(...plan.extent.before)] as const, line: stops ?? ([Math.min(...plan.extent.before), Math.max(...plan.extent.before)] as const) } : null);
    return { chars, remembered, stops, home };
  }

  lineRefused(lineIndex: number, plan: PlannedEdit): boolean {
    if (!plan.changed || plan.rejected.length > 0) return false;
    const room = this.lineRoom(lineIndex, plan);
    return !!room && (room.overlap || room.outside);
  }

  private replaceOnce(lineIndex: number, change: LineChange, options: { anchor?: Anchor; supplement?: boolean; similar?: boolean } = {}): EditResult {
    const line = this.lines[lineIndex];
    if (!line) throw new EditError("no such line");
    const { editor, text } = this;
    const doc = editor.doc;
    // 編集の前に、文書に書かずに覚えた隙間があったか（書き戻すと忘れる）
    const holding = editor.held(this.index).length > 0;
    const anchor = options.anchor ?? inferAnchor(this.layout, line.line, this.bounds);
    const plan = planLineEdit(text.chars, line, change, editor.encoders, anchor);
    // 書体にない字：同じ書体の別の埋め込みから字形を足し、足したフォントで書き換え直す（1つの取り消しの単位に）
    if (plan.rejected.length > 0 && plan.missing.size > 0 && options.supplement !== false) {
      const supplied = editor.supplement(plan.missing, { similar: options.similar === true });
      if (supplied) {
        let result: EditResult;
        try {
          result = editor.page(this.index).replace(lineIndex, change, { anchor, supplement: false });
        } catch (e) {
          editor.discardLast();
          throw e;
        }
        if (!result.changed) {
          editor.discardLast();
          return { ...result, rejected: plan.rejected };
        }
        editor.joinLast();
        return { ...result, supplied: supplied.supplied, ...(supplied.similar.length > 0 ? { similar: supplied.similar } : {}) };
      }
      if (editor.wantedSimilarFonts.length > 0) {
        return { changed: false, rejected: plan.rejected, caret: PageEditor.point(line, plan.caret.position, line.baseline), index: plan.caret.index, wantedSimilar: editor.wantedSimilarFonts };
      }
    }
    if (plan.rejected.length > 0) {
      // 足せる書体（TrueType・CFF・Type 1 の輪郭を埋め込んだもの）の名前：画面がパソコンのフォントを探す手がかりで、
      // なければ似た書体を頼む手がかり（Type 1 を落としていたので、画面は Type 1 の書体に似た書体で字を足さなかった）
      const wanted = [...plan.missing.keys()].filter((f) => f.trueType || f.cff || f.type1).map((f) => familyOf(f.name));
      if (wanted.length > 0) return { changed: false, rejected: plan.rejected, caret: PageEditor.point(line, plan.caret.position, line.baseline), index: plan.caret.index, wantedFonts: [...new Set(wanted)] };
    }
    const caret = PageEditor.point(line, plan.caret.position, line.baseline);
    const index = plan.caret.index;
    if (!plan.changed) return { changed: false, rejected: plan.rejected, caret, index };
    /** 文書は変わらない：変わるのは、文書に書けない隙間（行の終わりの隙間・並んだ隙間）だけ */
    const unwritten = (): EditResult => {
      // 字の番号は変わらない。この行の隙間を替える（ほかの行の隙間は、覚えたままにする）
      const own = new Set(line.elements.flatMap((e) => (e.kind === "cell" ? e.chars : [])));
      const gaps: HeldGap[] = editor.held(this.index).filter((g) => !own.has(g.char));
      if (plan.last && plan.trailing.length > 0) gaps.push({ char: plan.last.run.first + plan.last.index, side: "after", widths: plan.trailing });
      for (const s of plan.splits) if (s.glyph.source !== undefined) gaps.push({ char: s.glyph.source, side: "before", widths: s.widths });
      editor.hold(this.index, gaps);
      return { changed: false, rejected: plan.rejected, caret, index };
    };

    // 行が伸びて、ほかの字・図形・画像に重なるか、ページの外へ出る：何も変えずに断る（lineRoom）
    const { chars: lineChars, remembered, home } = this.lineHomeOf(line, plan);
    const room = this.lineRoom(lineIndex, plan);
    if (room && (room.overlap || room.outside)) {
      return { changed: false, rejected: [], caret: PageEditor.point(line, line.stops[change.from] ?? 0, line.baseline), index: change.from, added: 0, overlap: room.overlap, ...(room.outside ? { outside: true } : {}), refused: "room" };
    }
    const revision = editor.revision;
    // ページを分けてあるページでは、ページごとの写しも作り直す（どのものも、今のページのまま）
    const written = this.write(plan.patches, undefined, undefined, undefined, undefined, this.sheetsKept(lineIndex, plan.patches));
    if (!written) return unwritten();
    const spread = written.spread !== undefined ? { spread: written.spread } : {};
    // 入れた字・動かした字が切り抜きの外へ出て見えないなら、履歴にも文書にも残さずに断る（読み直した字で確かめる：
    // 段落の組み直しは置く前に確かめるが、組み直せずにここへ来た行は、まだ誰も確かめていない）
    if (this.spread === null && hidesText(text, editor.written(this.index).text, line, written.placedAt)) {
      editor.abandon(written.changes, revision);
      return { changed: false, rejected: plan.rejected, caret, index, refused: "hidden" };
    }
    // 覚えた組みの字の番号を、書き換えた後のものに付け直す。1行だけを伸び縮みさせた行は、組み直したときの形では
    // ない：その段落の組みは忘れる（次は、行から読む）
    const current = editor.reading(this.index);
    // ページの文の直し（DocumentEditor.settle が辿る）
    const textEdit = { page: this.index, real: this.fullText().text, edit: this.textEdit({ line: lineIndex, index: change.from }, { line: lineIndex, index: change.to }, change.text, 0), held: holding, state: { overlap: false, outside: false } };
    const to = charsAfter(this.text, plan.patches, written.placedAt);
    const edited = lineChars;
    // 書き戻した後の、この行の字
    const now = [...new Set([...[...edited].map((c) => to[c] ?? -1), ...[...written.placedAt].filter(([g]) => g.source === undefined || edited.has(g.source)).map(([, at]) => at)])].filter((c) => c >= 0);
    // 覚えた行の帯：ほかの行のものは字の番号を付け直し（字が残らなければ忘れる）、この行のものは書き戻した後の字で覚える
    const homes: LineHome[] = (current.lines ?? []).filter((h) => h !== remembered).flatMap((h) => {
      const chars = h.chars.map((c) => to[c] ?? -1).filter((c) => c >= 0);
      return chars.length > 0 ? [{ ...h, chars }] : [];
    });
    if (home && now.length > 0) homes.push({ chars: now, baseline: home.baseline, ink: home.ink, line: home.line });
    // ほかの段落の覚えた流れは、残す（ページの流れの帳簿）：直した行は、伸び縮みしても、流れの中の同じもの
    if (current.composed.length > 0 || homes.length > 0 || (current.lines?.length ?? 0) > 0 || written.spread !== undefined) {
      editor.commit(written.changes, { page: this.index, pins: current.pins, composed: current.composed.length > 0 ? carried(current.composed, edited, to, false, true, now) : current.composed, lines: homes, ...spread }, textEdit);
    } else editor.commit(written.changes, undefined, textEdit);
    // 文書に書けない隙間：行の終わりに残った隙間は、書き戻した行の最後の字につけて、並んだ隙間は、後ろの字につけて覚える
    const gaps: HeldGap[] = [];
    const last = plan.last && written.placedAt.get(plan.patches.get(plan.last.run)![plan.last.index]!);
    if (last !== null && last !== undefined) gaps.push({ char: last, side: "after", widths: plan.trailing });
    for (const s of plan.splits) gaps.push({ char: written.placedAt.get(s.glyph) ?? -1, side: "before", widths: s.widths });
    editor.hold(this.index, gaps);
    // 文が、続けて直してきたこのページの編集のどれかの前と同じに戻った：その前の文書に戻す（段落の編集と同じ。
    // 行の中の編集にしかできない段落で、打った語を消したとき）
    const page = editor.page(this.index);
    // （ページを分けてあるページでは、直した行の載るページの行から：行の中の編集は、載るページを変えない）
    const sheet = this.at ? this.sheetOf(lineIndex) : undefined;
    const position = page.locate(caret, 0.05, sheet) ?? page.locate(caret, 0.5 * line.line.size, sheet);
    if (editor.settle(this.index, () => page.fullText().text)) {
      const back = editor.page(this.index);
      const at = position ? positionAt(back, back.fullText().starts, offsetOf(page, page.fullText().starts, position)) : null;
      const moved = at ? back.lines[at.line] : undefined;
      return { changed: true, rejected: plan.rejected, caret: moved && at ? PageEditor.point(moved, moved.stops[at.index] ?? 0, moved.baseline) : caret, index: at?.index ?? index };
    }
    return { changed: true, rejected: plan.rejected, caret, index };
  }

  /**
   * 段落の要素の範囲（from 〜 to。行をまたいでよい）を文字列で置き換え、段落を組み直して、文書に書き戻す。
   * "\n" は段落の切れ目（後ろの字は、次の行から新しい段落として始まる）。段落の切れ目だけを消すと、2つの段落が
   * 1つになる。行が足りなければ、段落の下に行を足し、後ろに続くものを送る。足した行が、ほかのものに重なる・
   * ページの外へ出るなら、何も変えずに refused "room" を返す。
   * 段落として組み直せない（行ごとに切り抜いて描いた文書など）ときは、1行の中の編集なら replace と同じに直し、
   * 行をまたぐ編集・改行は、何も変えずに refused を返す。書き戻した後、この PageEditor は古い。
   * 書体にない字の補い方（supplement・similar）は、replace と同じ。
   */
  edit(from: Position, to: Position, text: string, options: { supplement?: boolean; similar?: boolean; erase?: -1 | 1; unsent?: FlowStop; rows?: number; again?: number; plain?: boolean; follow?: boolean; unpaged?: boolean } = {}): EditResult {
    return this.counted(() => this.editOnce(from, to, text, options));
  }

  private editOnce(from: Position, to: Position, text: string, options: { supplement?: boolean; similar?: boolean; erase?: -1 | 1; unsent?: FlowStop; rows?: number; again?: number; plain?: boolean; follow?: boolean; unpaged?: boolean }): EditResult {
    const { editor } = this;
    const origin = this.lines[from.line];
    if (!origin || !this.lines[to.line]) throw new EditError("no such line");
    const revision = editor.revision;
    // 編集の前に、文書に書かずに覚えた隙間があったか（書き戻すと忘れる）
    const holding = editor.held(this.index).length > 0;
    // follow は、ユーザーの編集に続けて、ほかの段落を落ち着かせる組み直し（ease）：文は変えない。ユーザーの編集が
    // 覚えた隙間は、そのまま持ち越す
    const keptGaps = options.follow ? editor.held(this.index) : [];
    // 送ると読み方が変わると分かって、やり直すとき：rows は、落ち着かせてよい行の数（again は、やり直した回数）。
    // unsent は、後ろを送らずに組み直す（送れなかった理由として返す）
    // plain は、字に付いた飾りを作り直さない（作り直す書き戻しが、決めたとおりにならなかった後のやり直し）
    // unpaged は、ページを分け直さない（ページごとの写しを、文書に映せなかった後のやり直し：流れは、ページの下で止まる）
    let widen = false;
    const planned = (extra: { flow?: boolean; decor?: boolean } = {}) =>
      planParagraphEdit(this, from, to, text, editor.encoders, options.erase ?? 0, { ...(options.unsent ? { flow: false } : options.rows !== undefined ? { rows: options.rows } : {}), ...(options.plain ? { decor: false } : {}), ...(widen ? { widen: true } : {}), ...(options.follow ? { follow: true } : {}), ...(options.unpaged ? { pages: false } : {}), ...extra });
    // 足した行がほかのものに重なる（後ろを送れない）なら、広げて組み直したものを試す（widestPlan）
    const chosen = widestPlan((wide) => ((widen = wide), planned()));
    let plan = chosen.plan;
    widen = chosen.widen;
    const here = PageEditor.point(origin, origin.stops[Math.min(from.index, origin.stops.length - 1)] ?? 0, origin.baseline);
    /** 後ろを送る書き戻しができなかった */
    let unsent = false;
    /**
     * 足した行が収まらない（ほかのものに重なる・ページの外へ出る）計画は、書き戻さずに断る（文書に書く前に呼ぶ）。
     * ほかの段落を落ち着かせる組み直し（follow）なら、何もしない
     */
    const noRoom = (): EditResult | null => {
      if (!lacksRoom(plan)) return null;
      if (options.follow) return { changed: false, rejected: [], caret: here, index: from.index, position: from };
      const stopped = options.unsent ?? (unsent ? "unwritable" : plan.stop);
      return { changed: false, rejected: [], caret: here, index: from.index, position: from, added: 0, overlap: plan.overlap, ...(plan.outside ? { outside: true } : {}), ...(plan.lost ? { lost: true } : {}), sent: 0, ...(stopped ? { held: stopped } : {}), refused: "room" };
    };
    // 落ち着かせるのは、行を残したときと同じ流れが読めたときだけ（今の配置から読み直した流れでは、動かさない）
    if (options.follow && (plan.problem || plan.rejected.length > 0 || !plan.flow?.resumed)) return { changed: false, rejected: [], caret: here, index: from.index, position: from };
    if (plan.problem) {
      // 段落として組み直せない：1行の中の編集なら、行を伸び縮みさせて直す。字に付いた飾りを動かせないなら、行の中でも
      // 字は動く：断る
      let [a, b] = [Math.min(from.index, to.index), Math.max(from.index, to.index)];
      if (options.erase && from.line === to.line && a === b) [a, b] = [Math.max(0, a + Math.min(0, options.erase)), Math.min(origin.elements.length, b + Math.max(0, options.erase))];
      if (!stuckDecor(plan) && from.line === to.line && !/[\r\n]/.test(text) && (!options.erase || a < b)) {
        const r = this.replace(from.line, { from: a, to: b, text }, { ...(options.supplement === undefined ? {} : { supplement: options.supplement }), ...(options.similar ? { similar: true } : {}) });
        if (!r.changed) return { ...r, position: { line: from.line, index: Math.min(r.index, origin.elements.length) } };
        // 書き戻した後の行は、読み直したもの：キャレットの点にある行の、いちばん近い境目。行の字をすべて消したら、
        // 行はもうない（null）
        const page = editor.page(this.index);
        const emptied = text === "" && a === 0 && b === origin.elements.length;
        const sheet = this.at ? this.sheetOf(from.line) : undefined;
        return { ...r, position: emptied ? null : (page.locate(r.caret, 0.05, sheet) ?? page.locate(r.caret, 0.5 * origin.line.size, sheet)), emptied };
      }
      return { changed: false, rejected: [], caret: here, index: from.index, position: from, refused: plan.problem };
    }
    // 書体にない字：字形を足して、やり直す（replace と同じ。1つの取り消しの単位に）
    if (plan.rejected.length > 0 && plan.missing.size > 0 && options.supplement !== false) {
      const supplied = editor.supplement(plan.missing, { similar: options.similar === true });
      if (supplied) {
        let result: EditResult;
        try {
          result = editor.page(this.index).edit(from, to, text, { supplement: false, ...(options.unsent ? { unsent: options.unsent } : {}), ...(options.rows !== undefined ? { rows: options.rows, again: options.again ?? 0 } : {}), ...(options.plain ? { plain: true } : {}), ...(options.unpaged ? { unpaged: true } : {}) });
        } catch (e) {
          editor.discardLast();
          throw e;
        }
        if (!result.changed) {
          editor.discardLast();
          // 字形は足せたが、足した行が収まらない：字は書ける。断る理由は、収まらないこと
          return result.refused === "room" ? result : { ...result, rejected: plan.rejected };
        }
        editor.joinLast();
        return { ...result, supplied: supplied.supplied, ...(supplied.similar.length > 0 ? { similar: supplied.similar } : {}) };
      }
      if (editor.wantedSimilarFonts.length > 0) return { changed: false, rejected: plan.rejected, caret: here, index: from.index, position: from, wantedSimilar: editor.wantedSimilarFonts };
    }
    if (plan.rejected.length > 0) {
      const wanted = [...plan.missing.keys()].filter((f) => f.trueType || f.cff || f.type1).map((f) => familyOf(f.name));
      return { changed: false, rejected: plan.rejected, caret: here, index: from.index, position: from, ...(wanted.length > 0 ? { wantedFonts: [...new Set(wanted)] } : {}) };
    }
    const crowded = noRoom();
    if (crowded) return crowded;
    let written: ReturnType<PageEditor["write"]>;
    const sending = () => plan.carried.size > 0 || plan.annotations.size > 0 || plan.graphics.size > 0 || plan.stretched.size > 0;
    const decorating = () => plan.decor.shapes.size > 0 || plan.decor.annotations.size > 0;
    /** 計画のページ分け（書き戻した後の、ものの載るページ）。新しく置く字は、組んだ行のページ */
    const sheeted = (): SheetPlan | undefined => {
      const sheets = plan.sheets;
      if (!sheets) return undefined;
      const placed = new Map<PlacedGlyph, number>();
      plan.lines.forEach((l, k) => {
        for (const g of l.placed) placed.set(g, sheets.rows[k] ?? 0);
      });
      return { normal: sheets.normal, body: sheets.body, offsets: sheets.offsets, chars: sheets.chars, placed, shapes: sheets.shapes, images: sheets.images, annotations: sheets.annotations };
    };
    // 注釈・図形と画像を動かす長さは、ページでのもの（ページを分けてあれば、縦に続く1枚の上の動きとは違う）
    const attempt = () => (plan.patches.size > 0 ? this.write(plan.patches, plan.sheets?.moves.annotations ?? plan.annotations, plan.sheets?.moves.graphics ?? plan.graphics, { shapes: plan.stretched, normal: origin.normal }, decorOnSheets(plan.decor, origin.normal), sheeted()) : null);
    /** ページごとの写しを、文書に映せなかった：ページを分け直さない計画で、やり直す（もうそうしていたら、編集できない） */
    const unpaged = (e: unknown): EditResult | null => {
      if (!(e instanceof SheetError) || options.unpaged) return null;
      editor.rewind(revision);
      return editor.page(this.index).edit(from, to, text, { ...options, unpaged: true });
    };
    try {
      written = attempt();
    } catch (e) {
      // 字に付いた注釈を、元の描き方のまま動かせない：元の所に残して通さず、断る（#34・#55）
      if (e instanceof DecorRefused) return { changed: false, rejected: [], caret: here, index: from.index, position: from, refused: "decor" };
      const again = unpaged(e);
      if (again) return again;
      if (!(e instanceof EditError) || (!sending() && !decorating())) throw e;
      let done = false;
      written = null;
      if (decorating()) {
        // 飾りを字の所へ作り直す書き戻しが、決めたとおりにならなかった：飾りは、元の所に残す（left で知らせる）
        plan = planned({ decor: false });
        const plain = noRoom();
        if (plain) return plain;
        try {
          written = attempt();
          done = true;
        } catch (again) {
          const retried = unpaged(again);
          if (retried) return retried;
          if (!(again instanceof EditError) || !sending()) throw again;
        }
      }
      if (!done) {
        // 後ろに続くものを運ぶ書き戻しが、決めたとおりにならなかった：送らずに組み直す（足した行は、下に重なりうる）
        plan = planned({ flow: false, decor: false });
        unsent = true;
        const still = noRoom();
        if (still) return still;
        try {
          written = attempt();
        } catch (last) {
          const retried = unpaged(last);
          if (retried) return retried;
          throw last;
        }
      }
    }
    // 組んだ行の字の、書き戻した後の番号（元からある字は付け直し、新しい字は書き戻して読んだ番号）
    const moved = written ? charsAfter(this.text, plan.patches, written.placedAt, written.gone) : null;
    const rows = plan.lines.map((l) => {
      const out: number[] = [];
      for (const i of l.chars) {
        const next = moved ? moved[i]! : i;
        if (next >= 0) out.push(next);
      }
      if (written) for (const g of l.placed) {
        const i = written.placedAt.get(g);
        if (i !== undefined && i >= 0) out.push(i);
      }
      return out;
    });
    // 文書に書けない隙間（キャレットのある行の終わりの隙間・並んだ隙間）を、隣の字の書き戻した後の番号につけて覚える
    const charOf = (ref: { readonly placed?: PlacedGlyph; readonly char?: number }): number =>
      (ref.placed && written ? written.placedAt.get(ref.placed) : ref.char !== undefined ? (moved ? moved[ref.char] : ref.char) : undefined) ?? -1;
    const gaps: HeldGap[] = [];
    if (plan.last && plan.trailing.length > 0) gaps.push({ char: charOf(plan.last), side: "after", widths: plan.trailing });
    for (const s of plan.splits) gaps.push({ char: charOf(s), side: "before", widths: s.widths });
    // 組みが折った切れ目の前の、切れ目では代わりにならない隙間：組んだ段落の覚えに持つ（次の編集までではなく）
    const trails = plan.trails.map((t) => ({ char: charOf(t), widths: t.widths })).filter((t) => t.char >= 0);
    // 文書が変わらないなら、段落の分かれ方が変わるときだけ覚える（今と同じ読み方を覚えても、取り消しの単位が増えるだけ）
    if (!written && options.follow) return { changed: false, rejected: [], caret: here, index: from.index, position: from };
    if (!written && this.sameParagraphs(plan, rows, from.line, to.line) && this.sameTrails(trails, from.line, to.line)) {
      // 文書も読み方も変わらない：変わるのは、文書に書けない隙間（キャレットのある行の終わりのもの）だけ
      editor.noteUnwritten(this.index, this.fullText().text, this.textEdit(from, to, text, options.erase ?? 0, plan.open), holding);
      editor.hold(this.index, gaps);
      const page = editor.page(this.index);
      return { changed: false, rejected: [], caret: plan.caret, index: from.index, position: plan.open > 0 ? null : page.caretOf(plan, rows), added: 0, overlap: false, open: plan.open, anchor: page.locate(plan.anchor, Infinity) };
    }
    // 送れなかった理由（後ろを送る書き戻しができなかった・送るのを止めたもの）
    const stopped = options.unsent ?? (unsent ? "unwritable" : plan.stop);
    // 覚える読み方：組んだ行と段落・その形
    const prefer = plan.prefer.map((refs) => refs.map(charOf).filter((i) => i >= 0));
    const origins = plan.origins.map((list) => {
      const out: [number, number][] = [];
      for (const { ref, baseline } of list) {
        const i = charOf(ref);
        if (i >= 0) out.push([i, baseline]);
      }
      return out;
    });
    const anchors = plan.anchors.map((list) => {
      const out: [number, number, number, number, number][] = [];
      for (const { ref, at } of list) {
        const i = charOf(ref);
        if (i >= 0) out.push([i, at[0], at[1], at[2], at[3]]);
      }
      return out;
    });
    // 覚える飾り：字に付いているものと、覆えなかった字（書き戻した後の番号）
    const decor: DecorMemory = {
      shapes: plan.decor.kept.shapes,
      annotations: plan.decor.kept.annotations,
      beyond: plan.decor.kept.beyond.map((x) => ({ kind: x.kind, index: x.index, chars: x.chars.map(charOf).filter((i) => i >= 0) })).filter((x) => x.chars.length > 0),
      ...(plan.decor.kept.bare.length > 0 ? { bare: plan.decor.kept.bare.map(charOf).filter((i) => i >= 0) } : {}),
    };
    editor.commit(written?.changes ?? [], { page: this.index, ...unlisted(this.readingFor(plan, rows, prefer, origins, anchors, moved, from.line, to.line, gaps, trails, decor, options.unsent !== undefined || unsent), gone(plan.decor.shapes), gone(plan.decor.annotations)), ...(written && written.spread !== undefined ? { spread: written.spread } : {}) }, { page: this.index, real: this.fullText().text, edit: options.follow ? { at: 0, removed: "", inserted: "" } : this.textEdit(from, to, text, options.erase ?? 0, plan.open), held: holding, state: { overlap: plan.overlap, outside: plan.outside, ...(stopped ? { held: stopped } : {}) } });
    editor.hold(this.index, options.follow ? keptGaps.map((g) => ({ ...g, char: moved ? (moved[g.char] ?? -1) : g.char })) : gaps);
    const page = editor.page(this.index);
    // 送ったものは、次の編集でも、同じ流れとして読めること（打って消すと、元の位置に戻る）。流れは、送ってある
    // ものを元の位置に戻した配置で読む（覚えた流れ）が、行の推定は、送った先の字から読み直す：送った行が、隣の段の
    // 行と同じ高さに並んで1つの行に読まれると、戻した配置も変わる。書き戻した後のページで、送った行が同じ字の行と
    // して読まれ、覚えた流れを読み直すと、同じ層に同じものが入り、同じ長さだけ送ってあることを確かめる。そう
    // 読めない送りは、しない：落ち着かせる行を1つずつ減らして、やり直す（1行ずつ打ったときと同じ所で止まる：
    // 打つたびに、その行までを送れるか確かめているのと同じ）。やり直しは RESEND 回まで。それでも読めなければ、
    // 縮んで後ろを上げるときも、送らずに組み直す。段落の分かれ方は見ない（上の段落との間隔で、推定が変わりうる。
    // 流れは、行のまとまりで決まる）
    if (moved && plan.flow && (plan.carried.size > 0 || plan.borne.size > 0 || plan.annotations.size > 0 || plan.graphics.size > 0 || plan.stretched.size > 0)) {
      if (!this.readAlike(page, [...plan.carried.keys(), ...plan.borne.keys()], moved) || !this.flowsBack(page, plan, rows)) {
        editor.retract(revision);
        const again = options.again ?? 0;
        const fewer = plan.flow.rows > 0 && again < RESEND ? { rows: plan.flow.rows - 1, again: again + 1 } : { unsent: "held" as const };
        return editor.page(this.index).edit(from, to, text, { ...options, ...fewer });
      }
    }
    const position = plan.open > 0 ? null : page.caretOf(plan, rows);
    // ほかの段落を落ち着かせる組み直し（follow）は、ここまで：結果は、文書を変えたかだけを使う
    if (options.follow) return { changed: true, rejected: [], caret: plan.caret, index: position?.index ?? 0, position };
    // 文が、続けて直してきたこのページの編集のどれかの前と同じに戻った（打った語を消した）：その前の文書に戻す。
    // 文が同じなら、そのときの組みが正しい組み（監査役の pdf-editor#18）。キャレットは、文の同じ所。覚えた隙間
    // （文書に書けない空白）は、文書が変わると忘れる：戻す先も、覚えた隙間のなかった時だけ
    const decorated = this.decoratedBy(plan.decor, page, this.lines[from.line]!.line.chars[0] ?? 0);
    const back = plan.open === 0 ? editor.settle(this.index, () => page.fullText().text) : null;
    if (back) return this.settled(position && back, plan.caret, plan.sent, plan.scattered ? [] : plan.moved, back.state, plan.scattered, { page, decorated });
    const emptied = plan.lines.every((l) => l.empty);
    // 空いた所へ（ページの流れの帳簿）：段落の下の端が上がって場所が空いたら、場所がなくて落ち着いていなかった、ほかの
    // 段落の行を落ち着かせる。その後のページ（eased）では、直した段落そのものも動いていることがある：キャレットと
    // 段落の終わりは、文の同じ所に取り直す
    const lastRow = [...rows].reverse().find((row) => row.length > 0);
    const eased = plan.flow?.freed && page.ease(lastRow ? page.paragraphOf(page.lineOf(lastRow[0]!)) : -1) ? editor.page(this.index) : null;
    const scattered = plan.scattered || eased !== null;
    const anchor0 = emptied ? null : page.locate(plan.anchor, Infinity);
    const onto = (p: Position | null) => (p && eased ? positionAt(eased, eased.fullText().starts, offsetOf(page, page.fullText().starts, p)) : p);
    const at = onto(position);
    const atLine = eased && at ? eased.lines[at.line] : undefined;
    const caret = atLine && at ? PageEditor.point(atLine, atLine.stops[at.index] ?? 0, atLine.baseline) : plan.caret;
    const held = stopped;
    return {
      changed: true, rejected: [], caret, index: at?.index ?? 0, position: at, emptied, added: plan.added, overlap: plan.overlap, ...(plan.outside ? { outside: true } : {}), sent: plan.sent,
      ...(held ? { held } : {}), ...(plan.moved.length > 0 && !scattered ? { moved: plan.moved } : {}), ...(scattered ? { scattered: true as const } : {}), ...(decorated.length > 0 && !eased ? { decorated } : {}), ...(plan.decor.left > 0 ? { left: plan.decor.left } : {}),
      open: plan.open, anchor: onto(anchor0),
    };
  }

  /**
   * 空いた所へ（ページの流れの帳簿）：場所がなくて落ち着いていない行のある、ほかの段落（except のほか）を、上のもの
   * から順に、文を変えずに組み直す（落ち着けるようになった行が、後ろを送って落ち着く。送りの確かめ・やり直しは、
   * ユーザーの編集と同じ）。直前の編集と、取り消しの1つの単位・1つの版にまとめる。文書を変えたら true。
   * この PageEditor は、直前の編集の後のもの
   */
  private ease(except: number): boolean {
    const { editor, index } = this;
    const revision = editor.revision;
    /** 場所を待っている段落（上のものから）と、その文 */
    const waiting = (page: PageEditor) =>
      page
        .waiting()
        .map((w) => ({ paragraph: w.paragraph, top: page.lines[page.paragraphs[w.paragraph]![0]!]!.baseline, text: page.paragraphs[w.paragraph]!.map((i) => lineText(page.lines[i]!)).join("\n") }))
        .sort((a, b) => a.top - b.top);
    // 試した段落：文で覚える（組み直すたびに、行と段落の番号は変わる）
    const tried = new Set(waiting(this).filter((w) => w.paragraph === except).map((w) => w.text));
    let changed = false;
    for (let k = waiting(this).length; k > 0; k--) {
      const page = editor.page(index);
      const next = waiting(page).find((w) => !tried.has(w.text));
      if (!next) break;
      tried.add(next.text);
      const lines = page.paragraphs[next.paragraph]!;
      const last = lines[lines.length - 1]!;
      const end = { line: last, index: page.lines[last]!.elements.length };
      try {
        if (page.edit(end, end, "", { supplement: false, follow: true }).changed) {
          editor.absorb(revision);
          changed = true;
        }
      } catch (e) {
        if (!(e instanceof EditError)) throw e;
      }
    }
    return changed;
  }

  /**
   * 字と一緒に動かした、見える飾り（EditResult.decorated）。page は書き戻した後のページ、first は、直した行の最初の字
   * （これより後に描いた飾りは、字の上）
   */
  private decoratedBy(decor: PlannedDecor, page: PageEditor, first: number): DecoratedShape[] {
    // 見える飾り：図形と、見える注釈（リンクは、外観がなければ見えない）
    const removed = gone(decor.shapes);
    const moving = new Set(decor.drawn.map((x) => x.shape));
    // 書き戻した後の図形の番号：消した飾りの分だけ、前へ詰まる
    const after = (i: number) => i - removed.filter((g) => g < i).length;
    const movingAfter = new Set([...moving].filter((i) => !removed.includes(i)).map(after));
    // 飾りごとの、変わる四角（前・後）と、そのまま残る四角
    const parts = decor.drawn.map((x) => ({
      was: x.from.filter((q) => !x.to.some((r) => sameQuad(q, r))),
      now: x.to.filter((q) => !x.from.some((r) => sameQuad(q, r))),
      stay: x.from.filter((q) => x.to.some((r) => sameQuad(q, r))),
    }));
    let inks: Box[] | null = null;
    const decorated = decor.drawn.map((x, k): DecoratedShape => {
      const shape = this.text.shapes[x.shape]!;
      const filled = shape.fill !== null && shape.fill.alpha > 0;
      const paint = filled ? shape.fill! : shape.stroke!;
      const dashed = paint === shape.stroke && shape.stroke.dashed;
      // 塗りと線の両方が見える図形は、一色ではない
      const single = !(filled && shape.stroke !== null && shape.stroke.alpha > 0) && paint.alpha === 1 && !dashed && !shape.blended && shape.mask === null && paint.color.space !== "Pattern";
      const { was, now } = parts[k]!;
      // 同じ編集で動く、ほかの飾り：そのまま残る四角は、動かないもの。変わる四角は、重ならなければよい
      const others = parts.filter((_, j) => j !== k);
      const stay = others.flatMap((o) => o.stay.map(boxOf));
      const before: Surroundings = { text: this.text, annotations: this.annotations(), own: x.shape, skip: moving, stay, change: others.flatMap((o) => o.was.map(boxOf)) };
      const behind: Surroundings = { text: page.text, annotations: page.annotations(), own: after(x.shape), skip: movingAfter, stay, change: others.flatMap((o) => o.now.map(boxOf)) };
      const plain = single && was.every((q) => plainAround(q, before, shape.clip)) && now.every((q) => plainAround(q, behind, shape.clip));
      const paper = plain ? x.from.map((q) => (was.includes(q) ? paperBeside(q, before, (inks ??= inkBoxes(this.text))) : null)) : [];
      return { from: x.from, to: x.to, color: paint.color, alpha: paint.alpha, dashed, line: !filled, over: shape.before > first, annotation: false, plain, paper };
    });
    const notes = this.annotations();
    for (const [i, parts] of decor.annotations) {
      const note = notes[i];
      if (!note || !note.visible || (!note.drawn && note.subtype === "Link")) continue;
      const ring = (q: readonly number[]): readonly [Vector, Vector, Vector, Vector] => {
        const [xs, ys] = [q.filter((_, k) => k % 2 === 0), q.filter((_, k) => k % 2 === 1)];
        const [x0, y0, x1, y1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      };
      decorated.push({ from: (note.quads ?? [[note.box[0], note.box[1], note.box[2], note.box[3]]]).map(ring), to: parts.map(ring), color: BLACK, alpha: 1, dashed: false, line: false, over: true, annotation: true, plain: false, paper: [] });
    }
    return decorated;
  }

  /**
   * 文書を、前の編集の前に戻した（DocumentEditor.settle）ときの結果：キャレットは、ユーザーが直してきたとおりの文での所
   * spot と、文の同じ所（戻す前に組んだページの文で見ると、つないだ所に入れた空白の分だけずれる）。後ろに続くものは、組んだとおりに元の位置へ戻る（送った長さ・動いたかたまりは、組んだもの）。足した行の
   * 様子（重なり・送れなかった理由）は、戻した先のもの。composed は、戻す前に組んだページと、そこで字と一緒に動いた飾り：
   * 図形が、戻した先でも同じ所にあれば、動いたとおりに伝える。違えば、画面は描き直しを待つ（scattered）
   */
  private settled(spot: { readonly text: string; readonly caret: number } | null, fallback: Vector, sent: number, moved: readonly MovedBlock[], state: SettledState, scattered: boolean, composed: { readonly page: PageEditor; readonly decorated: readonly DecoratedShape[] }): EditResult {
    const back = this.editor.page(this.index);
    const apart = scattered || !sameShapes(composed.page.text.shapes, back.text.shapes);
    const { text, starts } = back.fullText();
    const at = spot ? positionAt(back, starts, sameSpot(spot.text, spot.caret, text)) : null;
    const line = at ? back.lines[at.line] : undefined;
    const caret = line && at ? PageEditor.point(line, line.stops[at.index] ?? 0, line.baseline) : fallback;
    return {
      changed: true, rejected: [], caret, index: at?.index ?? 0, position: at, emptied: false, added: 0, overlap: state.overlap, ...(state.outside ? { outside: true } : {}), sent,
      ...(state.held ? { held: state.held } : {}), ...(moved.length > 0 && !apart ? { moved } : {}), ...(apart ? { scattered: true as const } : {}), ...(composed.decorated.length > 0 ? { decorated: composed.decorated } : {}), open: 0, anchor: at,
    };
  }

  /**
   * 行 sent（この版の lines の番号）が、書き戻した後のページ after でも、同じ字の行として読まれているか。moved は、
   * この版の字の、書き戻した後の番号
   */
  private readAlike(after: PageEditor, sent: readonly number[], moved: Int32Array): boolean {
    for (const i of sent) {
      const chars = this.lines[i]!.elements.flatMap((e) => (e.kind === "cell" ? e.chars : []));
      if (chars.length === 0) continue;
      const j = after.lineOf(moved[chars[0]!] ?? -1);
      if (j < 0) return false;
      const count = after.lines[j]!.elements.reduce((n, e) => n + (e.kind === "cell" ? e.chars.length : 0), 0);
      if (count !== chars.length || chars.some((c) => after.lineOf(moved[c] ?? -1) !== j)) return false;
    }
    return true;
  }

  /**
   * 書き戻した後のページ after で、覚えた流れを読み直すと、この編集で読んだとおり（同じ層に、同じ行・図形・画像・
   * 注釈。同じ長さだけ送ってある）になるか。rows は、組んだ行ごとの字（書き戻した後の番号）
   */
  private flowsBack(after: PageEditor, plan: ParagraphPlan, rows: readonly (readonly number[])[]): boolean {
    // すべて元の位置に戻った：覚えるものはない（次は、今の配置から読む）
    if (!plan.flow?.memory) return true;
    // 覚えは、組んだ最後の段落にある
    const lastRow = [...rows].reverse().find((row) => row.length > 0);
    const paragraph = lastRow ? after.paragraphOf(after.lineOf(lastRow[0]!)) : -1;
    const entries = after.flows();
    const mine = paragraph >= 0 ? entries.find((e) => e.paragraph === paragraph) : undefined;
    if (!mine) return false;
    const memory = mine.memory;
    // ページの帳簿：ほかの段落の流れを先に、この段落の流れを最後に
    const memories = [...entries.filter((e) => e !== mine).map((e) => e.memory), memory];
    const own = new Set([...after.paragraphs[paragraph]!, ...memory.origin.own]);
    const settled = jointHome(after.lines, memories, memory, after.waiting(), own);
    const shifts = jointShifts(memories.map((m) => jointOf(m, after.lines)));
    if (!settled || !shifts) return false;
    // 続きのページにあるものは、切り抜きの窓の中で動かせる長さを、ページでの位置から読む（計画と同じ）
    const lifted = sheetHomes(after);
    const home = lifted ? { ...settled, sheets: lifted } : settled;
    const size = memory.origin.size;
    const flow = flowBelow(after, { ...memory.origin, own }, after.pinned(), after.pinnedGraphics(memory.origin.execution), home, attachedDecor(after, [...own], memory.origin.execution, memory.origin.direction, memory.origin.normal));
    if (!flowMatches(after, flow, memory)) return false;
    return memory.tiers.every((m, k) => Math.abs(shifts.by[memories.length - 1]![k]! - m.by) <= 1e-4 * size);
  }

  /**
   * 位置 from 〜 to（行をまたいでよい）の文。行の切れ目は、文の中での意味のとおり（語の間の空白の代わりなら空白1つ、
   * 空白のすぐ後ろで折り返しただけ・和文の字の間なら何もなし）、段落の切れ目は "\n"、隙間は空白1つ
   */
  textBetween(from: Position, to: Position): string {
    return textBetween(this, from, to);
  }

  /** ページの文（pageText）と、行ごとの始まりの字の数。この編集器のページで一度だけ読む */
  fullText(): { readonly text: string; readonly starts: readonly number[] } {
    if (!this.wholeText) {
      const starts: number[] = [];
      this.wholeText = { text: pageText(this, starts), starts };
    }
    return this.wholeText;
  }

  /**
   * 編集（from 〜 to を text で置き換え。erase は1つ分を消す）を、ページの文（pageText）の直しとして。open は、終わりに続く空の
   * 段落の数（ParagraphPlan.open）：その改行は文書に書かず、次に打つ字と一緒に入れ直すので、文に数えない（数えると、改行を
   * やめて前の段落とつないだとき、文が元と同じになったと読んで、つないだ編集を戻してしまう）
   */
  private textEdit(from: Position, to: Position, text: string, erase: -1 | 0 | 1, open = 0): TextEdit {
    if (from.line > to.line || (from.line === to.line && from.index > to.index)) [from, to] = [to, from];
    const { text: real, starts } = this.fullText();
    let at = offsetOf(this, starts, from);
    let removed = real.slice(at, Math.max(at, offsetOf(this, starts, to)));
    if (erase !== 0 && removed === "" && text === "") {
      const els = this.lines[from.line]?.elements ?? [];
      const one = erase < 0 ? (from.index > 0 ? elementText(els[from.index - 1]!) : real.slice(Math.max(0, at - 1), at)) : from.index < els.length ? elementText(els[from.index]!) : real.slice(at, at + 1);
      if (erase < 0) at -= one.length;
      removed = one;
    }
    const inserted = text.normalize("NFC").replace(/\r\n?/g, "\n");
    const tail = /\n*$/.exec(inserted)![0].length;
    return { at, removed, inserted: inserted.slice(0, inserted.length - Math.min(open, tail)) };
  }

  /** 字（chars の番号）のある行（lines の番号）。どの行にもなければ -1 */
  lineOf(char: number): number {
    if (!this.charLine) {
      const indices = new Int32Array(this.text.chars.length); // 0 はどの行にもない。字の番号はすべてページの chars の添字
      this.lines.forEach((l, i) => {
        for (const e of l.elements) if (e.kind === "cell") for (const c of e.chars) indices[c] = i + 1;
      });
      this.charLine = indices;
    }
    return (this.charLine[char] ?? 0) - 1;
  }

  /** 組み直した結果の段落（行の並び）が、今の読み方の段落と同じか。rows は、組んだ行ごとの字（今のページの番号） */
  /**
   * 組んだ段落の覚えに持つ、行の終わりの隙間（Composed.trails）が、今の覚えと同じか（first 〜 last の行の段落）。
   * 違えば、文書が変わらなくても、覚えを替える（消した隙間が、行の要素に残らないように）
   */
  private sameTrails(trails: readonly { readonly char: number; readonly widths: readonly number[] }[], first: number, last: number): boolean {
    const [pa, pb] = [this.paragraphOf(first), this.paragraphOf(last)];
    const key = (t: { readonly char: number; readonly widths: readonly number[] }) => `${t.char}:${t.widths.join(",")}`;
    const now: string[] = [];
    for (let p = Math.min(pa, pb); p <= Math.max(pa, pb); p++) for (const t of this.trailsOf.get(p) ?? []) now.push(key(t));
    const wanted = trails.map(key);
    now.sort();
    return wanted.length === now.length && wanted.sort().every((k, i) => k === now[i]);
  }

  private sameParagraphs(plan: ParagraphPlan, rows: readonly (readonly number[])[], first: number, last: number): boolean {
    const wanted: number[][] = [];
    plan.lines.forEach((l, i) => {
      if (l.empty) return;
      (wanted[l.paragraph] ??= []).push(this.lineOf(rows[i]![0] ?? -1));
    });
    const [pa, pb] = [this.paragraphOf(first), this.paragraphOf(last)];
    const now = this.paragraphs.slice(Math.min(pa, pb), Math.max(pa, pb) + 1);
    const compact = wanted.filter((p) => p !== undefined);
    return compact.length === now.length && compact.every((p, i) => p.length === now[i]!.length && p.every((l, k) => l === now[i]![k]));
  }

  /**
   * 組み直した結果のキャレットの、このページ（書き戻した後に読み直したもの）での位置。rows は、組んだ行ごとの字
   * （このページの番号）。キャレットのある行の、キャレットの点に最も近い境目。同じ所に境目が重なっていれば、
   * 組んだ行の中の番号に近いもの。キャレットが字のない行にあれば null
   */
  caretOf(plan: ParagraphPlan, rows: readonly (readonly number[])[]): Position | null {
    const row = plan.lines[plan.caretAt.line];
    // キャレットのある行：組んだ行の字のある行
    const char = rows[plan.caretAt.line]?.[0];
    // 字のない行（何も残らなかった段落）にあるキャレットは、ページのどの行にもない
    if (!row || row.empty) return null;
    const found = char !== undefined ? this.lineOf(char) : -1;
    const position = found >= 0 ? { line: found, index: this.nearestStop(found, plan.caret) } : this.locate(plan.caret, Infinity);
    if (!position) return null;
    const line = this.lines[position.line]!;
    const at = line.stops[position.index]!;
    const tolerance = 1e-6 * Math.max(1, line.line.size);
    let best = position.index;
    line.stops.forEach((s, i) => {
      if (Math.abs(s - at) <= tolerance && Math.abs(i - plan.caretAt.index) < Math.abs(best - plan.caretAt.index)) best = i;
    });
    return { line: position.line, index: best };
  }

  /**
   * 位置 at から、文の1つ分を消す：前（direction が -1。後退）か、後ろ（+1。削除）。行の中では隣の字・隙間。行の端
   * では、行の切れ目（空白の代わりなら、それを消して語をつなぐ。空白のすぐ後ろで折り返しただけなら、その先の字。
   * 選んだ切れ目なら、ふつうの切れ目に替える）。段落の端では、隣の段落（読む順）とつなぐ。ページの端では何もしない
   */
  erase(at: Position, direction: -1 | 1, options: { supplement?: boolean } = {}): EditResult {
    const line = this.lines[at.line];
    if (!line) throw new EditError("no such line");
    const p = this.paragraphs[this.paragraphOf(at.line)]!;
    const other = direction < 0 ? (at.index === 0 && at.line === p[0] ? at.line - 1 : null) : at.index === line.elements.length && at.line === p[p.length - 1] ? at.line + 1 : null;
    if (other === null) return this.edit(at, at, "", { ...options, erase: direction });
    const neighbour = this.lines[other];
    if (!neighbour) return { changed: false, rejected: [], caret: PageEditor.point(line, line.stops[at.index] ?? 0, line.baseline), index: at.index, position: at };
    return direction < 0 ? this.edit({ line: other, index: neighbour.elements.length }, at, "", options) : this.edit(at, { line: other, index: 0 }, "", options);
  }

  /**
   * 行 after の次の行 before を、同じ段落の続き（split が false）か、別の段落の始まりかに読み替える（推定の
   * 「どちらとも言える切れ目」を、ユーザーが切り替える）。文書は変わらない。取り消せる。読み方が変われば true
   */
  setBreak(after: number, before: number, split: boolean): boolean {
    const [a, b] = [this.lines[after], this.lines[before]];
    if (!a || !b || a === b) throw new EditError("no such line");
    const current = this.editor.reading(this.index);
    const pins = [...current.pins.filter((p) => !(matches(a, p.a) && matches(b, p.b))), { a: keyOf(a), b: keyOf(b), split }];
    const next = regroup(this.layout, [...this.lines], [pins[pins.length - 1]!]);
    if (next.layout === this.layout) return false;
    // 読み替えた2行の段落の形は、行の組が変わるので、忘れる（次の編集で、行から読む）
    const chars = new Set([a, b].flatMap((l) => l.elements.flatMap((e) => (e.kind === "cell" ? e.chars : []))));
    this.editor.commit([], { page: this.index, pins, composed: carried(current.composed, chars, null, false, false) });
    return true;
  }

  /**
   * 組み直した結果（編集した範囲の段落）から、覚える読み方を作る。rows は、組んだ行ごとの字（書き戻した後の番号）、
   * moved は、今のページの字の、書き戻した後の番号（文書を変えないなら null）。今までに覚えた組みは、編集した段落の
   * ものを替え、ほかは字の番号を付け直す。組んだ段落は、その順に続く並びとして覚え、編集した範囲の前後に続いて
   * いた段落（前に分けた段落の残り）とも続ける。ユーザーの読み替え（pins）は、両側とも編集した段落の行のものを除く
   * （行の場所が変わるので、もう当たらない。段落の分かれ方は、覚えた組みが決める）
   */
  private readingFor(plan: ParagraphPlan, rows: readonly (readonly number[])[], prefer: readonly (readonly number[])[], origins: readonly (readonly (readonly [number, number])[])[], anchors: readonly (readonly (readonly [number, number, number, number, number])[])[], moved: Int32Array | null, first: number, last: number, held: readonly HeldGap[], trails: readonly { readonly char: number; readonly widths: readonly number[] }[], decor: DecorMemory, unsent = false): Reading {
    const current = this.editor.reading(this.index);
    const [pa, pb] = [this.paragraphOf(first), this.paragraphOf(last)];
    const touched: EditableLine[] = [];
    for (let p = Math.min(pa, pb); p <= Math.max(pa, pb); p++) for (const i of this.paragraphs[p]!) touched.push(this.lines[i]!);
    const stale = (k: LineKey) => touched.some((l) => matches(l, k));
    // 後ろへ送った行：覚えた組みの行の高さと、覚えた読み替えの行の場所を、送った分だけ動かす
    const normal = this.lines[first]!.normal;
    const sent = [...plan.carried.keys(), ...plan.borne.keys()];
    /** 送った行 i の、その行の行送りの向きでの動き */
    const shiftOf = (i: number) => {
      const l = this.lines[i]!;
      return (plan.carried.get(i) ?? plan.borne.get(i) ?? 0) * (l.normal[0] * normal[0] + l.normal[1] * normal[1]);
    };
    // ほかの段落が覚えた流れ（ページの流れの帳簿）：この編集が流れを読んだなら、まとめて決め直した長さに替える。
    // まとめて決められなかった流れ（plan.flow.others にない）は、捨てる：その流れの「元の配置」は、もう成り立た
    // ない（次は、今の配置から読む）。流れを読まなかった編集（段落の下の端が動かない）では、そのまま残す
    const sentLines = new Set(sent);
    const kept = plan.flow ? plan.flow.others : null;
    const remembered = current.composed.map((c, g): Composed => {
      if (!sent.length && !kept) return c;
      const offs = c.rows.map((row) => {
        const l = row.length > 0 ? this.lineOf(row[0]!) : -1;
        return sentLines.has(l) ? shiftOf(l) : 0;
      });
      const shifted = offs.some((v) => v !== 0);
      const { flow, ...rest } = c;
      const by = flow && kept ? kept.get(g) : undefined;
      const next = !flow || !kept ? flow : by ? (by.every((v, k) => v === flow.tiers[k]?.by) ? flow : { ...flow, tiers: flow.tiers.map((t, k) => ({ ...t, by: by[k] ?? t.by })) }) : undefined;
      if (!shifted && next === flow) return c;
      // 覚えた元の行も、その行（いちばん近い行）と一緒に動かす
      const near = (b: number) => c.baselines.reduce((best, v, k) => (Math.abs(v - b) < Math.abs(c.baselines[best]! - b) ? k : best), 0);
      const origins = shifted && c.origins ? c.origins.map(([i, b]) => [i, b + (offs[near(b)] ?? 0)] as const) : c.origins;
      const homes = shifted && c.homes ? c.homes.map(([b, ...others]) => [b + (offs[near(b)] ?? 0), ...others] as const) : c.homes;
      const neighbors = shifted && c.neighbors ? c.neighbors.map(([b, ...others]) => [b + (offs[near(b)] ?? 0), ...others] as const) : c.neighbors;
      return { ...rest, baselines: shifted ? c.baselines.map((b, k) => b + (offs[k] ?? 0)) : c.baselines, ...(origins ? { origins } : {}), ...(homes ? { homes } : {}), ...(neighbors ? { neighbors } : {}), ...(next ? { flow: next } : {}) };
    });
    const rekey = (k: LineKey): LineKey => {
      const i = sent.find((x) => matches(this.lines[x]!, k));
      return i !== undefined ? { ...k, baseline: k.baseline + shiftOf(i) } : k;
    };
    const fresh: Composed[] = [];
    plan.shapes.forEach((shape, q) => {
      const own = plan.lines.map((l, i) => ({ l, chars: rows[i]! })).filter((x) => x.l.paragraph === q && !x.l.empty && x.chars.length > 0);
      if (own.length === 0) return;
      // 隙間を覚えるときだけ、その字がこの段落にあるかを調べる。
      const chars = held.length || trails.length ? new Set(own.flatMap((x) => x.chars)) : null;
      const gaps = held.filter((g) => g.side === "before" && chars?.has(g.char)).map((g) => ({ char: g.char, widths: g.widths }));
      const ends = trails.filter((t) => chars?.has(t.char));
      fresh.push({ rows: own.map((x) => x.chars), shape, chosen: own.map((x) => x.l.chosen), stretch: own.map((x) => x.l.stretch), added: own.map((x) => x.l.added), prefer: prefer[q] ?? [], origins: origins[q] ?? [], anchors: anchors[q] ?? [], ...(plan.homes.length > 0 ? { homes: plan.homes } : {}), ...(plan.neighbors.length > 0 ? { neighbors: plan.neighbors } : {}), baselines: own.map((x) => x.l.baseline), gaps, ...(ends.length > 0 ? { trails: ends } : {}), follows: fresh.length > 0, decor });
    });
    // 覚えた流れ：この編集で読んだもの。読まなかった編集では、編集した範囲の最後の段落の、前の覚えを持ち越す。
    // 組んだ最後の段落に付ける
    const flow = this.flowAfter(plan, rows, moved, Math.max(pa, pb));
    if (flow && fresh.length > 0) fresh[fresh.length - 1] = { ...fresh[fresh.length - 1]!, flow };
    // 足したままの行が、場所を待っているか：流れを読んだ編集では、場所がなくて残した（数の限りで止めたのではない）とき。
    // 読まなかった編集（下の端が動かない）では、前のまま。送らずに組み直したら、待たない
    if (fresh.length > 0 && !unsent && fresh[fresh.length - 1]!.added.some((a) => a)) {
      const before = this.entries.get(Math.max(pa, pb));
      const waits = plan.flow ? plan.stop !== null && !plan.flow.capped : before !== undefined && current.composed[before]?.waits === true;
      // 覚えた流れがなければ、行を残したときに読んだ流れを持つ（場所が空いたとき、同じ流れが読めるかを確かめる）
      const stalled = waits && !flow ? this.stalledAfter(plan, rows, moved, Math.max(pa, pb)) : undefined;
      if (waits) fresh[fresh.length - 1] = { ...fresh[fresh.length - 1]!, waits: true, ...(stalled ? { stalled } : {}) };
    }
    const pins = current.pins.filter((p) => !(stale(p.a) && stale(p.b))).map((p) => (sent.length > 0 ? { ...p, a: rekey(p.a), b: rekey(p.b) } : p));
    // 前の組みがなく、または唯一の組みを今回の行で置き換えると分かれば、引き継ぐ字はない。
    // 最初の字だけで証明できないときは、従来どおり重ね書きも含めて照らす。
    const key = remembered[0]?.rows[0]?.[0];
    if (remembered.length === 0 || (remembered.length === 1 && key !== undefined &&
        touched.some((l) => l.elements.some((e) => e.kind === "cell" && e.chars.includes(key))))) return { pins, composed: fresh };
    const edited = new Set<number>();
    for (const l of touched) for (const e of l.elements) if (e.kind === "cell") for (const i of e.chars) edited.add(i);
    // 編集した範囲の最初の段落の前・最後の段落の後ろに続いていた、覚えた段落（編集していないもの）
    const gone = (c: Composed) => c.rows.some((row) => row.some((i) => edited.has(i)));
    const taken = new Set<number>();
    const head: number[] = [];
    const a = this.entries.get(Math.min(pa, pb));
    for (let g = a; g !== undefined && g > 0 && remembered[g]!.follows && !gone(remembered[g - 1]!); g--) head.unshift(g - 1);
    const tail: number[] = [];
    const b = this.entries.get(Math.max(pa, pb));
    for (let g = b; g !== undefined && g + 1 < remembered.length && remembered[g + 1]!.follows && !gone(remembered[g + 1]!); g++) tail.push(g + 1);
    for (const g of [...head, ...tail]) taken.add(g);
    const grown = rows.flat();
    const rest = carried(remembered.map((c, g) => (taken.has(g) ? null : c)), edited, moved, false, true, grown);
    const joined = [...carried(head.map((g) => remembered[g]!), edited, moved, true, true, grown), ...fresh, ...carried(tail.map((g) => remembered[g]!), edited, moved, true, true, grown)];
    return {
      pins,
      composed: [...rest, ...joined.map((c, i) => (i === 0 ? { ...c, follows: false } : { ...c, follows: true }))],
    };
  }

  /** 編集の後へ覚える流れ（行は、書き戻した後の字の番号で）。paragraph は、編集した範囲の最後の段落 */
  private flowAfter(plan: ParagraphPlan, rows: readonly (readonly number[])[], moved: Int32Array | null, paragraph: number): StoredFlow | undefined {
    if (!plan.flow) return this.flowKept("flow", rows, moved, paragraph);
    return plan.flow.memory ? this.storedFlow(plan.flow.memory, rows, moved) : undefined;
  }

  /** 編集の後へ覚える、行を残したときに読んだ流れ（Composed.stalled）。flowAfter と同じ */
  private stalledAfter(plan: ParagraphPlan, rows: readonly (readonly number[])[], moved: Int32Array | null, paragraph: number): StoredFlow | undefined {
    if (!plan.flow) return this.flowKept("stalled", rows, moved, paragraph);
    return plan.flow.left ? this.storedFlow(plan.flow.left, rows, moved) : undefined;
  }

  /** 流れを読まなかった編集：編集した範囲の最後の段落 paragraph の、前の覚えを持ち越す（字の番号を付け直す） */
  private flowKept(which: "flow" | "stalled", rows: readonly (readonly number[])[], moved: Int32Array | null, paragraph: number): StoredFlow | undefined {
    const g = this.entries.get(paragraph);
    const stored = g === undefined ? undefined : this.editor.reading(this.index).composed[g]?.[which];
    if (!stored) return undefined;
    const next = renumberFlow(stored, (c) => (moved ? (moved[c] ?? -1) : c));
    const own = new Set(next.own);
    for (const row of rows) for (const c of row) own.add(c);
    return { ...next, own: [...own] };
  }

  /** この編集で読んだ流れ m を、覚える形にする：行は、その行の字（書き戻した後の番号）で持つ。rows は、組んだ行の字 */
  private storedFlow(m: FlowMemory, rows: readonly (readonly number[])[], moved: Int32Array | null): StoredFlow {
    const renumber = (chars: readonly number[]) => chars.map((c) => (moved ? (moved[c] ?? -1) : c)).filter((c) => c >= 0);
    const cells = (i: number) => this.lines[i]!.elements.flatMap((e) => (e.kind === "cell" ? e.chars : []));
    const ref = <T extends FlowRef | "origin" | null>(r: T): T | null => {
      if (r === null || r === "origin" || r.kind !== "line") return r;
      const c = renumber(cells(r.index))[0];
      return c !== undefined ? ({ kind: "line", index: c } as T) : null;
    };
    // 段落の行：流れを読んだときの行（残った字）と、組んだ行
    const own = [...new Set([...renumber([...m.origin.own].flatMap(cells)), ...rows.flat()])];
    return {
      origin: { ...m.origin, own: new Set() },
      own,
      rest: m.rest,
      descent: m.descent,
      settled: m.settled,
      limit: m.limit,
      stop: m.stop,
      limitOf: ref(m.limitOf),
      tiers: m.tiers.map((t) => ({ by: t.by, floor: t.floor, props: t.props.map((p) => ({ bottom: p.bottom, ref: ref(p.ref) })), slack: t.slack, bottom: t.bottom, up: t.up, down: t.down, chars: renumber(t.lines.flatMap(cells)), borne: renumber(t.borne.flatMap(cells)), shapes: t.shapes, images: t.images, annotations: t.annotations, stretched: t.stretched })),
    };
  }

  /**
   * ページを分けてあるページで、行 line と同じページに載るものか（行・図形・画像の番号）。分けていなければ undefined
   * （どれも同じページ）。行の書き換えの重なりの確かめ（grownRoom）は、ほかのページのものを見ない
   */
  private sheetBeside(line: number): { line: (i: number) => boolean; shape: (i: number) => boolean; image: (i: number) => boolean } | undefined {
    const paging = this.paging();
    if (!paging || paging.offsets.length < 2) return undefined;
    const k = paging.line(line);
    return { line: (i) => paging.line(i) === k, shape: (i) => paging.shape(i) === k, image: (i) => paging.image(i) === k };
  }

  /**
   * 命令ごとの新しい字の並びを、文書に書き戻す（まだ履歴には入れない）。触ったページの道筋だけを複製し、読み直して
   * 確かめ、合わなければ元に戻して EditError。書いても同じバイト列になるなら null（文書は変わらない）。
   * annotations は、一緒に送る注釈（annotations() の番号 → 送る向きと長さ）：辞書の、場所を表す項目をずらす。
   * graphics は、一緒に送る図形・画像（graphics(実行) の運び手の番号 → 送る向きと長さ）：描く命令の前で、座標系を移す。
   * stretched は、伸ばす図形（shapes の番号 → 境目と、動かす長さ。normal は行送りの向き）：経路の、境目より下の
   * 頂点を動かす。
   * ページを分けてあるページ・この編集で分けるページ（sheets：書き戻した後の、ものの載るページ）では、書き戻すのは
   * 原本。動かす長さ（字の位置・annotations・graphics）は、どれも、ページでのもの（縦に続く1枚の上の動きから、
   * ページのずれの変わった分を引いたもの：paragraph.ts の PlannedSheets.moves）。確かめた後、ページごとの写しを
   * 作り直す（resheet）。写しを文書に映せなければ、元に戻して SheetError。spread は、書いた後の分け方（分けるのを
   * やめたら null。分けていない・分けないページでは、ない）
   */
  private write(
    planned: Map<TextRun, PlacedGlyph[]>,
    annotations: ReadonlyMap<number, readonly [number, number]> = new Map(),
    graphics: ReadonlyMap<number, readonly [number, number]> = new Map(),
    stretched: { readonly shapes: ReadonlyMap<number, { readonly level: number; readonly by: number }>; readonly normal: Vector } = { shapes: new Map(), normal: [0, -1] },
    decor: Pick<PlannedDecor, "shapes" | "annotations" | "redrawn"> = { shapes: new Map(), annotations: new Map(), redrawn: new Set() },
    sheets?: SheetPlan,
  ): { changes: Change[]; placedAt: Map<PlacedGlyph, number>; gone: ReadonlySet<string>; spread?: Spread | null } | null {
    const { editor } = this;
    // 書き戻すのは原本（ページを分けてあるページでは、縦に続く1枚の読み取りではなく、原本の読み取り）
    const text = this.real;
    const doc = editor.doc;
    // 計画の命令・字の状態（PlacedGlyph.style）は、縦に続く1枚の読み取りのもの：原本の読み取りのものに替える
    const { patches, copies } = this.realPatches(planned);
    // 書き換える命令のあるコンテンツ：ページの内容（最初の実行）か、フォームの1回の描画
    const first = patches.keys().next().value as TextRun | undefined;
    if (!first) return null;
    if (this.spread && !sheets) throw new EditError("the sheets of the page are not planned");
    const pageRef = this.entry.ref;
    if (!pageRef) throw new EditError("the page is not an indirect object");
    const execution = first.execution;
    const runs = text.runs.filter((r) => r.execution === execution);
    const page = new PdfDict(new Map(this.entry.dict.map));
    // 図形・画像を動かす書き換えと、動いた先（書いた値は丸めてある：確かめは、書いた値から）
    const drawing = graphics.size > 0 || stretched.shapes.size > 0 || decor.shapes.size > 0;
    const drawn = drawing ? this.realGraphics(execution) : null;
    if (drawing && !drawn) throw new EditError("the shapes to send on cannot be read");
    const edits = drawn ? moveGraphics(drawn, graphics) : [];
    const borne: SentGraphics = { shapes: new Map(), images: new Map(), executions: new Map(), stretched: new Map(), redrawn: new Map() };
    if (drawn) {
      // 字に付いた飾り：経路を、字の所へ作り直す（字が残らなければ、経路ごと外す）
      for (const [i, parts] of decor.shapes) {
        const plan = redrawPath(drawn, i, parts);
        if (!plan) throw new EditError("a decoration cannot be redrawn");
        edits.push(...plan.edits);
        borne.redrawn!.set(i, plan.points);
      }
    }
    if (drawn) {
      for (const [i, { level, by }] of stretched.shapes) {
        const plan = stretchPath(drawn, i, { normal: stretched.normal, level, by });
        if (!plan) throw new EditError("a shape cannot be stretched");
        edits.push(...plan.edits);
        borne.stretched!.set(i, { normal: stretched.normal, level, by: plan.actual });
      }
    }
    if (drawn) {
      for (const [k, by] of graphics) {
        const carrier = drawn.carriers[k]!;
        const t = carrierShift(carrier, by);
        const m = carrier.matrix;
        const actual = [t[0] * m[0] + t[1] * m[2], t[0] * m[1] + t[1] * m[3]] as const;
        for (const i of carrier.shapes) borne.shapes.set(i, actual);
        for (const i of carrier.images) borne.images.set(i, actual);
        for (const e of carrier.executions) borne.executions.set(e, actual);
      }
    }
    if (execution === 0) {
      const content = this.content();
      const patched = patchContent(content, pageProgram(editor.extractor, content), runs, text.chars, patches, { edits });
      if (patched === content) return null;
      page.map.set("Contents", doc.createObject(contentStream(doc, new PdfDict(), patched)));
    } else {
      // 字のあるフォームの複製
      let at = text.executions[execution];
      if (!at?.stream || !at.caller || at.fromAnnotation) throw new EditError("the text is not in a form XObject drawn by the page");
      const data = this.decode(at.stream);
      const patched = patchContent(data, parseContent(data), runs, text.chars, patches, { edits });
      if (patched === data) return null;
      let copy = doc.createObject(contentStream(doc, at.stream.dict, patched));
      // 呼んだ側を、ページまで辿る
      for (let depth = 0; ; depth++) {
        const caller: NonNullable<TextExecution["caller"]> | null = at.caller;
        const outer: TextExecution | undefined = caller ? text.executions[caller.execution] : undefined;
        if (!caller || !outer || depth > 64) throw new EditError("the form XObject is not drawn by the page");
        const content = outer.stream ? this.decode(outer.stream) : this.content();
        const linked = relink(doc, content, outer.resources, caller, copy);
        if (!outer.stream) {
          page.map.set("Resources", linked.resources);
          if (linked.content) page.map.set("Contents", doc.createObject(contentStream(doc, new PdfDict(), linked.content)));
          break;
        }
        const dict = new PdfDict(new Map(outer.stream.dict.map));
        dict.map.set("Resources", linked.resources);
        copy = doc.createObject(contentStream(doc, dict, linked.content ?? content));
        at = outer;
      }
    }
    // 字に付いた注釈：範囲を、字の所へ。字が残らなければ、ページの注釈の並び（/Annots）から外す
    const reshaped = [...decor.annotations].map(([index, quads]) => ({ annotation: this.placedReal[index]!, quads, redraw: decor.redrawn.has(index) }));
    /** 外観を作り直した注釈（参照の「番号 世代」） */
    const redrawn = new Set(reshaped.filter((x) => x.redraw && x.quads.length > 0).map((x) => `${x.annotation.ref?.num} ${x.annotation.ref?.gen}`));
    /** 作り直した外観の、描く単位と範囲（/Rect） */
    const painted = new Map<string, { readonly blocks: readonly RedrawnBlock[]; readonly rect: Box }>();
    const gone = new Set(reshaped.filter((x) => x.quads.length === 0).map((x) => `${x.annotation.ref?.num} ${x.annotation.ref?.gen}`));
    const extra: Change[] = [];
    if (gone.size > 0) {
      const listed = page.get("Annots");
      const list = doc.resolve(listed);
      if (!Array.isArray(list)) throw new EditError("the annotations of the page cannot be read");
      const rest = list.filter((item) => !(item instanceof PdfRef && gone.has(`${item.num} ${item.gen}`)));
      if (listed instanceof PdfRef) extra.push({ ref: listed, before: doc.getObject(listed.num, listed.gen), after: rest });
      else page.map.set("Annots", rest);
    }
    const changes: Change[] = [{ ref: pageRef, before: doc.getObject(pageRef.num, pageRef.gen), after: page }, ...extra];
    for (const { annotation, quads, redraw } of reshaped) {
      const ref = annotation.ref;
      const before = ref ? doc.getObject(ref.num, ref.gen) : null;
      if (!ref || !(before instanceof PdfDict)) throw new EditError("an annotation cannot follow its text");
      if (quads.length === 0) continue;
      if (!redraw) {
        changes.push({ ref, before, after: reshapedAnnotation(doc, before, quads) });
        continue;
      }
      // 元の描き方のまま作り直せない外観：断る（元の所に残して通さない）
      const made = redrawnAnnotation(doc, before, quads);
      if (!made) throw new DecorRefused();
      painted.set(`${ref.num} ${ref.gen}`, { blocks: made.blocks, rect: made.rect });
      changes.push({ ref, before, after: made.dict });
    }
    const sent = [...annotations].map(([index, by]) => ({ annotation: this.placedReal[index]!, by }));
    for (const { annotation, by } of sent) {
      const ref = annotation.ref;
      const before = ref ? doc.getObject(ref.num, ref.gen) : null;
      if (!ref || !(before instanceof PdfDict)) throw new EditError("an annotation cannot be sent on");
      changes.push({ ref, before, after: shiftedAnnotation(doc, before, by[0], by[1]) });
    }

    editor.apply(changes);
    const placedAt = new Map<PlacedGlyph, number>();
    let spread: Spread | null | undefined;
    try {
      const after = editor.written(this.index);
      const shifts = new Map(sent.map(({ annotation, by }) => [`${annotation.ref!.num} ${annotation.ref!.gen}`, by]));
      const moved = new Map(sent.map(({ annotation, by }) => [annotation, by]));
      const placed = new Map(reshaped.map(({ annotation, quads }) => [annotation, quads]));
      const now = after.annotations;
      const was = this.placedReal.filter((a) => placed.get(a)?.length !== 0);
      // 字に付いた注釈の外観は、範囲（/Rect）に合わせて描かれる：元の範囲を、新しい範囲へ移す伸び縮みと平行移動
      const fitted = new Map<string, readonly [number, number, number, number]>();
      if (now.length === was.length) {
        was.forEach((a, i) => {
          const to = now[i]!.box;
          if (!a.drawn || !a.ref || !placed.has(a) || redrawn.has(`${a.ref.num} ${a.ref.gen}`) || !(a.box[2] > a.box[0]) || !(a.box[3] > a.box[1])) return;
          const [sx, sy] = [(to[2] - to[0]) / (a.box[2] - a.box[0]), (to[3] - to[1]) / (a.box[3] - a.box[1])];
          fitted.set(`${a.ref.num} ${a.ref.gen}`, [sx, sy, to[0] - sx * a.box[0], to[1] - sy * a.box[1]]);
        });
      }
      let problem = verifyWritten(text, after.text, patches, placedAt, shifts, borne, { fitted, gone, redrawn: painted });
      // 注釈：送ったものは、送った先に。字に付いたものは、決めた範囲に（字が残らなければ、ない）。ほかは、元のまま
      if (!problem && now.length !== was.length) problem = "the annotations of the page changed";
      for (let i = 0; i < was.length && !problem; i++) {
        const quads = placed.get(was[i]!);
        if (quads) {
          // 範囲（/Rect）は、四角のすべてを囲む矩形に、元の余白（/Rect − 元の四角を囲む矩形。辺ごとに、外でも内でも）
          // を足したもの（外観を持つ注釈の余白は、四角と同じ割合で伸び縮みする）
          const bounds = (list: readonly (readonly number[])[]) => {
            const [xs, ys] = [list.flatMap((q) => q.filter((_, k) => k % 2 === 0)), list.flatMap((q) => q.filter((_, k) => k % 2 === 1))];
            return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
          };
          const box = bounds(quads);
          const got = now[i]!.box;
          const eps = 1e-6 * Math.max(1, ...box.map(Math.abs));
          const inner = was[i]!.quads ? bounds(was[i]!.quads!) : null;
          const ratio = [0, 1].map((axis) => (was[i]!.drawn && inner && inner[axis + 2]! > inner[axis]! ? (box[axis + 2]! - box[axis]!) / (inner[axis + 2]! - inner[axis]!) : 1));
          const margin = (k: number) => (inner ? (was[i]!.box[k]! - inner[k]!) * ratio[k % 2]! : 0);
          const same = was[i]!.ref?.num === now[i]!.ref?.num && was[i]!.ref?.gen === now[i]!.ref?.gen;
          // 外観を作り直した注釈の範囲は、描いたものを囲む矩形（作り直しが決めたもの）
          const redrawnRect = was[i]!.ref ? painted.get(`${was[i]!.ref!.num} ${was[i]!.ref!.gen}`)?.rect : undefined;
          const ok = same && (redrawnRect ? redrawnRect.every((v, k) => Math.abs(v - got[k]!) <= eps) : box.every((v, k) => Math.abs(v + margin(k) - got[k]!) <= eps));
          if (!ok) problem = "an annotation is not on its text";
          continue;
        }
        const by = moved.get(was[i]!) ?? [0, 0];
        if (!was[i]!.box.every((v, k) => Math.abs(v + by[k % 2]! - now[i]!.box[k]!) <= 1e-6 * Math.max(1, Math.abs(v)))) problem = "an annotation is not where it was sent";
      }
      if (problem) throw new EditError(`the edit was not written back as planned: ${problem}`);
      // 状態を付け替えた字の番号は、計画の字に付ける
      for (const [copy, original] of copies) {
        const at = placedAt.get(copy);
        if (at === undefined) continue;
        placedAt.delete(copy);
        placedAt.set(original, at);
      }
      if (sheets) {
        // ページごとの写しを、書いた後の原本から作り直す
        const removed = (plan: ReadonlyMap<number, readonly unknown[]>) => [...plan].filter(([, parts]) => parts.length === 0).map(([i]) => i);
        const made = this.resheet(after, charsAfter(this.text, planned, placedAt, gone), placedAt, sheets, removed(decor.shapes), removed(decor.annotations));
        if (made) {
          editor.extend(made.changes);
          changes.push(...made.changes);
          spread = made.spread;
        }
      }
    } catch (e) {
      editor.revert(changes);
      if (e instanceof PdfError) throw e instanceof EditError ? e : new EditError(e.message);
      throw e;
    }
    return { changes, placedAt, gone, ...(spread !== undefined ? { spread } : {}) };
  }

  /**
   * 計画の書き換え（命令 → 字の並び。縦に続く1枚の読み取りの命令で引く）を、原本の読み取りの命令で引くものにする。
   * 字の状態（PlacedGlyph.style）も、原本の読み取りの命令に替える：替えた字の写し → 計画の字 を copies に返す
   */
  private realPatches(planned: Map<TextRun, PlacedGlyph[]>): { patches: Map<TextRun, PlacedGlyph[]>; copies: Map<PlacedGlyph, PlacedGlyph> } {
    const copies = new Map<PlacedGlyph, PlacedGlyph>();
    if (this.text === this.real) return { patches: planned, copies };
    const realOf = new Map<TextRun, TextRun>();
    this.text.runs.forEach((r, k) => realOf.set(r, this.real.runs[k]!));
    const patches = new Map<TextRun, PlacedGlyph[]>();
    for (const [run, glyphs] of planned) {
      patches.set(
        realOf.get(run) ?? run,
        glyphs.map((g) => {
          const style = g.style ? realOf.get(g.style) : undefined;
          if (!style || style === g.style) return g;
          const copy: PlacedGlyph = { ...g, style };
          copies.set(copy, g);
          return copy;
        }),
      );
    }
    return { patches, copies };
  }

  /**
   * 行の中の編集（replace）の、ページ分け：どのものも、今のページのまま。新しく置く字は、行 line のページ。
   * ページを分けていなければ、ない
   */
  private sheetsKept(line: number, patches: ReadonlyMap<TextRun, readonly PlacedGlyph[]>): SheetPlan | undefined {
    const { spread } = this;
    if (!spread) return undefined;
    const sheet = this.sheetOf(line);
    const placed = new Map<PlacedGlyph, number>();
    for (const glyphs of patches.values()) for (const g of glyphs) if (g.source === undefined) placed.set(g, sheet);
    return { normal: spread.normal, body: null, offsets: spread.offsets, chars: charSheets(spread, this.real.chars.length), placed, shapes: spread.shapes, images: spread.images, annotations: spread.annotations };
  }

  /**
   * ページごとの写しを、書き戻した後の原本（after：その読み取り。もう文書にある）から作り直し、ページ木に映す
   * （sheets.ts・pages.ts）。置き換えるオブジェクトと、書いた後の分け方を返す（まだ文書には当てない。作った
   * オブジェクト：原本・続きのページ・書き直したコンテンツは、もう文書にある）。分けていないページを、分けないなら null。
   * - sheets は、ものの載るページ（番号は、書き戻す前のもの）。to は、書き戻す前の字の、後の番号。placedAt は、
   *   新しく置いた字の番号。removedShapes・removedAnnotations は、この編集で外した飾り（前の番号）。
   * - どのページも、原本から、載らないものを消して作り（deriveSheet）、読み直して確かめる（verifySheet）。
   * - 元のページのオブジェクトは、前からのもの（しおり・リンクの行き先が指す）：中身を、元のページの写しに替える。
   *   続きのページは、すぐ後ろに足す。何も載らなくなった終わりのページは、ページ木から外す。すべてが元のページに
   *   収まったら、元のページを、内容のすべてを持つページに戻す（分けるのをやめる）。
   * 作れない・合わないときは SheetError
   */
  private resheet(
    after: { readonly text: PageText; readonly annotations: readonly PlacedAnnotation[] },
    to: Int32Array,
    placedAt: ReadonlyMap<PlacedGlyph, number>,
    sheets: SheetPlan,
    removedShapes: readonly number[],
    removedAnnotations: readonly number[],
  ): { changes: Change[]; spread: Spread | null } | null {
    const { editor, spread: was } = this;
    const doc = editor.doc;
    const fail = (why: string): never => {
      throw new SheetError(`the page cannot be continued on another page: ${why}`);
    };
    // 書いた後の番号での、ものの載るページ
    const count = after.text.chars.length;
    const of = new Int32Array(count).fill(-1);
    for (let i = 0; i < to.length; i++) if (to[i]! >= 0 && to[i]! < count) of[to[i]!] = sheets.chars[i] ?? 0;
    for (const [g, k] of sheets.placed) {
      const at = placedAt.get(g);
      if (at !== undefined && at < count) of[at] = k;
    }
    // どちらでもない字はないはず：あれば、前の字と同じページ
    for (let i = 0; i < count; i++) if (of[i]! < 0) of[i] = i > 0 ? of[i - 1]! : 0;
    const renumber = (map: ReadonlyMap<number, number>, gone: readonly number[]) => {
      const out = new Map<number, number>();
      for (const [i, k] of map) if (k > 0 && !gone.includes(i)) out.set(i - gone.filter((x) => x < i).length, k);
      return out;
    };
    const shapes = renumber(sheets.shapes, removedShapes);
    const images = renumber(sheets.images, []);
    const annotations = renumber(sheets.annotations, removedAnnotations);
    // 何も載らなくなった終わりのページは、なくす
    let last = 0;
    for (let i = 0; i < count; i++) if (of[i]! > last) last = of[i]!;
    for (const k of [...shapes.values(), ...images.values(), ...annotations.values()]) last = Math.max(last, k);
    if (last >= sheets.offsets.length) fail("something is on a page that is not planned");
    const offsets = sheets.offsets.slice(0, last + 1);
    const entry = editor.entryOf(this.index);
    if (!entry) return fail("the page is not found");
    const master = entry.dict;
    const value = (ref: PdfRef) => doc.getObject(ref.num, ref.gen);
    const changes: Change[] = [];
    const relist = (home: PdfRef, now: readonly PdfRef[]) => {
      const spot = pageSpot(doc, home);
      if (!spot) return fail("the page tree cannot take another page");
      for (const { ref, value: next } of relistPages(spot, was?.pages ?? [], now)) changes.push({ ref, before: value(ref), after: next });
    };
    if (offsets.length < 2) {
      if (!was) return null;
      // すべてが、元のページに収まった：元のページを、内容のすべてを持つページに戻す
      changes.push({ ref: was.home, before: value(was.home), after: master });
      relist(was.home, []);
      return { changes, spread: null };
    }
    const home = was?.home ?? entry.ref;
    const body = sheets.body ?? was?.body;
    if (!home || !body) return fail("the page is not an indirect object");
    // ページの地（本文の全体を覆う・囲むもの）は、どのページにも載せる
    const normal = sheets.body ? sheets.normal : (was?.normal ?? sheets.normal);
    const ground = pageGround(after.text, body, normal, editor.authoredBodyOf(this.index)?.lines ?? [], { shape: (i) => (shapes.get(i) ?? 0) > 0, image: (i) => (images.get(i) ?? 0) > 0 });
    const keep = (k: number): SheetKeep => ({ char: (i) => of[i] === k, shape: (i) => (shapes.get(i) ?? 0) === k || ground.shapes.has(i), image: (i) => (images.get(i) ?? 0) === k || ground.images.has(i), annotation: (i) => (annotations.get(i) ?? 0) === k, others: k === 0 });
    const dicts = offsets.map((_, k) => {
      let dict: PdfDict;
      try {
        dict = deriveSheet(doc, master, after.text, after.annotations, keep(k));
      } catch (e) {
        if (e instanceof EditError) return fail(e.message);
        throw e;
      }
      if (k > 0) {
        // 続きのページは、元のページの辞書を受け継ぐ（大きさ・資源・回転…）。元のページだけのものは除く
        dict = new PdfDict(new Map(dict.map));
        for (const name of HOME_ONLY) dict.map.delete(name);
      }
      const read = editor.extractor.page(dict);
      const problem = read.complete ? verifySheet(after.text, read, after.annotations, keep(k), 1e-9) : "the sheet is not read to the end";
      return problem ? fail(problem) : dict;
    });
    // 原本：内容のすべてを持つページ。ページ木の外に置く（保存されない）
    const masterRef = was?.master ?? doc.createObject(master);
    const pages: PdfRef[] = [];
    for (let k = 1; k < dicts.length; k++) {
      const ref = was?.pages[k - 1];
      if (ref) changes.push({ ref, before: value(ref), after: dicts[k]! });
      pages.push(ref ?? doc.createObject(dicts[k]!));
    }
    changes.push({ ref: home, before: value(home), after: dicts[0]! });
    relist(home, pages);
    return { changes, spread: { master: masterRef, home, pages, normal, body, offsets, chars: charRanges(of), shapes, images, annotations } };
  }

  /** ページの内容（展開してつないだもの） */
  private content(): Uint8Array {
    const content = pageContent(this.editor.doc, this.entry.dict);
    if (content.parts.some((p) => p.error)) throw new EditError("a content stream of the page cannot be decoded");
    return content.data;
  }

  private decode(stream: PdfStream): Uint8Array {
    try {
      return this.editor.doc.decodeStream(stream);
    } catch (e) {
      if (e instanceof PdfError) throw new EditError(`a form XObject cannot be decoded: ${e.message}`);
      throw e;
    }
  }
}

/**
 * 字のインクの枠の四隅（ユーザー空間。左下・右下・左上・右上の順）。字形の輪郭を囲む矩形（inkBoxes と同じ）：空白など
 * 輪郭に何もない字は null。輪郭の分からない字形・塗りのほかの描き方の字は、字の枠（送り × 書体の上下の端）
 */
function inkCorners(c: TextChar): [number, number][] | null {
  const known = glyphBox(c.font, c.glyph);
  if (known === null) return null;
  const m = c.matrix;
  return known === undefined || c.renderMode !== 0
    ? charCorners(c)
    : [[known[0], known[1]], [known[2], known[1]], [known[0], known[3]], [known[2], known[3]]].map(([x, y]) => [m[0] * x! + m[2] * y! + m[4], m[1] * x! + m[3] * y! + m[5]]);
}

/** 字のインクの、その字の切り抜き（囲む矩形）からのはみ出し（ユーザー空間の長さ）。切り抜いていなければ 0 */
function inkOverrun(c: TextChar): number {
  const clip = c.run.clip;
  const corners = clip && inkCorners(c);
  return corners ? Math.max(...corners.map(([x, y]) => clipOverrun(clip, x, y))) : 0;
}

/**
 * 字のインクの枠のうち、直線で囲んだ切り抜き（TextRun.clipAreas）の外にある割合（枠の中の 5 × 5 の点で数える：
 * 切り抜きの穴は、枠の角を通らないことがある）
 */
function inkHidden(c: TextChar): number {
  const areas = c.run.clipAreas;
  const corners = areas.length > 0 ? inkCorners(c) : null;
  if (!corners) return 0;
  const [o, right, up] = corners as [[number, number], [number, number], [number, number]];
  const steps = [0, 0.25, 0.5, 0.75, 1];
  const points = steps.flatMap((u) => steps.map((v) => [0, 1].map((k) => o[k]! + u * (right[k]! - o[k]!) + v * (up[k]! - o[k]!)) as [number, number]));
  return points.filter(([x, y]) => areas.some((area) => !insideArea(area, x, y))).length / points.length;
}

/**
 * 行の中の編集で書き戻した字（入れた字・動かした字）のうち、切り抜きの外へはみ出して見えなくなるものがあるか。
 * after は書き戻して読み直したページ、placedAt は置いた字の読み直した番号。字のはみ出しは、インクで測る（inkOverrun）。元からある字は、元のはみ出しまで許す。
 * 入れた字（と動かした字）は、行の元の字のいちばん大きいはみ出しまで許す（縁から少しはみ出して描かれた行：段落の
 * 組み直しと同じ許し方）。切り抜きは囲む矩形と、直線で囲んだ形（TextRun.clipAreas）で測る：どちらの外も、
 * どの描き方でも見えない（曲線のある切り抜き・字の形での切り抜きは、囲む矩形の外だけを確かめる）
 */
function hidesText(before: PageText, after: PageText, line: EditableLine, placedAt: ReadonlyMap<PlacedGlyph, number>): boolean {
  const charOverrun = inkOverrun;
  const own = line.elements.flatMap((e) => (e.kind === "cell" ? e.chars : []));
  const slack = Math.max(0, ...own.map((i) => charOverrun(before.chars[i]!)));
  const hidden = Math.max(0, ...own.map((i) => inkHidden(before.chars[i]!)));
  for (const [g, at] of placedAt) {
    if (!g.edited) continue;
    const c = after.chars[at];
    const clip = c?.run.clip;
    if (!c || !clip) continue;
    const allowed = Math.max(slack, g.source !== undefined ? charOverrun(before.chars[g.source]!) : 0);
    // 字の大きさの 2% までは許す：インクの枠は曲線の制御点まで囲むので、輪郭より少し大きい（縁に接して描かれた字が、
    // 0.01pt はみ出すことになる）。それより大きいはみ出しは、紙面で字が欠けて見える
    const tolerance = Math.max(1e-6 * Math.max(1, Math.abs(clip[2] - clip[0]), Math.abs(clip[3] - clip[1])), 0.02 * Math.hypot(c.matrix[0], c.matrix[1]));
    if (charOverrun(c) > allowed + tolerance) return true;
    // 縁の傾いた切り抜きは、行を伸ばすだけで、字の頭が少しずつ多く欠ける：点の1列分（枠の 1/4 まで）の欠けは許す
    if (inkHidden(c) > hidden + 0.2 + 1e-9) return true;
  }
  return false;
}

/**
 * コンテンツ（content。資源は resources）の中の Do（caller）が、フォームの複製（copy）を描くようにする。
 * 資源の /XObject の、その名前の指す先を複製に替える。同じ名前をほかの Do も使っていれば（同じフォームを2度
 * 描くページなど）、この Do だけを新しい名前に書き換える。返すのは、書き換えた資源と、書き換えたときのコンテンツ。
 */
function relink(
  doc: PdfDocument,
  content: Uint8Array,
  resources: PdfDict | null,
  caller: NonNullable<TextExecution["caller"]>,
  copy: PdfRef,
): { resources: PdfDict; content: Uint8Array | null } {
  const ops = parseContent(content);
  const op = ops[caller.op];
  const nameOf = (o: { operator: string; operands: readonly PdfObject[] }) => (o.operator === "Do" && o.operands[0] instanceof PdfName ? o.operands[0].name : null);
  if (!op || nameOf(op) !== caller.name) throw new EditError("the operator that draws the form XObject is not found");
  const current = doc.resolve(resources?.get("XObject"));
  const xobjects = new PdfDict(new Map(current instanceof PdfDict ? current.map : []));
  let name = caller.name;
  let rewritten: Uint8Array | null = null;
  if (ops.some((o) => o !== op && nameOf(o) === name)) {
    for (let i = 1; xobjects.map.has(name); i++) name = `${caller.name}-${i}`;
    const put = Uint8Array.from(`${formatName(name)} Do`, (c) => c.charCodeAt(0));
    rewritten = new Uint8Array(content.length - (op.end - op.start) + put.length);
    rewritten.set(content.subarray(0, op.start));
    rewritten.set(put, op.start);
    rewritten.set(content.subarray(op.end), op.start + put.length);
  }
  xobjects.map.set(name, copy);
  const out = new PdfDict(new Map(resources?.map ?? []));
  out.map.set("XObject", xobjects);
  return { resources: out, content: rewritten };
}

/** ページの範囲：CropBox、なければ MediaBox（§7.7.3.3。親から受け継ぐ）。どちらもなければ US Letter */
function pageBounds(doc: PdfDocument, page: PdfDict): [number, number, number, number] {
  for (const key of ["CropBox", "MediaBox"]) {
    const v = doc.resolve(inherited(doc, page, key));
    if (!Array.isArray(v) || v.length < 4) continue;
    const n = v.slice(0, 4).map((x) => doc.resolve(x));
    if (!n.every((x): x is number => typeof x === "number" && Number.isFinite(x))) continue;
    const [a, b, c, d] = n as [number, number, number, number];
    if (a === c || b === d) continue;
    return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
  }
  return [0, 0, 612, 792];
}

const keyOf = (l: EditableLine): LineKey => ({ direction: l.direction, baseline: l.baseline, start: l.stops[0] ?? 0, end: l.stops[l.stops.length - 1] ?? 0 });

/** 行が、覚えた場所の行か：向きとベースラインが同じで、字の範囲が半分以上重なる */
function matches(l: EditableLine, k: LineKey): boolean {
  if (l.direction[0] * k.direction[0] + l.direction[1] * k.direction[1] < 0.9999) return false;
  if (Math.abs(l.baseline - k.baseline) > 0.25 * l.line.size) return false;
  const [a0, a1] = [l.stops[0] ?? 0, l.stops[l.stops.length - 1] ?? 0];
  const overlap = Math.min(a1, k.end) - Math.max(a0, k.start);
  const shorter = Math.min(a1 - a0, k.end - k.start);
  return shorter > 0 ? overlap >= 0.5 * shorter : Math.abs(a0 - k.start) <= 0.25 * l.line.size;
}

/**
 * 書き戻す前のページの字（番号）の、書き戻した後の番号（消した字は -1）。書き換えなかった命令の字は、前にある命令の
 * 字の数の増減だけずれる。書き換えた命令の字は、置いた字（PlacedGlyph.source）を、読み直した番号（placedAt）で引く
 */
function charsAfter(before: PageText, patches: ReadonlyMap<TextRun, readonly PlacedGlyph[]>, placedAt: ReadonlyMap<PlacedGlyph, number>, gone: ReadonlySet<string> = new Set()): Int32Array {
  const to = new Int32Array(before.chars.length).fill(-1);
  let at = 0;
  for (const run of before.runs) {
    // ページから外した注釈の外観の字は、もうない
    if (run.annotation && gone.has(`${run.annotation.num} ${run.annotation.gen}`)) continue;
    const patch = patches.get(run);
    if (!patch) {
      for (let k = 0; k < run.count; k++) to[run.first + k] = at + k;
      at += run.count;
      continue;
    }
    for (const g of patch) if (g.source !== undefined) to[g.source] = placedAt.get(g) ?? -1;
    at += patch.length;
  }
  return to;
}

/**
 * 覚えた組みのうち、edited の字を含まないものを、書き戻した後の字の番号（moved。文書を変えないなら null）に
 * 付け直して返す。字が消えていれば、その組みは忘れる。忘れた・抜いた（null）項目の次の項目は、もう前に続かない
 * （chained なら、渡した並びは続く段落だけ：続きはそのまま）。flows が false なら、覚えた流れは捨てる（読み替え：
 * ページの読み方が、流れを読まずに変わった）。grown は、直した行・段落の、書き戻した後の字（覚えた流れの層が、
 * 直す前の字を丸ごと持っていれば、その層のもの：renumberFlow）
 */
function carried(composed: readonly (Composed | null)[], edited: ReadonlySet<number>, moved: Int32Array | null, chained = false, flows = true, grown: readonly number[] = []): Composed[] {
  const out: Composed[] = [];
  let cut = false;
  for (const c of composed) {
    const follows = !!c && c.follows && (chained || !cut);
    cut = true;
    if (!c || c.rows.some((row) => row.some((i) => edited.has(i)))) continue;
    const rows = moved ? c.rows.map((row) => row.map((i) => moved[i] ?? -1)) : c.rows;
    if (rows.some((row) => row.some((i) => i < 0))) continue;
    const gaps = moved ? c.gaps.map((g) => ({ ...g, char: moved[g.char] ?? -1 })).filter((g) => g.char >= 0) : c.gaps;
    const trails = moved && c.trails ? c.trails.map((g) => ({ ...g, char: moved[g.char] ?? -1 })).filter((g) => g.char >= 0) : c.trails;
    const prefer = moved ? c.prefer.map((i) => moved[i] ?? -1).filter((i) => i >= 0) : c.prefer;
    const origins = moved && c.origins ? c.origins.map(([i, b]) => [moved[i] ?? -1, b] as const).filter(([i]) => i >= 0) : c.origins;
    const anchors = moved && c.anchors ? c.anchors.map(([i, ...a]) => [moved[i] ?? -1, ...a] as const).filter(([i]) => i >= 0) : c.anchors;
    const renumber = (list: readonly number[]) => list.map((i) => moved![i] ?? -1).filter((i) => i >= 0);
    const { flow: stored, stalled: left, ...kept } = c;
    const again = (f: StoredFlow | undefined) => (!flows ? undefined : f && moved ? renumberFlow(f, (i) => moved[i] ?? -1, { had: edited, now: grown }) : f);
    const [flow, stalled] = [again(stored), again(left)];
    const decor = kept.decor && moved && (kept.decor.beyond.length > 0 || (kept.decor.bare?.length ?? 0) > 0) ? { ...kept.decor, beyond: kept.decor.beyond.map((x) => ({ ...x, chars: renumber(x.chars) })).filter((x) => x.chars.length > 0), ...(kept.decor.bare ? { bare: renumber(kept.decor.bare) } : {}) } : kept.decor;
    out.push({ ...kept, rows, gaps, ...(trails && trails.length > 0 ? { trails } : {}), prefer, ...(origins ? { origins } : {}), ...(anchors ? { anchors } : {}), follows, ...(flow ? { flow } : {}), ...(stalled ? { stalled } : {}), ...(decor ? { decor } : {}) });
    cut = false;
  }
  return out;
}

/** 覚えた場所に当たる行。当たる行が2つあれば（重ねて描かれた行）、両端の近いほう。なければ -1 */
function findLine(lines: readonly EditableLine[], k: LineKey): number {
  let best = -1;
  let off = Infinity;
  lines.forEach((l, i) => {
    if (!matches(l, k)) return;
    const d = Math.abs((l.stops[0] ?? 0) - k.start) + Math.abs((l.stops[l.stops.length - 1] ?? 0) - k.end) + Math.abs(l.baseline - k.baseline);
    if (d < off) [best, off] = [i, d];
  });
  return best;
}

/**
 * 推定した読み方に、覚えた読み方を当てる。続き：前の行の後ろ・後ろの行の前で段落を切って、前の行で終わる段落に
 * 後ろの行から始まる段落を続ける（推定がどう分けていても、2行は同じ段落の隣り合う行になる）。切れ目：同じ段落の
 * 隣り合う2行なら、そこで分ける。行の場所に当たる行がなければ、何もしない。行（TextLine）は同じもので、順は新しい
 * 段落の順。何も変わらなければ、渡した layout・lines をそのまま返す。
 */
function regroup(layout: TextLayout, lines: EditableLine[], pins: readonly Pin[]): { layout: TextLayout; lines: EditableLine[] } {
  if (pins.length === 0) return { layout, lines };
  let at = 0;
  let paragraphs = layout.paragraphs.map((p) => p.lines.map(() => at++));
  const find = (k: LineKey): number => findLine(lines, k);
  let changed = false;
  for (const pin of pins) {
    const [a, b] = [find(pin.a), find(pin.b)];
    if (a < 0 || b < 0 || a === b) continue;
    const pa = paragraphs.findIndex((p) => p.includes(a));
    const pb = paragraphs.findIndex((p) => p.includes(b));
    const [A, B] = [paragraphs[pa]!, paragraphs[pb]!];
    const [i, j] = [A.indexOf(a), B.indexOf(b)];
    if (pin.split) {
      if (pa !== pb || j !== i + 1) continue;
      paragraphs.splice(pa, 1, A.slice(0, i + 1), A.slice(i + 1));
    } else {
      // もう隣り合っている。または、同じ段落で後ろの行のほうが前にある（続けると輪になる）
      if (pa === pb && j <= i + 1) continue;
      const next: number[][] = [];
      let head: number[] = [];
      let tail: number[] = [];
      for (const p of paragraphs) {
        if (p !== A && p !== B) {
          next.push(p);
          continue;
        }
        let piece: number[] = [];
        const close = () => {
          if (piece.length === 0) return;
          if (piece[0] === b) tail = piece;
          else next.push(piece);
          if (piece[piece.length - 1] === a) head = piece;
          piece = [];
        };
        for (const l of p) {
          if (l === b) close();
          piece.push(l);
          if (l === a) close();
        }
        close();
      }
      head.push(...tail);
      paragraphs = next;
    }
    changed = true;
  }
  if (!changed) return { layout, lines };
  const order = paragraphs.flat();
  const place = new Map(order.map((old, now) => [old, now]));
  const follows = new Set<string>();
  for (const p of paragraphs) for (let i = 1; i < p.length; i++) follows.add(`${p[i - 1]} ${p[i]}`);
  const breaks = layout.breaks.map((b) => ({ ...b, after: place.get(b.after) ?? b.after, before: place.get(b.before) ?? b.before, split: !follows.has(`${b.after} ${b.before}`) }));
  const read: TextLayout = { lines: order.map((i) => layout.lines[i]!), paragraphs: paragraphs.map((p) => ({ lines: p.map((i) => layout.lines[i]!) })), breaks, duplicates: layout.duplicates, rooms: layout.rooms };
  return { layout: read, lines: order.map((i) => lines[i]!) };
}

/** 書き戻す前の字（番号 char。書き換えない命令の字）の、書き戻した後の番号 */
function indexAfter(before: PageText, patches: ReadonlyMap<TextRun, readonly PlacedGlyph[]>, char: number): number {
  let shift = 0;
  for (const run of before.runs) {
    if (run.first > char) break;
    if (char < run.first + run.count) break;
    const patch = patches.get(run);
    if (patch) shift += patch.length - run.count;
  }
  return char + shift;
}

/** 字が残らずに消す飾りの番号（小さい順） */
const gone = (plan: ReadonlyMap<number, readonly unknown[]>): number[] => [...plan].filter(([, parts]) => parts.length === 0).map(([i]) => i).sort((a, b) => a - b);

/** 図形が、どれも同じ所にあるか（描き直した画で見分けのつかない差は、同じとみる） */
const sameShapes = (a: readonly PageShape[], b: readonly PageShape[]): boolean => a.length === b.length && a.every((x, i) => x.box.every((v, k) => Math.abs(v - b[i]!.box[k]!) <= 0.01));

const sameQuad = (a: readonly Vector[], b: readonly Vector[]): boolean => a.length === b.length && a.every((p, k) => Math.abs(p[0] - b[k]![0]) <= 1e-9 * Math.max(1, Math.abs(p[0])) && Math.abs(p[1] - b[k]![1]) <= 1e-9 * Math.max(1, Math.abs(p[1])));

/** 四角を囲む矩形 */
const boxOf = (quad: readonly Vector[]): Box => [Math.min(...quad.map((p) => p[0])), Math.min(...quad.map((p) => p[1])), Math.max(...quad.map((p) => p[0])), Math.max(...quad.map((p) => p[1]))];
/** 2つの矩形が、重なる（縁が触れるだけは、重ならない） */
const overlap = (a: Box, b: Box): boolean => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];

/**
 * 飾りの周り（DecoratedShape.plain）を見るときの、ページ（編集の前か後）：own は、飾りの図形（text.shapes の番号）、
 * skip は、同じ編集で動く飾りの図形（四角ごとに、下の stay・change で見る）、stay は、それらの、そのまま残る四角、
 * change は、変わる四角（このページでの場所）
 */
interface Surroundings {
  readonly text: PageText;
  readonly annotations: readonly PlacedAnnotation[];
  readonly own: number;
  readonly skip: ReadonlySet<number>;
  readonly stay: readonly Box[];
  readonly change: readonly Box[];
}

/**
 * 範囲 area に、見えるものの境目がない：図形・画像・注釈が掛からないか、掛かる図形が、範囲ごと覆う、飾りより先に
 * 描いた、不透明な一色の矩形（ページの地・表の欄の地）。同じ編集で動く飾りの、そのまま残る四角も、掛からない
 * （変わる四角は、呼ぶ側が見る）
 */
function flatIn(area: Box, around: Surroundings): boolean {
  const meets = (b: Box) => overlap(b, area);
  const holds = (b: Box) => b[0] <= area[0] && b[1] <= area[1] && b[2] >= area[2] && b[3] >= area[3];
  const { text, own } = around;
  // 画像・シェーディング（範囲のないものは、ページの全体）
  for (const image of text.images) if (!image.hidden && image.alpha > 0 && (image.box === null || meets(image.box)) && (image.clip === null || meets(image.clip))) return false;
  // 注釈：外観のない蛍光ペンなども、表示するソフトが描く（外観の図形は、下の図形として見る）
  for (const note of around.annotations) if (note.visible && !(note.subtype === "Link" && !note.drawn) && meets(note.box)) return false;
  if (around.stay.some(meets)) return false;
  for (let i = 0; i < text.shapes.length; i++) {
    if (i === own || around.skip.has(i)) continue;
    const x = text.shapes[i]!;
    const [filled, stroked] = [x.fill !== null && x.fill.alpha > 0, x.stroke !== null && x.stroke.alpha > 0];
    if (x.hidden || (!filled && !stroked)) continue;
    const half = stroked ? x.stroke!.width / 2 : 0;
    if (!meets([x.box[0] - half, x.box[1] - half, x.box[2] + half, x.box[3] + half]) || (x.clip !== null && !meets(x.clip))) continue;
    // 範囲ごと覆う、先に描いた、不透明な一色の矩形の中なら、周りは一色
    const upright = x.curves === 0 && x.lines.length >= 16 && x.lines.length <= 20 && x.lines.every((v, k) => Math.abs(v - x.box[k % 2]!) <= 1e-6 * Math.max(1, Math.abs(v)) || Math.abs(v - x.box[2 + (k % 2)]!) <= 1e-6 * Math.max(1, Math.abs(v)));
    const flat = i < own && filled && x.fill!.alpha === 1 && x.fill!.color.space !== "Pattern" && !x.blended && x.mask === null && !x.throughText && !x.fromAnnotation && upright;
    if (!flat || !holds([x.box[0] + half, x.box[1] + half, x.box[2] - half, x.box[3] - half]) || (x.clip !== null && !holds(x.clip))) return false;
  }
  return true;
}

/**
 * 四角 quad（飾りの、変わる範囲）の周り（PLAIN_MARGIN の幅）に、ほかの見えるものの境目がなく、同じ編集で動くほかの
 * 飾りの変わる四角が、重なっていない（DecoratedShape.plain）。clip は、飾りの切り抜き
 */
function plainAround(quad: readonly Vector[], around: Surroundings, clip: Box | null): boolean {
  const box = boxOf(quad);
  const area: Box = [box[0] - PLAIN_MARGIN, box[1] - PLAIN_MARGIN, box[2] + PLAIN_MARGIN, box[3] + PLAIN_MARGIN];
  // 飾りが切り抜かれない
  if (clip !== null && !(clip[0] <= area[0] && clip[1] <= area[1] && clip[2] >= area[2] && clip[3] >= area[3])) return false;
  // 一緒に動く飾りと重なると（地の色の上の下線）、前の範囲の周りの色は、紙の色ではない
  if (around.change.some((b) => overlap(b, box))) return false;
  return flatIn(area, around);
}

/**
 * ページの字のインクを囲む矩形（ユーザー空間）：字形の輪郭を囲む矩形。輪郭の分からない字形・塗りのほかの描き方の字は、
 * 字の送りの範囲 × 書体の高さを、字の大きさの 0.25〜0.5 倍だけ広げた枠。輪郭に何もない字形（空白）は、ない
 */
function inkBoxes(text: PageText): Box[] {
  const out: Box[] = [];
  for (const c of text.chars) {
    const known = glyphBox(c.font, c.glyph);
    if (known === null) continue;
    const m = c.matrix;
    let box = known;
    if (box === undefined || c.renderMode !== 0) {
      // 字の送り（文字空間の長さ）：送りのベクトルを、行列の横の軸の長さで割る
      const unit = Math.hypot(m[0], m[1]) || 1;
      const advance = Math.hypot(c.advance[0], c.advance[1]) / unit;
      box = [-0.25, -0.5, Math.max(1, advance) + 0.25, 1.25];
    }
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of [[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]]) {
      const [ux, uy] = [m[0] * x! + m[2] * y! + m[4], m[1] * x! + m[3] * y! + m[5]];
      [x0, y0, x1, y1] = [Math.min(x0, ux), Math.min(y0, uy), Math.max(x1, ux), Math.max(y1, uy)];
    }
    if (x0 <= x1 && y0 <= y1) out.push([x0, y0, x1, y1]);
  }
  return out;
}

/**
 * 四角 quad（飾りの、編集の前の範囲）のすぐ外の、周りの色だけが見える所（DecoratedShape.paper）。四角の辺に沿った
 * 帯（幅は PAPER_REACH。広い方から）のうち、字のインク inks の掛からない、いちばん長い区間で、四角の周りからそこ
 * までに、見えるものの境目がなく（flatIn）、一緒に動く飾りの変わる四角が掛からない所。なければ null
 */
function paperBeside(quad: readonly Vector[], around: Surroundings, inks: readonly Box[]): readonly [Vector, Vector, Vector, Vector] | null {
  const box = boxOf(quad);
  for (const reach of PAPER_REACH) {
    // 辺ごとの帯：下・上（x に沿う）、左・右（y に沿う）
    const strips: { strip: Box; along: 0 | 1 }[] = [
      { strip: [box[0], box[1] - reach, box[2], box[1]], along: 0 },
      { strip: [box[0], box[3], box[2], box[3] + reach], along: 0 },
      { strip: [box[0] - reach, box[1], box[0], box[3]], along: 1 },
      { strip: [box[2], box[1], box[2] + reach, box[3]], along: 1 },
    ];
    let best: { piece: Box; length: number } | null = null;
    for (const { strip, along } of strips) {
      // 帯に沿った向きの、矩形の始まりと終わり
      const [lo, hi] = [(b: Box) => (along === 0 ? b[0] : b[1]), (b: Box) => (along === 0 ? b[2] : b[3])];
      // 帯に掛かるインク・一緒に動く飾りの、帯に沿った区間を除いた、いちばん長い区間
      const blocked = [...inks, ...around.change].filter((b) => overlap(b, strip)).map((b): [number, number] => [lo(b), hi(b)]).sort((p, q) => p[0] - q[0]);
      let [from, to] = [lo(strip), lo(strip)];
      let at = lo(strip);
      for (const [b0, b1] of [...blocked, [hi(strip), hi(strip)] as [number, number]]) {
        if (b0 - at > to - from) [from, to] = [at, b0];
        at = Math.max(at, b1);
      }
      to = Math.min(to, hi(strip));
      // 区間は、帯の幅より長いこと（短い区間は、画面で、画素1つも取れない）
      if (!(to - from > reach) || (best && to - from <= best.length)) continue;
      const piece: Box = along === 0 ? [from, strip[1], to, strip[3]] : [strip[0], from, strip[2], to];
      // 四角の周り（PLAIN_MARGIN）から、そこまでが、一色
      const hull: Box = [Math.min(box[0] - PLAIN_MARGIN, piece[0]), Math.min(box[1] - PLAIN_MARGIN, piece[1]), Math.max(box[2] + PLAIN_MARGIN, piece[2]), Math.max(box[3] + PLAIN_MARGIN, piece[3])];
      if (flatIn(hull, around)) best = { piece, length: to - from };
    }
    if (best) {
      const [x0, y0, x1, y1] = best.piece;
      return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    }
  }
  return null;
}

/**
 * 覚えた読み方の、図形・注釈の番号を、消した飾り（shapes・annotations。消す前の番号）の分だけ詰める。消したものは、
 * 段落の字に付いていたもの：覚えた流れには入っていない。覚えた飾りからは、除く
 */
function unlisted(reading: Reading, shapes: readonly number[], annotations: readonly number[]): Reading {
  if (shapes.length === 0 && annotations.length === 0) return reading;
  const shift = (list: readonly number[]) => (i: number) => i - list.filter((x) => x < i).length;
  const [shape, annotation] = [shift(shapes), shift(annotations)];
  const [goneShapes, goneAnnotations] = [new Set(shapes), new Set(annotations)];
  const composed = reading.composed.map((c): Composed => {
    const decor: DecorMemory | undefined = c.decor && {
      shapes: c.decor.shapes.filter((i) => !goneShapes.has(i)).map(shape),
      annotations: c.decor.annotations.filter((i) => !goneAnnotations.has(i)).map(annotation),
      beyond: c.decor.beyond.filter((x) => !(x.kind === "shape" ? goneShapes : goneAnnotations).has(x.index)).map((x) => ({ ...x, index: (x.kind === "shape" ? shape : annotation)(x.index) })),
      ...(c.decor.bare ? { bare: c.decor.bare } : {}),
    };
    if (!c.flow && !c.stalled) return decor ? { ...c, decor } : c;
    return { ...c, ...(c.flow ? { flow: reindexFlow(c.flow, shape, annotation) } : {}), ...(c.stalled ? { stalled: reindexFlow(c.stalled, shape, annotation) } : {}), ...(decor ? { decor } : {}) };
  });
  return { ...reading, composed };
}

/** 一緒に送った図形・画像・フォームの実行（PageText の番号）→ 送った向きと長さ（ユーザー空間） */
export interface SentGraphics {
  readonly shapes: Map<number, readonly [number, number]>;
  readonly images: Map<number, readonly [number, number]>;
  readonly executions: Map<number, readonly [number, number]>;
  /**
   * 伸ばした図形（before の番号）→ 境目（normal の向きの位置：これより先の頂点が動く）と、動いた向きと長さ
   * （ユーザー空間）
   */
  readonly stretched?: Map<number, { readonly normal: readonly [number, number]; readonly level: number; readonly by: readonly [number, number] }>;
  /**
   * 作り直した図形（字に付いた飾り。before の番号）→ 書いた経路の、部分ごとの頂点（ユーザー空間）。空なら、経路ごと
   * 外した（after には、その図形がない）
   */
  readonly redrawn?: Map<number, readonly (readonly number[])[]>;
}

/** ページの上での移り方：横・縦の倍率と、平行移動（x' = x × 倍率 + 移動） */
type Fit = readonly [number, number, number, number];

/**
 * 書き戻した後のページ（after）が、決めたとおりか。字を、描く順に1つずつ突き合わせる：
 * 書き換えた実行の字は patches の字が、決めた状態（PlacedGlyph.style。なければ置いた実行の状態）で決めた位置に、
 * ほかの字（同じフォームのほかの描画も）は元の字が元の状態・元の位置にあること。設定して戻した状態が後ろに
 * 残っていないことは、後ろの字の状態と、図形（色・切り抜き）が元のままであることで確かめる。
 * 合わなければ、その説明を返す。placedAt には、patches の字 → 書き戻した後の字の番号 を入れる。
 * sent は、一緒に送った注釈（参照の「番号 世代」→ 送った向きと長さ）：その外観の字・図形・画像は、送った分だけ先にあること。
 * borne は、一緒に送った図形・画像・フォームの実行（before の番号 → 送った向きと長さ）：範囲と、切り抜きの中に見える
 * 部分が、送った分だけ先にあること。フォームの中の字は、フォームの中では元のまま、ページの上では送った分だけ先。
 * reshaped は、字に付いた注釈：fitted は、範囲を替えたもの（参照の「番号 世代」→ 横・縦の倍率と、平行移動）。その外観の
 * 字・図形・画像は、ページの上で、その倍率と平行移動のとおりに移っていること。gone は、ページから外したもの：その外観の
 * 字・図形・画像は、ないこと。
 */
export function verifyWritten(
  before: PageText,
  after: PageText,
  patches: ReadonlyMap<TextRun, readonly PlacedGlyph[]>,
  placedAt: Map<PlacedGlyph, number>,
  sent: ReadonlyMap<string, readonly [number, number]> = new Map(),
  borne: SentGraphics = { shapes: new Map(), images: new Map(), executions: new Map() },
  reshaped: { readonly fitted: ReadonlyMap<string, Fit>; readonly gone: ReadonlySet<string>; readonly redrawn?: ReadonlyMap<string, { readonly blocks: readonly RedrawnBlock[]; readonly rect: Box }> } = { fitted: new Map(), gone: new Set() },
): string | null {
  if (!after.complete) return "the page is not read to the end";
  const { fitted, gone } = reshaped;
  /** 外観を作り直した注釈の、新しい図形 */
  const repainted = (annotation: PdfRef | null) => (annotation === null ? undefined : reshaped.redrawn?.get(`${annotation.num} ${annotation.gen}`));
  /** ページから外した注釈の外観のもの */
  const dropped = (annotation: PdfRef | null) => annotation !== null && gone.has(`${annotation.num} ${annotation.gen}`);
  /** 実行の番号（before）の、後の番号：外した注釈の外観の実行の分だけ、詰まる */
  const executionAfter: number[] = [];
  before.executions.forEach((x, e) => (executionAfter[e] = e === 0 ? 0 : executionAfter[e - 1]! + (dropped(before.executions[e - 1]!.annotation) ? 0 : 1)));
  const shift = (by: readonly [number, number] | undefined): Fit | undefined => (by ? [1, 1, by[0], by[1]] : undefined);
  /** 送った・範囲を替えた注釈の外観のものなら、ページの上での移り方 */
  const fitOf = (annotation: PdfRef | null): Fit | undefined => {
    if (!annotation) return undefined;
    const key = `${annotation.num} ${annotation.gen}`;
    return shift(sent.get(key)) ?? fitted.get(key);
  };
  /** ユーザー空間の値が、scale 倍して by だけ先にあるか（外観の行列は、/Rect から計算し直される：最後の桁は変わりうる） */
  const near = (now: number, was: number, by: number, scale = 1) => Math.abs(was * scale + by - now) <= 1e-9 * Math.max(1, Math.abs(was * scale), Math.abs(by));
  let at = 0;
  for (let r = 0; r < before.runs.length; r++) {
    const run = before.runs[r]!;
    if (dropped(run.annotation)) continue;
    // 直していない命令は元の字そのものと照合する。置くためのバイト列を作るのも、
    // 書いた後の番号を返すのも、変更した命令（patches）の字についてだけでよい。
    const glyphs = patches.get(run);
    const count = glyphs?.length ?? run.count;
    const where = (k: number) => `operation ${r}, glyph ${k}`;
    const hidden = run.count > 0 ? before.chars[run.first]!.hidden : null;
    const scale = Math.max(Math.abs(run.matrix[0]) + Math.abs(run.matrix[2]), Math.abs(run.matrix[1]) + Math.abs(run.matrix[3]));
    /** 一緒に送ったフォームの中の字：切り抜きの場所が動くので、文脈の印は変わる（比べない） */
    const inForm = borne.executions.get(run.execution);
    const fit = fitOf(run.annotation) ?? shift(inForm);
    for (let k = 0; k < count; k++, at++) {
      const placed = glyphs?.[k];
      const want = placed ?? before.chars[run.first + k]!;
      const moved = placed?.edited || placed?.carried;
      const c = after.chars[at];
      if (!c) return `${where(k)}: missing (${after.chars.length} glyphs on the page)`;
      if (placed) placedAt.set(placed, at);
      const style = placed?.style ?? run;
      const got = c.run;
      if (c.glyph.code !== want.glyph.code || c.glyph.length !== want.glyph.length) return `${where(k)}: another character code`;
      // 状態：書体・大きさ・横の倍率・描画モード・色は style のもの。字間・語間と、戻せない状態は置いた実行のもの。
      // 立ち上がりは、動かした字（横書き）では、別のベースラインに置くのにも使う：位置で確かめる
      const sameFont = got.font === style.font || (isFallbackFont(got.font) && isFallbackFont(style.font));
      const lift = got.rise - style.rise;
      if (
        !sameFont || got.fontSize !== style.fontSize || got.scaling !== style.scaling || (lift !== 0 && (!moved || style.font.vertical)) || got.renderMode !== style.renderMode ||
        !sameColor(got.fill, style.fill) || !sameColor(got.stroke, style.stroke) || got.fillAlpha !== style.fillAlpha || got.strokeAlpha !== style.strokeAlpha ||
        got.charSpacing !== run.charSpacing || got.wordSpacing !== run.wordSpacing || (inForm === undefined && got.context !== run.context) || got.execution !== executionAfter[run.execution] ||
        (hidden !== null && c.hidden !== hidden)
      )
        return `${where(k)}: the text state changed`;
      const unit = Math.abs(style.font.vertical ? style.fontSize : style.fontSize * style.hScale);
      if (fit) {
        // 送った注釈の外観・送ったフォームの字：その中では元のまま、ページの上では送った分だけ先
        if (!got.matrix.every((v, i) => near(v, run.matrix[i]!, i < 4 ? 0 : fit[i - 2]!, fit[i % 2]!))) return `${where(k)}: ${inForm ? "a form" : "the appearance of an annotation"} is not where it was sent`;
        for (const axis of [0, 1] as const) {
          if (!(Math.abs(c.pen[axis] - want.pen[axis]) <= 1e-9 * Math.max(1, Math.abs(want.pen[axis])))) return `${where(k)}: at ${c.pen[axis]}, expected ${want.pen[axis]}`;
        }
        continue;
      }
      if (style === run && got.matrix.every((v, i) => v === run.matrix[i])) {
        // 置いた実行の行の上：ペンの位置で比べる（立ち上がりで置いた字は、ペンから、その分だけ上）
        for (const axis of [0, 1] as const) {
          const tolerance = moved ? 1e-7 * unit + 1e-9 : 1e-9 * Math.max(1, Math.abs(want.pen[axis]));
          const at = c.pen[axis] + (axis === 1 ? lift : 0);
          if (!(Math.abs(at - want.pen[axis]) <= tolerance)) return `${where(k)}: at ${at}, expected ${want.pen[axis]}`;
        }
        continue;
      }
      // 別の行・別の状態で描いた字：ユーザー空間の字の行列で比べる。行の行列 × CTM の向きと拡大は style のもの、
      // 原点は want.pen を置いた実行の空間から移した点（立ち上がりの分だけ、字の縦の向きにずれる）
      if (!moved) return `${where(k)}: a glyph that was not edited is drawn elsewhere`;
      const m = style.matrix;
      const h = run.matrix;
      const size = style.fontSize;
      const expected = [
        size * style.hScale * m[0], size * style.hScale * m[1], size * m[2], size * m[3],
        want.pen[0] * h[0] + want.pen[1] * h[2] + h[4] + style.rise * m[2],
        want.pen[0] * h[1] + want.pen[1] * h[3] + h[5] + style.rise * m[3],
      ];
      const linear = 1e-9 * Math.max(...expected.slice(0, 4).map(Math.abs));
      const position = (1e-7 * unit + 1e-9 * Math.max(1, Math.abs(want.pen[0]), Math.abs(want.pen[1]))) * Math.max(scale, 1e-300);
      for (let i = 0; i < 6; i++) {
        if (!(Math.abs(c.matrix[i]! - expected[i]!) <= (i < 4 ? linear : position))) return `${where(k)}: matrix ${c.matrix.join(" ")}, expected ${expected.join(" ")}`;
      }
    }
  }
  if (at !== after.chars.length) return `${after.chars.length} glyphs on the page, expected ${at}`;
  // 図形：数・色・不透明度・範囲・切り抜きが元のまま（送った注釈の外観のものは、範囲と切り抜きが、送った分だけ先）
  const boxes = (fit: Fit | undefined) => (x: readonly number[] | null, y: readonly number[] | null) =>
    x === null || y === null ? x === y : x.every((v, k) => (fit ? near(y[k]!, v, fit[2 + (k % 2)]!, fit[k % 2]!) : v === y[k]));
  // 外観を作り直した注釈：図形は、描く単位ごとに1つ（同じ順）。塗る・線を引くは単位のとおりで、範囲は、単位の頂点と
  // 制御点を囲む矩形（線の太さの半分まで外）の中
  for (const [key, { blocks }] of reshaped.redrawn ?? []) {
    const made = after.shapes.filter((x) => x.annotation !== null && `${x.annotation.num} ${x.annotation.gen}` === key);
    if (made.length !== blocks.length) return `the appearance of annotation ${key} draws ${made.length} shapes, expected ${blocks.length}`;
    for (let k = 0; k < blocks.length; k++) {
      const [b, want] = [made[k]!, blocks[k]!];
      const eps = want.half + 1e-6 * Math.max(1, ...want.box.map(Math.abs));
      const inside = b.box[0] >= want.box[0] - eps && b.box[1] >= want.box[1] - eps && b.box[2] <= want.box[2] + eps && b.box[3] <= want.box[3] + eps;
      if (!inside || (b.fill !== null) !== want.fill || (b.stroke !== null) !== want.stroke) return `the appearance of annotation ${key} is not redrawn as planned`;
    }
  }
  const later = reshaped.redrawn?.size ? after.shapes.filter((x) => !repainted(x.annotation)) : after.shapes;
  const removed = before.shapes.filter((x, i) => dropped(x.annotation) || repainted(x.annotation) || borne.redrawn?.get(i)?.length === 0).length;
  if (later.length !== before.shapes.length - removed) return `${later.length} shapes, expected ${before.shapes.length - removed}`;
  for (let i = 0, j = 0; i < before.shapes.length; i++) {
    const a = before.shapes[i]!;
    const redrawn = borne.redrawn?.get(i);
    if (dropped(a.annotation) || repainted(a.annotation) || (redrawn && redrawn.length === 0)) continue;
    const b = later[j++]!;
    const paint = (x: { color: Color; alpha: number } | null, y: { color: Color; alpha: number } | null) => (x === null || y === null ? x === y : sameColor(x.color, y.color) && x.alpha === y.alpha);
    if (redrawn) {
      // 作り直した図形：色・切り抜きは元のまま。辺の端は、どれも書いた頂点で、書いた頂点は、どれも辺の端。範囲は、
      // 書いた頂点を囲む矩形
      const points = redrawn.flat();
      const scale = Math.max(1, ...points.map(Math.abs));
      const same = (u: number, v: number) => Math.abs(u - v) <= 1e-9 * scale;
      const has = (list: readonly number[], x: number, y: number) => {
        for (let k = 0; k + 1 < list.length; k += 2) if (same(list[k]!, x) && same(list[k + 1]!, y)) return true;
        return false;
      };
      let ok = executionAfter[a.execution] === b.execution && paint(a.fill, b.fill) && paint(a.stroke, b.stroke) && b.curves === 0 && a.throughText === b.throughText && a.hidden === b.hidden && boxes(undefined)(a.clip, b.clip);
      for (let k = 0; k + 1 < b.lines.length && ok; k += 2) ok = has(points, b.lines[k]!, b.lines[k + 1]!);
      for (let k = 0; k + 1 < points.length && ok; k += 2) ok = has(b.lines, points[k]!, points[k + 1]!);
      const [xs, ys] = [points.filter((_, k) => k % 2 === 0), points.filter((_, k) => k % 2 === 1)];
      ok &&= same(b.box[0], Math.min(...xs)) && same(b.box[1], Math.min(...ys)) && same(b.box[2], Math.max(...xs)) && same(b.box[3], Math.max(...ys));
      if (!ok) return `shape ${i} is not redrawn as planned`;
      continue;
    }
    const carried = borne.shapes.get(i);
    const pulled = borne.stretched?.get(i);
    if (pulled) {
      // 伸ばした図形：直線の辺の端は、境目より先にあれば、動いた分だけ先に。ほかは、元のまま。色・切り抜きも元のまま。
      // 運び手ごと送ってもいれば（上の段落の流れが送り、中の段落が伸ばす枠）、どの端も、その分だけ先（境目は、
      // 送る前の位置のもの）。切り抜きは、元のまま（動かない窓）か、運び手と一緒に動いたもの
      const { normal, level, by } = pulled;
      const [cx, cy] = carried ?? [0, 0];
      const same = (now: number, was: number) => Math.abs(was - now) <= 1e-9 * Math.max(1, Math.abs(was), Math.abs(by[0]), Math.abs(by[1]), Math.abs(cx), Math.abs(cy));
      let ok = executionAfter[a.execution] === b.execution && paint(a.fill, b.fill) && paint(a.stroke, b.stroke) && a.lines.length === b.lines.length && a.curves === b.curves && a.throughText === b.throughText && a.hidden === b.hidden && (boxes(undefined)(a.clip, b.clip) || (carried !== undefined && boxes(shift(carried))(a.clip, b.clip)));
      for (let k = 0; k + 1 < a.lines.length && ok; k += 2) {
        const far = a.lines[k]! * normal[0] + a.lines[k + 1]! * normal[1] >= level;
        ok = same(b.lines[k]!, a.lines[k]! + cx + (far ? by[0] : 0)) && same(b.lines[k + 1]!, a.lines[k + 1]! + cy + (far ? by[1] : 0));
      }
      // 範囲：それぞれの端は、元のままか、動いた分だけ先（曲線の制御点も、頂点と同じに動く）
      for (let k = 0; k < 4 && ok; k++) {
        const c = k % 2 === 0 ? cx : cy;
        ok = same(b.box[k]!, a.box[k]! + c) || same(b.box[k]!, a.box[k]! + c + by[k % 2]!);
      }
      if (!ok) return `shape ${i} is not stretched as planned`;
      continue;
    }
    const box = boxes(fitOf(a.annotation) ?? shift(carried));
    // 一緒に送った図形：切り抜きは、一緒に動いたものと、動かない窓の重なり。切り抜きの中に見える部分で比べる
    const clip = carried ? box(clipped(a.box, a.clip), clipped(b.box, b.clip)) : box(a.clip, b.clip);
    // （命令の番号は、状態を設定する命令を足すとずれるので比べない）
    if (executionAfter[a.execution] !== b.execution || !paint(a.fill, b.fill) || !paint(a.stroke, b.stroke) || !box(a.box, b.box) || !clip || a.lines.length !== b.lines.length || a.throughText !== b.throughText || a.hidden !== b.hidden)
      return `shape ${i} ${carried ? "is not where it was sent" : "changed"}`;
  }
  // 画像：数・範囲・不透明度・切り抜きが元のまま
  const kept = before.images.filter((x) => !dropped(x.annotation));
  if (after.images.length !== kept.length) return `${after.images.length} images, expected ${kept.length}`;
  for (let i = 0, j = 0; i < before.images.length; i++) {
    const a = before.images[i]!;
    if (dropped(a.annotation)) continue;
    const b = after.images[j++]!;
    const carried = borne.images.get(i);
    const box = boxes(fitOf(a.annotation) ?? shift(carried));
    const clip = carried ? (a.box === null || b.box === null ? a.box === b.box : box(clipped(a.box, a.clip), clipped(b.box, b.clip))) : box(a.clip, b.clip);
    if (executionAfter[a.execution] !== b.execution || a.kind !== b.kind || !box(a.box, b.box) || !clip || a.alpha !== b.alpha || a.throughText !== b.throughText || a.hidden !== b.hidden)
      return `image ${i} ${carried ? "is not where it was sent" : "changed"}`;
  }
  return null;
}
