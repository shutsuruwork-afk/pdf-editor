// 段落の編集と組み直し（Phase 4。設計は docs/decisions.md の 2026-12-06）。
//
// 段落（推定した段落）を、読む順の要素の列として見る：行の要素（セル・隙間。line.ts）を行の順につなぎ、行の間には
// 「行の切れ目」、段落の間には「段落の切れ目」を置く。編集は、この列の範囲を文字列で置き換えること（"\n" は段落の
// 切れ目）。置き換えた列を、段落の組みの形（行の幅の限り・そろえ方・字下げ・行送り）で行に組み直し、動いた字の
// 新しい位置を、書き戻し（patch.ts）に渡す。
//
// - 字は、元の命令に残したまま動かす。行の切れ目がどこに移っても、字の読む順は変わらないので、描く順（＝読む順）も
//   印つきコンテンツも元のまま。別の行へ動いた字は、書き戻しが行の行列を置いて描き、戻す。
// - 変えなくてよい行は変えない。元の行の切れ目は、次の語が入らなかった（幅の限りで決まった）切れ目か、入るのに
//   折った（作者が選んだ）切れ目。前者は、詰め直せば同じ所で切れる。後者は、消すまで保つ。だから、編集していない
//   行は組み直しても元と同じ行になり、同じ場所の同じ行は1字も書き換えない。
// - 幅は、元の字の幅と間隔（字詰め）で測る。両端ぞろえの段落だけ、語の間を元の広げ方に戻して測り、組んだ行の
//   語の間を広げ直す。
// - 改行するのは、語の区切り（空白・隙間・行の切れ目）と、和文の字の間（禁則つき）と、ハイフンの後ろ。新しく
//   ハイフンで分けることはしない。
// - 組んだ段落の形（幅の限り・そろえ方・字下げ・行送り・選んだ切れ目）は、呼ぶ側が覚えて、次の編集で渡す
//   （Composition）。組んだ結果の行から形を読み直すと、編集のたびに形が崩れていく：いちばん長い行が折り返されれば
//   幅の限りが狭まり、1行に縮めば字下げ・両端ぞろえを忘れ、選んだ切れ目は、行が端まで届いた時点で見分けられなくなる。
// - 編集の届かない行（編集した行の2つ前まで・編集の後ろで元の行の頭から始まる行）は、切れ目を元のままにする
//   （詰め直しても同じ所で切れるので、結果は同じ。詰め直さないのは、同じであることを計算の誤差に左右させないため）。

import type { FontGlyph, PdfFont } from "../font/font";
import { glyphAdvance, type Box, type PageShape, type PageText, type TextChar, type TextRun } from "../text/extract";
import { drawsNothing, type TextLayout, type Vector } from "../text/layout";
import { THIN } from "../text/rules";
import { findDecorations, redecorate, type DecorCandidate, type DecorChange, type DecorRect, type Decoration } from "./decor";
import { REDRAWN_KINDS } from "./annotations";
import { sameDigitPlace } from "./digit";
import { codeBytes, type FontEncoders } from "./encode";
import { clipped as seenBox, flowBelow, jointExceeds, jointShifts, lineCarry, type Flow, type FlowAnnotation, type FlowHome, type FlowOrigin, type FlowProp, type FlowRef, type FlowStop, type JointFlow, type JointShifts } from "./flow";
import { lineCore, paginate, sheetAt, sheetOffsets, type PageBody, type PageUnit } from "./pages";
import { subpaths, type PageGraphics } from "./graphics";
import { chooseModel, sameStyle } from "./script";
import { UNSPACED, charCorners, clipOverrun, elementText, encodeIn, inferAnchor, isSpace, keepEnds, penScale, runLeads, steadyLead, usualLead, wordLeads, type EditableLine, type LineCell, type LineElement, type PlannedEdit } from "./line";
import { EditError, type PlacedGlyph } from "./patch";

/** 行の中の位置：行（PageEditor.lines の番号）と、その行の境目（stops の番号） */
export interface Position {
  readonly line: number;
  readonly index: number;
}

/** 段落として組み直せない理由 */
export type ReflowProblem =
  | "locked" // 段落に、編集できない行がある
  | "container" // 段落の字が、複数のコンテンツ（ページとフォームなど）にまたがる
  | "direction" // 段落の行の向きがそろっていない
  | "clip" // 動かした先で、字が切り抜かれる（行ごとに切り抜いて描いた文書など）
  | "size" // 字の大きさの違う段落（柱・見出しと本文）どうしを、段落の切れ目を消してつなぐことになる
  | "decor"; // 字に付いた飾り（外観を持つ注釈）を、字と一緒に動かせない（外観を作り直せない注釈の四角が、2つ以上になる）

/** 組み直した後の行 */
export interface ComposedLine {
  readonly direction: Vector;
  /** ベースライン（行送りの向きの座標）と、字の範囲（行の向きの座標） */
  readonly baseline: number;
  readonly start: number;
  readonly end: number;
  /** 組み直した後の段落の番号（編集した範囲の中で、0 から） */
  readonly paragraph: number;
  /** 文書の元の行の場所でない（この編集か、前の編集で、段落の下に足した行） */
  readonly added: boolean;
  /** 字がない（空の段落） */
  readonly empty: boolean;
  /** 後ろの行の切れ目が、次の語が入るのに折ったもの（作者が選んだ切れ目。両端ぞろえでは、組みが選んだ切れ目） */
  readonly chosen: boolean;
  /** 語の間の広げ方（ふつうの幅の何倍にして組んだか。両端ぞろえのほかは 1） */
  readonly stretch: number;
  /** 行の字：元からある字（書き戻す前のページの chars の番号）と、新しく入れた字（patches の中の字） */
  readonly chars: readonly number[];
  readonly placed: readonly PlacedGlyph[];
}

/** 段落の組みの形 */
export interface ParagraphShape {
  /** そろえ方：始まり・終わり・中央・両端 */
  readonly align: "start" | "end" | "center" | "justify";
  /** 最初の行の始まり − 2行目からの始まり（字下げは正、ぶら下げは負） */
  readonly indent: number;
  /** 行送り（ベースラインの間隔） */
  readonly pitch: number;
  /**
   * 行の幅の限り。始まりぞろえ・両端ぞろえでは、2行目からの始まりから行の終わりまで。終わりぞろえ・中央ぞろえでは
   * 行の幅。分からなければ null（折り返さない）
   */
  readonly measure: number | null;
  /**
   * 次の行の語を引き上げてよい幅の限り（measure と同じ測り方）。元の組みと食い違わない限りが1つに決まらないとき
   * （中央・終わりぞろえ）、measure はその上の端（行が広がっても、ここまでは折り返さない）で、これは下の端（いちばん
   * 長い行の幅：行が縮んでも、この内に入る語だけを上げる）。どちらも、迷う範囲では組みを動かさない向き。null なら measure
   */
  readonly pull?: number | null;
  /**
   * 始まりぞろえ：限り（measure）の外へはみ出していた元の行の、場所（ベースライン）と終わり（インクの終わり）。その
   * 場所の行は、元の行の終わりまで使ってよい（元の文書がそう組んでいた幅：そこを段の幅に詰めると、段落が伸びて、
   * 後ろのものを送ることになる）。ほかの行の限りは measure
   */
  readonly overrun?: readonly (readonly [baseline: number, end: number])[];
  /** 語の間の、ふつうの幅（両端ぞろえでは、広げる前の幅） */
  readonly space: number;
  /**
   * 字と字の間の、ふつうの間隔（元の段落の全体で測った字詰めの中央値：line.ts の usualLead）。打った字は数えない：
   * 字の位置を画素に丸めた文書では、間隔が2つの値に分かれ、1字打つだけで中央値が入れ替わる（打つ順で組みが変わる）。
   * 覚えた形にないとき（この値を持つ前に覚えたもの）は、今の行で測る
   */
  readonly lead?: number;
  /** 段落が、語の間に空白の字を描いているか（描いていなければ、隙間で空ける） */
  readonly spaceGlyph: boolean;
  /** 両端ぞろえ：語の間を、ふつうの幅の何倍まで詰めてよいか（元の行でいちばん詰めた行の倍率。1 以下） */
  readonly shrink: number;
  /**
   * 両端ぞろえ：組みが選んだ切れ目（次の語が、詰めれば入るのに折った所）を保つのは、その行の語の間が、ふつうの幅の
   * この倍までに収まるとき（元の行でいちばん広げた行の倍率。1 以上）。超えるなら、後ろの語を引き上げる
   */
  readonly loose: number;
}

/**
 * 組み直した段落の、覚えておく形：組みの形と、行ごとの「後ろの切れ目は選んだもの」・語の間の広げ方・「足した行」
 * （行の数だけ）。広げ方は、描かれた行から読み直すと、組んだときの値に戻らない（行の語の間の中央値から求める
 * ので、行にどの語があるかで変わる）：覚えた値を使えば、語の間の広げる前の幅が、次の編集でも同じになる。
 * 足した行（文書の元の行の場所でない行）は、覚えておいて、編集のたびに、ほかのものに重なっていないかを見る
 */
export interface Composition {
  readonly shape: ParagraphShape;
  readonly chosen: readonly boolean[];
  readonly stretch: readonly number[];
  readonly added: readonly boolean[];
  /**
   * 両端ぞろえ：組みが選んだ切れ目のうち、今は行の中にあるもの（前の行から語が送られてきて、行がそこで終わらなく
   * なった）。切れ目のすぐ前の字（ページの chars の番号。空白の字で空けていれば、その空白）で覚える。行の中に
   * 溶けた切れ目は、文書には残らない：覚えておけば、その後ろで折った行が、また収まるようになったときに、そこで折る
   * （1字ずつ打っても、まとめて入れても、同じ組みになる）
   */
  readonly prefer: readonly number[];
  /**
   * 元の行（この段落を続けて直す前の文書の行）でない行にある字と、その元の行のベースライン。次の行の語を引き上げてよい
   * 幅（ParagraphShape.pull）は、元の行より後ろの行から上げる語に掛かる：その語が、前の編集で今の行へ上がっていても
   * （行が短くなったときに上げて、その後に行が伸びた）、元の行で見る。今の文書の行で見ると、1字ずつ打ったときと、
   * まとめて入れたときで組みが変わる（#15）。字は、覚えたときのページの chars の番号
   */
  readonly origins?: readonly (readonly [char: number, baseline: number])[];
  /**
   * 字（行の頭の字。ページの chars の番号）の、元の文書での場所：行のベースラインと始まり・行の中の要素の番号・すぐ前の
   * 字との字間。元の行で隣り合っていた字どうしは、行が組み変わっても、元の字間で並べる（途中の編集で分かれて、また
   * 並んでも：1字ずつ打っても、まとめて入れても同じ組み。監査役の pdf-editor#26）
   */
  readonly anchors?: readonly (readonly [char: number, baseline: number, start: number, k: number, lead: number])[];
  /**
   * 段落の場所：続けて直す前の文書で、段落の行があった帯（行のベースライン・字の始まりと終わり・上下）。伸びた行が、
   * 元はこの段落の場所だった所（下地の面・下線）にかかっても、新しく重なったのではない（grownRoom）。途中の編集で
   * 行が分かれて字が場所を離れても、元の場所で見る：1字ずつ打っても・消して戻しても、まとめて入れても同じ判定
   * （監査役の pdf-editor#50）
   */
  readonly homes?: readonly HomeBand[];
  /**
   * 段落の場所に元からかかっていたほかの行（読んだ行の帯）。伸びた所の検査は、これらの行の中にある行を、新しく重なった
   * とは見ない。行の読み方は編集のたびに読み直すので、続けて直すうちに、元は段落の場所にかかる1行だった字が、場所に
   * かからない別の行に分かれることがある：元の行の帯で見る（監査役の pdf-editor#51：perf_text_labels の重なる札）
   */
  readonly neighbors?: readonly HomeBand[];
}

/** 段落の場所の帯：ベースライン・字の始まり・終わり・上・下（行の向きと行送りの向きの座標） */
export type HomeBand = readonly [baseline: number, start: number, end: number, ascent: number, descent: number];

/**
 * 覚えた流れ：段落の後ろに続くものを送ったときの、流れの始まり（送る前の配置で読んだもの）と、層ごとの、今までに
 * 送ってある長さ・送ったもの。段落を直している間、流れは、送ってあるものを元の位置に戻した配置で、同じ始まりから
 * 読む：何が続き、どの層で動くかは、送った後の配置にも、段落の今の形（行の幅・行の数）にもよらない。送る長さは、
 * 段落の下の端だけで決まる（打って消せば、元の位置に戻る）。
 *
 * 層の床と下の端も、覚えたものを使う（steadied）：動かないものの読み方（行・段落の推定）が、送った先の字で
 * 変わっても、送る長さの式は変わらない。
 *
 * 覚えは、ページのすべての段落のものを持ち続ける（ページの流れの帳簿：PageEditor.flows）。床のある流れでは、
 * 2つの段落の送りは足し算にならない：ものごとの動きは、帳簿の流れのすべてと、それぞれの段落の落ち着いた下の端から、
 * まとめて決める（flow.ts の jointShifts）。元の配置は、すべての流れが送ったものを戻し、伸び縮みしたほかの段落を
 * 元の範囲に収めた配置（jointHome）。まとめて決められないとき・読み直した流れの層のものが覚えと合わないとき
 * （flowMatches）は、この段落の覚えだけで読み、それも合わなければ、覚えを捨てて、今の配置から読む
 */
export interface FlowMemory {
  /**
   * 流れの始まり（元の位置での範囲）。own は、覚えてから今までに、直した段落の行だったもの（今の段落の行と合わせて
   * 使う：改行で分けた段落の前の部分は、後ろの部分を直すときにも、流れの始まりの側）
   */
  readonly origin: FlowOrigin;
  /** 送る前の、段落の最後の行のベースラインと、その下の端までの長さ */
  readonly rest: number;
  readonly descent: number;
  /**
   * 今の、落ち着いた最後の行のベースライン（元の位置の座標：上の段落の流れに送られた分は含まない）。ページの
   * 配置は、覚えた流れのすべての、元の配置で読んだ層と、この値だけで決まる（flow.ts の jointShifts）
   */
  readonly settled: number;
  /** 元の位置での、下の限り・それを決めたもの・その名前（Flow と同じ） */
  readonly limit: number;
  readonly stop: FlowStop;
  readonly limitOf: FlowRef | "origin" | null;
  /**
   * 層ごとの、送ってある長さ（行送りの向き。下へが正。この流れから見た長さ：層のものが、もっと近い段落の流れにも
   * 入っていれば、そちらが決める）と、送ったもの：行（lines の番号）・図形と画像（PageText の番号）・注釈
   * （annotations() の番号）
   */
  readonly tiers: readonly FlowMemoryTier[];
}

export interface FlowMemoryTier {
  readonly by: number;
  /**
   * 元の位置での、層の床（と、それを作るもの）・層のものの下の端・切り抜きの窓の中で上へ・下へ動かせる長さ（送る
   * 長さの式は、これで決まる）
   */
  readonly floor: number;
  readonly props: readonly FlowProp[];
  readonly slack: number;
  readonly bottom: number;
  readonly up: number;
  readonly down: number;
  /** 行（字を書き換えて送るものと、図形・画像の運び手が運ぶもの borne。borne は lines にも入る） */
  readonly lines: readonly number[];
  readonly borne: readonly number[];
  readonly shapes: readonly number[];
  readonly images: readonly number[];
  readonly annotations: readonly number[];
  /** 伸ばした図形（PageText の番号）と、境目（FlowTier.stretched と同じ） */
  readonly stretched: readonly { readonly shape: number; readonly level: number }[];
}

/** ページの、覚えた流れの1つ：覚えを持つ項目の名前（DocumentEditor の、覚えた組みの番号）と、その段落（paragraphs の番号。なければ -1） */
export interface FlowEntry {
  readonly key: number;
  readonly paragraph: number;
  readonly memory: FlowMemory;
}

/**
 * 元の位置で読み直した流れ flow が、覚え memory のとおりか：同じ数の層に、同じ行（字のあるもの）・図形・画像・注釈が
 * 入る。lines は、今の行
 */
export function flowMatches(page: Pick<ParagraphPage, "lines" | "graphics">, flow: Flow, memory: FlowMemory): boolean {
  if (flow.tiers.length !== memory.tiers.length) return false;
  const graphics = page.graphics?.(memory.origin.execution) ?? null;
  const inked = (i: number) => page.lines[i]?.elements.some((e) => e.kind === "cell") ?? false;
  const same = (a: readonly number[], b: readonly number[]) => {
    const set = new Set(a);
    return set.size === new Set(b).size && b.every((i) => set.has(i));
  };
  return flow.tiers.every((tier, k) => {
    const m = memory.tiers[k]!;
    return (
      same([...tier.lines, ...tier.borne].filter(inked), m.lines.filter(inked)) &&
      same(tier.graphics.flatMap((g) => graphics?.carriers[g]?.shapes ?? []), m.shapes) &&
      same(tier.graphics.flatMap((g) => graphics?.carriers[g]?.images ?? []), m.images) &&
      same(tier.stretched.map((x) => x.shape), m.stretched.map((x) => x.shape)) &&
      same(tier.annotations, m.annotations)
    );
  });
}

/**
 * ページを分けてあるページ（pages.ts）の、続きのページにあるもの（行・図形・画像）の、そのページのずれ：流れを、
 * 元の位置に戻した配置で読むとき、切り抜きの窓の中で動かせる長さを、ページでの位置のものに戻す（FlowHome.sheets）。
 * 分けていなければ null
 */
export function sheetHomes(page: Pick<ParagraphPage, "lines" | "text" | "paging">): NonNullable<FlowHome["sheets"]> | null {
  const paging = page.paging?.();
  if (!paging || paging.offsets.length < 2) return null;
  const [lines, shapes, images] = [new Map<number, number>(), new Map<number, number>(), new Map<number, number>()];
  const note = (to: Map<number, number>, i: number, sheet: number) => sheet !== 0 && to.set(i, paging.offsets[sheet] ?? 0);
  page.lines.forEach((_, i) => note(lines, i, paging.line(i)));
  page.text.shapes.forEach((_, i) => note(shapes, i, paging.shape(i)));
  page.text.images.forEach((_, i) => note(images, i, paging.image(i)));
  return { lines, shapes, images };
}

/** 読み直した流れ flow（flowMatches で覚えと合うもの）の、層の床・下の端・上へ動かせる長さを、覚えたものにする */
export function steadied(flow: Flow, memory: FlowMemory): Flow {
  return { ...flow, tiers: flow.tiers.map((tier, k) => ({ ...tier, floor: memory.tiers[k]!.floor, props: memory.tiers[k]!.props, slack: memory.tiers[k]!.slack, bottom: memory.tiers[k]!.bottom, up: memory.tiers[k]!.up })) };
}

/**
 * 段落の行 own のうち、流れの始まりの欄（origin の start 〜 end：行の向きの範囲）にある行。段をまたぐ段落（前の欄から
 * 続いて、この欄で終わる）は、前の欄の行が、ほかの段落の流れに送られても、流れの始まり（段落の終わり）は動かない：
 * 「段落ごと送られている」か（flow.ts の JointFlow.own）は、終わりの欄の行で決める。行の向きの位置は、送っても
 * 変わらない（どの段落を先に直したかに、よらない）
 */
export function flowTail(lines: readonly EditableLine[], origin: Pick<FlowOrigin, "start" | "end" | "size">, own: Iterable<number>): number[] {
  const fit = 1e-3 * origin.size;
  return [...own].filter((i) => {
    const stops = lines[i]?.stops;
    if (!stops || stops.length === 0) return true;
    const middle = (stops[0]! + stops[stops.length - 1]!) / 2;
    return middle >= origin.start - fit && middle <= origin.end + fit;
  });
}

/** 覚えた流れを、まとめて送る長さを決める形（flow.ts の JointFlow）にする。lines は、ページの行 */
export function jointOf(memory: FlowMemory, lines: readonly EditableLine[]): JointFlow {
  return { cut: memory.origin.bottom, bottom: memory.settled + memory.descent, own: flowTail(lines, memory.origin, memory.origin.own), tiers: memory.tiers, limit: memory.limit, stop: memory.stop, limitOf: memory.limitOf };
}

/**
 * ページの覚えた流れ memories の、送ってあるものの動き（flowBelow に渡す。元の配置は、これを引いたもの）。except の
 * ほかの段落は、元の範囲にあるものとして読む。まとめて決められなければ null
 */
export function jointHome(lines: readonly EditableLine[], memories: readonly FlowMemory[], except: FlowMemory | null = null, waiting: readonly WaitingParagraph[] = [], own: ReadonlySet<number> = new Set()): FlowHome | null {
  const shifts = jointShifts(memories.map((m) => jointOf(m, lines)));
  if (!shifts) return null;
  const skip = new Set([...own, ...memories.flatMap((m) => [...m.origin.own])]);
  return { lines: shifts.lines, shapes: shifts.shapes, images: shifts.images, annotations: shifts.annotations, stretched: shifts.stretched, extents: [...memories.filter((m) => m !== except).map((m) => ({ lines: m.origin.own, start: m.origin.start, end: m.origin.end, bottom: m.origin.bottom })), ...waitingHome(waiting, shifts.lines, skip)] };
}

/** 覚えた流れの、送ってあるものの動き（flowBelow に渡す） */
export function flowHomeOf(memory: FlowMemory): FlowHome {
  const home = { lines: new Map<number, number>(), shapes: new Map<number, number>(), images: new Map<number, number>(), annotations: new Map<number, number>(), stretched: new Map<number, { level: number; by: number }>() };
  for (const tier of memory.tiers) {
    if (tier.by === 0) continue;
    for (const x of tier.stretched) home.stretched.set(x.shape, { level: x.level, by: tier.by });
    for (const i of tier.lines) home.lines.set(i, tier.by);
    for (const i of tier.shapes) home.shapes.set(i, tier.by);
    for (const i of tier.images) home.images.set(i, tier.by);
    for (const i of tier.annotations) home.annotations.set(i, tier.by);
  }
  return home;
}

/**
 * 場所を待っている段落（足したままの行が、後ろを送る場所を待っている。覚えた流れは、ないこともある）：段落の行
 * （lines の番号）と、落ち着いた行の範囲（今の位置）
 */
export interface WaitingParagraph {
  readonly lines: ReadonlySet<number>;
  readonly start: number;
  readonly end: number;
  readonly bottom: number;
  /**
   * 行を残したときに読んだ流れ（覚えた流れのない段落：落ち着いた行が、元のまま。送る長さは、どの層も 0）。場所が
   * 空いて落ち着かせるときは、この流れが、今も同じに読めることを確かめる（planParagraphEdit の follow）
   */
  readonly memory?: FlowMemory | null;
}

/** 段落の行 lines のうち、落ち着いた行 settled（上から）の範囲（WaitingParagraph）。落ち着いた行がなければ null */
export function waitingExtent(lines: readonly number[], settled: readonly EditableLine[]): WaitingParagraph | null {
  const last = settled[settled.length - 1];
  if (!last) return null;
  return { lines: new Set(lines), start: Math.min(...settled.map((l) => l.stops[0] ?? 0)), end: Math.max(...settled.map(inkEnd)), bottom: last.baseline + last.descent };
}

/**
 * ほかの段落の流れを読むときの、場所を待っている段落 waiting の、元の範囲（FlowHome.extents）：足したままの行は、
 * 場所を持たないものとして読む（足した行が下のものに重なっていても、ほかの段落の流れの読みは、足す前と同じ）。
 * sent は、送ってある行の、元の位置からの動き（段落が、ほかの段落の流れに送られていれば、範囲も戻す）。skip の行を
 * 持つ段落（いま直している段落・覚えた流れのある段落：流れの始まりとして、もう範囲がある）は除く
 */
export function waitingHome(waiting: readonly WaitingParagraph[], sent: ReadonlyMap<number, number> | null, skip: ReadonlySet<number>): NonNullable<FlowHome["extents"]> {
  const out: { lines: ReadonlySet<number>; start: number; end: number; bottom: number }[] = [];
  for (const w of waiting) {
    if ([...w.lines].some((i) => skip.has(i))) continue;
    // 段落の行の動き（行によって違えば、多いほう）
    const counts = new Map<number, number>();
    for (const i of w.lines) {
      const v = sent?.get(i);
      if (v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    let [frame, count] = [0, 0];
    for (const [v, c] of counts) if (c > count) [frame, count] = [v, c];
    out.push({ lines: w.lines, start: w.start, end: w.end, bottom: w.bottom - frame });
  }
  return out;
}

/** 組み直しに使う、ページの読み取り（PageEditor が持つもの） */
/** 後ろへ送ったかたまり（ページの画の、この矩形を by だけ移すと、送った後の画になる） */
export interface MovedBlock {
  readonly quad: readonly [Vector, Vector, Vector, Vector];
  readonly by: Vector;
  /**
   * 伸ばした・縮めた図形（表の欄・枠）の下の部分を含むかたまり。伸ばした（longer）なら、かたまりが動いた跡（送る前の
   * 上の端から、送った先の上の端まで）に、切れ目をまたぐ辺・地の色が続く：その画は、from の帯（送る前のページの画の
   * 中の四角。かたまりの幅を、端から端まで、行の向きにすき間なく分ける）を行の向きに横切る1行と同じ。帯を取れな
   * ければ from は null（跡の画は、描き直すまで分からない）。縮めたなら、跡には、かたまりの先（下）にあった画が続く
   */
  readonly stretch?: { readonly longer: boolean; readonly from: readonly (readonly [Vector, Vector, Vector, Vector])[] | null };
}

/**
 * 字と一緒に動かす飾り（段落の中の下線・取り消し線・地の色・リンクの範囲。decor.ts）：
 * - shapes：作り直す図形（PageText の shapes の番号）→ 経路の部分ごとの、手本（今の経路の部分の番号）と頂点（ユーザー
 *   空間）。空なら、経路ごと消す（飾りの字が、1つも残らない）
 * - annotations：範囲を替える注釈（annotations() の番号）→ 範囲の四角（x y を4つずつ）。空なら、注釈を消す
 * - drawn：見える飾り（図形）の、編集の前と後の範囲（線の太さを含む、ユーザー空間の四角）。画面の即時の映しが使う
 * - left：字と一緒に動かせなかった飾りの数（切り抜きの外へ出る・外観を持つ注釈が、行をまたぐ：いちばん長い部分へ
 *   だけ動かした）
 * - kept：字に付いている飾り（この編集の前の番号。消すもの・動かせずに残したものを除く）と、飾りの字のうち、覆えな
 *   かったもの（beyond。字は、書き戻した後の探し方で）：次の編集へ覚える（DecorMemory）
 */
export interface PlannedDecor {
  readonly shapes: ReadonlyMap<number, readonly { readonly like: number; readonly points: readonly number[] }[]>;
  readonly annotations: ReadonlyMap<number, readonly (readonly number[])[]>;
  readonly drawn: readonly { readonly shape: number; readonly from: readonly (readonly [Vector, Vector, Vector, Vector])[]; readonly to: readonly (readonly [Vector, Vector, Vector, Vector])[] }[];
  readonly left: number;
  /** 外観を、新しい四角に合わせて作り直す注釈（annotations() の番号。annotations にある四角で描く） */
  readonly redrawn: ReadonlySet<number>;
  /**
   * ページを分けてあるページで、作り直す飾りの、載るページのずれ（行送りの向きの長さ。元のページのものは、持たない）：
   * shapes・annotations の頂点は、縦に続く1枚の上のもの。ページでの位置は、ずれを引いたもの（書き戻しが引く）
   */
  readonly lift: { readonly shapes: ReadonlyMap<number, number>; readonly annotations: ReadonlyMap<number, number> };
  readonly kept: {
    readonly shapes: readonly number[];
    readonly annotations: readonly number[];
    readonly beyond: readonly { readonly kind: "shape" | "annotation"; readonly index: number; readonly chars: readonly { readonly placed?: PlacedGlyph; readonly char?: number }[] }[];
    /** 段落の終わりの、元は飾りのなかった空白（decor.ts の bare。字は、書き戻した後の探し方で） */
    readonly bare: readonly { readonly placed?: PlacedGlyph; readonly char?: number }[];
  };
}

const NO_DECOR: PlannedDecor = { shapes: new Map(), annotations: new Map(), drawn: [], left: 0, redrawn: new Set(), lift: { shapes: new Map(), annotations: new Map() }, kept: { shapes: [], annotations: [], beyond: [], bare: [] } };

/**
 * 覚えた飾り（decor.ts）：段落を組み直したときに、字に付いていた図形（PageText の shapes の番号）・注釈（annotations()
 * の番号）と、飾りの字のうち、いま覆っていないもの（ページの chars の番号）。覚えのある段落の行には、覚えた飾りだけが付く
 */
export interface DecorMemory {
  readonly shapes: readonly number[];
  readonly annotations: readonly number[];
  readonly beyond: readonly { readonly kind: "shape" | "annotation"; readonly index: number; readonly chars: readonly number[] }[];
  /** 段落の終わりの、元は飾りのなかった空白（ページの chars の番号。decor.ts の bare）：後ろに飾りの字が続くときだけ、飾りが掛かる */
  readonly bare?: readonly number[];
}

export interface ParagraphPage {
  readonly text: PageText;
  readonly layout: TextLayout;
  readonly lines: readonly EditableLine[];
  /** 段落ごとの行（lines の番号。読む順で、続き番号） */
  readonly paragraphs: readonly (readonly number[])[];
  readonly bounds: readonly [number, number, number, number];
  /** ページにある語（小文字）。行の終わりのハイフンを、つないだときに消してよいかを決める */
  vocabulary(): ReadonlySet<string>;
  /** 段落（paragraphs の番号）を前に組み直したときの形。覚えていなければ null（行から読む） */
  composition?(paragraph: number): Composition | null;
  /** どのページにも同じ所にある行（柱・ページ番号。lines の番号）：後ろを送るときに、動かさない */
  pinned?(): ReadonlySet<number>;
  /** 画像（text.images の番号）が、紙面の範囲 area に何も描かないと分かるか（透明な余白・抜いてある所） */
  imageClear?(image: number, area: Box): boolean;
  /** ページの注釈：後ろを送るときに、流れのものとして扱う */
  annotations?(): readonly FlowAnnotation[];
  graphics?(execution: number): PageGraphics | null;
  /** 動かさない図形・画像（どのページにも同じ所にあるもの。graphics(execution) の運び手の番号） */
  pinnedGraphics?(execution: number): ReadonlySet<number>;
  /** 段落（paragraphs の番号）の、覚えた流れ（なければ null：今の配置から読む） */
  flowMemory?(paragraph: number): FlowMemory | null;
  /** ページの、覚えた流れのすべて（送った行は、今の lines の番号で） */
  flows?(): readonly FlowEntry[];
  /** 場所を待っている段落 */
  waiting?(): readonly WaitingParagraph[];
  /** 段落（paragraphs の番号）の、覚えた飾り（まだ組み直していない段落は null：今の配置から読む） */
  decorMemory?(paragraph: number): DecorMemory | null;
  /** ページ分け（pages.ts）。なければ・null なら、ページを分けない（流れは、ページの下で止まる） */
  paging?(): PagePaging | null;
  /** ページを分けてあるページ：字の載るページのずれ − その字の命令の切り抜きを移してあるずれ（flow.ts の FlowPage） */
  clipLift?(char: number): Vector | null;
  /**
   * 行 line を、行の中の編集（PageEditor.replace）の計画 plan で書き換えると、伸びた所がほかのものに重なる・ページの
   * 外へ出るので断られるか。キャレットの見本（view.ts の caretRoom）が、編集と同じ判定を使う
   */
  lineRefused?(line: number, plan: PlannedEdit): boolean;
}

/**
 * ページ分けに要るもの（pages.ts）。行・字・図形・画像・注釈の位置は、どれも、縦に続く1枚の上のもの（続きのページの
 * ものは、そのページのずれだけ、行送りの向きへ移してある）
 */
export interface PagePaging {
  /**
   * 本文の範囲（行送りの向き normal の位置：上の端・下の端）。読めなければ・ページを分けてある向きと違えば null
   */
  body(normal: Vector): PageBody | null;
  /** 今の、ページごとのずれ（[0] は元のページ：0）と、そのベクトル（ユーザー空間） */
  readonly offsets: readonly number[];
  vector(sheet: number): Vector;
  /** 今、載っているページ（0 は元のページ）：行（lines の番号）・字・図形・画像（PageText の番号）・注釈 */
  line(index: number): number;
  char(index: number): number;
  shape(index: number): number;
  image(index: number): number;
  annotation(index: number): number;
}

/** 計画の、ページ分け：編集の後の、ページごとのずれと、ものの載るページ（番号は、編集の前のもの） */
export interface PlannedSheets {
  readonly normal: Vector;
  /** 本文の範囲（ページを分け直していなければ null：前からのまま） */
  readonly body: PageBody | null;
  readonly offsets: readonly number[];
  /** 組んだ行（ParagraphPlan.lines と同じ並び）ごとの、載るページ */
  readonly rows: readonly number[];
  /** 字（PageText の番号。組んだ行の字は、rows が決める）ごとの、載るページ */
  readonly chars: ArrayLike<number>;
  /** 続きのページに載る、図形・画像（PageText の番号）・注釈 → ページ */
  readonly shapes: ReadonlyMap<number, number>;
  readonly images: ReadonlyMap<number, number>;
  readonly annotations: ReadonlyMap<number, number>;
  /** 注釈・図形と画像の運び手の、ページでの動き（annotations・graphics は、縦に続く1枚の上の動き）。書き戻しは、こちらを使う */
  readonly moves: { readonly annotations: ReadonlyMap<number, readonly [number, number]>; readonly graphics: ReadonlyMap<number, readonly [number, number]> };
}

export interface ParagraphPlan {
  /** 組み直せない理由。あれば、ほかの項目は空（呼ぶ側は、行の中の編集に切り替えるか、断る） */
  readonly problem: ReflowProblem | null;
  /** 書き換える命令の実行と、新しい字の並び（空なら、文書に書くことはない） */
  readonly patches: Map<TextRun, PlacedGlyph[]>;
  /** 入れられなかった字と、それを持たない書体（planLineEdit と同じ） */
  readonly rejected: string[];
  readonly missing: ReadonlyMap<PdfFont, readonly string[]>;
  /** 編集後のキャレット（ユーザー空間の点。ベースラインの上） */
  readonly caret: Vector;
  /**
   * キャレットのある行（lines の番号）と、その行の中で、キャレットの前にある要素の数。点だけでは決まらないとき
   * （語の間を詰めた行では、空白の字の送りの終わりと、次の字の終わりが、同じ所に来る）に、境目を選ぶのに使う
   */
  readonly caretAt: { readonly line: number; readonly index: number };
  /** 編集した範囲の段落の、組み直した後の行（読む順） */
  readonly lines: readonly ComposedLine[];
  /** 組み直した後の段落（lines の paragraph の番号）ごとの、組みの形 */
  readonly shapes: readonly ParagraphShape[];
  /** 組み直した後の段落ごとの、行の中にある「組みが選んだ切れ目」のすぐ前の字（Composition.prefer。last と同じ表し方） */
  readonly prefer: readonly (readonly { readonly placed?: PlacedGlyph; readonly char?: number }[])[];
  /** 組み直した後の段落ごとの、元の行でない行にある字と、その元の行のベースライン（Composition.origins。prefer と同じ表し方） */
  readonly origins: readonly (readonly { readonly ref: { readonly placed?: PlacedGlyph; readonly char?: number }; readonly baseline: number }[])[];
  /** 組み直した段落の場所（Composition.homes）：前に覚えたもの、なければこの編集の前の行の帯 */
  readonly homes: readonly HomeBand[];
  /** 段落の場所に元からかかっていたほかの行の帯（Composition.neighbors）：前に覚えたもの、なければこの編集の前に読んだもの */
  readonly neighbors: readonly HomeBand[];
  /** 組み直した後の段落ごとの、字の元の文書での場所（Composition.anchors。prefer と同じ表し方） */
  readonly anchors: readonly (readonly { readonly ref: { readonly placed?: PlacedGlyph; readonly char?: number }; readonly at: Anchor }[])[];
  /**
   * 終わりに続く、空の段落の数：文書には書けない（字のない行は描けない）。呼ぶ側が覚えておき、続けて入れる文字列の
   * 前に、その数の "\n" を付けて、anchor の位置に入れる
   */
  readonly open: number;
  /** 空の段落の手前の、最後の字の終わり（ユーザー空間の点） */
  readonly anchor: Vector;
  /** この編集で足した行の数と、足した行（前の編集で足したものも）のうち後ろを送れていないものが、ほかの字や図形に重なるか */
  readonly added: number;
  readonly overlap: boolean;
  /** 足した行（前の編集で足したものも）が、ページの範囲に収まっていない：描いても、見えないか切れる */
  readonly outside: boolean;
  /** 見えていた字が、元からページの外へ出ている行の見えない所へ移るか、後ろの行として送られて、見えなくなる。outside も立つ（#70） */
  readonly lost: boolean;
  /**
   * 後ろに続くものを送った長さ（行送りの向き。下へが正、送っていなければ 0。層ごとに違うときは、いちばん大きいもの）と、
   * 送った行（lines の番号 → 送った長さ。patches に入っている）。足した行の後ろを送りきれなかったときは、流れを
   * 止めたもの
   */
  readonly sent: number;
  readonly carried: ReadonlyMap<number, number>;
  /** 一緒に送る注釈（page.annotations() の番号）→ 送る向きと長さ（ユーザー空間） */
  readonly annotations: ReadonlyMap<number, readonly [number, number]>;
  /**
   * 一緒に送る図形・画像（page.graphics(実行) の運び手の番号）→ 送る向きと長さ（ユーザー空間）と、それが運ぶ行
   * （フォームの中の字の行。lines の番号 → 行送りの向きに送る長さ。字を描く命令は書き換えない）
   */
  readonly graphics: ReadonlyMap<number, readonly [number, number]>;
  readonly borne: ReadonlyMap<number, number>;
  /**
   * 伸ばす図形（PageText の shapes の番号）→ 境目（行送りの向きの位置：これより下の頂点を動かす）と、動かす長さ
   * （行送りの向き。下へが正）
   */
  readonly stretched: ReadonlyMap<number, { readonly level: number; readonly by: number }>;
  /**
   * 送ったかたまり：見えるものを囲む矩形（編集の前の位置。ユーザー空間の4点）と、送る向きと長さ。矩形の中に見える
   * ものは、すべて同じだけ動く
   */
  readonly moved: readonly MovedBlock[];
  readonly stop: FlowStop | null;
  /**
   * ページ分け（pages.ts）：編集の後の、ページごとのずれと、ものの載るページ。ページを分けていない（編集の前も
   * 後も、すべてが元のページにある）なら null。carried・borne・annotations・graphics・stretched・lines・caret は、
   * 縦に続く1枚の上の位置と動き。patches の字の位置と、sheets.moves は、ページでのもの
   * （1枚の上の動き −（ずれの変わった分））
   */
  readonly sheets: PlannedSheets | null;
  /** 字と一緒に動かす飾り（decor.ts） */
  readonly decor: PlannedDecor;
  /**
   * 後ろに続くものを読んだ（段落の下の端が動いた）ときの、次の編集へ覚える流れ（行は、この版の lines の番号。
   * すべて元の位置に戻っていれば null：覚えない）と、段落の、落ち着いた最後の行のベースライン、元の下の端より
   * 先で落ち着いた行の数（rows。縮んだときは 0）。流れを読まなかった編集では、項目ごと null（前の覚えを、
   * そのまま持ち越す）
   */
  readonly flow: {
    readonly memory: FlowMemory | null;
    readonly settled: number;
    readonly rows: number;
    /**
     * ページの、ほかの段落の覚えた流れ（FlowEntry.key）→ この編集の後の、層ごとの送ってある長さ。入っていない
     * 流れは、もう成り立たない（まとめて決められなかった・この編集が、今の配置から読み直した）：捨てる
     */
    readonly others: ReadonlyMap<number, readonly number[]>;
    /** 段落の、落ち着いた下の端が上がった（場所が空いた：ほかの段落の、待っている行が落ち着けるかもしれない） */
    readonly freed: boolean;
    /**
     * 落ち着かせる行を、数の限り（options.rows：送ると読み方が変わると分かって、やり直すとき）で止めた。残した行は、
     * 場所が空いても落ち着かせない（この段落を直すときに、確かめ直す）
     */
    readonly capped: boolean;
    /**
     * 場所がなくて行を残し、覚える流れもない（落ち着いた行は、元のまま）とき：読んだ流れ（送る長さは 0）。場所が
     * 空いたら、同じ流れが読めることを確かめて、落ち着かせる（WaitingParagraph.memory）
     */
    readonly left: FlowMemory | null;
    /** 流れを、この段落の覚え（か、行を残したときの流れ：options.follow）で読めた（今の配置から読み直していない） */
    readonly resumed: boolean;
  } | null;
  /**
   * 送ったものを、まとまり（moved）で言い表せない：ほかの段落の流れのものが動いた・1つのまとまりの中で、送る長さが
   * 違う（もっと近い段落の流れが決めたもの）。画面は、描き直すまで、送った後の画を作れない
   */
  readonly scattered: boolean;
  /** キャレットのある行の終わりに残る、文書に書けない隙間の幅と、その行の最後の字（PlannedEdit と同じ意味） */
  readonly trailing: readonly number[];
  /** 最後の字：書き戻す字（placed）と、元の字ならその番号（char） */
  readonly last: { readonly placed?: PlacedGlyph; readonly char?: number } | null;
  /** 組み直した行の、字の前に並ぶ隙間（PlannedEdit.splits と同じ意味）：隙間のすぐ後ろの字（last と同じ表し方）と、隙間の幅 */
  readonly splits: readonly { readonly placed?: PlacedGlyph; readonly char?: number; readonly widths: readonly number[] }[];
  /**
   * キャレットのない行の終わり（組みが折った切れ目の前）に並ぶ、文書に書けない隙間のうち、行の切れ目では代わりに
   * ならないもの：行の最後の字（last と同じ表し方）と、隙間の幅。行の切れ目が代わりになれるのは、隙間が1つで、
   * 読み直した切れ目が、語の間の空白になるときだけ（前後が字）。空白の字の後ろの隙間・2つ以上並ぶ隙間・行末の
   * ハイフンの後ろや和文の字の間の隙間（読み直した切れ目は、空白にならない）は、捨てると、文の空白が減る：次の
   * 編集で、上の行に入らなかった語が入り、1字ずつ打ったときと、まとめて入れたときで、組みが変わる。
   * 呼ぶ側が、組んだ段落の覚えに持つ（Composed.trails）
   */
  readonly trails: readonly { readonly placed?: PlacedGlyph; readonly char?: number; readonly widths: readonly number[] }[];
}

interface OldItem {
  readonly kind: "old";
  readonly e: LineElement;
  /** 編集した範囲の行の番号（group の添字）と、行の中の要素の番号 */
  readonly line: number;
  readonly k: number;
}
type OldCell = OldItem & { readonly e: LineCell };
interface NewItem {
  readonly kind: "new";
  readonly text: string;
  readonly advance: number;
  /** 手本のセルの字（主と重ね書き）ごとの、書くコード */
  readonly glyphs: readonly { readonly bytes: Uint8Array; readonly glyph: FontGlyph }[];
  /** 手本のセル：同じ命令の、その字の前（before）か後ろ（after）に、同じ状態で描く */
  readonly model: OldCell;
  readonly side: "before" | "after";
  /** 字形が何も描かない（LineCell.blank と同じ） */
  readonly blank: boolean;
}
/** 新しい隙間（空白の字のない書体の空白） */
interface GapItem {
  readonly kind: "gap";
  readonly width: number;
}
/**
 * 行の切れ目。段落の文（行に組む前の、字の列）の中での意味は、読んだときの前後の字で決まり、編集しても変わらない：
 * - space：語の間の空白の代わり（前後が字）。行の中に来れば、空白1つになる
 * - none：何でもない（行の終わり・次の行の頭に空白がある。和文の字の間）。空白のすぐ後ろで折り返しただけ
 * - hyphen：行末のハイフンで語を分けた所。つなぐときに、ハイフンを消してよければ消す
 * こう決めておくと、行の終わりの空白の後ろに字を足したとき、その字は次の行の頭の語につながる（行の中で空白の
 * 後ろに足したのと同じ）。1字ずつ入れても、まとめて入れても、同じ文になる。
 */
interface SoftItem {
  readonly kind: "soft";
  /** 次の語が入るのに折った切れ目（作者・ユーザーが選んだ。消すまで保つ） */
  forced: boolean;
  /**
   * 両端ぞろえの段落の、次の語が（語の間を詰めれば）入るのに折った切れ目：組みが、行の見た目で選んだもの。
   * その行の語の間が、段落の行の広さの内に収まる間だけ保つ。文の中では、ふつうの行の切れ目と同じ（消せば、
   * 空白の代わりなら空白が消える）
   */
  preferred: boolean;
  join: "space" | "none" | "hyphen";
  /** 読んだときの前後の要素。今もそのままなら、ここは文書で改行している所（改行できる） */
  before: Item | null;
  after: Item | null;
}
interface ParaItem {
  readonly kind: "para";
}
type Item = OldItem | NewItem | GapItem | SoftItem | ParaItem;
type Cell = OldCell | NewItem;

const SPACE = /^\s+$/u;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;
/** 行の始まりに置かない字（閉じる括弧・句読点・小書きの仮名など）と、行の終わりに置かない字（開く括弧） */
const NO_START = /^[、。，．・：；？！゛゜ヽヾゝゞ々ー）〕］｝〉》」』】’”ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ,.:;?!)\]}%‰°′″]/u;
const NO_END = /[（〔［｛〈《「『【‘“([{]$/u;
/** 重なりを避けて段落の行を広げるときの、限りの倍率の上限 */
const WIDEN = 1.1;
/** 行と罫線の間に空ける幅（字の大きさの倍数） */
const RULE_GAP = 0.25;
const HYPHEN = /^[-\u2010\u00ad]$/u;
const LETTERS = /^[\p{L}\p{M}]+$/u;
/** 箇条の印・番号で始まる行（1行だけの段落のぶら下げを読む） */
const MARKER = /^(?:[•◦▪■□●○◆◇▶►‣⁃∙·*–—-]|\(?[0-9]{1,3}[.)]|\(?[A-Za-z][.)]|\(?[ivxIVX]{1,4}[.)])$/u;

const textOf = (i: Item): string => (i.kind === "old" ? (i.e.kind === "cell" ? i.e.text : " ") : i.kind === "new" ? i.text : i.kind === "gap" ? " " : "");
/**
 * 続けて直す間に打った字の、覚えた元の行（Composition.origins）：元の行がない。上げる語の確かめ（lifted）で、どの行より
 * 上にあるとみなす（上げる語にしない）
 */
const TYPED_ORIGIN = -Infinity;
const isCell = (i: Item | null | undefined): i is Cell => !!i && (i.kind === "new" || (i.kind === "old" && i.e.kind === "cell"));
/** 見ている人には空白の字：空白の字と、字形が何も描かない字（Unicode が何であっても） */
const blankCell = (e: LineCell): boolean => e.blank || SPACE.test(e.text);
const isBlank = (i: Cell): boolean => (i.kind === "old" ? blankCell(i.e) : i.blank || SPACE.test(i.text));
/** 語の区切り：空白の字・隙間・行の切れ目 */
const isSep = (i: Item): boolean => i.kind === "gap" || i.kind === "soft" || (i.kind === "old" && i.e.kind === "gap") || (isCell(i) && isBlank(i));
const isInk = (i: Item | null | undefined): i is Cell => isCell(i) && !isBlank(i);
/** 隙間（空白の字のない書体の空白。描かれない） */
const isGap = (x: Item): boolean => x.kind === "gap" || (x.kind === "old" && x.e.kind === "gap");
const advanceOf = (i: Item): number => (i.kind === "old" ? (i.e.kind === "cell" ? i.e.advance : i.e.width) : i.kind === "new" ? i.advance : i.kind === "gap" ? i.width : 0);
const lineOf = (i: OldItem | NewItem): number => (i.kind === "old" ? i.line : i.model.line);
/** 行の切れ目 items[i] の、文の中での意味（前後の要素から） */
function joinOf(items: readonly Item[], i: number): SoftItem["join"] {
  const prev = items[i - 1];
  const next = items[i + 1];
  if (!prev || !next || isSep(prev) || isSep(next) || !isCell(prev)) return "none";
  const [s, t] = [textOf(prev), textOf(next)];
  // 行の終わりのハイフン（語の途中で分けた印）
  const before = items[i - 2];
  if (HYPHEN.test(s) && before && isInk(before) && LETTERS.test(textOf(before)) && LETTERS.test(t)) return "hyphen";
  if (s !== "" && t !== "" && (CJK.test(s) || CJK.test(t))) return "none";
  return "space";
}
const soften = (items: readonly Item[], i: number): void => {
  const soft = items[i] as SoftItem;
  soft.join = joinOf(items, i);
  soft.before = items[i - 1] ?? null;
  soft.after = items[i + 1] ?? null;
};
/**
 * 要素の列の lo 〜 hi を text に替えるときに、中ほどでそのまま残すひと続き：打ち直すと見た目の変わるもの
 * - 前後と書体（大きさ・色も）の違う字の並び（太字の語など）
 * - 1つの字形で2字以上を表す字（合字）のある語
 * のうち、その文字列が、消す範囲にも text にも1か所だけ、同じ順にあるもの。ほかは、これまでどおり、変わる所を
 * ひと続きで見る（打ち直しても同じ見た目）。at・length は、text の中の所
 */
function keptRuns(stream: readonly Item[], lo: number, hi: number, text: string, spelled: (i: Item) => string, charOf: (i: OldCell) => TextChar): { from: number; to: number; at: number; length: number }[] {
  const runs: { from: number; to: number }[] = [];
  const words: { from: number; to: number }[] = [];
  let style: TextChar | null = null, word: { from: number; to: number } | null = null;
  for (let i = lo; i < hi; i++) {
    const x = stream[i]!;
    if (x.kind === "para") style = null;
    if (!isInk(x) || x.kind !== "old") {
      word = null;
      continue;
    }
    const c = charOf(x);
    if (style && style.font === c.font && sameStyle(style, c)) runs[runs.length - 1]!.to = i + 1;
    else runs.push({ from: i, to: i + 1 });
    style = c;
    if (word) word.to = i + 1;
    else words.push((word = { from: i, to: i + 1 }));
  }
  const joined = (w: { from: number; to: number }) => stream.slice(w.from, w.to).some((x) => [...spelled(x)].length > 1);
  const candidates = [...(runs.length > 1 ? runs : []), ...words.filter(joined)].sort((a, b) => a.from - b.from || b.to - a.to);
  if (candidates.length === 0) return [];
  const spell = (a: number, b: number) => stream.slice(a, b).map(spelled).join("");
  const whole = spell(lo, hi);
  const once = (t: string, part: string) => { const at = t.indexOf(part); return at >= 0 && t.indexOf(part, at + 1) < 0 ? at : -1; };
  const letter = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
  const out: { from: number; to: number; at: number; length: number }[] = [];
  let [after, next] = [lo, 0];
  for (const r of candidates) {
    if (r.from < after) continue;
    const part = spell(r.from, r.to);
    const [was, at] = [once(whole, part), once(text, part)];
    if (was < 0 || at < next) continue;
    // 語の切れ目だった端が、別の語の途中に当たったのは、違う字（「art」が「party」に当たる）
    const [end, wasEnd] = [at + part.length, was + part.length];
    if ((letter(text[at - 1]) && !letter(whole[was - 1])) || (letter(text[end]) && !letter(whole[wasEnd]))) continue;
    out.push({ from: r.from, to: r.to, at, length: part.length });
    [after, next] = [r.to, end];
  }
  return out;
}
const median = (values: number[]): number | null => {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  return values[values.length >> 1]!;
};

/** 段落の組みの形（行の幅の限りは、行から読んだ後に、推定の手がかりで決め直す） */
type Shape = { -readonly [K in keyof ParagraphShape]: ParagraphShape[K] };

/** 行を置く場所 */
interface Slot {
  readonly baseline: number;
  /** 元の行（group の添字）。この編集で足す場所は null */
  readonly own: number | null;
  /** 文書の元の行の場所でない（この編集で足す場所か、前の編集で足した行の場所） */
  readonly added: boolean;
  /** 元の行の、字の始まりと終わり（足した場所は、上の行から受け継ぐ） */
  readonly start: number;
  readonly end: number;
  /** 元の行が段落の最初の行だったかと、その段落の字下げ */
  readonly wasFirst: boolean;
  readonly indent: number;
  readonly pitch: number;
  readonly ascent: number;
  readonly descent: number;
}

interface Unit {
  readonly items: readonly Item[];
  /** この後ろで、必ず改行する */
  readonly forced: boolean;
  /** この後ろで折った行が、広がりすぎなければ、改行する（両端ぞろえの、組みが選んだ切れ目） */
  readonly preferred: boolean;
}

interface Row {
  readonly slot: Slot;
  readonly paragraph: number;
  readonly first: boolean;
  /** 行の要素（行の切れ目は、空白の字・隙間に直したか、除いたもの。終わりの区切りも含む） */
  readonly items: readonly Item[];
  /** 要素ごとの、行の向きの位置（字の原点。隙間は始まり） */
  readonly at: ReadonlyMap<Item, number>;
  readonly start: number;
  readonly end: number;
  /** 元の行のまま（1字も動かさない） */
  readonly kept: boolean;
  /** 後ろの切れ目が、選んだもの（次の語が入るのに折った） */
  readonly chosen: boolean;
  /** 語の間の広げ方（ふつうの幅の何倍にして組んだか） */
  readonly stretch: number;
}

/** 行の、字（空白でない）の終わり */
function inkEnd(line: EditableLine): number {
  for (let i = line.elements.length - 1; i >= 0; i--) {
    const e = line.elements[i]!;
    if (e.kind === "cell" && !blankCell(e)) return e.start + e.advance;
  }
  return line.stops[0] ?? 0;
}

/** 流れの始まりに渡す、段落の最後の行：ベースラインと、字のある範囲 */
export function lastLineOf(line: EditableLine): NonNullable<FlowOrigin["last"]> {
  const [a, b] = [line.stops[0] ?? 0, inkEnd(line)];
  return { baseline: line.baseline, start: Math.min(a, b), end: Math.max(a, b) };
}

/** 行の、語の間の幅（前の語の終わりから、次の語の始まりまで） */
function wordSpaces(line: EditableLine): number[] {
  const out: number[] = [];
  let end: number | null = null;
  let separated = false;
  for (const e of line.elements) {
    if (e.kind === "gap" || blankCell(e)) separated = true;
    else {
      if (end !== null && separated) out.push(e.start - end);
      end = e.start + e.advance;
      separated = false;
    }
  }
  return out;
}

/**
 * 編集の計画を選ぶ（PageEditor.edit が書き戻すものと、caretRoom が先に確かめるものを、同じにする）：足した行が
 * ほかのものに重なる（後ろを送れない）なら、始まりぞろえの段落は、段の内の手がかりの限りまで広げて組み直し、
 * 重ならなければ、そちらにする（監査役の pdf-editor#17）。plan は、広げるかどうかを受けて計画を作る
 */
export function widestPlan(plan: (widen: boolean) => ParagraphPlan): { readonly plan: ParagraphPlan; readonly widen: boolean } {
  const first = plan(false);
  if (first.problem || !first.overlap || !(first.added > 0)) return { plan: first, widen: false };
  const wide = plan(true);
  return !wide.problem && !wide.overlap && wide.rejected.length === first.rejected.length ? { plan: wide, widen: true } : { plan: first, widen: false };
}

/**
 * 足した行が収まらない計画か：ほかのものに重なる（後ろを送れない）・ページの外へ出る。編集は、書き戻さずに断る
 * （EditResult.refused の "room"。docs/decisions.md の「収まらない編集は断る」）
 */
export const lacksRoom = (plan: ParagraphPlan): boolean => !plan.problem && (plan.overlap || plan.outside);

/**
 * 字に付いた飾り（外観を持つ注釈）を字と一緒に動かせない計画か。段落として組み直せないほかの理由と違い、行の中の
 * 編集にも切り替えず、断る（EditResult.refused の "decor"。行の中でも字は動く）
 */
export const stuckDecor = (plan: Pick<ParagraphPlan, "problem">): boolean => plan.problem === "decor";

/** 書き戻さずに断る計画か（lacksRoom・stuckDecor）。キャレットの見本（view.ts の caretRoom）が、越える字を先に映さないのに使う */
export const refusesPlan = (plan: ParagraphPlan): boolean => lacksRoom(plan) || stuckDecor(plan);

type PlanOptions = { flow?: boolean; rows?: number; decor?: boolean; widen?: boolean; follow?: boolean; pages?: boolean };

/** 入力の前に、何字まで同じ行で収まるか測るための値。書き戻せる計画ではない。 */
type Measure = Pick<ParagraphPlan, "problem" | "rejected" | "added" | "caretAt"> & {
  readonly lines: readonly Pick<ComposedLine, "baseline" | "start" | "end">[];
};

/**
 * 段落の要素の列の範囲 [from, to) を text で置き換え、組み直す。from・to は、同じ段落でなくてもよい（間の段落も、
 * 1つの列として扱う）。段落の切れ目だけを消したとき（段落の最初の行の頭での後退・最後の行の終わりでの削除）は、
 * 切れ目を行の切れ目に替える（2つの段落が、1つの段落として流れる）。選んだ行の切れ目だけを消したときは、ふつうの
 * 行の切れ目に替える（後ろの行が、流れ込む）。
 *
 * erase は、位置 from（= to。text は空）から、文の1つ分を消す：前（-1）か後ろ（+1）の、字・隙間・空白の代わりの
 * 行の切れ目・選んだ行の切れ目。何でもない行の切れ目（空白のすぐ後ろで折り返した所・和文の字の間）は、文の中に
 * ないものなので、越えて、その先の1つを消す（行の頭での後退は、前の行の終わりの字を消す）。
 */
export function planParagraphEdit(page: ParagraphPage, from: Position, to: Position, text: string, encoders: FontEncoders, erase: 0, options: { flow: false; decor: false; measure: true }): Measure;
export function planParagraphEdit(page: ParagraphPage, from: Position, to: Position, text: string, encoders: FontEncoders, erase?: -1 | 0 | 1, options?: PlanOptions & { measure?: false }): ParagraphPlan;
export function planParagraphEdit(page: ParagraphPage, from: Position, to: Position, text: string, encoders: FontEncoders, erase: -1 | 0 | 1 = 0, options: PlanOptions & { measure?: boolean } = {}): ParagraphPlan | Measure {
  const { chars } = page.text;
  if (from.line > to.line || (from.line === to.line && from.index > to.index)) [from, to] = [to, from];
  const paragraphOf = (line: number) => page.paragraphs.findIndex((p) => p.includes(line));
  const pa = paragraphOf(from.line);
  const pb = paragraphOf(to.line);
  if (pa < 0 || pb < 0) throw new EditError("no such line");
  /** 編集する範囲の行 */
  const group: { readonly line: EditableLine; readonly index: number; readonly para: number; readonly first: boolean; readonly last: boolean }[] = [];
  for (let p = pa; p <= pb; p++) {
    const lines = page.paragraphs[p]!;
    lines.forEach((index, k) => group.push({ line: page.lines[index]!, index, para: p - pa, first: k === 0, last: k === lines.length - 1 }));
  }
  const failed = (problem: ReflowProblem): ParagraphPlan => ({ problem, patches: new Map(), rejected: [], missing: new Map(), caret: [0, 0], caretAt: { line: 0, index: 0 }, lines: [], shapes: [], prefer: [], origins: [], homes: [], neighbors: [], anchors: [], open: 0, anchor: [0, 0], added: 0, overlap: false, outside: false, lost: false, sent: 0, carried: new Map(), annotations: new Map(), graphics: new Map(), borne: new Map(), stretched: new Map(), moved: [], stop: null, sheets: null, decor: NO_DECOR, flow: null, scattered: false, trailing: [], last: null, splits: [], trails: [] });
  if (group.some((g) => g.line.locked)) return failed("locked");
  const d = group[0]!.line.direction;
  const n = group[0]!.line.normal;
  // 行は平行でなければ組めない：動かした字は元の命令の行列のまま描くので、向きが少しでも違う行へ動かすと、行の端で
  // ベースラインからずれる（0.01° で、500pt 先が 0.1pt）。推定は、ほぼ平行な行も1つの段落に読む
  const askew = (v: Vector) => v[0] * d[0] + v[1] * d[1] <= 0 || Math.abs(v[0] * d[1] - v[1] * d[0]) > 2e-4;
  if (group.some((g) => askew(g.line.direction))) return failed("direction");
  const executions = new Set<number>();
  // 直す行から命令を読む順は、後で書き戻す順と同じ。実行を確かめるついでに集める。
  const runs = new Set<TextRun>();
  // 切り抜きは、字を動かすところまで進めないと分からない。行列を逆にできない場合も通常の経路に残す。
  let measure = options.measure === true && options.flow === false && options.decor === false;
  let previousRun: TextRun | undefined;
  for (const g of group) for (const e of g.line.elements) if (e.kind === "cell") for (const i of e.chars) {
    const run = chars[i]!.run;
    if (run === previousRun) continue;
    previousRun = run;
    runs.add(run);
    executions.add(run.execution);
    if (measure) {
      const m = run.matrix;
      const det = m[0] * m[3] - m[1] * m[2];
      if (run.clip || det === 0 || !Number.isFinite(det)) measure = false;
    }
  }
  if (executions.size > 1) return failed("container");
  const point = (s: number, t: number): Vector => [s * d[0] + t * n[0], s * d[1] + t * n[1]];
  // ページ分け（pages.ts）：ページを分けてあるページでは、行・字・図形・注釈の位置は、どれも、縦に続く1枚の上のもの
  const paging = page.paging?.() ?? null;
  const oldOffsets = paging?.offsets ?? [0];
  /** ページを分けてあるページか */
  const spread = paging !== null && oldOffsets.length > 1;
  // pages が false なら、ページを分け直さない（分けた後のページごとの写しを、文書に作れなかった後のやり直し）
  const body = options.pages === false ? null : (paging?.body(n) ?? null);
  const offOld = (sheet: number): number => oldOffsets[sheet] ?? 0;
  /** 段落の行（group の添字）の、今のページのずれ */
  const lineOff = (gi: number): number => (spread ? offOld(paging!.line(group[gi]!.index)) : 0);
  // 飾りは、続きのページの行のものも、作り直す（縦に続く1枚の上で決め、載るページでの位置に書く：下の decorPlace）
  const decorOn = options.decor !== false;

  // 要素の列
  const stream: Item[] = [];
  const base: number[] = [];
  /** 元の行の後ろの、行の切れ目 */
  const softAfter: (SoftItem | null)[] = [];
  group.forEach((g, gi) => {
    if (gi > 0) {
      const soft: SoftItem | null = group[gi - 1]!.para === g.para ? { kind: "soft", forced: false, preferred: false, join: "none", before: null, after: null } : null;
      softAfter[gi - 1] = soft;
      stream.push(soft ?? { kind: "para" });
    }
    base[gi] = stream.length;
    g.line.elements.forEach((e, k) => stream.push({ kind: "old", e, line: gi, k }));
  });
  softAfter[group.length - 1] = null;
  for (let i = 1; i < group.length; i++) if (softAfter[i - 1]) soften(stream, base[i]! - 1);
  const offsetOf = (p: Position): number => {
    const gi = group.findIndex((g) => g.index === p.line);
    if (gi < 0 || !Number.isInteger(p.index) || p.index < 0 || p.index > group[gi]!.line.elements.length) throw new EditError("the range to replace is outside the paragraph");
    return base[gi]! + p.index;
  };
  let lo = offsetOf(from);
  let hi = offsetOf(to);

  // 段落（元の）ごとの組みの形と、行を置く場所
  const count = pb - pa + 1;
  const linesOf = (p: number) => group.filter((g) => g.para === p);
  const shapes: Shape[] = [];
  /** 両端ぞろえの行の、語の間の広げ方（ふつうの幅の何倍か） */
  const stretch: number[] = group.map(() => 1);
  /**
   * 重なりを避けて広げた（options.widen）組みの形の、広げる前の限り。覚える形は、広げる前のもの：広げるかは、編集の
   * たびに決め直す（覚えると、1字ずつ打った途中で広げたかで、まとめて入れたときと組みが変わる）
   */
  const narrow = new Map<Shape, number | null>();
  /** 前に組み直した段落は、そのときの形で（行から読み直さない） */
  const memos: (Composition | null)[] = [];
  for (let p = 0; p < count; p++) {
    const lines = linesOf(p).map((g) => g.line);
    const first = group.findIndex((g) => g.para === p);
    const memo = page.composition?.(pa + p) ?? null;
    memos.push(memo && memo.chosen.length === lines.length ? memo : null);
    if (!memos[p]) shapes.push(shapeOf(page, lines, stretch, first));
    else {
      const shape = { ...memos[p]!.shape };
      shapes.push(shape);
      if (shape.align === "justify") lines.forEach((_, k) => (stretch[first + k] = memos[p]!.stretch[k] ?? 1));
    }
  }
  // 段落の場所：覚えたもの、なければ今の行の帯（字のない終わりの空白も含む）
  const homes: HomeBand[] = [];
  for (let p = 0; p < count; p++) {
    const memo = memos[p] ?? page.composition?.(pa + p) ?? null;
    if (memo?.homes) homes.push(...memo.homes);
    else
      for (const g of linesOf(p)) {
        const l = g.line;
        if (l.stops.length === 0) continue;
        const [a, b] = [l.stops[0]!, l.stops[l.stops.length - 1]!];
        homes.push([l.baseline, Math.min(a, b), Math.max(a, b), l.ascent, l.descent]);
      }
  }
  // 段落の場所に元からかかっていたほかの行：覚えたもの、なければ今の行のうち、今の段落の行の帯にかかるもの
  const neighbors: HomeBand[] = [];
  const mine = new Set(group.map((g) => g.index));
  for (let p = 0; p < count; p++) {
    const memo = memos[p] ?? page.composition?.(pa + p) ?? null;
    if (memo?.homes) {
      neighbors.push(...(memo.neighbors ?? []));
      continue;
    }
    const bands: Band[] = linesOf(p).flatMap((g) => (g.line.stops.length === 0 ? [] : [{ slot: g.line, start: Math.min(g.line.stops[0]!, g.line.stops[g.line.stops.length - 1]!), end: Math.max(g.line.stops[0]!, g.line.stops[g.line.stops.length - 1]!) }]));
    page.lines.forEach((l, i) => {
      if (mine.has(i) || l.stops.length === 0 || !bands.some((h) => lineHits(page, i, h, d, n))) return;
      neighbors.push([l.baseline, Math.min(l.stops[0]!, inkEnd(l)), Math.max(l.stops[0]!, inkEnd(l)), l.ascent, l.descent]);
    });
  }
  // 字と字の間のふつうの間隔：段落（元の）の全体で測ったもの（組みの形に覚えたもの。なければ今の行で）と、行が決まった
  // 字間で組んであれば、その行のもの
  const leadOf = new Map<number, number>();
  const common = group.map((g) => shapes[g.para]!.lead ?? leadOf.get(g.para) ?? leadOf.set(g.para, usualLead(...group.filter((o) => o.para === g.para).map((o) => o.line.elements))).get(g.para)!);
  const usual = group.map((g, i) => steadyLead(g.line.elements) ?? common[i]!);
  const bodyStart = (slot: Slot) => slot.start - (slot.wasFirst ? slot.indent : 0);
  const ownSlot = (gi: number): Slot => {
    const g = group[gi]!;
    const shape = shapes[g.para]!;
    const added = memos[g.para]?.added[gi - group.findIndex((o) => o.para === g.para)] === true;
    return { baseline: g.line.baseline, own: gi, added, start: g.line.stops[0] ?? 0, end: inkEnd(g.line), wasFirst: g.first, indent: shape.indent, pitch: shape.pitch, ascent: g.line.ascent, descent: g.line.descent };
  };
  /** 行の始まり（始まりぞろえ・両端ぞろえ）。元の行と同じ役（最初の行か）なら、元の行の始まりそのもの */
  const startOf = (slot: Slot, first: boolean, shape: Shape) => (slot.wasFirst === first && slot.indent === shape.indent ? slot.start : bodyStart(slot) + (first ? shape.indent : 0));
  /** 行に使える幅。限りが分からなければ null */
  const available = (slot: Slot, first: boolean, shape: Shape): number | null => {
    if (shape.measure === null) return null;
    if (shape.align === "end" || shape.align === "center") return shape.measure;
    const room = bodyStart(slot) + shape.measure - startOf(slot, first, shape);
    const over = shape.overrun?.find(([b]) => Math.abs(b - slot.baseline) <= 0.25 * Math.abs(shape.pitch));
    return over ? Math.max(room, over[1] - startOf(slot, first, shape)) : room;
  };

  // 元からの隣どうしを保てるときは語の字間を探さない。調べた行についてだけ、この試し組みで共用。
  const leads: Map<LineElement, number>[] = [];
  const words = (x: OldItem) => (leads[x.line] ??= wordLeads(group[x.line]!.line.elements)).get(x.e);
  const context = (shape: Shape): Arrange => ({ justify: shape.align === "justify", space: shape.space, stretch, usual, common, words, anchorOf });
  /** 行の切れ目を、空白として描くときの形（put）と、つなぐときに消すハイフン（drop） */
  const resolve = (items: readonly Item[]): Map<SoftItem, { put: Item[]; drop: Item | null }> => {
    const out = new Map<SoftItem, { put: Item[]; drop: Item | null }>();
    items.forEach((item, i) => {
      if (item.kind !== "soft") return;
      if (item.join === "none") return void out.set(item, { put: [], drop: null });
      const prev = items[i - 1];
      if (item.join === "hyphen") {
        // つないでも空白は入らない。ハイフンは、消してよいと分かるとき（改行のためだけのハイフン U+00AD か、
        // つないだ語がページのほかの所にある）だけ消す。ハイフンの後ろに字を足してあれば、消さない
        if (!prev || prev !== item.before || prev.kind !== "old") return void out.set(item, { put: [], drop: null });
        let word = "";
        for (let k = i - 2; k >= 0 && isInk(items[k]) && LETTERS.test(textOf(items[k]!)); k--) word = textOf(items[k]!) + word;
        for (let k = i + 1; k < items.length && isInk(items[k]) && LETTERS.test(textOf(items[k]!)); k++) word += textOf(items[k]!);
        const removable = textOf(prev) === "\u00ad" || page.vocabulary().has(word.toLowerCase());
        return void out.set(item, { put: [], drop: removable ? prev : null });
      }
      // 空白：前の字（なければ後ろの字）と同じ命令に、同じ状態で。段落が空白の字を描いていないか、書けなければ、隙間
      let model: OldCell | null = null;
      let side: "before" | "after" = "after";
      for (let k = i - 1; k >= 0 && !model; k--) {
        const x = items[k]!;
        if (isCell(x)) [model, side] = x.kind === "old" ? [x, "after"] : [x.model, x.side];
      }
      for (let k = i + 1; k < items.length && !model; k++) {
        const x = items[k]!;
        if (isCell(x)) [model, side] = x.kind === "old" ? [x, "before"] : [x.model, x.side];
      }
      if (!model) return void out.set(item, { put: [], drop: null });
      const shape = shapes[group[model.line]!.para]!;
      const fresh = shape.spaceGlyph ? encode(" ", model, side) : null;
      out.set(item, { put: [fresh ?? { kind: "gap", width: shape.space }], drop: null });
    });
    return out;
  };
  /** 字を、手本のセルの書体で書く。手本の字（主・重ね書き）のどれかで書けなければ null */
  const encode = (ch: string, model: OldCell, side: "before" | "after"): NewItem | null => {
    const models = model.e.chars.map((i) => chars[i]!);
    const glyphs = models.map((c) => encodeIn(encoders, c.font, ch));
    if (!glyphs.every((g) => g !== null)) return null;
    const c = models[0]!;
    const [tx, ty] = glyphAdvance(glyphs[0]!.glyph, c.font, c.run.fontSize, c.run.charSpacing, c.run.wordSpacing, c.run.hScale);
    return { kind: "new", text: ch, advance: (c.font.vertical ? ty : tx) * penScale(c.run, d), glyphs: glyphs as NewItem["glyphs"], model, side, blank: drawsNothing({ font: c.font, glyph: glyphs[0]!.glyph }) };
  };

  // 元の行の切れ目のうち、次の語が入るのに折ったもの（forced。両端ぞろえでは preferred）と、行の幅の限りを決める。
  // 行 i に、次の行の最初の語まで入れたときの幅（reach）が、限りを超えていれば、幅で決まった切れ目
  /** 行の中にある、組みが選んだ切れ目（両端ぞろえ）：この要素の後ろで折った行が、広がりすぎなければ、改行する */
  const preferred = new Set<Item>();
  /** 字の元の行と場所。組む前の行・要素の番号は変わらないので、stream の添字で引ける。
   * 覚えていなければ、今の行のもの。字の場所は組むときにも次の覚えにも使う。 */
  const originsByItem: number[] = [];
  const anchorsByItem: Anchor[] = [];
  const originOf = (x: OldItem): number => originsByItem[base[x.line]! + x.k] ?? group[x.line]!.line.baseline;
  const anchorOf = (x: OldItem): Anchor => (anchorsByItem[base[x.line]! + x.k] ??= [group[x.line]!.line.baseline, group[x.line]!.line.stops[0] ?? 0, x.k, x.e.kind === "cell" ? x.e.lead : 0]);
  const slots: Slot[] = [];
  const reach: (number | null)[] = group.map(() => null);
  for (let p = 0; p < count; p++) {
    const shape = shapes[p]!;
    const lines = linesOf(p);
    const gi0 = group.indexOf(lines[0]!);
    const memo = memos[p];
    /**
     * 広げる：足した行がほかのものに重なり、後ろを送れないとき、隣に段のある始まりぞろえの段落は、隣の段の 1em 手前
     * （段の間の、いちばん狭い見立て）まで、限りの 1 割までを使って組む（行を足して重ねるより、段の内で少し長い行に
     * するほうが、ほかを損なわない）。隣に段のない行（ページの余白まで空いている）は、広げない：段の幅が分からない。
     * 元の切れ目の読み方（作者が選んだ切れ目か）は、広げる前の限りで決める
     */
    const widen = () => {
      if (!options.widen || shape.align !== "start" || shape.measure === null) return;
      narrow.set(shape, shape.measure);
      const typical = median(lines.map((g) => inkEnd(g.line))) ?? 0;
      const beside = besideStart(page, lines.map((g) => g.line), typical);
      const rooms = lines.map((g, k) => (beside === null ? null : beside - g.line.line.size - bodyStart(ownSlot(gi0 + k))));
      if (rooms.some((v) => v === null)) return;
      const room = Math.min(...(rooms as number[]), WIDEN * shape.measure);
      if (room > shape.measure) shape.measure = room;
    };
    if (memo) {
      widen();
      lines.forEach((_, k) => {
        const soft = softAfter[gi0 + k];
        if (soft) soft[shape.align === "justify" ? "preferred" : "forced"] = memo.chosen[k] === true;
      });
      // この段落の字から要素を引く。別の行へ動いた字が多くても、字ごとに段落を先頭から探し直さない。
      // 重ね書きには1つの要素から複数の字がある。元の行（origins）や切れ目はどの字からでも、
      // 元の場所（anchors）はこれまでどおりセルの先頭の字からだけ読む。
      const end = base[gi0 + lines.length - 1]! + lines[lines.length - 1]!.line.elements.length;
      if (memo.prefer.length || memo.origins?.length || memo.anchors?.length) {
        // 段落がページに占める割合が大きいときだけ、字の番号を直接引く。0 は未登録。
        // 小さな段落をいくつも直しても、段落ごとにページの大きさを掛けない。
        const packed = 4 * (end - base[gi0]!) >= chars.length ? new Int32Array(chars.length) : null;
        const sparse = new Map<number, number>();
        const cellAt = (c: number) => packed ? (packed[c] ? packed[c]! - 1 : undefined) : sparse.get(c);
        for (let i = base[gi0]!; i < end; i++) {
          const x = stream[i]!;
          if (x.kind !== "old" || x.e.kind !== "cell") continue;
          for (const c of x.e.chars) {
            if (packed) {
              if (packed[c] === 0) packed[c] = i + 1;
            } else if (!sparse.has(c)) sparse.set(c, i);
          }
        }
        for (const c of memo.prefer) {
          let at = cellAt(c);
          if (at === undefined) continue;
          while (stream[at + 1] && isGap(stream[at + 1]!)) at++;
          preferred.add(stream[at]!);
        }
        for (const [c, b] of memo.origins ?? []) {
          const at = cellAt(c);
          if (at !== undefined) originsByItem[at] = b;
        }
        for (const a of memo.anchors ?? []) {
          const at = cellAt(a[0]);
          if (at === undefined) continue;
          const x = stream[at]!;
          if (x.kind === "old" && x.e.kind === "cell" && x.e.chars[0] === a[0]) anchorsByItem[at] = [a[1], a[2], a[3], a[4]];
        }
      }
      continue;
    }
    const whole = stream.slice(base[gi0]!, base[gi0 + lines.length - 1]! + lines[lines.length - 1]!.line.elements.length);
    // 行の終わりの覚えた隙間（打ったが、まだ文書に書けていない空白：DocumentEditor.hold）は、元の組みの形を読む幅に
    // 数えない。数えると、行の終わりに空白を打っただけで、次の語まで入れた幅（reach）と行の幅の限りが変わり、
    // 1字ずつ打ったときとまとめて入れたときで組みが変わる。行の切れ目は、隙間を除いた前後で意味を決め直す
    const trailing = new Set<Item>();
    lines.forEach((g, k) => {
      const els = g.line.elements;
      for (let j = els.length - 1; j >= 0 && els[j]!.kind === "gap"; j--) trailing.add(stream[base[gi0 + k]! + j]!);
    });
    const items = trailing.size === 0 ? whole : whole.filter((x) => !trailing.has(x)).map((x) => (x.kind === "soft" ? { ...x } : x));
    if (items !== whole) items.forEach((x, i) => x.kind === "soft" && soften(items, i));
    const resolved = resolve(items);
    const units = unitsOf(items, preferred);
    // 行ごとの、最初の単位の番号
    const firstUnit: number[] = [];
    let line = -1;
    units.forEach((u, k) => {
      const head = u.items.find((x): x is OldItem => x.kind === "old");
      if (head && head.line !== line && head.k === 0) firstUnit[(line = head.line)] = k;
    });
    lines.forEach((g, k) => {
      const gi = gi0 + k;
      const [a, b] = [firstUnit[gi], firstUnit[gi + 1]];
      if (k === lines.length - 1 || a === undefined || b === undefined) return;
      const slot = ownSlot(gi);
      const lead = shape.align === "end" || shape.align === "center" ? 0 : startOf(slot, g.first, shape) - bodyStart(slot);
      reach[gi] = lead + fitWidth(rowItems(units, a, b + 1, resolved).items, context(shape), shape.shrink, gi);
    });
    // 行の幅の限り：推定の手がかり（measure の候補）まで広げても、どの切れ目も「入らなかった」ままなら、そこまで
    const size = lines[0]!.line.line.size;
    const eps = 1e-6 * size;
    const candidate = roomOf(page, lines.map((g) => g.line), shape, lines.map((_, k) => bodyStart(ownSlot(gi0 + k))));
    const reaches = lines.map((_, k) => reach[gi0 + k]).filter((v): v is number => v !== null && v !== undefined);
    if (shape.measure === null) {
      // 1行だけの段落：手がかりの限りが、今の行より手前なら、手がかりが当てにならない（折り返さない）
      const g = lines[0]!;
      const slot = ownSlot(gi0);
      const extent = shape.align === "end" || shape.align === "center" ? inkEnd(g.line) - (g.line.stops[0] ?? 0) : inkEnd(g.line) - bodyStart(slot);
      shape.measure = lines.length === 1 && candidate !== null && candidate >= extent - eps ? candidate : null;
    } else if (shape.align === "center" || shape.align === "end") raise(shape, reaches, candidate, eps);
    else {
      // 始まりぞろえ：行の幅の限りは、行が実際に使えた幅。同じ高さの先の字に重なる行・ページの外へ出る行は、その幅を
      // 使えたのではない（はみ出した行：段の幅を字の数で決めて組んだ文書の、幅の広い書体の行など）。その行に合わせると、
      // 直した行が段の外へ出て隣の段に重なる（監査役の pdf-editor#17）。はみ出していない行が2行以上あり、はみ出した
      // 行より多いときだけ、それらの行で測る。docs/decisions.md 2026-12-09
      if (shape.align === "start") {
        const typical = median(lines.map((g) => inkEnd(g.line))) ?? 0;
        const beside = besideStart(page, lines.map((g) => g.line), typical);
        const inside = lines.map((g) => !overruns(page, g.line, beside));
        const kept = inside.filter(Boolean).length;
        if (kept >= 2 && kept > lines.length - kept) {
          shape.measure = Math.max(...lines.map((g, k) => inkEnd(g.line) - bodyStart(ownSlot(gi0 + k))).filter((_, k) => inside[k]));
          const over = lines.filter((_, k) => !inside[k]).map((g) => [g.line.baseline, inkEnd(g.line)] as const);
          if (over.length > 0) shape.overrun = over;
        }
      }
      // 行ごとに切り抜いて描いた段落は、切り抜きの内まで（その先へ動かした字は、切り抜かれる）。枠・表のマスの中の
      // 段落は、右の罫線の手前まで（越える字は断るので、ここで折り返す）。ページの先の端も越えない：越えた幅まで
      // 「入る」と見ると、折らずに伸びて、はみ出しで断られる（監査役の pdf-editor#71）
      if (shape.align === "start") {
        const bodies = lines.map((_, k) => bodyStart(ownSlot(gi0 + k)));
        const edge = pageEnd(page, d) - Math.max(...bodies);
        // 元からページの端を越えている段落では、端を限りにしない
        const caps = [clipRoom(page, lines.map((g) => g.line), bodies), ruleRoom(page, lines.map((g) => g.line), bodies), edge > shape.measure ? edge : null].filter((v): v is number => v !== null);
        raise(shape, reaches, candidate, eps, caps.length > 0 ? Math.min(...caps) : null);
      }
    }
    lines.forEach((_, k) => {
      const r = reach[gi0 + k];
      const soft = softAfter[gi0 + k];
      if (soft && r !== null && r !== undefined && shape.measure !== null && r <= shape.measure + eps) soft[shape.align === "justify" ? "preferred" : "forced"] = true;
    });
    widen();
    // 両端ぞろえ：いちばん広げた行の、語の間の倍率（組むときと同じ式で求める：元の行は、どれもこの内に収まる）
    if (shape.align === "justify") {
      lines.forEach((g, k) => {
        const gi = gi0 + k;
        const [a, b] = [firstUnit[gi], firstUnit[gi + 1]];
        if (k === lines.length - 1 || a === undefined || b === undefined) return;
        const slot = ownSlot(gi);
        const room = available(slot, g.first, shape);
        const { width, seps } = arrange(rowItems(units, a, b, resolved).items, context(shape), 1, gi);
        if (room !== null && seps > 0) shape.loose = Math.max(shape.loose, (room - (width - seps)) / seps);
      });
    }
  }

  // 1つ分を消す：何でもない行の切れ目を越えて、その先の1つまで
  if (erase !== 0 && lo === hi && text === "") {
    const nothing = (i: Item | undefined) => !!i && i.kind === "soft" && !i.forced && i.join !== "space";
    if (erase < 0) {
      let q = lo;
      while (nothing(stream[q - 1])) q--;
      if (q > 0) lo = q - 1;
    } else {
      let q = hi;
      while (nothing(stream[q])) q++;
      if (q < stream.length) hi = q + 1;
    }
  }

  // 編集：同じ字は残す（範囲の頭と尻で、要素の文字列が入れる文字列と一致するところ）。行・段落の切れ目は、ページの文
  // （textBetween）と同じ字に読む：行をまたいで指した直しで、切れ目の先の変えない字を打ち直さない
  // 行末のハイフンのうち、つないだ語がページのほかの所にあるものは、ページの文にない
  const dropped = new Set<Item | null>(stream.slice(lo, hi).some((i) => i.kind === "soft" && i.join === "hyphen") ? [...resolve(stream).values()].map((r) => r.drop) : []);
  const spelled = (i: Item): string => (dropped.has(i) ? "" : i.kind === "old" ? elementText(i.e) : i.kind === "para" ? "\n" : i.kind === "soft" && i.join === "space" ? " " : "");
  const keep = (a: number, b: number, t: string) => keepEnds(a, b, t, (i) => spelled(stream[i]!), (i) => stream[i]!.kind !== "old" || dropped.has(stream[i]!));
  const ends = keep(lo, hi, text.normalize("NFC").replace(/\r\n?/g, "\n"));
  const suffix = hi - ends.to;
  const insert = ends.text;
  [lo, hi] = [ends.from, ends.to];
  // 残る範囲の中でも、打ち直すと見た目の変わるひと続き（太字の語・合字のある語）が、入れる文字列にそのまま出てくれば、残す
  const islands = keptRuns(stream, lo, hi, insert, spelled, (i) => chars[i.e.chars[0]!]!);
  const kept = new Set<Item>(islands.flatMap((k) => stream.slice(k.from, k.to)));
  let removed = stream.slice(lo, hi).filter((x) => !kept.has(x));
  // 段落の切れ目を消して、字の大きさの違う段落（1.15 倍より違う：柱・見出しと本文）をつなぐことはしない。つなぐと、
  // 前の段落の形（柱の幅・見出しの寄せ）で本文が組まれる（#14）。段をまたぐ続きの読み方と同じ割合
  const sizeOf = (para: number) => median(group.filter((g) => g.para === para).map((g) => g.line.line.size)) ?? 0;
  const paraAt = (from: number, step: -1 | 1): number | null => {
    for (let i = from; i >= 0 && i < stream.length; i += step) {
      const x = stream[i]!;
      if (x.kind === "old") return group[x.line]!.para;
    }
    return null;
  };
  for (let i = lo; i < hi; i++) {
    if (stream[i]!.kind !== "para") continue;
    const [a, b] = [paraAt(i - 1, -1), paraAt(i + 1, 1)];
    if (a === null || b === null) continue;
    const [sa, sb] = [sizeOf(a), sizeOf(b)];
    if (Math.max(sa, sb) > 1.15 * Math.min(sa, sb)) return failed("size");
  }
  let fresh: Item[] = [];
  const rejected: string[] = [];
  const missing = new Map<PdfFont, string[]>();
  /** stream の x 〜 y を、insert に替えた要素を、fresh に足す。after・before：すぐ前・すぐ後ろに、残すひと続きがある */
  const put = (x: number, y: number, insert: string, after: boolean, before: boolean): void => {
    const tail: Item[] = [];
    if (after || before) {
      // 残すひと続きの端の字も付けて見比べる（その間の行の切れ目は、両側の字が残る）
      const [a, b] = [after ? spelled(stream[x - 1]!) : "", before ? spelled(stream[y]!) : ""];
      const same = keep(after ? x - 1 : x, before ? y + 1 : y, a + insert + b);
      const [from, to] = [Math.min(Math.max(same.from, x), y), Math.max(Math.min(same.to, y), x)];
      if (from <= to) {
        fresh.push(...stream.slice(x, from));
        tail.push(...stream.slice(to, y));
        [x, y, insert] = [from, to, same.text];
      }
    }
    if (insert !== "") {
      // 手本のセル：消す最初の字。なければ、入れる位置の前の字（同じ段落の）、それもなければ後ろの字
      const cell = (i: Item | undefined): i is OldCell => !!i && i.kind === "old" && i.e.kind === "cell";
      let model: OldCell | null = null;
      let side: "before" | "after" = "after";
      for (let i = x; i < y && !model; i++) if (cell(stream[i])) model = stream[i] as OldCell;
      for (let i = x - 1; i >= 0 && !model && stream[i]!.kind !== "para"; i--) if (cell(stream[i])) model = stream[i] as OldCell;
      for (let i = y; i < stream.length && !model && stream[i]!.kind !== "para"; i++) {
        if (cell(stream[i])) [model, side] = [stream[i] as OldCell, "before"];
      }
      for (let i = x - 1; i >= 0 && !model; i--) if (cell(stream[i])) model = stream[i] as OldCell;
      for (let i = y; i < stream.length && !model; i++) if (cell(stream[i])) [model, side] = [stream[i] as OldCell, "before"];
      if (!model) throw new EditError("the paragraph has no glyph to take the font from");
      const g = group[model.line]!;
      // 字ごとの手本（Phase 3。edit/script.ts）：打つ字の書き方（和文・欧文）が手本の字と違えば、同じ段落の、同じ大きさ・色の
      // 字のうち、書き方の同じ字のいちばん近いもの（Word の和文の文書で、和文の行の終わりの欧文の空白から、漢字を打つ）
      const candidates: { cell: OldCell; side: "before" | "after" }[] = [];
      for (let a = x - 1, b = y; (a >= 0 && stream[a]!.kind !== "para") || (b < stream.length && stream[b]!.kind !== "para"); ) {
        if (a >= 0 && stream[a]!.kind !== "para") {
          if (cell(stream[a]) && stream[a] !== model) candidates.push({ cell: stream[a] as OldCell, side: "after" });
          a--;
        }
        if (b < stream.length && stream[b]!.kind !== "para") {
          if (cell(stream[b]) && stream[b] !== model) candidates.push({ cell: stream[b] as OldCell, side: "before" });
          b++;
        }
      }
      const primaryChar = (m: { cell: OldCell }) => chars[m.cell.e.chars[0]!]!;
      // 既定の手本は、前に入れた字の手本（1字ずつ打てば、前に打った字が手本になる：まとめて入れても同じに選ぶ）
      let fallback = { cell: model, side };
      for (const ch of insert) {
        if (ch === "\n") {
          fresh.push({ kind: "para" });
          continue;
        }
        const chosen = chooseModel(ch, fallback, candidates, {
          text: (m) => m.cell.e.text,
          style: primaryChar,
          writes: (m) => encode(ch, m.cell, m.side) !== null,
          blank: (m) => m.cell.e.blank,
        });
        const item = chosen.write ? encode(ch, chosen.write.cell, chosen.write.side) : null;
        if (item) fallback = chosen.write!;
        if (item) fresh.push(item);
        else if (isSpace(ch)) {
          // 空白の字のない書体：字を置かずに、隙間を空ける。幅は段落の、広げる前の語の間（組みの形の space）：手本の字の
          // 行の語の間（両端ぞろえで広げた行のもの）にすると、手本の字がどの行にあるか（打つ順）で幅が変わる（#14）
          fresh.push({ kind: "gap", width: ch === "\u3000" ? g.line.line.size : shapes[g.para]!.space });
        } else if (!rejected.includes(ch)) {
          rejected.push(ch);
          // 字形を足すのは、書き方の同じ手本の書体（なければ既定の手本の書体）
          chosen.supply.cell.e.chars.forEach((i) => {
            const font = chars[i]!.font;
            if (encodeIn(encoders, font, ch) !== null) return;
            const list = missing.get(font) ?? missing.set(font, []).get(font)!;
            if (!list.includes(ch)) list.push(ch);
          });
        }
      }
    }
    fresh.push(...tail);
  };
  if (insert === "" && removed.length === 1 && removed[0]!.kind === "para") {
    // 段落の切れ目だけを消した：行の切れ目に替える（2つの段落が1つになり、語の間には空白が入る）
    fresh = [{ kind: "soft", forced: false, preferred: false, join: "none", before: null, after: null }];
  } else if (insert === "" && removed.length === 1 && removed[0]!.kind === "soft" && removed[0]!.forced) {
    // 選んだ行の切れ目だけを消した：ふつうの行の切れ目に替える（意味は同じ。後ろの行が、流れ込む）
    fresh = [{ ...removed[0]!, forced: false }];
  } else if (insert !== "") {
    // 残すひと続きの間ごとに、消す字と入れる字を決める
    let [x, at] = [lo, 0];
    for (const k of [...islands, { from: hi, to: hi, at: insert.length, length: 0 }]) {
      put(x, k.from, insert.slice(at, k.at), x > lo, k.from < hi);
      fresh.push(...stream.slice(k.from, k.to));
      [x, at] = [k.to, k.at + k.length];
    }
    if (islands.length > 0) {
      for (const x of fresh) kept.add(x);
      removed = removed.filter((x) => !kept.has(x));
    }
  }
  // 書けない字があれば、何も変えない
  if (rejected.length > 0) {
    const at = group.find((g) => g.index === from.line)!.line;
    return { ...failed("locked"), problem: null, rejected, missing, caret: point(at.stops[Math.min(from.index, at.stops.length - 1)] ?? 0, at.baseline) };
  }
  const next: Item[] = [...stream.slice(0, lo), ...fresh, ...stream.slice(hi)];
  // 同じ送りの数字 1 桁は、置き場所だけ元の桁と同じ。書き戻す字は新しいまま、飾りや移動・
  // 表示の検査もふつうの置換と同じ経路を通す。行を組み直して元の字間や折り返しを失わない。
  const one = fresh[0];
  const digit = removed.length === 1 && fresh.length === 1 && one?.kind === "new" && one.model === removed[0]
    && sameDigitPlace(one.model.e, one) ? one : null;
  const placeOf = (x: Item): OldItem | null => x.kind === "old" ? x : x === digit ? digit.model : null;
  if (fresh[0]?.kind === "soft" && removed[0]?.kind === "para") soften(next, lo);
  /** キャレット：入れた文字列の終わり（列の中の位置） */
  const caretAt = lo + fresh.length + suffix;

  // 段落に分ける。段落の頭と尻の行の切れ目は除く（段落の切れ目と重なった）
  const paragraphs: Item[][] = [[]];
  for (const item of next) {
    if (item.kind === "para") paragraphs.push([]);
    else paragraphs[paragraphs.length - 1]!.push(item);
  }
  /**
   * 段落の終わりに残った行の切れ目は除く。ただし、すぐ後ろの字を消したために終わりに来た、空白の代わりの切れ目は、
   * 空白に直して残す（語の後ろの空白は、文に残る：行の終わりに空白を打ってから字を打ち、その字を消せば、空白が
   * 残る）。行の頭で改行して終わりに来た切れ目は、除くだけ（何も書き足さない）。tails は、直した要素
   */
  const tails = new Map<SoftItem, Item[]>();
  const edge = fresh.length === 0 && removed.some(isCell) ? next[lo - 1] : null;
  const trim = (items: Item[]) => {
    while (items[0]?.kind === "soft") items.shift();
    let n = items.length;
    while (n > 0 && items[n - 1]!.kind === "soft") n--;
    if (n === items.length) return;
    const resolved = n > 0 && items.includes(edge as Item) ? resolve(items) : null;
    for (const soft of items.splice(n) as SoftItem[]) {
      const put = soft === edge && soft.join === "space" ? (resolved?.get(soft)?.put ?? []) : [];
      tails.set(soft, put);
      items.push(...put);
    }
  };
  paragraphs.forEach(trim);
  // 字のない段落（空白だけが残った：行の終わりの空白の前で改行した、など）は、空の段落。空白は消す
  // （字のない行は、文書に書いても行として読めない。空の段落は、呼ぶ側が覚える：open）
  if (paragraphs.some((items) => items.some(isInk))) for (const items of paragraphs) if (!items.some(isInk)) items.length = 0;
  // 字のない行も作れない：選んだ切れ目と段落の端で区切られた並びに字がなければ（行の終わりの空白の前で改行すると、
  // 後ろの段落は、その空白だけの行から始まる）、その空白を、切れ目の1つ（後ろの。なければ前の）と一緒に消す
  for (const items of paragraphs) {
    const hard = (i: number) => items[i]!.kind === "soft" && (items[i] as SoftItem).forced;
    for (let from = 0; from < items.length; ) {
      let to = from;
      while (to < items.length && !hard(to)) to++;
      if (items.slice(from, to).some(isInk) || (from === 0 && to === items.length)) from = to + 1;
      else if (to < items.length) items.splice(from, to - from + 1);
      else items.splice(from - 1, to - from + 1);
    }
    trim(items);
  }

  // 行を置く場所：最初の段落の行の場所。足りなければ、範囲の後ろの段落の行の場所（すぐ下に同じ行送りで続くか、
  // 別の所（次の段）にあるとき）か、最後の場所の下に同じ行送りで足す
  for (let gi = 0; gi < group.length && group[gi]!.para === 0; gi++) slots.push(ownSlot(gi));
  let pending = group.map((_, gi) => gi).filter((gi) => group[gi]!.para > 0);
  const slotAt = (k: number): Slot => {
    while (slots.length <= k) {
      const last = slots[slots.length - 1]!;
      const gi = pending[0];
      if (gi !== undefined) {
        const g = group[gi]!;
        const down = g.line.baseline - last.baseline;
        const apart = (g.line.stops[0] ?? 0) > last.end + last.pitch || inkEnd(g.line) < last.start - last.pitch;
        if (down <= 0 || down > 3 * last.pitch || apart || Math.abs(down - last.pitch) <= 0.1 * last.pitch) {
          pending = pending.slice(1);
          slots.push(ownSlot(gi));
          continue;
        }
        // すぐ下に、違う間隔で続く段落：同じ行送りに組み直す（その段落の行の場所は使わない）
        pending = pending.filter((x) => group[x]!.para !== g.para);
      }
      slots.push({ ...last, baseline: last.baseline + last.pitch, own: null, added: true, start: bodyStart(last), wasFirst: false });
    }
    return slots[k]!;
  };

  // 編集の届かない行：同じ形・同じ役（最初の行か）で組む、元の行の頭から始まる行のうち、編集した行（lo のある行）の
  // 2つ前までの行（1つ前の行は、編集した行の頭の語が短くなれば、それを引き上げる）と、編集した範囲より後ろの行。
  // 後ろに続く字が変わらないので、詰め直しても元と同じ所で切れる
  const edited = group.findIndex((g, gi) => lo <= base[gi]! + g.line.elements.length);
  // 何も変えない編集（同じ字への置き換え・何も入れない）は、どの行も届かない：何も動かさない
  const idle = digit !== null || (removed.length === 0 && fresh.length === 0);
  const settled = (gi: number, first: boolean, shape: Shape): boolean => {
    const g = group[gi]!;
    return shapes[g.para] === shape && g.first === first && (idle || gi <= edited - 2 || base[gi]! >= hi);
  };

  // つないだ段落：上げた限り（raise）は、上の段落の切れ目だけから読んだ見立て。後ろの段落の、2行以上から読んだ限りも
  // 越えない（越えると、どの元の行も入れずに折った所より先へ、行が出る）。上の段落の行が実際に使った幅（pull）は使える
  for (const items of paragraphs) {
    const paras = new Set(items.flatMap((x) => (x.kind === "old" ? [group[x.line]!.para] : [])));
    const [own, ...joined] = [...paras].map((p, k) => (k === 0 || linesOf(p).length >= 2 ? shapes[p]! : null));
    if (!own || own.align !== "start" || own.measure === null || own.pull == null) continue;
    for (const s of joined) if (s && (s.align === "start" || s.align === "justify") && s.measure !== null) own.measure = Math.max(own.pull, Math.min(own.measure, s.measure));
  }

  // 組む
  const rows: Row[] = [];
  // 元の要素は stream で一意なので、同じ番号で置き先を引く。追加分だけを別に持つ。
  const oldRows: Row[] = [];
  const freshRows = new Map<Item, Row>();
  const rowOf = (x: Item): Row | undefined => x.kind === "old" ? oldRows[base[x.line]! + x.k] : freshRows.get(x);
  let previous = shapes[0]!;
  let used = 0;
  const composedShapes: ParagraphShape[] = [];
  /** 行の中に溶けた、組みが選んだ切れ目：切れ目の代わりに置いた空白・隙間（置かなければ、すぐ前の要素） */
  const dissolved = new Set<Item>();
  paragraphs.forEach((items, q) => {
    const head = items.find((x): x is OldItem | NewItem => x.kind === "old" || x.kind === "new");
    const shape = head ? shapes[group[lineOf(head)]!.para]! : previous;
    previous = shape;
    composedShapes.push(narrow.has(shape) ? { ...shape, measure: narrow.get(shape)! } : { ...shape });
    const ctx = context(shape);
    const resolved = resolve(items);
    const units = unitsOf(items, preferred);
    const eps = 1e-6 * group[0]!.line.line.size;
    const emit = (a: number, b: number, final: boolean) => {
      const slot = slotAt(used++);
      const first = a === 0;
      const { items: placed } = rowItems(units, a, b, resolved, dissolved);
      const room = available(slot, first, shape);
      const row = compose(placed, slot, first, final, room, shape, ctx, q, b < units.length && (units[b - 1]!.forced || (ctx.justify && units[b - 1]!.preferred)));
      rows.push(row);
      for (const item of placed) {
        if (item.kind === "old") oldRows[base[item.line]! + item.k] = row;
        else freshRows.set(item, row);
      }
    };
    if (units.length === 0) return emit(0, 0, true);
    for (let u = 0; u < units.length; ) {
      const slot = slotAt(used);
      const room = available(slot, u === 0, shape);
      const head = placeOf(units[u]!.items[0]!);
      let m = 1;
      if (head && head.k === 0 && settled(head.line, u === 0, shape)) {
        // 編集の届かない行：元の切れ目のまま
        const soft = softAfter[head.line];
        let end = u;
        while (end < units.length) {
          const part = units[end++]!.items;
          if (soft && part[part.length - 1] === soft) break;
        }
        m = end - u;
      } else {
        // 入るだけ入れる（少なくとも1つ。1語が限りより長ければ、はみ出す）。作者が折った切れ目では、必ず改行する
        // 字のない行は作らない：字が入るまでは、限りを超えても入れる
        let inked = units[u]!.items.some(isInk);
        /**
         * 組みが選んだ切れ目（両端ぞろえ）で折ると、行が広がりすぎるか：語の間が、段落でいちばん広げた行より広い
         * （前の行から語が送られてきて、切れ目までの残りが短い行・語を消して短くなった行）。広がりすぎるなら、
         * そこでは折らずに、入るだけ入れる。行の幅の限りがなければ、折る
         */
        const loose = (b: number): boolean => {
          if (!ctx.justify) return true;
          if (room === null) return false;
          const { width, seps } = arrange(rowItems(units, u, b, resolved).items, ctx, 1, slot.own);
          return !(seps > 0) || room - (width - seps) > shape.loose * seps + eps;
        };
        /** 次の行の語を引き上げてよい幅（ParagraphShape.pull） */
        const pullRoom = room !== null && shape.measure !== null && shape.pull != null ? room - (shape.measure - shape.pull) : room;
        /** 単位 k が、この行より後ろの元の行から来たか（上げる語か）。元の行は、覚えたもの（Composition.origins） */
        const lifted = (k: number) => {
          const items = units[k]!.items;
          if (slot.own === null || items.some((x) => x.kind === "new")) return false;
          const head = items.find((x): x is OldItem => x.kind === "old" && x.e.kind === "cell") ?? items.find((x): x is OldItem => x.kind === "old");
          return head !== undefined && originOf(head) > slot.baseline + 0.5 * group[0]!.line.line.size;
        };
        while (u + m < units.length && !units[u + m - 1]!.forced && !(units[u + m - 1]!.preferred && !loose(u + m))) {
          const limit = lifted(u + m) ? pullRoom : room;
          if (limit !== null && inked && fitWidth(rowItems(units, u, u + m + 1, resolved).items, ctx, shape.shrink, slot.own) > limit + eps) break;
          inked ||= units[u + m]!.items.some(isInk);
          m++;
        }
      }
      emit(u, u + m, u + m === units.length);
      u += m;
    }
  });

  /** 行を組む：そろえ方に合わせて置き、両端ぞろえなら語の間を広げる。元の行と同じなら、元のまま */
  function compose(items: readonly Item[], slot: Slot, first: boolean, final: boolean, room: number | null, shape: Shape, ctx: Arrange, paragraph: number, chosen: boolean): Row {
    const own = slot.own === null ? null : group[slot.own]!;
    const whole = (gi: number) => items.length === group[gi]!.line.elements.length && items.every((x, k) => {
      const original = placeOf(x);
      return original?.line === gi && original.k === k;
    });
    // 元の行のまま：同じ場所に、同じ要素が、同じ役（最初の行か・最後の行か）で並ぶ
    if (own && slot.own !== null && whole(slot.own) && own.first === first && (shape.align !== "justify" || own.last === final) && shapes[own.para] === shape) {
      const at = new Map<Item, number>();
      for (const x of items) at.set(x, placeOf(x)!.e.start);
      return { slot, paragraph, first, items, at, start: slot.start, end: slot.end, kept: true, chosen, stretch: stretch[slot.own] ?? 1 };
    }
    // 元の1行がそのまま、別の場所へ動く（段落が伸び縮みして、後ろの行が1行ずつずれる）：字の並びは元のまま、行送りの
    // 向きにだけ動かす（形を保って送る：監査役の pdf-editor#26。組み直すと、語の間が段落のふつうの間隔になり、字の
    // 位置が少しずつ変わる）。同じ役（最初の行か・両端ぞろえの最後の行か）で、同じ組みの形のときだけ
    const source = items.length ? placeOf(items[0]!)?.line ?? -1 : -1;
    const from = source >= 0 ? group[source]! : null;
    if (from && source !== slot.own && whole(source) && from.first === first && (shape.align !== "justify" || from.last === final) && shapes[from.para] === shape) {
      const at = new Map<Item, number>();
      for (const x of items) at.set(x, placeOf(x)!.e.start);
      return { slot, paragraph, first, items, at, start: from.line.stops[0] ?? 0, end: inkEnd(from.line), kept: false, chosen, stretch: stretch[source] ?? 1 };
    }
    // 字の間隔：元の行の場所に残る隣どうしは元のまま、ほかは段落のふつうの間隔（arrange）。行ごと別の場所へ動く
    // ときも同じ（1字ずつ打って語が1つずつ動いても、まとめて動いても、同じ組みになる）
    const relative = new Map<Item, number>();
    const natural = arrange(items, ctx, 1, slot.own, relative);
    let scale = 1;
    if (ctx.justify && room !== null && natural.seps > 0) {
      const fill = (room - (natural.width - natural.seps)) / natural.seps;
      scale = final ? Math.min(1, fill) : fill;
    }
    const set = scale === 1 ? natural : arrange(items, ctx, scale, slot.own, relative);
    const width = set.width;
    const start = shape.align === "end" ? slot.end - width : shape.align === "center" ? (slot.start + slot.end) / 2 - width / 2 : startOf(slot, first, shape);
    for (const [x, v] of relative) relative.set(x, start + v);
    return { slot, paragraph, first, items, at: relative, start, end: start + width, kept: false, chosen, stretch: scale };
  }

  // 入力前の試し組みは、編集そのものと同じ場所で行を割る。幅の比較に必要な値が揃ったら、
  // 捨てるだけの飾り・字の書き換え命令・次の編集のための覚えを作らない。実際の編集と、
  // 幅を超えた編集を断るかの検査（caretRoom の full）は、この先の完全な計画を使う。
  const addedRowsCount = rows.filter((r) => r.slot.own === null).length;
  if (measure) {
    const { line, index } = caretOf();
    return {
      problem: null, rejected, added: addedRowsCount, caretAt: { line, index },
      lines: rows.map((r) => ({ baseline: r.slot.baseline, start: r.start, end: r.end })),
    };
  }

  // 字に付いた飾り（decor.ts）：組む前の配置から読む
  /** 段落の字に付いたもの（図形・注釈）：流れのものでも、流れを止めるものでもない */
  const attached = attachedDecor(page, group.map((g) => g.index), [...executions][0]!, d, n);
  const decorations = attached.decorations;
  // 字に付いた飾りを、組んだ後の字の所へ作り直す
  const typed = new Set<Item>(fresh.filter((x) => x.kind === "new" || x.kind === "gap"));
  /** 元の行の終わりの隙間（字のない空白）：文書にはない（編集器が覚えているだけ：line.ts の withHeld） */
  const unwritten = (x: Item | undefined): boolean => x !== undefined && x.kind === "old" && x.e.kind === "gap" && group[x.line]!.line.elements.slice(x.k).every((e) => e.kind === "gap");
  /** 段落の終わりの、入れた所より前の空白（元の字） */
  const endBlanks: Item[] = [];
  /** 打った字が受け継ぐ飾り（decor.ts）：消した最初の字。入れただけなら、すぐ前の要素と、行の切れ目をまたぐ前後の字 */
  const inheritance = ((): { from: Item; also: Item | null }[] => {
    const firstRemoved = removed.find((x) => x.kind === "old" && x.e.kind === "cell");
    if (firstRemoved) return [{ from: firstRemoved, also: null }];
    // すぐ前の、文書にない隙間は、この編集で初めて書く：打った空白と同じに、その前の要素の飾りを受け継ぐ
    // （空白・字と1つずつ打っても、まとめて入れても、同じ）
    let before = lo - 1;
    for (; unwritten(stream[before]); before--) typed.add(stream[before]!);
    const [prev, following] = [stream[before], stream[hi]];
    // 段落の始まり：すぐ後ろの字
    if (!prev || prev.kind === "para") return following?.kind === "old" ? [{ from: following, also: null }] : [];
    const out: { from: Item; also: Item | null }[] = [];
    if (prev.kind === "old") out.push({ from: prev, also: null });
    // 行の切れ目の所：前の字と後ろの字（間は、空白と、行の切れ目が1つ）
    let [a, b, soft] = [lo - 1, hi, 0];
    for (; a >= 0 && !isInk(stream[a]) && stream[a]!.kind !== "para"; a--) if (stream[a]!.kind === "soft") soft++;
    for (; b < stream.length && !isInk(stream[b]) && stream[b]!.kind !== "para"; b++) if (stream[b]!.kind === "soft") soft++;
    if (soft === 1 && isInk(stream[a]) && isInk(stream[b])) out.push({ from: stream[a]!, also: stream[b]! });
    // 段落の終わり（最後の字の後ろの、行の端の空白の後ろ）：前の行から続く飾り（前の行の最後の字も、同じ飾りか、
    // 同じ見た目の飾りが覆う。1行の段落では、最初の字）。間の空白（元の字）は、元は飾りがなくても、後ろに飾りの字が
    // 続くあいだだけ、その飾りのもの（#54）
    if (soft === 0 && !isInk(prev) && isInk(stream[a]) && (b >= stream.length || stream[b]!.kind === "para")) {
      let s = a;
      while (s > 0 && stream[s - 1]!.kind !== "para" && stream[s - 1]!.kind !== "soft") s--;
      if (s > 0 && stream[s - 1]!.kind === "soft") {
        for (s -= 2; s >= 0 && !isInk(stream[s]) && stream[s]!.kind !== "para" && stream[s]!.kind !== "soft"; s--);
        if (s < 0 || !isInk(stream[s])) s = a;
      } else while (!isInk(stream[s])) s++;
      out.push({ from: stream[a]!, also: stream[s]! });
      for (let k = a + 1; k < lo; k++) if (stream[k]!.kind === "old" && !typed.has(stream[k]!)) endBlanks.push(stream[k]!);
    }
    return out;
  })();
  /** 元の行ごとの、残る字（消さない字）の、最初と最後（要素の番号。なければ -1） */
  const inkEdges = decorations.length ? group.map((g, gi): [number, number] => {
    const ink = (i: number) => (i < lo || i >= hi || kept.has(stream[i]!)) && isInk(stream[i]);
    const first = base[gi]!;
    const end = first + g.line.elements.length;
    let start = first, last = end - 1;
    while (start < end && !ink(start)) start++;
    if (start === end) return [-1, -1];
    while (last > start && !ink(last)) last--;
    return [start - first, last - first];
  }) : [];
  /** 覚えた「覆っていない字」（ページの chars の番号）の、項目 */
  const itemOfChar = new Map<number, Item>();
  if (attached.beyond.size > 0 || attached.bare.length > 0) group.forEach((g, gi) => g.line.elements.forEach((e, k) => e.kind === "cell" && e.chars.forEach((c) => itemOfChar.set(c, stream[base[gi]! + k]!))));
  /**
   * 段落の終わりの、元は飾りのなかった空白（decor.ts の bare）：覚えた空白と、この編集で、後ろに字を入れた空白（どの
   * 飾りも掛かっていないもの）
   */
  const bare = new Set<Item>(attached.bare.flatMap((c) => itemOfChar.get(c) ?? []));
  if (endBlanks.length > 0 && decorations.length > 0) {
    const covered = new Set<Item>(decorations.flatMap((dec) => dec.pieces.flatMap((p) => Array.from({ length: p.to - p.from }, (_, k) => stream[base[p.line]! + p.from + k]!))));
    for (const x of endBlanks) if (!covered.has(x)) bare.add(x);
  }
  // 作り直す飾りは、ページ分けを決めた後に、載るページと一緒に決める（下の planDecor）
  const decorChanges = decorations.length ? redecorate<Item>(
      decorations,
      d,
      n,
      // 行の終わりの隙間（字のない空白）は、文書に書かない：飾りを掛ける項目に入れない
      rows.map((r) => {
        let count = r.items.length;
        while (count > 0 && isGap(r.items[count - 1]!)) count--;
        return { baseline: r.slot.baseline, home: r.slot.own, kept: r.kept, items: count === r.items.length ? r.items : r.items.slice(0, count), at: (x: Item) => r.at.get(x) ?? 0 };
      }),
      {
        old: (line, k) => stream[base[line]! + k]!,
        ink: (x) => isInk(x),
        advance: advanceOf,
        typed: (x) => typed.has(x),
        inherit: inheritance,
        // 行の切れ目（同じ段落の行）の、手前の行の最後の字と、先の行の最初の字（残る字で見る：間の字・行は、すべて消える）
        breaks: (a, b) => {
          if (a.kind !== "old" || b.kind !== "old" || !(a.line < b.line) || a.k !== inkEdges[a.line]![1] || b.k !== inkEdges[b.line]![0]) return false;
          for (let gi = a.line; gi < b.line; gi++) if (softAfter[gi] === null || (gi > a.line && inkEdges[gi]![0] >= 0)) return false;
          return true;
        },
        beyond: decorations.map((dec) => (attached.beyond.get(dec) ?? []).flatMap((c) => itemOfChar.get(c) ?? [])),
        bare: [...bare],
      },
  ) : [];

  function caretOf(): { point: Vector; line: number; index: number } {
    // 入れた文字列の終わり：前の要素の終わり。前が段落・行の切れ目なら、後ろの要素の行の始まり
    const before = next[caretAt - 1];
    const after = next[caretAt];
    const at = (item: Item, end: boolean): { point: Vector; line: number; index: number } | null => {
      const row = rowOf(item);
      const s = row?.at.get(item);
      if (!row || s === undefined) return null;
      const k = row.items.indexOf(item);
      // 隙間の終わりは、次の要素の始まり（語の間を広げた行では、隙間も広がっている）
      const following = end && isGap(item) ? row.at.get(row.items[k + 1]!) : undefined;
      return { point: point(following ?? s + (end ? advanceOf(item) : 0), row.slot.baseline), line: rows.indexOf(row), index: k + (end ? 1 : 0) };
    };
    if (before && before.kind !== "para" && before.kind !== "soft") {
      const p = at(before, true);
      if (p) return p;
    }
    if (after && after.kind !== "para" && after.kind !== "soft") {
      const p = at(after, false);
      if (p) return p;
    }
    // 段落の終わりの、行の切れ目の後ろ（後ろの行の字をすべて消した）：切れ目を空白に直していれば、その後ろ。
    // なければ、前の行の終わり
    for (let i = caretAt - 1; i >= 0 && next[i]!.kind === "soft"; i--) {
      const put = tails.get(next[i] as SoftItem);
      const space = put?.[put.length - 1];
      const p = space ? at(space, true) : null;
      if (p) return p;
      const prior = next[i - 1];
      if (prior && prior.kind !== "para" && prior.kind !== "soft") {
        const p = at(prior, true);
        if (p) return p;
      }
    }
    // 空の段落・行の切れ目の後ろ：その段落の行の始まり
    let q = 0;
    for (let i = 0; i < caretAt; i++) if (next[i]!.kind === "para") q++;
    const row = (before?.kind === "soft" ? rows.find((r) => r.paragraph === q && after && r.items.includes(after)) : null) ?? rows.find((r) => r.paragraph === q) ?? rows[rows.length - 1]!;
    return { point: point(row.start, row.slot.baseline), line: rows.indexOf(row), index: 0 };
  }
  // 後ろに続くものを送る（flow.ts）：段落の下の端が動いた分だけ、同じ流れの後ろに続くものを、互いの間隔を保って
  // 動かす。「落ち着いた行」は、自分の場所のある行（文書の元の行と、後ろを送って場所を空けた行）。足した行のうち、
  // 後ろを送れていないものは落ち着いていない：下のものに重なりうる（覚えの added・結果の overlap）。送る長さは、
  // 落ち着いた最後の行と、組んだ後の行の場所だけで決まる（1字ずつ打っても、まとめて入れても、同じだけ送る）
  const tiny = 1e-6 * group[0]!.line.line.size;
  const settledLines = group.filter((_, gi) => !ownSlot(gi).added);
  // 落ち着いた最後の行から上へ、同じ列に続く行
  let tailFrom = settledLines.length - 1;
  while (tailFrom > 0) {
    const [p, q] = [settledLines[tailFrom - 1]!, settledLines[tailFrom]!];
    const pitch = shapes[q.para]!.pitch;
    const down = q.line.baseline - p.line.baseline;
    if (down <= 0 || down > 3 * pitch || (q.line.stops[0] ?? 0) > inkEnd(p.line) + pitch || inkEnd(q.line) < (p.line.stops[0] ?? 0) - pitch) break;
    tailFrom--;
  }
  const tail = settledLines.slice(Math.max(0, tailFrom));
  const model = tail[tail.length - 1] ?? group[0]!;
  const tailPitch = shapes[model.para]!.pitch;
  /** 落ち着いた最後の行のベースライン（落ち着いた行がなければ、最初の行の1つ上） */
  const rest = tail.length > 0 ? model.line.baseline : group[0]!.line.baseline - tailPitch;
  const columnLines = (tail.length > 0 ? tail : group).map((g) => g.line);
  const columnStart = Math.min(...columnLines.map((l) => l.stops[0] ?? 0));
  const columnEnd = Math.max(...columnLines.map(inkEnd));
  const tailTop = tail.length > 0 ? tail[0]!.line.baseline : rest;
  // 列の行か：行の場所（slot）と、組んだ字の範囲（start〜end）の広い方で見る。同じベースラインに並ぶ2つの段落を
  // つなぐと、行の場所は前の段落の行（列の外）のままでも、字は列まで並ぶ（#51：ZapfDingbats の表の記号と名前）
  const inTail = (r: Row) => r.slot.baseline >= tailTop - tiny && Math.min(r.slot.start, r.start) < columnEnd + r.slot.pitch && Math.max(r.slot.end, r.end) > columnStart - r.slot.pitch;
  const inkRows = rows.filter((r) => r.items.some(isInk));
  const tailRows = inkRows.filter((r) => inTail(r)).sort((a, b) => a.slot.baseline - b.slot.baseline);
  // 組んだ後の、この列の最後の行。字が1つも残らなければ、最初の行の場所は残す（画面が、そこにキャレットを残す）。
  // この列に行が残らなければ（前の段だけに収まった）、列の最初の行の1つ上
  const after = tailRows.length > 0 ? tailRows[tailRows.length - 1]!.slot.baseline : inkRows.length === 0 ? tailTop : tailTop - tailPitch;
  /** 送る行（lines の番号）→ 送る長さ（行送りの向き。下へが正）・送りきれなかったときに流れを止めたもの・組んだ後の、落ち着いた最後の行 */
  const carriedLines = new Map<number, number>();
  const carriedAnnotations = new Map<number, readonly [number, number]>();
  const carriedGraphics = new Map<number, readonly [number, number]>();
  const stretchedShapes = new Map<number, { level: number; by: number }>();
  const borneLines = new Map<number, number>();
  const movedBlocks: MovedBlock[] = [];
  /** movedBlocks と同じ並びの、かたまりの層・範囲・動く長さ（ページを分けたとき、元のページに残る分に切るのに使う） */
  const blockParts: { tier: Flow["tiers"][number]; cell: { readonly s0: number; readonly s1: number; readonly t0: number; readonly t1: number }; shift: number }[] = [];
  /** いちばん長く送った長さ（行・注釈） */
  let sent = 0;
  let stop: FlowStop | null = null;
  let settledBottom: number | null = null;
  /** 流れの列（行の向きの範囲） */
  let flowColumn: readonly [number, number] = [columnStart, columnEnd];
  let flowed: ParagraphPlan["flow"] = null;
  let scattered = false;
  /** 落ち着いていない行（足したままの行）か */
  const unsettled = (r: Row): boolean => (settledBottom !== null && inTail(r) ? r.slot.baseline > settledBottom + tiny : r.slot.added);
  /**
   * ページを分け直した結果（pages.ts）：ページごとのずれ・行（rows）の載るページ・ほかのものの載るページ・ページでの
   * 動き（1枚の上の動き −（ずれの変わった分））
   */
  type Paged = {
    readonly offsets: readonly number[];
    readonly rows: ReadonlyMap<Row, number>;
    /** 動く・ページの変わる行（lines の番号）→ ページでの動きと、載るページ */
    readonly lines: ReadonlyMap<number, { readonly by: number; readonly sheet: number }>;
    /** 行・図形・画像・注釈・運び手の、載るページ（見たものだけ） */
    readonly at: { readonly lines: ReadonlyMap<number, number>; readonly shapes: ReadonlyMap<number, number>; readonly images: ReadonlyMap<number, number>; readonly annotations: ReadonlyMap<number, number>; readonly carriers: ReadonlyMap<number, number> };
    readonly moves: { readonly annotations: ReadonlyMap<number, readonly [number, number]>; readonly graphics: ReadonlyMap<number, readonly [number, number]> };
    readonly graphics: PageGraphics | null;
    /** この段落の字に付いた飾りの、載るページ（ページ分けの単位にしたもの・位置で決めたもの） */
    readonly decor: ReadonlyMap<Decoration, number>;
  };
  let paged = null as Paged | null;
  /** readFlow が、ページを分ける前に落ち着かせた行の数（流れを読めなかったら −1） */
  let triedRows = -1;
  const resetFlow = () => {
    carriedLines.clear();
    carriedAnnotations.clear();
    carriedGraphics.clear();
    stretchedShapes.clear();
    borneLines.clear();
    movedBlocks.length = 0;
    blockParts.length = 0;
    [sent, stop, settledBottom, flowColumn, flowed, scattered, paged] = [0, null, null, [columnStart, columnEnd], null, false, null];
  };
  /**
   * 流れを読んで、送るものを決める。open なら、ページの下で止まる流れを、止めずに読み（越えた分は、続きのページへ
   * 行く）、ページを分ける。分けられなければ false（何も決めていない）
   */
  const readFlow = (open: boolean, cap = Infinity): boolean => {
    resetFlow();
    triedRows = -1;
    const descent = model.line.descent;
    const head = tail.find((g) => g.para === model.para && g.first);
    const origin: FlowOrigin = {
      own: new Set(group.map((g) => g.index)),
      direction: d,
      normal: n,
      size: model.line.line.size,
      execution: [...executions][0]!,
      start: columnStart,
      end: columnEnd,
      top: tail.length > 0 ? Math.min(...tail.map((g) => g.line.baseline - g.line.ascent)) : rest - model.line.ascent,
      bottom: rest + descent,
      first: head ? { baseline: head.line.baseline, start: head.line.stops[0] ?? 0, end: inkEnd(head.line) } : null,
      last: tail.length > 0 ? lastLineOf(model.line) : null,
    };
    const graphics = page.graphics?.(origin.execution) ?? null;
    const pinnedLinesOf = page.pinned?.() ?? new Set<number>();
    const pinnedGraphicsOf = page.pinnedGraphics?.(origin.execution) ?? new Set<number>();
    // ページの、覚えた流れ（帳簿）。この段落の覚え：同じコンテンツ・同じ向きの段落のもので、送ってあるものが、今も
    // 段落の外にあるとき（下の段落をつないで、送ってあった行が段落の行になったら、今の配置から読み直す）
    const ledger = page.flows?.() ?? [];
    const waiting = page.waiting?.() ?? [];
    const mine = ledger.find((e) => e.paragraph === pb) ?? null;
    // 場所を待っている行を落ち着かせる組み直し（options.follow）で、覚えた流れがなければ、行を残したときに読んだ流れ：
    // ユーザーが見ていない段落を動かすのは、残したときと同じ流れが、今度は収まるときだけ（足したままの行があると、
    // 周りの行・段落の読み方が変わりうる：今の配置から読み直した流れは、残したときの流れとは限らない）
    const left = options.follow && !mine ? (waiting.find((w) => w.memory && [...w.lines].some((i) => origin.own.has(i)))?.memory ?? null) : null;
    const known = mine ? mine.memory : left;
    const alike = (m: FlowMemory) => m.origin.execution === origin.execution && m.origin.normal[0] * n[0] + m.origin.normal[1] * n[1] > 0.9999;
    const usable = known && alike(known) && !known.tiers.some((t) => t.lines.some((i) => origin.own.has(i))) ? known : null;
    // ほかの段落の流れ：まとめて送る長さを決められるのは、同じコンテンツ・同じ向きで、この段落の行を、流れの
    // 始まりに持たないもの（段落をつないだ・分けた後は、今の配置から読み直す）
    const rest0 = ledger.filter((e) => e !== mine);
    const together = (known === null || usable !== null) && rest0.every((e) => alike(e.memory) && ![...e.memory.origin.own].some((i) => origin.own.has(i)));
    const most = (values: readonly (number | undefined)[]): number => {
      const counts = new Map<number, number>();
      for (const v of values) if (v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
      let [best, count] = [0, 0];
      for (const [v, c] of counts) if (c > count) [best, count] = [v, c];
      return best;
    };
    const tierOf = (flow: Flow) =>
      flow.tiers.map((tier) => {
        const shapes: number[] = [], images: number[] = [];
        for (const g of tier.graphics) {
          const c = graphics?.carriers[g];
          if (!c) continue;
          for (const i of c.shapes) shapes.push(i);
          for (const i of c.images) images.push(i);
        }
        const { floor, props, slack, bottom, up, down, borne, annotations, stretched } = tier;
        return { floor, props, slack, bottom, up, down, lines: [...tier.lines, ...borne], borne, shapes, images, annotations, stretched };
      });
    /**
     * 流れを読んで、送る長さを決める。others は、まとめて決める、ほかの段落の流れ。memory は、この段落の覚え。
     * 読めなければ（覚えと合わない・まとめて決められない）null
     */
    /** ページの下で止まる流れか（ページの下の端・本文の下にある柱とページ番号）：越えた分は、続きのページへ行く */
    const opens = (f: { readonly stop: FlowStop; readonly limit: number }): boolean => open && body !== null && (f.stop === "page" || (f.stop === "pinned" && f.limit >= body.bottom - 1e-3 * origin.size));
    // 続きのページにあるものの、そのページのずれ（切り抜きの窓の中で動かせる長さを、元の位置のものに戻す）
    const homeSheets = spread ? sheetHomes(page) : null;
    const fit = 1e-3 * origin.size;
    /** 本文の外にある（柱・ページ番号の所）か、本文の全体に掛かる（下地・ページの枠）：送れないものでも、分ける妨げにならない */
    const apart = (t0: number, t1: number, ground: boolean) => body !== null && (t0 >= body.bottom - fit || t1 <= body.top + fit || (ground && t0 <= body.top + fit && t1 >= body.bottom - fit));
    /** 注釈の外観の字だけの行か */
    const ofAppearance = (l: EditableLine): boolean => {
      let any = false;
      for (const e of l.elements) {
        if (e.kind !== "cell") continue;
        for (const c of e.chars) {
          if (!page.text.chars[c]!.source.fromAnnotation) return false;
          any = true;
        }
      }
      return any;
    };
    /** 行を運ぶ運び手（フォームの中の字だけの行） */
    const bearer = (i: number): number | undefined => {
      const owners = new Set(page.lines[i]!.elements.flatMap((e) => (e.kind === "cell" ? e.chars.map((c) => graphics?.ofExecution.get(page.text.chars[c]!.run.execution) ?? -1) : [])));
      return owners.size === 1 && !owners.has(-1) ? [...owners][0]! : undefined;
    };
    const carries = new Map<number, ReturnType<typeof lineCarry>>();
    const carryOf = (i: number) => carries.get(i) ?? carries.set(i, lineCarry(page, page.lines[i]!, origin.execution, d, n)).get(i)!;
    /**
     * 欄に縛られた流れ（次の欄が続く流れ）。流れの欄の、行の向きの終わりより先に始まる、その流れが送らない本文の行は、
     * 読む順で、その欄の後（段組みの次の欄・表の右の欄）：その流れの続きを次のページへ送ると、読む順が、次のページ →
     * 元のページの次の欄、になる（次の欄へ流す仕組みは、まだない）。そういう流れは、ページの下の端で止まり（これまで
     * どおり）、送るものは、今のページに残す（ほかの流れのページ分けは、妨げない）。欄の終わりと、送るものは、流れの
     * 覚えのもの：どの段落を先に直したかで、変わらない。bodyStarts は、本文の行（続きのページの行と、元のページの、
     * 本文の範囲にある行）の、行の向きの始まり
     */
    const bodyStarts: { readonly line: number; readonly start: number }[] = [];
    if (open && body && paging) {
      const mineLines = new Set([...origin.own, ...(usable ? usable.origin.own : [])]);
      page.lines.forEach((l, i) => {
        if (!(l.direction[0] * d[0] + l.direction[1] * d[1] > 0.9999) || ofAppearance(l)) return;
        if (!mineLines.has(i)) {
          if (l.locked === "invisible" || bearer(i) !== undefined) return;
          if (!(paging.line(i) > 0) && (pinnedLinesOf.has(i) || apart(carryOf(i).t0, carryOf(i).t1, false))) return;
        }
        bodyStarts.push({ line: i, start: Math.min(l.stops[0] ?? Infinity, l.stops[l.stops.length - 1] ?? Infinity) });
      });
    }
    const columnBound = (end: number, own: ReadonlySet<number>, lines: readonly number[]): boolean => {
      if (bodyStarts.length === 0) return false;
      const sends = new Set(lines);
      return bodyStarts.some((x) => x.start >= end - fit && !own.has(x.line) && !sends.has(x.line));
    };
    /**
     * 本文の外の段落（柱・ページ番号の所の行・ページの外に書かれた行）の流れ：ページに縛る（欄に縛られた流れと同じ：
     * ページの下の端で止まり、送るものは、今のページに残す）。続きのページは、本文が収まらない分のためのもの：本文で
     * ないものを伸ばしても、ページは増やさない（柱が続きのページへ行く・ページの外の行が、足したページに現れる）。
     * 段落の範囲は、流れの覚えのもの（元の位置の座標）：どの段落を先に直したかで、変わらない
     */
    const pageBound = (from: FlowOrigin): boolean => apart(from.top, from.bottom, false);
    const attempt = (others: readonly FlowEntry[], memory: FlowMemory | null) => {
      const before = [...others.map((e) => e.memory), ...(memory ? [memory] : [])];
      // 今の、ものごとの送ってある長さ（元の位置から）。流れが、この段落の覚えだけなら、覚えた長さそのまま
      const old = others.length > 0 ? jointShifts(before.map((m) => jointOf(m, page.lines))) : null;
      if (others.length > 0 && !old) return null;
      /** この段落そのものが、上の段落の流れに送られている長さ */
      const own = memory ? new Set([...origin.own, ...memory.origin.own]) : origin.own;
      /** 段落の行のうち、流れの始まりの欄のもの：段落ごと送られている長さは、これで決まる（flowTail） */
      const ownTail = flowTail(page.lines, memory ? memory.origin : origin, own);
      const frame = old ? (memory ? old.frames[before.length - 1]! : most(flowTail(page.lines, origin, origin.own).map((i) => old.lines.get(i)))) : 0;
      // 場所を待っている、ほかの段落（まとめて決める流れのないもの）：足したままの行は、場所を持たないものとして読む
      const alone = memory && !old ? flowHomeOf(memory) : null;
      const idle = waiting.length > 0 ? waitingHome(waiting, old?.lines ?? alone?.lines ?? null, new Set([...own, ...others.flatMap((e) => [...e.memory.origin.own])])) : [];
      const home: FlowHome | undefined = old
        ? { lines: old.lines, shapes: old.shapes, images: old.images, annotations: old.annotations, stretched: old.stretched, extents: [...others.map((e) => ({ lines: e.memory.origin.own, start: e.memory.origin.start, end: e.memory.origin.end, bottom: e.memory.origin.bottom })), ...idle] }
        : alone
          ? idle.length > 0
            ? { ...alone, extents: idle }
            : alone
          : idle.length > 0
            ? { lines: new Map(), shapes: new Map(), images: new Map(), annotations: new Map(), extents: idle }
            : undefined;
      // 元の位置での、流れの始まり
      const from: FlowOrigin = memory
        ? { ...memory.origin, own }
        : frame !== 0
          ? { ...origin, top: origin.top - frame, bottom: origin.bottom - frame, first: origin.first ? { ...origin.first, baseline: origin.first.baseline - frame } : null, last: origin.last ? { ...origin.last, baseline: origin.last.baseline - frame } : null }
          : origin;
      const homeAt: FlowHome | undefined = homeSheets ? { ...(home ?? { lines: new Map(), shapes: new Map(), images: new Map(), annotations: new Map() }), sheets: homeSheets } : home;
      let flow = flowBelow(page, from, pinnedLinesOf, pinnedGraphicsOf, homeAt, memory ? attachedDecor(page, [...own], origin.execution, d, n) : attached);
      // 読み直した流れの層のものが覚えと違えば、覚えは当たらない。当たれば、層の床と下の端は、覚えたものを使う
      if (memory) {
        if (!flowMatches(page, flow, memory)) return null;
        flow = steadied(flow, memory);
      }
      /** 送る前の、段落の最後の行のベースライン（元の位置の座標と、今の位置）と、下の端までの長さ */
      const restHome = memory ? memory.rest : rest - frame;
      const home0 = memory ? memory.rest + frame : rest;
      const drop = memory ? memory.descent : descent;
      const tiers = tierOf(flow);
      /** 欄に縛られた流れか（others の順。最後が、この段落の流れ） */
      const bound = [...others.map((e) => pageBound(e.memory.origin) || columnBound(e.memory.origin.end, e.memory.origin.own, e.memory.tiers.flatMap((t) => t.lines))), pageBound(from) || columnBound(from.end, own, tiers.flatMap((t) => t.lines))];
      /** 段落の下の端が、ベースライン baseline（今の位置）の行の下に来たときの、ページの流れ */
      const jointAt = (baseline: number): JointFlow[] => [...others.map((e) => jointOf(e.memory, page.lines)), { cut: flow.cut, bottom: baseline - frame + drop, own: ownTail, tiers, limit: flow.limit, stop: flow.stop, limitOf: flow.limitOf }];
      let settled = after;
      let settledRows = 0;
      let accepted: JointShifts | null = null;
      let stopped: FlowStop | null = null;
      let capped = false;
      if (after > home0 + tiny) {
        // 伸びた：限りと切り抜きの窓に収まるだけ（行の単位で）送る。収まらない行は、落ち着かない。options.rows は、
        // 落ち着かせてよい行の数（送ると読み方が変わると分かって、やり直すとき）。ほかの段落の流れの限りも見る
        // （この段落が伸びると、下の段落の流れのものも、その分だけ送られる）
        settled = home0;
        for (const r of tailRows) {
          if (r.slot.baseline <= settled + tiny) continue;
          let exceeded: FlowStop | null = "held";
          if (settledRows >= cap) exceeded = "split";
          else if (settledRows < (options.rows ?? Infinity)) {
            const flows = jointAt(r.slot.baseline);
            const shifts = jointShifts(flows);
            if (!shifts) return null;
            exceeded = jointExceeds(flows, shifts, tiny, open ? (i) => !bound[i] && opens(flows[i]!) : undefined);
            if (!exceeded) accepted = shifts;
          } else capped = true;
          if (exceeded) {
            stopped = exceeded;
            break;
          }
          settled = r.slot.baseline;
          settledRows++;
        }
      }
      // 元の下の端に戻れば、この段落の流れは、帳簿から外れる（ものは、残った流れが決める）
      const mineAt = others.length;
      // 最後に収まった行で求めた送りは、確定する位置で求める送りそのもの。
      let shifts = accepted ?? jointShifts(jointAt(settled));
      if (!shifts) return null;
      const targets = shifts.by[mineAt]!;
      const atHome = Math.abs(settled - home0) <= tiny && (others.length > 0 || targets.every((t) => !(Math.abs(t) > tiny)));
      if (atHome && others.length > 0) {
        shifts = jointShifts(others.map((e) => jointOf(e.memory, page.lines)));
        if (!shifts) return null;
      }
      // この段落そのものは、この編集で送られない（段落の行は、組み直す行）：送られるなら、まとめては決められない
      if (others.length > 0) {
        const after = shifts;
        if (Math.abs(most(ownTail.map((i) => after.lines.get(i))) - frame) > tiny) return null;
      }
      /** 落ち着いた下の端が、この編集の前より上がった */
      const freed = settled < (memory ? memory.settled + frame : home0) - tiny;
      return { others, memory, old, frame, own, from, flow, restHome, drop, tiers, bound, settled, settledRows, stopped, capped, freed, shifts, targets, atHome };
    };
    // ページの帳簿ごと読む。読めなければ、この段落の覚えだけで（ほかの段落の流れは、捨てる）。それも当たらなければ、
    // 今の配置から読む
    let read = together ? attempt(rest0, usable) : null;
    // ページを分けてあるページは、帳簿ごと読めるときだけ（続きのページのものの「元の位置」は、帳簿の流れが持つ）
    if (!read && spread) return false;
    if (!read && usable && (rest0.length > 0 || !together)) read = attempt([], usable);
    const resumed = read !== null && usable !== null;
    if (!read) read = attempt([], null)!;
    const { flow, others, memory } = read;
    triedRows = read.settledRows;
    flowColumn = flow.column;
    settledBottom = read.settled;
    stop = read.stopped;
    // この流れの、層ごとの、元の位置からの長さ
    const targets = read.targets;
    const prior = memory ? (read.old ? read.old.by[others.length]! : memory.tiers.map((t) => t.by)) : targets.map(() => 0);
    const members = flow.tiers.map((_, k): FlowMemoryTier => ({ by: targets[k]!, ...read.tiers[k]! }));
    const remembered: FlowMemory = { origin: memory ? read.from : { ...read.from, own: origin.own }, rest: read.restHome, descent: read.drop, settled: read.settled - read.frame, limit: flow.limit, stop: flow.stop, limitOf: flow.limitOf, tiers: members };
    flowed = {
      memory: read.atHome ? null : remembered,
      settled: read.settled,
      rows: read.settledRows,
      others: new Map(others.map((e, i) => [e.key, read.shifts.by[i]!])),
      freed: read.freed,
      capped: read.capped,
      left: read.atHome && read.stopped !== null && !read.capped ? { ...remembered, tiers: members.map((t) => ({ ...t, by: 0 })) } : null,
      resumed,
    };
    // ものごとの、動かす長さ：元の位置からの長さの、この編集の前と後の差。流れが、この段落の覚えだけなら、前は、
    // 覚えた長さそのまま
    const was: Pick<FlowHome, "lines" | "shapes" | "images" | "annotations" | "stretched"> = read.old ?? (memory ? flowHomeOf(memory) : { lines: new Map(), shapes: new Map(), images: new Map(), annotations: new Map() });
    const now = read.shifts;
    const delta = (a: ReadonlyMap<number, number>, b: ReadonlyMap<number, number>, key: number) => {
      const by = (b.get(key) ?? 0) - (a.get(key) ?? 0);
      return Math.abs(by) > tiny ? by : 0;
    };
    /**
     * 伸ばす図形の、伸びた長さ：下の部分の動き −（運び手ごとの動き）。上の段落の流れが運び手ごと送り、中の段落が
     * 伸ばす枠は、下の部分の動き（stretched）に、運び手ごとの動き（shapes）も入っている
     */
    const grownOf = (at: Pick<FlowHome, "shapes" | "stretched">, key: number): number => {
      const x = at.stretched?.get(key);
      return x ? x.by - (at.shapes.get(key) ?? 0) : 0;
    };
    const stretchBy = (key: number) => {
      const by = grownOf(now, key) - grownOf(was, key);
      return Math.abs(by) > tiny ? by : 0;
    };
    const sendLine = (i: number, borne: boolean) => {
      const by = delta(was.lines, now.lines, i);
      if (by === 0 || read!.own.has(i) || carriedLines.has(i) || borneLines.has(i)) return;
      (borne ? borneLines : carriedLines).set(i, by);
    };
    const sendCarrier = (g: number | undefined, by: number) => {
      if (g === undefined || by === 0 || carriedGraphics.has(g)) return;
      carriedGraphics.set(g, [by * n[0], by * n[1]]);
    };
    const sendAnnotation = (i: number) => {
      const by = delta(was.annotations, now.annotations, i);
      if (by === 0 || carriedAnnotations.has(i)) return;
      carriedAnnotations.set(i, [by * n[0], by * n[1]]);
    };
    // 境目は、今の位置で（経路は、前の編集までに運び手ごと送ってあれば、その分だけ動いている）
    const sendStretched = (shape: number, level: number) => {
      const by = stretchBy(shape);
      if (by === 0 || stretchedShapes.has(shape)) return;
      stretchedShapes.set(shape, { level: level + (was.shapes.get(shape) ?? 0), by });
    };
    // この流れの層のもの。まとまり（cells）が送った後の画を言い表すのは、層のものが、どれも同じ長さだけ動くとき
    flow.tiers.forEach((tier, k) => {
      /** この流れから見た、層の動く長さ（名前のない運び手：見えるものを持たないフォームは、これで動かす） */
      const seen = Math.abs(targets[k]! - prior[k]!) > tiny && !(read!.atHome && others.length > 0) ? targets[k]! - prior[k]! : 0;
      const carrierBy = (g: number) => {
        const c = graphics?.carriers[g];
        if (c && c.shapes.length > 0) return delta(was.shapes, now.shapes, c.shapes[0]!);
        if (c && c.images.length > 0) return delta(was.images, now.images, c.images[0]!);
        const borne = tier.borne.filter((i) => bearer(i) === g);
        return borne.length > 0 ? delta(was.lines, now.lines, borne[0]!) : seen;
      };
      // 代表の送りと、ひとまとまりのまま送れるかを、一度の照合で決める。
      let first: number | undefined;
      const check = (by: number) => {
        first ??= by;
        if (Math.abs(by - first) > tiny) scattered = true;
      };
      for (const i of tier.lines) check(delta(was.lines, now.lines, i));
      for (const i of tier.borne) check(delta(was.lines, now.lines, i));
      for (const i of tier.annotations) check(delta(was.annotations, now.annotations, i));
      for (const g of tier.graphics) {
        const by = carrierBy(g);
        check(by);
        sendCarrier(g, by);
      }
      for (const x of tier.stretched) check(stretchBy(x.shape));
      const shift = first ?? 0;
      if (shift !== 0 && tier.lines.length + tier.annotations.length + tier.graphics.length + tier.stretched.length > 0 && Math.abs(shift) > Math.abs(sent)) sent = shift;
      for (const i of tier.lines) sendLine(i, false);
      for (const i of tier.annotations) sendAnnotation(i);
      for (const x of tier.stretched) sendStretched(x.shape, x.level);
      for (const i of tier.borne) sendLine(i, true);
      if (shift === 0) return;
      for (const c of tier.cells) {
        blockParts.push({ tier, cell: c, shift });
        movedBlocks.push({
          quad: [point2(d, n, c.s0, c.t0), point2(d, n, c.s1, c.t0), point2(d, n, c.s1, c.t1), point2(d, n, c.s0, c.t1)],
          by: [shift * n[0], shift * n[1]],
          ...(c.bands ? { stretch: { longer: shift > 0, from: shift > 0 ? (c.bands()?.map((x): [Vector, Vector, Vector, Vector] => [point2(d, n, x.s0, x.t0), point2(d, n, x.s1, x.t0), point2(d, n, x.s1, x.t1), point2(d, n, x.s0, x.t1)]) ?? null) : null } } : {}),
        });
      }
    });
    // ほかの段落の流れだけにあるもの（この段落が伸びて、下の段落の流れの床が動いた…）：まとまりでは言い表せない
    const size0 = carriedLines.size + borneLines.size + carriedGraphics.size + carriedAnnotations.size + stretchedShapes.size;
    for (const e of others) {
      for (const tier of e.memory.tiers) {
        const borne = new Set(tier.borne);
        for (const i of tier.lines) {
          sendLine(i, borne.has(i));
          if (borne.has(i)) sendCarrier(bearer(i), delta(was.lines, now.lines, i));
        }
        for (const i of tier.shapes) sendCarrier(graphics?.ofShape.get(i), delta(was.shapes, now.shapes, i));
        for (const i of tier.images) sendCarrier(graphics?.ofImage.get(i), delta(was.images, now.images, i));
        for (const i of tier.annotations) sendAnnotation(i);
        for (const x of tier.stretched) sendStretched(x.shape, x.level);
      }
    }
    if (carriedLines.size + borneLines.size + carriedGraphics.size + carriedAnnotations.size + stretchedShapes.size > size0) scattered = true;
    if (!open || !body || !paging) return true;

    // ページ分け（pages.ts）：縦に続く1枚の上の、編集の後の配置から、ページを分ける所を決める。本文の下の端を
    // 越えるものから先を、続きのページへ。送れないもの（流れの外のもの）が切れ目より下にあれば、分けない
    const span = (b: Box): [number, number] => {
      const ts = [b[0] * n[0] + b[1] * n[1], b[2] * n[0] + b[1] * n[1], b[0] * n[0] + b[3] * n[1], b[2] * n[0] + b[3] * n[1]];
      return [Math.min(...ts), Math.max(...ts)];
    };
    const dot = (v: readonly [number, number] | undefined) => (v ? v[0] * n[0] + v[1] * n[1] : 0);
    /** 流れが動かすもの：この流れと、まとめて決めた流れの、層のもの */
    const riding = { lines: new Set<number>(), carriers: new Set<number>(), annotations: new Set<number>() };
    const rideCarrier = (g: number | undefined) => g !== undefined && riding.carriers.add(g);
    for (const tier of flow.tiers) {
      for (const i of tier.lines) riding.lines.add(i);
      for (const i of tier.borne) riding.lines.add(i);
      for (const g of tier.graphics) riding.carriers.add(g);
      for (const i of tier.annotations) riding.annotations.add(i);
    }
    for (const e of others) {
      for (const tier of e.memory.tiers) {
        for (const i of tier.lines) riding.lines.add(i);
        for (const i of tier.borne) rideCarrier(bearer(i));
        for (const i of tier.shapes) rideCarrier(graphics?.ofShape.get(i));
        for (const i of tier.images) rideCarrier(graphics?.ofImage.get(i));
        for (const i of tier.annotations) riding.annotations.add(i);
      }
    }
    /**
     * 組み直した段落（覚えた流れのある段落・場所を待っている段落）の行：元の位置にあるとは言えない（足した行かも
     * しれない）。ほかの、流れが運ぶものは、動いた長さが 0 なら、元の位置にある（PageUnit.home）
     */
    const recomposed = new Set<number>();
    for (const e of others) for (const i of e.memory.origin.own) recomposed.add(i);
    for (const w of waiting) for (const i of w.lines) recomposed.add(i);
    /** 元の位置からの長さ total（この編集の後。now から）が 0：元の位置にある */
    const atHome = (total: number | undefined): boolean => Math.abs(total ?? 0) <= tiny;
    const units: PageUnit[] = [];
    /** 単位ごとの、載るページを受け取るもの（そのページへ動かせなければ false）と、単位にならないもの（位置で決める） */
    const placers: ((sheet: number) => boolean)[] = [];
    const loose: { at: number; put: (sheet: number) => boolean }[] = [];
    const unit = (t0: number, t1: number, core: readonly [number, number] | null, rides: boolean, put: (sheet: number) => boolean, more: { readonly over?: boolean; readonly home?: boolean } = {}) => {
      units.push({ t0, t1, rides, ...(core ? { core } : {}), ...(more.over ? { over: true } : {}), ...(more.home ? { home: true } : {}) });
      placers.push(put);
    };
    /**
     * 欄に縛られた流れ（上の columnBound）の送るもの：今のページに残す（ページを分ける単位にしない：越えても、
     * 切れ目を作らず、切れ目より下にあっても、ほかのものを分ける妨げにならない）
     */
    const kept = { lines: new Set<number>(), shapes: new Set<number>(), images: new Set<number>(), annotations: new Set<number>() };
    read.bound.forEach((bound, k) => {
      if (!bound) return;
      for (const tier of k < others.length ? others[k]!.memory.tiers : read.tiers) {
        for (const i of tier.lines) kept.lines.add(i);
        for (const i of tier.shapes) kept.shapes.add(i);
        for (const i of tier.images) kept.images.add(i);
        for (const i of tier.annotations) kept.annotations.add(i);
        for (const x of tier.stretched) kept.shapes.add(x.shape);
      }
    });
    const mineBound = read.bound[others.length] === true;
    const stays: (() => boolean)[] = [];
    let offsets: number[] = [0];
    const offNew = (sheet: number): number => offsets[sheet] ?? 0;
    /** ページでの動き：1枚の上の動き −（ずれの変わった分） */
    const realBy = (by: number, from: number, to: number): number => {
      const v = by - (offNew(to) - offOld(from));
      return Math.abs(v) > tiny ? v : 0;
    };
    const at = { lines: new Map<number, number>(), shapes: new Map<number, number>(), images: new Map<number, number>(), annotations: new Map<number, number>(), carriers: new Map<number, number>() };
    /**
     * 字の行のほかに、見えるもの（図形・画像の運び手、見える注釈）の、載るページが変わった・続きのページの上で動いた。
     * 画面は、字の行なら、消して描ける（元のページ）・字形から描ける（字だけの続きのページ）が、ほかのものは、描き
     * 直すまで、その後の画を作れない（下の scattered）。元のページの上で、かたまりごと動くものは、画のまま移せる
     */
    let besides = false;
    /** 画面に何かを描く注釈（外観のないリンクは、範囲だけ：何も描かない） */
    const shown = (a: { readonly visible: boolean; readonly drawn?: boolean; readonly subtype?: string }) => a.visible && (a.drawn !== false || a.subtype !== "Link");
    const rowsAt = new Map<Row, number>();
    const linesBy = new Map<number, { by: number; sheet: number }>();
    const moves = { annotations: new Map<number, readonly [number, number]>(), graphics: new Map<number, readonly [number, number]>() };
    // 段落の行：落ち着いた、字のある行が、単位。足したままの行・空の行は、位置で決める（場所を持たない）
    // 欄に縛られた流れの段落の行・その流れが送る行は、今のページに残す（足した行は、前の行のページ）
    let rowSheet = paging.line(group[0]!.index);
    /**
     * 元の行の場所にある行（段落が、ほかの段落の流れに送られていないときの、元の下の端までの行と、前の欄の行）：元の
     * 位置にある（PageUnit.home）。足した行は、落ち着いていても、元の下の端より下：足した字を消せば、なくなる
     */
    const homeBottom = read.restHome + read.frame;
    const ownHome = (r: Row): boolean => Math.abs(read.frame) <= tiny && r.slot.own !== null && (!inTail(r) || r.slot.baseline <= homeBottom + tiny);
    /** 今のページに残す行と、場所を持たない行（足したままの行・空の行）：その行の字の飾りは、単位にしない */
    const placeless = new Set<Row>();
    for (const r of rows) {
      const [t0, t1] = [r.slot.baseline - r.slot.ascent, r.slot.baseline + r.slot.descent];
      const core = lineCore(t0, t1);
      const put = (sheet: number) => {
        rowsAt.set(r, sheet);
        return true;
      };
      const reused = r.slot.own !== null ? group[r.slot.own]!.index : null;
      if (reused !== null) rowSheet = paging.line(reused);
      if (mineBound || (reused !== null && kept.lines.has(reused))) {
        const sheet = rowSheet;
        stays.push(() => put(sheet));
        placeless.add(r);
      } else if (r.items.some(isInk) && !unsettled(r)) unit(t0, t1, core, true, put, { home: ownHome(r) });
      else {
        loose.push({ at: (core[0] + core[1]) / 2, put });
        placeless.add(r);
      }
    }
    // この段落の字に付いた飾り（decor.ts。作り直すものは、作り直した後の部分）：切れ目は、見える飾り（図形・見える注釈）を
    // またがない：覆う行を、1つの単位にまとめる（どの行も、同じページに載る。範囲は、行のもの：飾りの端が行の外に
    // 少し出ていても、それだけで切れ目を作らない）。見えない注釈は、位置で決める。ほかの段落を直しているときに、
    // 同じものがなる単位（下の、図形の運び手・注釈）と同じ分け方：どの段落を直しているかで、分け方を変えない
    // （またぐ飾りを「今ある所に残す」と、1字ずつ打ったときと、まとめて入れたときで、残る所が違う）
    const decorAt = new Map<Decoration, number>();
    const reusedRows = new Map<number, Row>();
    for (const r of rows) if (r.slot.own !== null) reusedRows.set(r.slot.own, r);
    if (decorOn) {
      const redo = new Map(decorChanges.map((c) => [c.decoration, c] as const));
      for (const dec of decorations) {
        const change = redo.get(dec);
        const parts = change
          ? change.rects.map((rect, k) => ({ rect, row: change.covers[k]!.map((x) => rowOf(x)).find((r) => r !== undefined) }))
          : dec.pieces.map((x) => ({ rect: x.rect, row: reusedRows.get(x.line) }));
        const over = [...new Set(parts.flatMap((x) => (x.row ? [x.row] : [])))];
        if (parts.length === 0 || over.length < parts.length || over.some((r) => placeless.has(r))) continue;
        const put = (sheet: number) => {
          decorAt.set(dec, sheet);
          return true;
        };
        if (dec.kind === "annotation" && !page.annotations?.()[dec.index]?.visible) {
          const [t0, t1] = [Math.min(...parts.map((x) => x.rect.t0)), Math.max(...parts.map((x) => x.rect.t1))];
          loose.push({ at: t0 + 0.65 * (t1 - t0), put });
        } else if (over.length > 1) {
          const boxes = over.map((r) => [r.slot.baseline - r.slot.ascent, r.slot.baseline + r.slot.descent] as const);
          const cores = boxes.map(([t0, t1]) => lineCore(t0, t1));
          unit(Math.min(...boxes.map((b) => b[0])), Math.max(...boxes.map((b) => b[1])), [Math.min(...cores.map((c) => c[0])), Math.max(...cores.map((c) => c[1]))], true, put);
        }
      }
    }
    // ほかの行。注釈の外観の字だけの行は、注釈と一緒。運び手が運ぶ行（フォームの中の字だけの行）は、運び手と一緒
    const borneOf = new Map<number, number[]>();
    page.lines.forEach((l, i) => {
      if (read.own.has(i) || ofAppearance(l)) return;
      const from = paging.line(i);
      const g = bearer(i);
      if (g !== undefined) {
        (borneOf.get(g) ?? borneOf.set(g, []).get(g)!).push(i);
        return;
      }
      const by = carriedLines.get(i) ?? 0;
      const rides = riding.lines.has(i) || from > 0;
      const box = carryOf(i);
      const [t0, t1] = [box.t0 + by, box.t1 + by];
      const core: [number, number] = Math.abs(l.direction[0] * d[0] + l.direction[1] * d[1]) > 0.9999 ? lineCore(t0, t1) : [t0, t1];
      const put = (sheet: number) => {
        if (!rides) return sheet === from;
        const v = realBy(by, from, sheet);
        if (v !== 0 && (!box.movable || (v > 0 ? v > box.down + fit : -v > box.up + fit))) return false;
        at.lines.set(i, sheet);
        if (v !== 0 || sheet !== from) linesBy.set(i, { by: v, sheet });
        return true;
      };
      if (kept.lines.has(i)) stays.push(() => put(from));
      else if (l.locked === "invisible") {
        if (rides) loose.push({ at: (core[0] + core[1]) / 2, put });
      } else if (rides) unit(t0, t1, core, true, put, { home: atHome(now.lines.get(i)) && riding.lines.has(i) && !recomposed.has(i) });
      else if (!pinnedLinesOf.has(i) && !apart(t0, t1, false)) unit(t0, t1, core, false, put);
    });
    // 図形・画像の運び手（運ぶ行も）。伸ばす図形は、元のページに、丸ごと残る（切れ目を、またがせない）
    graphics?.carriers.forEach((c, k) => {
      if (attached.carriers.has(k)) return;
      const borne = borneOf.get(k) ?? [];
      const from = c.shapes.length > 0 ? paging.shape(c.shapes[0]!) : c.images.length > 0 ? paging.image(c.images[0]!) : borne.length > 0 ? paging.line(borne[0]!) : 0;
      const by = dot(carriedGraphics.get(k));
      const pull = c.shapes.reduce((sum, i) => (sum !== 0 ? sum : stretchBy(i)), 0);
      const pulled = pull !== 0 || c.shapes.some((i) => Math.abs(grownOf(now, i)) > tiny || Math.abs(grownOf(was, i)) > tiny);
      const rides = !pulled && (riding.carriers.has(k) || from > 0);
      let seen: [number, number] | null = c.unbounded ? span(page.bounds) : c.box ? span(c.box) : null;
      for (const i of borne) {
        if (page.lines[i]!.locked === "invisible") continue;
        const b = lineCarry(page, page.lines[i]!, origin.execution, d, n);
        seen = seen ? [Math.min(seen[0], b.t0), Math.max(seen[1], b.t1)] : [b.t0, b.t1];
      }
      const whole = seen ?? (c.extent ? span(c.extent) : null);
      const window = c.window ? span(c.window) : null;
      const put = (sheet: number) => {
        if (!rides) {
          if (sheet !== from || (pulled && from !== 0)) return false;
          // 伸ばす図形は、元のページに残る：運び手ごとの動き（上の段落の流れが送る）は、1枚の上の動きそのまま
          if (pulled && by !== 0) {
            if (!c.movable || (window && whole && (by > 0 ? by > window[1] - whole[1] + fit : -by > whole[0] - window[0] + fit))) return false;
            moves.graphics.set(k, [by * n[0], by * n[1]]);
          }
          return true;
        }
        const v = realBy(by, from, sheet);
        if (v !== 0) {
          if (!c.movable || (window && whole && (v > 0 ? v > window[1] - whole[1] + fit : -v > whole[0] - window[0] + fit))) return false;
          moves.graphics.set(k, [v * n[0], v * n[1]]);
        }
        if (sheet !== from || (v !== 0 && sheet > 0)) besides = true;
        at.carriers.set(k, sheet);
        for (const i of c.shapes) at.shapes.set(i, sheet);
        for (const i of c.images) at.images.set(i, sheet);
        for (const i of borne) at.lines.set(i, sheet);
        return true;
      };
      if (c.shapes.some((i) => kept.shapes.has(i)) || c.images.some((i) => kept.images.has(i)) || borne.some((i) => kept.lines.has(i))) stays.push(() => put(from));
      else if (pulled) {
        if (whole) unit(Math.min(whole[0], whole[0] + by), Math.max(whole[1], whole[1] + by + pull), null, false, put);
        else loose.push({ at: -Infinity, put: () => put(from) });
      } else if (rides) {
        if (seen) {
          const named = c.shapes.length > 0 || c.images.length > 0 || borne.length > 0;
          const total = c.shapes.length > 0 ? now.shapes.get(c.shapes[0]!) : c.images.length > 0 ? now.images.get(c.images[0]!) : now.lines.get(borne[0]!);
          unit(seen[0] + by, seen[1] + by, null, true, put, { home: named && atHome(total) && riding.carriers.has(k) });
        }
        else if (whole) loose.push({ at: whole[0] + 0.65 * (whole[1] - whole[0]) + by, put });
        else loose.push({ at: -Infinity, put: () => put(from) });
      } else if (seen && !pinnedGraphicsOf.has(k) && !apart(seen[0], seen[1], true)) unit(seen[0], seen[1], null, false, put);
    });
    // 運び手のない図形・画像（ほかのコンテンツのもの…）：動かせない
    const still = (box: Box | null, from: number) => {
      if (!box) return;
      const [t0, t1] = span(box);
      if (from === 0 && apart(t0, t1, true)) return;
      unit(t0, t1, null, false, (sheet) => sheet === from);
    };
    page.text.shapes.forEach((shape, i) => {
      if (graphics?.ofShape.has(i) || attached.shapes.has(i) || shape.fromAnnotation || !painted(shape)) return;
      still(seenBox(shape.box, shape.clip), paging.shape(i));
    });
    page.text.images.forEach((image, i) => {
      if (graphics?.ofImage.has(i) || image.hidden || image.fromAnnotation || !(image.alpha > 0)) return;
      still(seenBox(image.box ?? page.bounds, image.clip), paging.image(i));
    });
    // 注釈（外観の字・図形も一緒）
    (page.annotations?.() ?? []).forEach((a, i) => {
      if (attached.annotations.has(i)) return;
      const from = paging.annotation(i);
      const by = dot(carriedAnnotations.get(i));
      const rides = riding.annotations.has(i) || from > 0;
      const [t0, t1] = span(a.box);
      const put = (sheet: number) => {
        if (!rides) return sheet === from;
        const v = realBy(by, from, sheet);
        if (v !== 0) {
          if (!a.movable) return false;
          moves.annotations.set(i, [v * n[0], v * n[1]]);
        }
        if ((sheet !== from || (v !== 0 && sheet > 0)) && shown(a)) besides = true;
        at.annotations.set(i, sheet);
        return true;
      };
      if (kept.annotations.has(i)) stays.push(() => put(from));
      else if (rides) {
        if (a.visible) unit(t0 + by, t1 + by, null, true, put, { over: DECOR_ANNOTATIONS.has(a.subtype ?? ""), home: atHome(now.annotations.get(i)) && riding.annotations.has(i) });
        else loose.push({ at: t0 + 0.65 * (t1 - t0) + by, put });
      } else if (a.visible && !apart(t0, t1, false)) unit(t0, t1, null, false, put);
    });
    const pages = paginate(units, body, fit);
    if (!pages) return false;
    offsets = sheetOffsets(pages.cuts, body);
    if (!placers.every((put, k) => put(pages.sheets[k]!))) return false;
    if (!loose.every((x) => x.put(sheetAt(pages.marks, x.at, fit)))) return false;
    if (!stays.every((put) => put())) return false;
    // この段落の字に付いた飾りのうち、作り直さないもの（字が動かない）は、行の載るページも、そのずれも、前のままで
    // あること：変われば、ページでの位置が変わるのに、作り直す手がかり（変わった部分）がない。分けない
    if (decorOn && decorations.length > 0) {
      const redoing = new Set(decorChanges.map((c) => c.decoration));
      for (const dec of decorations) {
        if (redoing.has(dec)) continue;
        for (const piece of dec.pieces) {
          const was = paging.line(group[piece.line]!.index);
          const row = reusedRows.get(piece.line);
          const to = row ? (rowsAt.get(row) ?? was) : was;
          if (to !== was || Math.abs(offNew(to) - offOld(was)) > tiny) return false;
        }
      }
    }
    // すべてが元のページに収まり、前からも分けていなければ、ページでの動きは、1枚の上の動きそのもの
    if (pages.cuts.length === 0 && !spread) return true;
    paged = { offsets, rows: rowsAt, lines: linesBy, at, moves, graphics, decor: decorAt };
    // ページを分けたページの、画面への知らせ。かたまり（moved）は、元のページ（ずれが 0：1枚の上の動きが、ページの上の
    // 動き）の上で、残って動く分だけ：かたまりの中の、続きのページへ行くもの・続きのページにあったものは、入れない
    // （下の端を、元のページに残るもののいちばん下に切る：切った先を、動かないもの――ページ番号――に重ねない）。
    // ページの変わるものが字の行だけなら、画面は、出ていく行の字を消し、来た行の字を描き（元のページ）、字だけの続きの
    // ページ（ViewSheets.plain）を、行の字形から描ける。字の行のほかの見えるものが、ページを変えた・続きのページの上で
    // 動いた・伸びた・作り直した（図形・画像・見える注釈・字に付いた飾り）なら、描き直すまで、その後の画を作れない
    const annotationsNow = page.annotations?.() ?? [];
    const redecorated = decorChanges.some((c) => c.decoration.kind === "shape" || (annotationsNow[c.decoration.index] ? shown(annotationsNow[c.decoration.index]!) : true));
    if (besides || stretchedShapes.size > 0 || redecorated) scattered = true;
    const staying: MovedBlock[] = [];
    if (!scattered) {
      blockParts.forEach(({ tier, cell, shift }, k) => {
        /** 元のページにあったもののいちばん下（今の位置）と、元のページに残るもののいちばん下（動いた後の位置） */
        let [was, stay] = [-Infinity, -Infinity];
        const see = (from: number, to: number, t1: number, by: number) => {
          if (from !== 0) return;
          was = Math.max(was, t1);
          if (to === 0) stay = Math.max(stay, t1 + by);
        };
        for (const i of [...tier.lines, ...tier.borne]) {
          const from = paging.line(i);
          see(from, at.lines.get(i) ?? from, carryOf(i).t1, carriedLines.get(i) ?? borneLines.get(i) ?? 0);
        }
        for (const g of tier.graphics) {
          const c = graphics?.carriers[g];
          const box = c ? (c.unbounded ? span(page.bounds) : c.box ? span(c.box) : null) : null;
          if (!c || !box) continue;
          const from = c.shapes.length > 0 ? paging.shape(c.shapes[0]!) : c.images.length > 0 ? paging.image(c.images[0]!) : 0;
          see(from, at.carriers.get(g) ?? from, box[1], dot(carriedGraphics.get(g)));
        }
        for (const i of tier.annotations) {
          const a = annotationsNow[i];
          if (!a) continue;
          const from = paging.annotation(i);
          see(from, at.annotations.get(i) ?? from, span(a.box)[1], dot(carriedAnnotations.get(i)));
        }
        const t1 = Math.min(cell.t1, was, stay - shift);
        if (!(t1 > cell.t0)) return;
        const block = movedBlocks[k]!;
        staying.push(t1 === cell.t1 ? block : { ...block, quad: [point2(d, n, cell.s0, cell.t0), point2(d, n, cell.s1, cell.t0), point2(d, n, cell.s1, t1), point2(d, n, cell.s0, t1)] });
      });
    }
    movedBlocks.length = 0;
    movedBlocks.push(...staying);
    return true;
  };
  if (options.flow !== false && Math.abs(after - rest) > tiny && (body !== null || !spread)) {
    // ページを分けて送れなければ、ページの下で止まる流れとして読む（これまでどおり）。ページを分けてあるページでは、
    // 続きのページのものを、ページの下で止まる流れの中では、動かせない：落ち着かせる行を減らして、分けられる所まで
    // 送る（残りの行は、足したまま待つ：FlowStop の "split"）。1行も落ち着かせなくても分けられなければ、何も送らない
    if (!(body !== null && readFlow(true))) {
      if (!spread) readFlow(false);
      else {
        let read = false;
        for (let rows = triedRows - 1; rows >= 0 && !read; rows--) read = readFlow(true, rows);
        if (!read) resetFlow();
      }
    }
  }
  const newOffsets: readonly number[] = paged ? paged.offsets : oldOffsets;
  /** 組んだ行の、載るページ：ページを分け直していなければ、元の行のページのまま（足した行は、前の行と同じページ） */
  const rowSheets = new Map<Row, number>();
  if (paged) for (const [r, k] of paged.rows) rowSheets.set(r, k);
  else if (spread) {
    let last = paging!.line(group[0]!.index);
    for (const r of rows) {
      if (r.slot.own !== null) last = paging!.line(group[r.slot.own]!.index);
      rowSheets.set(r, last);
    }
  }
  const sheetOfRow = (r: Row): number => rowSheets.get(r) ?? 0;
  /** 行の、編集の後のページのずれ */
  const rowOff = (r: Row): number => newOffsets[sheetOfRow(r)] ?? 0;
  // 字に付いた飾りを作り直す：飾りは、ページ分けが決めたページに載る（上の decorAt：見える飾りは、覆う行と同じページ）。
  // ページ分けが見なかった飾り（分け直していない・行が今のページに残る）は、覆う字の行のページ。行が、いくつかの
  // ページに分かれていれば（見えない注釈）、前のページのまま：どちらも、縦に続く1枚の上では、字を覆っている
  const redone = decorations.length === 0 ? { plan: NO_DECOR, shapes: [], annotations: [], beyond: [], sheets: { shapes: new Map<number, number>(), annotations: new Map<number, number>() } } : planDecor(page, decorations, decorOn, d, n, decorChanges, (change) => {
    const dec = change.decoration;
    const from = paging ? (dec.kind === "shape" ? paging.shape(dec.index) : paging.annotation(dec.index)) : 0;
    let sheet = paged?.decor.get(dec);
    if (sheet === undefined) {
      let to: number | null = null;
      let split = false;
      for (const items of change.covers) {
        for (const x of items) {
          const row = rowOf(x);
          if (!row) continue;
          const k = sheetOfRow(row);
          if (to !== null && to !== k) split = true;
          to = k;
        }
      }
      sheet = split || to === null ? from : to;
    }
    return { sheet, now: newOffsets[sheet] ?? 0, was: offOld(from) };
  });
  if (redone.refused) return failed("decor");
  /** 送る行（lines の番号）→ ページでの動きと、載るページ（の札：同じ動き・同じページの行は、同じ札） */
  const tags: { by: number; sheet: number }[] = [];
  const tagIds = new Map<string, number>();
  const tagOf = (by: number, sheet: number): number => {
    const key = `${by} ${sheet}`;
    let id = tagIds.get(key);
    if (id === undefined) {
      id = tags.length;
      tags.push({ by, sheet });
      tagIds.set(key, id);
    }
    return id;
  };
  const lineTags = new Map<number, number>();
  if (paged) for (const [i, m] of paged.lines) lineTags.set(i, tagOf(m.by, m.sheet));
  else for (const [i, by] of carriedLines) lineTags.set(i, tagOf(by, spread ? paging!.line(i) : 0));
  /** 運ぶ字（ページの chars の番号）→ 行送りの向きに動かす長さ */
  const carry = new Map<number, number>();
  /** 運ぶ字 → 札（ページでの動きと、載るページ） */
  const tagged = new Map<number, number>();
  if (lineTags.size > 0) {
    const lineOfChar = new Map<number, number>();
    page.lines.forEach((l, i) => {
      for (const e of l.elements) if (e.kind === "cell") for (const c of e.chars) lineOfChar.set(c, i);
    });
    for (const [i, tag] of lineTags) for (const e of page.lines[i]!.elements) if (e.kind === "cell") for (const c of e.chars) tagged.set(c, tag);
    // 同じ命令の中の、どの行にも入らない字（何も描かない字など）も一緒に運ぶ：命令の字が、すべて同じだけ運ぶ行のものなら
    for (const run of new Set([...tagged.keys()].map((c) => chars[c]!.run))) {
      let by: number | null | undefined;
      for (let i = run.first; i < run.first + run.count && by !== null; i++) {
        const l = lineOfChar.get(i);
        if (l === undefined) continue;
        const own = lineTags.get(l);
        by = own === undefined || (by !== undefined && by !== own) ? null : own;
      }
      if (by != null) for (let i = run.first; i < run.first + run.count; i++) if (!tagged.has(i)) tagged.set(i, by);
    }
    // 字のどれも行に入らない命令（空白だけの行など。行の推定には現れないが、文字列の取り出しに現れ、表示する
    // ソフトによっては、字のない所に印を描く）：内容の順で、すぐ前の「行の字のある命令」と同じだけ運ぶ。前が
    // 運ばれなければ、すぐ後ろの命令と同じだけ。付く先を、内容の順だけで決める（位置で決めない）：送った後も、
    // 同じ先に付く（打って消せば、元の場所に戻る）。列の外の命令・切り抜きの中の命令は、置いていく
    const execution = [...executions][0]!;
    const ordered = page.text.runs.filter((r) => r.execution === execution && r.count > 0);
    /** 命令の、行にある字が、すべて同じだけ運ばれるなら、その長さ。行にある字がなければ undefined、そろわなければ null */
    const carriedBy = (run: TextRun): number | null | undefined => {
      let by: number | null | undefined;
      for (let i = run.first; i < run.first + run.count && by !== null; i++) {
        if (lineOfChar.get(i) === undefined) continue;
        const own = tagged.get(i);
        by = own === undefined || (by !== undefined && by !== own) ? null : own;
      }
      return by;
    };
    const each = ordered.map(carriedBy);
    const tol = 0.1 * model.line.line.size;
    for (let k = 0; k < ordered.length; k++) {
      if (each[k] !== undefined) continue;
      const run = ordered[k]!;
      const unit = run.font.vertical ? run.fontSize : run.fontSize * run.hScale;
      const det = run.matrix[0] * run.matrix[3] - run.matrix[1] * run.matrix[2];
      if (run.fromAnnotation || run.clip || !(Math.abs(unit) > 0) || !Number.isFinite(unit) || !(Math.abs(det) > 0) || !Number.isFinite(det)) continue;
      const [first, last] = [chars[run.first]!, chars[run.first + run.count - 1]!];
      const [a, b] = [first.matrix[4] * d[0] + first.matrix[5] * d[1], (last.matrix[4] + last.advance[0]) * d[0] + (last.matrix[5] + last.advance[1]) * d[1]];
      if (!(Math.min(a, b) < flowColumn[1] + tol && Math.max(a, b) > flowColumn[0] - tol)) continue;
      let [before, after] = [k - 1, k + 1];
      while (before >= 0 && each[before] === undefined) before--;
      while (after < ordered.length && each[after] === undefined) after++;
      const by = (before >= 0 ? each[before] : null) ?? (after < ordered.length ? each[after] : null);
      if (by != null) for (let i = run.first; i < run.first + run.count; i++) tagged.set(i, by);
    }
  }
  for (const [c, tag] of tagged) if (tags[tag]!.by !== 0) carry.set(c, tags[tag]!.by);
  // 元の行のままの行が、ページを移る・ずれの変わったページにある：字の並びは元のまま、行ごと運ぶ
  const keptMoved = new Set<number>();
  if (paged || spread) {
    for (const row of rows) {
      if (!row.kept || row.slot.own === null) continue;
      const by = lineOff(row.slot.own) - rowOff(row);
      if (!(Math.abs(by) > tiny)) continue;
      for (const x of row.items) {
        if (x.kind !== "old" || x.e.kind !== "cell") continue;
        for (const c of x.e.chars) {
          carry.set(c, by);
          keptMoved.add(c);
        }
      }
    }
  }

  // 字の動き → 命令ごとの字の並び
  const moves = new Map<number, { along: number; across: number }>();
  const gone = new Set<number>();
  for (const item of stream) {
    if (item.kind !== "old" || item.e.kind !== "cell") continue;
    const row = rowOf(item);
    if (!row) {
      for (const i of item.e.chars) gone.add(i);
      continue;
    }
    if (row.kept) continue;
    const along = row.at.get(item)! - item.e.start;
    // ページでの動き：1枚の上の動きから、ページのずれの変わった分を引く（ページを分けていなければ、0）
    const across = row.slot.baseline - group[item.line]!.line.baseline - (rowOff(row) - lineOff(item.line));
    const still = across === 0 && Math.abs(along) <= 1e-9 * Math.max(1, Math.abs(item.e.start));
    if (!still) for (const i of item.e.chars) moves.set(i, { along, across });
  }
  /** 行送りの向きの動きを、命令のペンの空間へ */
  const lift = (c: TextChar, pen: readonly [number, number], across: number): [number, number] => {
    const m = c.run.matrix;
    const det = m[0] * m[3] - m[1] * m[2];
    if (!(Math.abs(det) > 0) || !Number.isFinite(det)) throw new EditError("the coordinate system of the text cannot be inverted");
    const [vx, vy] = [across * n[0], across * n[1]];
    return [pen[0] + (vx * m[3] - vy * m[2]) / det, pen[1] + (vy * m[0] - vx * m[1]) / det];
  };
  const shift = (c: TextChar, along: number, across: number): [number, number] => {
    const k = penScale(c.run, d);
    const pen: [number, number] = c.font.vertical ? [c.pen[0], c.pen[1] + along / k] : [c.pen[0] + along / k, c.pen[1]];
    return across !== 0 ? lift(c, pen, across) : pen;
  };
  // 動かした先で切り抜かれないこと：字の枠の、切り抜きからのはみ出しが、元より増えない。元の段落の字が、すでに切り抜きの
  // 縁から少しはみ出して描かれている（行の頭の字の枠が、縁の 0.03pt 外：issue11913）なら、その分までは、動かした字にも
  // 許す（行の頭へ送った字が、元の行の頭の字と同じだけはみ出す）
  let clipped = false;
  const cornersOf = charCorners;
  const outOf = clipOverrun;
  let slack: number | null = null;
  const edgeSlack = () =>
    (slack ??= Math.max(
      0,
      ...group.flatMap((g) => g.line.elements.flatMap((e) => (e.kind === "cell" ? e.chars : []))).map((i) => {
        const ch = page.text.chars[i]!;
        const clip = clipOf(ch, i);
        return clip && ch.run.clipExact ? Math.max(...cornersOf(ch).map(([x, y]) => outOf(clip, x, y))) : 0;
      }),
    ));
  /** 字 i の命令の切り抜き（ページを分けてあるページでは、その字のページのずれに合わせたもの） */
  const clipOf = (c: TextChar, i: number): Box | null => {
    const clip = c.run.clip;
    const v = clip ? (page.clipLift?.(i) ?? null) : null;
    return clip && v ? [clip[0] + v[0], clip[1] + v[1], clip[2] + v[0], clip[3] + v[1]] : clip;
  };
  const visible = (c: TextChar, i: number, along: number, across: number) => {
    const clip = clipOf(c, i);
    if (!clip || (along === 0 && across === 0)) return;
    if (!c.run.clipExact) return void (clipped = true);
    const [dx, dy] = [along * d[0] + across * n[0], along * d[1] + across * n[1]];
    const tolerance = 1e-6 * Math.max(1, Math.abs(clip[2] - clip[0]), Math.abs(clip[3] - clip[1]));
    for (const [px, py] of cornersOf(c)) if (outOf(clip, px + dx, py + dy) > Math.max(outOf(clip, px, py), edgeSlack()) + tolerance) clipped = true;
  };
  const inserts = new Map<number, { before: PlacedGlyph[]; after: PlacedGlyph[] }>();
  const placedNew = new Map<NewItem, PlacedGlyph>();
  /** 新しい字ごとの、置いた字のすべて（手本が重ね書きなら、その数だけ） */
  const placedAll = new Map<NewItem, PlacedGlyph[]>();
  for (const row of rows) {
    for (const item of row.items) {
      if (item.kind !== "new") continue;
      const model = item.model;
      const along = row.at.get(item)! - model.e.start;
      const across = row.slot.baseline - group[model.line]!.line.baseline - (rowOff(row) - lineOff(model.line));
      model.e.chars.forEach((i, k) => {
        const c = chars[i]!;
        // 空白は何も描かない：切り抜きの外に置いても欠ける字はない（行の終わりが切り抜きの縁にある行に、空白と語を足すと、
        // 空白だけが縁の外になる。まとめて入れても1字ずつ打っても、語を次の行へ送って組む：監査役の pdf-editor#51 の issue11913）
        if (isInk(item)) visible(c, i, along, across);
        const placed: PlacedGlyph = { ...item.glyphs[k]!, pen: shift(c, along, across), edited: true };
        if (k === 0) placedNew.set(item, placed);
        (placedAll.get(item) ?? placedAll.set(item, []).get(item)!).push(placed);
        const list = inserts.get(i) ?? inserts.set(i, { before: [], after: [] }).get(i)!;
        list[item.side].push(placed);
      });
    }
  }
  for (const i of carry.keys()) runs.add(chars[i]!.run);
  const patches = new Map<TextRun, PlacedGlyph[]>();
  const placedOld = new Map<number, PlacedGlyph>();
  // 字の並びを作ってから捨てるのでなく、実際に変わる命令だけを元の順で書く。
  const touched = new Set<TextRun>();
  for (const list of [moves.keys(), carry.keys(), inserts.keys(), gone.keys()]) {
    for (const i of list) touched.add(chars[i]!.run);
  }
  for (const run of runs) {
    if (!touched.has(run)) continue;
    const glyphs: PlacedGlyph[] = [];
    for (let i = run.first; i < run.first + run.count; i++) {
      const c = chars[i]!;
      const added = inserts.get(i);
      if (added) glyphs.push(...added.before);
      if (!gone.has(i)) {
        const move = moves.get(i);
        const lifted = carry.get(i);
        const bytes = codeBytes(c.glyph.code, c.glyph.length);
        if (lifted !== undefined && !move) {
          // 後ろに続く行の字：行ごと運ぶ（行の中の字の並びは、元のまま。切り抜きの中に収まることは、流れの推定が見た）
          if (keptMoved.has(i)) visible(c, i, 0, lifted);
          const placed: PlacedGlyph = { bytes, glyph: c.glyph, pen: lift(c, c.pen, lifted), edited: false, carried: true, source: i };
          placedOld.set(i, placed);
          glyphs.push(placed);
        } else if (move) {
          visible(c, i, move.along, move.across);
          const placed: PlacedGlyph = { bytes, glyph: c.glyph, pen: shift(c, move.along, move.across), edited: true, source: i };
          placedOld.set(i, placed);
          glyphs.push(placed);
        } else {
          const placed: PlacedGlyph = { bytes, glyph: c.glyph, pen: c.pen, edited: false, source: i };
          placedOld.set(i, placed);
          glyphs.push(placed);
        }
      }
      if (added) glyphs.push(...added.after);
    }
    patches.set(run, glyphs);
  }
  if (clipped) return failed("clip");

  // 組んだ行（字のある行と、空の段落の行）
  const composed: ComposedLine[] = rows.map((r) => {
    const old: number[] = [];
    const placed: PlacedGlyph[] = [];
    let empty = true;
    for (const x of r.items) {
      if (empty && isInk(x)) empty = false;
      if (x.kind === "old" && x.e.kind === "cell") for (const c of x.e.chars) old.push(c);
      if (x.kind === "new") for (const g of placedAll.get(x) ?? []) placed.push(g);
    }
    return {
      direction: d, baseline: r.slot.baseline, start: r.start, end: r.end, paragraph: r.paragraph,
      added: unsettled(r), empty, chosen: r.chosen, stretch: r.stretch, chars: old, placed,
    };
  });
  // 終わりに続く空の段落
  let open = 0;
  while (open < rows.length && rows[rows.length - 1 - open]!.items.length === 0) open++;
  // （何も残らないときは、続きを入れる手本の字もない）
  if (open === rows.length) open = 0;
  const lastInk = rows[rows.length - 1 - open]!;
  const anchor = point(Math.max(lastInk.end, lastInk.start), lastInk.slot.baseline);

  // 足した行（前の編集で足した行も）のうち、後ろを送れていないものが、ほかの字・図形に重なるか（送ったものは、送った先で見る）
  const addedRows = rows.filter((r) => unsettled(r) && r.items.some(isInk));
  const movedLines = new Map([...carriedLines, ...borneLines]);
  const sentGraphics = carriedGraphics.size > 0 ? (page.graphics?.([...executions][0]!) ?? null) : null;
  /** 送る図形・画像は、送った先で見る */
  const sentBy = (carrier: number | undefined): readonly [number, number] | undefined => (carrier === undefined ? undefined : carriedGraphics.get(carrier));
  const sentShape = (i: number) => sentBy(sentGraphics?.ofShape.get(i));
  const sentImage = (i: number) => sentBy(sentGraphics?.ofImage.get(i));
  // ページを分けてあるページでは、同じページに載るものとだけ比べる（1枚の上では、元のページの柱・ページ番号と、
  // 続きのページのものが重なる）
  const sheetNow = paging && (paged || spread) ? { line: (i: number) => paged?.at.lines.get(i) ?? paging.line(i), shape: (i: number) => paged?.at.shapes.get(i) ?? paging.shape(i), image: (i: number) => paged?.at.images.get(i) ?? paging.image(i) } : null;
  const beside = (r: Row) => (sheetNow ? { line: (i: number) => sheetNow.line(i) === sheetOfRow(r), shape: (i: number) => sheetNow.shape(i) === sheetOfRow(r), image: (i: number) => sheetNow.image(i) === sheetOfRow(r) } : undefined);
  // 元の行の場所の行が、元の字の範囲の外へ伸びた所（右寄せの数が左へ・1行が右へ）：足した行と同じく見る（grownRoom）
  const own = new Set(group.map((g) => g.index));
  const grown = rows.map((r) => {
    if (unsettled(r) || !r.items.some(isInk)) return { overlap: false, outside: false };
    // 伸びたのは字のある所だけを見る（前後の空白の字は描かれない）
    const ink = r.items.filter(isInk).map((i) => [r.at.get(i)!, r.at.get(i)! + advanceOf(i)] as const);
    const extent = [Math.min(...ink.map((x) => x[0])), Math.max(...ink.map((x) => x[1]))] as const;
    return grownRoom(page, r.slot, extent, d, n, own, attached.shapes, { carried: movedLines, sentShape, sentImage, stretched: (i) => stretchedShapes.get(i), sentAnnotations: carriedAnnotations, attachedAnnotations: attached.annotations, beside: beside(r) }, homes, neighbors, undefined, rowOff(r));
  });
  // 足した行が注釈に入るか（#35・#51：折り返して足した行が、次の行の記入欄に入る）。元の段落の場所にかかっていた注釈は数えない
  const homeBoxes = homes.map(([baseline, start, end, ascent, descent]) => bandBox({ slot: { baseline, ascent, descent }, start, end }, d, n));
  const addedNotes = (r: Row) => annotationHit(page, [bandBox(r, d, n)], homeBoxes, 0.05 * Math.abs(r.slot.ascent + r.slot.descent), carriedAnnotations, attached.annotations);
  const overlap = addedRows.some((r) => overlaps(page, r, d, n, own, movedLines, sentShape, sentImage, (i) => stretchedShapes.get(i), attached.shapes, beside(r)) || addedNotes(r)) || grown.some((g) => g.overlap);
  // 字の中ほどがページの中にあるか：組み直す前（元の行で）と、組んだ後（行 r で）
  const inView = (i: OldItem): boolean => {
    const { line } = group[i.line]!;
    return onPage(page, line.stops[i.k]! + advanceOf(i) / 2, line, d, n, lineOff(i.line));
  };
  const inViewAt = (r: Row, i: Item): boolean => onPage(page, r.at.get(i)! + advanceOf(i) / 2, r.slot, d, n, rowOff(r));
  /** 元の行 gi に、ページの中に見えている字があるか */
  const seenLine = (gi: number): boolean => group[gi]!.line.elements.some((e, k) => {
    const item: OldItem = { kind: "old", e, line: gi, k };
    return isInk(item) && inView(item);
  });
  // 足した行のうち、流れが収まったとしたもの：傾いた字の流れは、ページの下の端を、四隅のいちばん下で見る。行の所では、その手前で
  // ページの外へ出ていることがある（見えていた字が出る・見えていた段落の行が、行ごと見えない）
  const sunk = (r: Row): boolean => {
    if (!r.slot.added || unsettled(r) || !leaves(page, r, d, n, rowOff(r))) return false;
    const inks = r.items.filter(isInk);
    return inks.some((i) => i.kind === "old" && inView(i) && !inViewAt(r, i)) || (inks.length > 0 && inks.every((i) => !inViewAt(r, i)) && group.some((_, gi) => seenLine(gi)));
  };
  const spills = addedRows.some((r) => leaves(page, r, d, n, rowOff(r))) || grown.some((g) => g.outside) || rows.some(sunk);
  // 見えていた字が、元からページの外へ出ている行の、見えない所へ移るか（#70）。元から外なので、上の2つ（足した行・伸びた
  // 所）には出ない。数えるのは、行ごとページの外にある行へ移る字と、ほかの段落の行へつないだ字。同じ段落の中で、端を越えて
  // 続く行の終わりへ流れるのは、作者の組みのとおりなので断らない。縁にかかるだけの行を数えないように、字の中ほどで見る
  const left = rows.some((r) => {
    const { own } = r.slot;
    if (own === null || !leaves(page, r, d, n, rowOff(r))) return false;
    const unseen = !seenLine(own);
    return r.items.some((i) => i.kind === "old" && isInk(i) && (unseen || group[i.line]!.para !== group[own]!.para) && inView(i) && !inViewAt(r, i));
  });
  // 後ろに続くものとして送った行の、見えていた字が、ページの外へ出るか（切り抜かれたページ：見えない行をつなぐと、後ろの
  // 見えている行が上がって、切り抜きの上へ出る）。下の端は流れが見ている。ページを分けてあるときは、流れが決めたページに載る
  const swept = !sheetNow && [...movedLines].some(([i, by]) => {
    const l = page.lines[i]!;
    if (l.locked === "invisible") return false;
    const along = by * (n[0] * l.direction[0] + n[1] * l.direction[1]);
    const across = by * (n[0] * l.normal[0] + n[1] * l.normal[1]);
    return l.elements.some((e, k) => {
      if (e.kind !== "cell" || e.text.trim() === "") return false;
      const s = ((l.stops[k] ?? 0) + (l.stops[k + 1] ?? l.stops[k] ?? 0)) / 2;
      return onPage(page, s, l, l.direction, l.normal, 0) && !onPage(page, s + along, l, l.direction, l.normal, -across);
    });
  });
  const lost = !spills && (left || swept);
  const outside = spills || lost;

  // キャレットのある行の終わりの、文書に書けない隙間
  const { point: caret, ...caretRowAt } = caretOf();
  // （キャレットの前が行の切れ目でも、キャレットを置いた行で見る：切れ目を空白に直した隙間が、行の終わりに並ぶ）
  const caretRow = rows[caretRowAt.line] ?? null;
  const trailing: number[] = [];
  let last: ParagraphPlan["last"] = null;
  /** 字の、書き戻した後の探し方：書き戻す字（命令を書き換えるとき）と、元の字ならその番号 */
  const refOf = (cell: Cell): { placed?: PlacedGlyph; char?: number } => {
    if (cell.kind === "new") return { placed: placedNew.get(cell)! };
    const i = cell.e.chars[0]!;
    const placed = placedOld.get(i);
    return placed ? { placed, char: i } : { char: i };
  };
  if (caretRow) {
    let k = caretRow.items.length;
    while (k > 0 && isGap(caretRow.items[k - 1]!)) k--;
    for (const x of caretRow.items.slice(k)) trailing.push(advanceOf(x));
    const cell = caretRow.items[k - 1];
    if (trailing.length > 0 && cell && isCell(cell)) last = refOf(cell);
  }
  // 字の前に並ぶ隙間：読み直すと、要素が違って読めることがある（2つ以上並べば1つの広い隙間に、行の頭の隙間は
  // 行の外に、狭い隙間は字の間隔に）。呼ぶ側が、次の編集まで覚える
  const splits: { placed?: PlacedGlyph; char?: number; widths: number[] }[] = [];
  for (const row of rows) {
    let run: Item[] = [];
    for (const x of row.items) {
      if (isGap(x)) {
        run.push(x);
        continue;
      }
      // 幅は、組んで置いたとおり（両端ぞろえで分け合った幅：読み直して分けるときの割合）
      if (isCell(x) && run.length > 0) splits.push({ ...refOf(x), widths: run.map((g, i) => (row.at.get(run[i + 1] ?? x) ?? 0) - (row.at.get(g) ?? 0)) });
      run = [];
    }
  }
  // キャレットのない行の終わりの隙間（組みが折った切れ目の前）：切れ目が代わりになれないものを、覚える
  const trails: { placed?: PlacedGlyph; char?: number; widths: number[] }[] = [];
  rows.forEach((row, ri) => {
    if (row === caretRow || rows[ri + 1]?.paragraph !== row.paragraph) return;
    let k = row.items.length;
    while (k > 0 && isGap(row.items[k - 1]!)) k--;
    const cell = row.items[k - 1];
    const gaps = row.items.slice(k);
    if (gaps.length === 0 || !cell || !isCell(cell)) return;
    // 隙間が1つで、読み直した切れ目が、空白の代わりになるなら（前後が字。行末のハイフン・和文の字の間では、ならない）、
    // 持たない
    const around: Item[] = [...row.items.slice(Math.max(0, k - 2), k), { kind: "soft", forced: false, preferred: false, join: "none", before: null, after: null }, ...rows[ri + 1]!.items.slice(0, 1)];
    if (gaps.length === 1 && joinOf(around, around.findIndex((x) => x.kind === "soft")) === "space") return;
    trails.push({ ...refOf(cell), widths: gaps.map(advanceOf) });
  });
  // 行の中にある、組みが選んだ切れ目（今の編集で溶けたものと、前から覚えているもの）：すぐ前の字で覚える。
  // 行の終わりに来たものは、行の切れ目が持つ（chosen）
  const prefer = composedShapes.map((_, q) => {
    if (dissolved.size === 0 && preferred.size === 0) return [];
    const cells = new Set<Cell>();
    for (const row of rows) {
      if (row.paragraph !== q) continue;
      let lastInk = -1;
      row.items.forEach((x, i) => {
        if (isInk(x)) lastInk = i;
      });
      let cell: Cell | null = null;
      row.items.forEach((x, i) => {
        if (isCell(x)) cell = x;
        if (i < lastInk && cell && (dissolved.has(x) || preferred.has(x))) cells.add(cell);
      });
    }
    return [...cells].map(refOf);
  });
  // 元の行でない行にある字と、その元の行（覚えたもの・今の編集の前の行）：次の編集でも、上げる語を元の行で見る。
  // 続けて直す間に打った字（今の編集で入れた字と、前の編集で入れて覚えた字）は、元の行がない（TYPED_ORIGIN）：上げる語に
  // しない。まとめて入れれば、入れた字はどれも新しい字で、上げる語でない：1字ずつ打っても、同じ組み（#51：
  // perf_text_standard14 の 19 行目。打った語が次の行へ折れた後に、広げて組むと、前の行へ戻れなかった）
  const origins = composedShapes.map((_, q) => {
    const out: { ref: { placed?: PlacedGlyph; char?: number }; baseline: number }[] = [];
    const tol = 0.5 * group[0]!.line.line.size;
    for (const row of rows) {
      if (row.paragraph !== q) continue;
      for (const x of row.items) {
        const original = placeOf(x);
        if (x.kind === "new" && !original) {
          const placed = placedNew.get(x);
          if (placed) out.push({ ref: { placed }, baseline: TYPED_ORIGIN });
          continue;
        }
        if (original?.e.kind !== "cell") continue;
        const b = originOf(original);
        if (Math.abs(b - row.slot.baseline) > tol) out.push({ ref: refOf(x as Cell), baseline: b });
      }
    }
    return out;
  });
  const anchorsOut = composedShapes.map((_, q) => {
    const out: { ref: { placed?: PlacedGlyph; char?: number }; at: Anchor }[] = [];
    for (const row of rows) {
      if (row.paragraph !== q) continue;
      for (const x of row.items) {
        const original = placeOf(x);
        if (original?.e.kind === "cell") out.push({ ref: refOf(x as Cell), at: anchorOf(original) });
      }
    }
    return out;
  });
  // 覚える飾り：覆えなかった字は、書き戻した後の探し方で
  /** 覚える、段落の終わりの空白：組んだ後の行に残るもの */
  const keptBare = () => {
    if (bare.size === 0) return [];
    const present = new Set(rows.flatMap((r) => r.items));
    return [...bare].filter((x): x is Cell => present.has(x) && isCell(x)).map(refOf);
  };
  const decor: PlannedDecor = { ...redone.plan, kept: { shapes: redone.shapes, annotations: redone.annotations, beyond: redone.beyond.map((x) => ({ kind: x.kind, index: x.index, chars: x.items.filter(isCell).map(refOf) })), bare: keptBare() } };
  // ページ分け：編集の後の、ものの載るページ。注釈の外観の字・図形・画像は、注釈と同じページ
  const sheets = ((): PlannedSheets | null => {
    if (!paging || !(paged || spread)) return null;
    const keyOf = (r: { readonly num: number; readonly gen: number } | null | undefined) => (r ? `${r.num} ${r.gen}` : "");
    // 作り直した飾り（図形・注釈）は、覆う字の行のページ
    const annotationAt = (i: number) => redone.sheets.annotations.get(i) ?? paged?.at.annotations.get(i) ?? paging.annotation(i);
    const ofAnnotation = new Map<string, number>();
    const annotationsAt = new Map<number, number>();
    (page.annotations?.() ?? []).forEach((a, i) => {
      const k = annotationAt(i);
      if (keyOf(a.ref) !== "") ofAnnotation.set(keyOf(a.ref), k);
      if (k > 0) annotationsAt.set(i, k);
    });
    const charsAt = new Uint16Array(chars.length);
    const carriers = paged?.graphics && paged.at.carriers.size > 0 ? { of: paged.graphics.ofExecution, at: paged.at.carriers } : null;
    chars.forEach((c, i) => {
      const carrier = carriers?.of.get(c.run.execution);
      charsAt[i] = (c.source.fromAnnotation ? ofAnnotation.get(keyOf(c.source.annotation)) : undefined) ?? (carrier !== undefined ? carriers!.at.get(carrier) : undefined) ?? paging.char(i);
    });
    for (const [c, tag] of tagged) charsAt[c] = tags[tag]!.sheet;
    for (const row of rows) for (const x of row.items) if (x.kind === "old" && x.e.kind === "cell") for (const c of x.e.chars) charsAt[c] = sheetOfRow(row);
    const [shapesAt, imagesAt] = [new Map<number, number>(), new Map<number, number>()];
    page.text.shapes.forEach((x, i) => {
      const k = (x.fromAnnotation ? ofAnnotation.get(keyOf(x.annotation)) : undefined) ?? redone.sheets.shapes.get(i) ?? paged?.at.shapes.get(i) ?? paging.shape(i);
      if (k > 0) shapesAt.set(i, k);
    });
    page.text.images.forEach((x, i) => {
      const k = (x.fromAnnotation ? ofAnnotation.get(keyOf(x.annotation)) : undefined) ?? paged?.at.images.get(i) ?? paging.image(i);
      if (k > 0) imagesAt.set(i, k);
    });
    return { normal: n, body: paged ? body : null, offsets: newOffsets, rows: rows.map(sheetOfRow), chars: charsAt, shapes: shapesAt, images: imagesAt, annotations: annotationsAt, moves: paged ? paged.moves : { annotations: carriedAnnotations, graphics: carriedGraphics } };
  })();
  return { problem: null, patches, rejected, missing: new Map(), caret, caretAt: caretRowAt, lines: composed, shapes: composedShapes, prefer, origins, homes, neighbors, anchors: anchorsOut, open, anchor, added: addedRowsCount, overlap, outside, lost, sent, carried: carriedLines, annotations: carriedAnnotations, graphics: carriedGraphics, borne: borneLines, stretched: stretchedShapes, moved: movedBlocks, stop, sheets, decor, flow: flowed, scattered, trailing: last ? trailing : [], last, splits, trails };
}

/**
 * 行 lines（page.lines の番号。コンテンツの実行 execution の、向き d・n の行）の字に付いた飾り（decor.ts。部分の行は、
 * lines の添字）と、その図形（shapes の番号）・図形の運び手（graphics の番号）・注釈（annotations() の番号）、覚えた
 * 「覆っていない字」（ページの chars の番号）。覚えた飾りのある段落（前に組み直した段落）の行には、覚えた飾りだけが付く
 */
export function attachedDecor(page: ParagraphPage, lines: readonly number[], execution: number, d: Vector, n: Vector): { readonly decorations: readonly Decoration[]; readonly carriers: ReadonlySet<number>; readonly shapes: ReadonlySet<number>; readonly annotations: ReadonlySet<number>; readonly beyond: ReadonlyMap<Decoration, readonly number[]>; readonly bare: readonly number[] } {
  // コンテンツの構造（図形の運び手）は、要るときにだけ読む（下の decorCandidates）
  let read: PageGraphics | null | undefined;
  const graphics = (): PageGraphics | null => (read === undefined ? (read = page.graphics?.(execution) ?? null) : read);
  const own = lines.map((i) => page.lines[i]!);
  // 行ごとの、段落の覚え
  const memoryOf = new Map<number, DecorMemory | null>();
  const memories = lines.map((i) => {
    const p = page.decorMemory ? page.paragraphs.findIndex((list) => list.includes(i)) : -1;
    if (p < 0) return null;
    if (!memoryOf.has(p)) memoryOf.set(p, page.decorMemory!(p));
    return memoryOf.get(p)!;
  });
  const sets = new Map<DecorMemory, { shapes: Set<number>; annotations: Set<number> }>();
  for (const m of memories) if (m && !sets.has(m)) sets.set(m, { shapes: new Set(m.shapes), annotations: new Set(m.annotations) });
  const remembers = (m: DecorMemory, c: DecorCandidate) => (c.kind === "shape" ? sets.get(m)!.shapes : sets.get(m)!.annotations).has(c.index);
  const candidates = decorCandidates(page, graphics, own, d, n).map((c) => ([...sets.keys()].some((m) => remembers(m, c)) ? { ...c, known: true } : c));
  const decorations = findDecorations(own, d, n, candidates, page.lines).filter((dec) => dec.pieces.every((p) => memories[p.line] === null || remembers(memories[p.line]!, dec)));
  const beyond = new Map<Decoration, readonly number[]>();
  for (const dec of decorations) {
    const chars = [...sets.keys()].flatMap((m) => m.beyond.filter((x) => x.kind === dec.kind && x.index === dec.index).flatMap((x) => x.chars));
    if (chars.length > 0) beyond.set(dec, chars);
  }
  return {
    decorations,
    carriers: new Set(decorations.flatMap((x) => (x.kind === "shape" ? [graphics()!.ofShape.get(x.index)!] : []))),
    shapes: new Set(decorations.flatMap((x) => (x.kind === "shape" ? [x.index] : []))),
    annotations: new Set(decorations.flatMap((x) => (x.kind === "annotation" ? [x.index] : []))),
    beyond,
    bare: [...new Set([...sets.keys()].flatMap((m) => m.bare ?? []))],
  };
}

/**
 * 飾りかもしれないもの：段落のコンテンツの、単独で作り直せる図形と、範囲だけで場所の決まる注釈のうち、行の近くにあるもの。
 * コンテンツの構造（graphics）は、行の近くに、飾りになりうる図形が1つでもあるときにだけ読む：打つたびに読むと、図形の
 * ない段落でも、1字ごとに待たせる（実在の論文で 2ms）
 */
function decorCandidates(page: ParagraphPage, graphics: () => PageGraphics | null, lines: readonly EditableLine[], d: Vector, n: Vector): DecorCandidate[] {
  const out: DecorCandidate[] = [];
  if (lines.length === 0) return out;
  // 行の近く（行送りの向きに、行の高さの中。行の向きに、行の端から端まで）
  const size = Math.max(...lines.map((l) => l.line.size));
  const span = { s0: Math.min(...lines.map((l) => l.stops[0] ?? 0)) - size, s1: Math.max(...lines.map((l) => l.stops[l.stops.length - 1] ?? 0)) + size, t0: Math.min(...lines.map((l) => l.baseline - l.ascent)) - size, t1: Math.max(...lines.map((l) => l.baseline + l.descent)) + size };
  const near = (points: readonly number[]): boolean => {
    for (let i = 0; i + 1 < points.length; i += 2) {
      const s = points[i]! * d[0] + points[i + 1]! * d[1];
      const t = points[i]! * n[0] + points[i + 1]! * n[1];
      if (!(s >= span.s0 && s <= span.s1 && t >= span.t0 && t <= span.t1)) return false;
    }
    return points.length > 0;
  };
  const likely = (shape: PageShape) => painted(shape) && !shape.throughText && shape.mask === null && shape.curves === 0 && near([shape.box[0], shape.box[1], shape.box[2], shape.box[3]]);
  const structure = page.text.shapes.some(likely) ? graphics() : null;
  if (structure) {
    for (const [i] of structure.paths) {
      const shape = page.text.shapes[i]!;
      if (!likely(shape)) continue;
      const carrier = structure.carriers[structure.ofShape.get(i) ?? -1];
      if (!carrier || !carrier.movable || carrier.shapes.length !== 1 || carrier.images.length > 0 || carrier.executions.length > 0) continue;
      const parts = subpaths(structure, i);
      const stroked = shape.stroke !== null && shape.stroke.alpha > 0;
      // 線分は、線を引くときだけ見える
      if (!parts || parts.length === 0 || (!stroked && parts.some((x) => x.points.length < 8))) continue;
      out.push({ kind: "shape", index: i, parts: parts.map((x) => x.points), half: stroked ? shape.stroke!.width / 2 : 0, style: JSON.stringify([shape.fill, shape.stroke]) });
    }
  }
  const upright = Math.abs(d[0]) < 1e-9 || Math.abs(d[1]) < 1e-9;
  (page.annotations?.() ?? []).forEach((a, i) => {
    if (!a.ref || !a.movable || !a.visible || !a.subtype || !DECOR_ANNOTATIONS.has(a.subtype)) return;
    let parts: (readonly number[])[];
    if (a.quads) parts = [...a.quads];
    else {
      // 範囲（/Rect）だけ：行の向きがページの縦か横なら、行の向きにそろった矩形。隅は、左上・右上・左下・右下
      // （行の向きで見て）の順：四角が増えたとき、この順で /QuadPoints に書く
      if (!upright) return;
      const [x0, y0, x1, y1] = a.box;
      const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [x! * d[0] + y! * d[1], x! * n[0] + y! * n[1]]);
      const [s0, s1, t0, t1] = [Math.min(...corners.map((c) => c[0]!)), Math.max(...corners.map((c) => c[0]!)), Math.min(...corners.map((c) => c[1]!)), Math.max(...corners.map((c) => c[1]!))];
      parts = [[...point2(d, n, s0, t0), ...point2(d, n, s1, t0), ...point2(d, n, s0, t1), ...point2(d, n, s1, t1)]];
    }
    if (!parts.every(near)) return;
    out.push({ kind: "annotation", index: i, parts, half: 0, style: a.style ?? `${a.subtype} ${i}` });
  });
  return out;
}

/** 字に付く注釈の種類：範囲（/Rect・/QuadPoints）だけで場所の決まる、字に重ねるもの（§12.5.6.5・§12.5.6.10） */
const DECOR_ANNOTATIONS = new Set(["Link", "Highlight", "Underline", "StrikeOut", "Squiggly"]);

/**
 * 作り直す飾りを、書き戻す形に。覚えるもの（kept）の「覆えなかった字」は、項目のまま返す（beyond：字の、書き戻した
 * 後の探し方は、字を置いてから決まる）
 */
function planDecor(
  page: ParagraphPage,
  decorations: readonly Decoration[],
  follow: boolean,
  d: Vector,
  n: Vector,
  changes: readonly DecorChange<Item>[],
  /**
   * 作り直す飾りの、載るページ（sheet）と、そのずれ（now）・前に載っていたページのずれ（was。どちらも、行送りの
   * 向きの長さ：縦に続く1枚の上の位置 − ページでの位置）
   */
  place: (change: DecorChange<Item>) => { readonly sheet: number; readonly now: number; readonly was: number },
): {
  readonly refused?: true;
  readonly plan: Omit<PlannedDecor, "kept">;
  readonly shapes: readonly number[];
  readonly annotations: readonly number[];
  readonly beyond: readonly { readonly kind: "shape" | "annotation"; readonly index: number; readonly items: readonly Item[] }[];
  /** 作り直した飾りの、載るページ */
  readonly sheets: { readonly shapes: ReadonlyMap<number, number>; readonly annotations: ReadonlyMap<number, number> };
} {
  const attached = { shape: new Set(decorations.filter((x) => x.kind === "shape").map((x) => x.index)), annotation: new Set(decorations.filter((x) => x.kind === "annotation").map((x) => x.index)) };
  const kept = () => ({ shapes: [...attached.shape].sort((a, b) => a - b), annotations: [...attached.annotation].sort((a, b) => a - b) });
  const sheets = { shapes: new Map<number, number>(), annotations: new Map<number, number>() };
  const lift = { shapes: new Map<number, number>(), annotations: new Map<number, number>() };
  if (changes.length === 0) return { plan: NO_DECOR, ...kept(), beyond: [], sheets };
  // 作り直さない（書き戻しが、決めたとおりにならなかった後のやり直し）：どれも、元の所に残す。残した飾りは、もう字に
  // 付いていない（字は動いた）
  if (!follow) {
    for (const change of changes) attached[change.decoration.kind].delete(change.decoration.index);
    return { plan: { ...NO_DECOR, left: changes.length }, ...kept(), beyond: [], sheets };
  }
  const shapes = new Map<number, readonly { readonly like: number; readonly points: readonly number[] }[]>();
  const annotations = new Map<number, readonly (readonly number[])[]>();
  const drawn: { shape: number; from: (readonly [Vector, Vector, Vector, Vector])[]; to: (readonly [Vector, Vector, Vector, Vector])[] }[] = [];
  const beyond: { kind: "shape" | "annotation"; index: number; items: readonly Item[] }[] = [];
  const redrawn = new Set<number>();
  let left = 0;
  const quad = (r: DecorRect, half: number): readonly [Vector, Vector, Vector, Vector] => [point2(d, n, r.s0, r.t0 - half), point2(d, n, r.s1, r.t0 - half), point2(d, n, r.s1, r.t1 + half), point2(d, n, r.s0, r.t1 + half)];
  const near = (u: number, v: number) => Math.abs(u - v) <= 1e-9 * Math.max(1, Math.abs(u), Math.abs(v));
  for (const change of changes) {
    const dec = change.decoration;
    // 字が残らない：飾りごと消す
    if (change.rects.length === 0) attached[dec.kind].delete(dec.index);
    // 載るページ
    const at = change.rects.length === 0 ? null : place(change);
    /** ページが変わって、ずれが変わる分（ページでの位置は、縦に続く1枚の上の位置から、これだけ変わる） */
    const shift = at ? at.now - at.was : 0;
    const placed = (on: { shapes: Map<number, number>; annotations: Map<number, number> }, value: number) => (dec.kind === "shape" ? on.shapes : on.annotations).set(dec.index, value);
    const settle = () => {
      if (!at) return;
      placed(sheets, at.sheet);
      if (at.now !== 0) placed(lift, at.now);
    };
    if (dec.kind === "shape") {
      // 切り抜きの中に収まる所へだけ動かす（外へ出ると、見えなくなる）。動かせなければ、元の所に残す：もう、字に
      // 付いていない。切り抜きは、前のページでの位置にある：ずれの変わる分を引いて比べる
      const clip = page.text.shapes[dec.index]!.clip;
      const inside = (points: readonly number[]) =>
        clip === null ||
        points.every((v, k) => {
          const u = v - shift * n[k % 2]!;
          return k % 2 === 0 ? u >= clip[0] - dec.half && u <= clip[2] + dec.half : u >= clip[1] - dec.half && u <= clip[3] + dec.half;
        });
      if (!change.parts.every((x) => inside(x.points))) {
        left++;
        attached.shape.delete(dec.index);
        continue;
      }
      shapes.set(dec.index, change.parts);
      settle();
      drawn.push({ shape: dec.index, from: dec.pieces.map((x) => quad(x.rect, dec.half)), to: change.rects.map((r) => quad(r, dec.half)) });
      continue;
    }
    // 外観を持つ注釈は、範囲（/Rect）に合わせて描かれる：外観を伸び縮みさせて動かせるのは、四角が1つのまま
    const note = page.annotations?.()[dec.index];
    if (note?.drawn && change.rects.length > 0) {
      // 四角が2つ以上になる・2つ以上だった：外観を、新しい四角で作り直す（蛍光ペン）。作り直せなければ、断る（元の所に
      // 残して編集を通すと、飾りの字が変わる：#34）
      if (dec.pieces.length !== 1 || (change.rects.length > 1 && redrawable(page, note))) {
        if (!redrawable(page, note)) return { refused: true, plan: NO_DECOR, ...kept(), beyond: [], sheets };
        redrawn.add(dec.index);
        annotations.set(dec.index, change.parts.map((x) => x.points));
        settle();
        continue;
      }
      // 行をまたぐ：いちばん長い部分（同じ長さなら、前のもの）へ動かし、覆えなかった字を覚える
      if (change.rects.length > 1) {
        let best = 0;
        change.rects.forEach((r, k) => {
          if (r.s1 - r.s0 > change.rects[best]!.s1 - change.rects[best]!.s0 + 1e-9) best = k;
        });
        const covered = new Set(change.covers[best]!);
        beyond.push({ kind: "annotation", index: dec.index, items: change.owned.filter((x) => !covered.has(x)) });
        left++;
        const [now, to] = [dec.pieces[0]!.rect, change.rects[best]!];
        if (!(near(to.s0, now.s0) && near(to.s1, now.s1) && near(to.t0, now.t0) && near(to.t1, now.t1)) || shift !== 0) {
          annotations.set(dec.index, [change.parts[best]!.points]);
          settle();
        }
        continue;
      }
    }
    annotations.set(dec.index, change.parts.map((x) => x.points));
    settle();
  }
  return { plan: { shapes, annotations, drawn, left, redrawn, lift }, ...kept(), beyond, sheets };
}

/**
 * 外観を、四角から作り直せる注釈：文字に付ける注釈（§12.5.6.10：蛍光ペン・下線・取り消し線・波線）で、外観が図形だけ
 * （字・画像を描かない）。作り直す外観は、annotations.ts の redrawnAnnotation
 */
function redrawable(page: ParagraphPage, note: FlowAnnotation): boolean {
  if (!REDRAWN_KINDS.has(note.subtype ?? "") || !note.ref) return false;
  const ref = note.ref;
  const mine = (x: { readonly annotation: { readonly num: number; readonly gen: number } | null }) => x.annotation !== null && x.annotation.num === ref.num && x.annotation.gen === ref.gen;
  return !page.text.runs.some((r) => r.count > 0 && mine(r)) && !page.text.images.some(mine);
}

/**
 * 位置 from 〜 to（行をまたいでよい）の文：組み直しが読むのと同じ、字・隙間・行の切れ目・段落の切れ目の列を、
 * 文字列にしたもの。行の切れ目は、空白の代わりなら空白1つ、ほかは何もなし（改行のためだけのハイフン U+00AD は
 * 除く）。段落の切れ目は "\n"
 */
export function textBetween(page: Pick<ParagraphPage, "lines" | "paragraphs">, from: Position, to: Position, starts?: number[], vocabulary?: ReadonlySet<string> | (() => ReadonlySet<string>)): string {
  if (from.line > to.line || (from.line === to.line && from.index > to.index)) [from, to] = [to, from];
  const old = (line: number, k: number): Item | null => {
    const e = page.lines[line]?.elements[k];
    return e ? { kind: "old", e, line, k } : null;
  };
  // 行の段落（行ごとに段落を探すと、行の数の2乗の手間：ページ全体の文を、編集のたびに読む）
  const paragraphOf = new Int32Array(page.lines.length).fill(-1);
  page.paragraphs.forEach((p, i) => {
    for (const l of p) if (l >= 0 && l < paragraphOf.length && paragraphOf[l] === -1) paragraphOf[l] = i;
  });
  const together = (a: number, b: number) => {
    const pa = paragraphOf[a] ?? -1;
    return pa >= 0 && pa === paragraphOf[b] ? true : pa >= 0 && page.paragraphs.some((p) => p.includes(a) && p.includes(b));
  };
  let out = "";
  for (let l = from.line; l <= to.line; l++) {
    const line = page.lines[l];
    if (!line) break;
    if (starts) starts[l] = out.length;
    const n = line.elements.length;
    const start = l === from.line ? from.index : 0;
    const end = l === to.line ? to.index : n;
    const piece = (start === 0 && end === n ? line.elements : line.elements.slice(start, end)).map(elementText).join("");
    out += piece;
    if (l === to.line) break;
    if (!together(l, l + 1)) {
      out += "\n";
      continue;
    }
    // 行の切れ目の意味は、前後の字で決まる（組み直しと同じ読み方）
    const around = [old(l, n - 2), old(l, n - 1), { kind: "soft", forced: false, preferred: false, join: "none", before: null, after: null } as SoftItem, old(l + 1, 0)].filter((x): x is Item => x !== null);
    const join = joinOf(around, around.findIndex((x) => x.kind === "soft"));
    if (join === "space") out += " ";
    else if (join === "hyphen" && out.endsWith("\u00ad")) out = out.slice(0, -1);
    else if (join === "hyphen" && vocabulary) {
      // 組み直しと同じく、つないだ語がページのほかの所にあれば、ハイフンは改行のためだけのもの
      // 行の終わりの語は、この行の中だけで探す（読んだ文の全体に掛けると、行の数の2乗の手間）
      const head = /([\p{L}\p{M}]*)[-\u2010]$/u.exec(piece)?.[1] ?? "";
      const tail = /^[\p{L}\p{M}]*/u.exec(page.lines[l + 1]!.elements.map(elementText).join(""))?.[0] ?? "";
      if (typeof vocabulary === "function") vocabulary = vocabulary();
      if (vocabulary.has((head + tail).toLowerCase())) out = out.slice(0, -1);
    }
  }
  return out;
}

/**
 * ページのすべての行の文（textBetween と同じ読み方。行の終わりのハイフンは、組み直しと同じく、つないだ語がページの
 * ほかの所にあれば、なかったものとして読む：組み直して行の中に来た語と、同じ文に読む）。starts には、行ごとの、
 * その行の始まりの字の数を入れる
 */
export function pageText(page: Pick<ParagraphPage, "lines" | "paragraphs" | "vocabulary">, starts?: number[]): string {
  const n = page.lines.length;
  // 語の照会が必要なハイフンが初めて見つかったときだけ、ページ全体を単語に分ける。
  return n === 0 ? "" : textBetween(page, { line: 0, index: 0 }, { line: n - 1, index: page.lines[n - 1]!.elements.length }, starts, () => page.vocabulary());
}

/** ページの文（pageText。starts は、その行ごとの始まり）での、行の境目 at の字の数 */
export function offsetOf(page: Pick<ParagraphPage, "lines">, starts: readonly number[], at: Position): number {
  const els = page.lines[at.line]?.elements ?? [];
  let n = starts[at.line] ?? 0;
  for (let k = 0; k < at.index && k < els.length; k++) n += elementText(els[k]!).length;
  return n;
}

/**
 * ページの文（pageText。starts は、その行ごとの始まり）の offset 字目の手前の、行の境目。文より先なら、最後の行の
 * 終わり。行がなければ null
 */
export function positionAt(page: Pick<ParagraphPage, "lines">, starts: readonly number[], offset: number): Position | null {
  if (page.lines.length === 0) return null;
  let line = 0;
  while (line + 1 < page.lines.length && starts[line + 1]! <= offset) line++;
  const els = page.lines[line]!.elements;
  let at = starts[line]!;
  for (let k = 0; k < els.length; k++) {
    if (at >= offset) return { line, index: k };
    at += elementText(els[k]!).length;
  }
  return { line, index: els.length };
}

/** 改行できる所で分けた、要素のまとまり（語と、その後ろの区切り） */
function unitsOf(items: readonly Item[], preferred: ReadonlySet<Item>): Unit[] {
  const units: Unit[] = [];
  let current: Item[] = [];
  /** 語の最後の字から後ろに、組みが選んだ切れ目がある（行の切れ目か、行の中に溶けた切れ目の印） */
  let marked = false;
  items.forEach((item, i) => {
    current.push(item);
    if (isInk(item)) marked = false;
    if (preferred.has(item) || (item.kind === "soft" && item.preferred)) marked = true;
    const next = items[i + 1];
    if (!next || !(item.kind === "soft" ? breakableAt(item, items[i - 1] ?? null, next) : breakable(item, next))) return;
    units.push({ items: current, forced: item.kind === "soft" && item.forced, preferred: marked });
    current = [];
    marked = false;
  });
  if (current.length > 0) units.push({ items: current, forced: false, preferred: false });
  return units;
}

/** a と b（行の切れ目でない a）の間で改行できるか */
function breakable(a: Item, b: Item): boolean {
  // 区切り（行の切れ目も）は、前の語の後ろに付く。区切りの後ろでは改行できる
  if (isSep(b)) return false;
  if (isSep(a)) return true;
  const [s, t] = [textOf(a), textOf(b)];
  if (s === "" || t === "") return false;
  // 和文の字の間（行の頭に置かない字の前・行の終わりに置かない字の後ろを除く）
  if ((CJK.test(s) || CJK.test(t)) && !NO_START.test(t) && !NO_END.test(s)) return true;
  // 語の中のハイフンの後ろ
  return (s === "-" || s === "\u2010") && LETTERS.test(t);
}

/**
 * 行の切れ目 soft（前の要素 prev・次の要素 next）の後ろで改行できるか。選んだ切れ目と、前後が読んだときのままの
 * 切れ目（文書で改行している所）は、できる。前後が変わったら：空白の代わりなら、できる（次が区切りなら、区切りは
 * 前の行に付ける）。何でもない切れ目は、ないものとして、前後の要素の間で決める
 */
function breakableAt(soft: SoftItem, prev: Item | null, next: Item): boolean {
  if (soft.forced || (prev === soft.before && next === soft.after)) return true;
  if (isSep(next)) return false;
  if (soft.join === "space" || !prev || isSep(prev)) return true;
  return breakable(prev, next);
}

/**
 * 単位 a 〜 b（b は含まない）を1行に並べたときの要素。行の中に来た行の切れ目は、その意味のとおりに直す（空白の
 * 字・隙間を置く、何も置かない、ハイフンを消す）。行の終わりの行の切れ目は、語の間の区切りがそれ1つなら何も
 * 置かない（文書の行の切れ目と同じ：読み直すと、空白の代わりの切れ目になる）。ほかにも区切りがあれば（行の終わりに
 * 打った空白・もう1つの切れ目）、空白として置く（置かないと、読み直したときに空白が1つ減る）。終わりの空白の字・
 * 隙間は残す（空白の字は、上の行の終わりに描いたまま）。dissolved には、行の中に来た「組みが選んだ切れ目」の
 * 場所を足す：切れ目の代わりに置いた要素（何も置かなければ、すぐ前の要素。ハイフンを消した所は、もう分けられない）
 */
function rowItems(units: readonly Unit[], a: number, b: number, resolved: ReadonlyMap<SoftItem, { put: Item[]; drop: Item | null }>, dissolved?: Set<Item>): { items: Item[] } {
  const flat: Item[] = [];
  for (let u = a; u < b && u < units.length; u++) flat.push(...units[u]!.items);
  let end = flat.length;
  while (end > 0 && isSep(flat[end - 1]!)) end--;
  let spaces = 0;
  for (let i = end; i < flat.length; i++) {
    const item = flat[i]!;
    if (item.kind !== "soft" || item.join === "space") spaces++;
  }
  const out: Item[] = [];
  for (let i = 0; i < flat.length; i++) {
    const item = flat[i]!;
    if (item.kind !== "soft") out.push(item);
    else if (i < end || (item.join === "space" && spaces > 1)) {
      const r = resolved.get(item);
      const dropped = !!r?.drop && out[out.length - 1] === r.drop;
      if (dropped) out.pop();
      if (r) out.push(...r.put);
      const last = out[out.length - 1];
      if (dissolved && item.preferred && i < end && !dropped && last) dissolved.add(last);
    }
  }
  return { items: out };
}

interface Arrange {
  readonly justify: boolean;
  readonly space: number;
  /** 元の行ごとの、語の間の広げ方 */
  readonly stretch: readonly number[];
  /** 元の行ごとの、字と字の間のふつうの間隔：その行の（決まった字間で組んだ行。ほかは段落の）ものと、段落のもの */
  readonly usual: readonly number[];
  readonly common: readonly number[];
  /** 元の行の語の字 → その語の字間（line.ts の wordLeads） */
  readonly words: (x: OldItem) => number | undefined;
  /** 字の、元の文書の行（ベースラインと始まり）・行の中の要素の番号・字間（Composition.anchors） */
  readonly anchorOf: (x: OldItem) => Anchor;
}

/** 字の、元の文書での場所：行（ベースラインと始まり）・行の中の要素の番号・すぐ前の字との字間 */
type Anchor = readonly [baseline: number, start: number, k: number, lead: number];

const isLetter = (i: Item | null): boolean => !!i && isInk(i);

/**
 * 行の要素を、行の始まり（0）から並べる。語の間は、ふつうの幅 × scale。own は、行を置く場所の元の行（group の添字。
 * 足した場所は null）。間隔を元のまま保つのは、(1) 元の行の場所に残る、元から隣り合う要素どうし、(2) 行を分けられない
 * 所（語の中の字と字）で元から隣り合う字どうし。ほかの字と字の間は、行を分けられる所（和文の字の間）なら、置く行の
 * 字間（行が決まった字間で組んであればその行の、ほかは段落の）：和文の字は1字ずつ行を移るので、どの順で送られても
 * 同じになる。行を分けられない所（語の中）は、段落のふつうの字間：語は (2) で字間ごと行を移るので、置く行で決めると、
 * 1字ずつ打った語（打った行の字間で書かれてから送られる）とまとめて入れた語で変わる。
 * 返すのは、要素ごとの位置と、字の終わりまでの幅と、そのうち語の間の（ふつうの）幅の合計。
 */
function arrange(items: readonly Item[], ctx: Arrange, scale: number, own: number | null, at?: Map<Item, number>): { width: number; seps: number } {
  // 折り返す位置を探す間は、幅と語間だけを測る。字の位置（at）を書くのは行が決まってから。
  // 頭の字下げは幅に入る。途中の区切りは、幅を決めた後で字の位置だけを調整する。
  /** 前の要素（区切りも含む）と、前の語の最後の字 */
  let prev: Item | null = null;
  let word: Cell | null = null;
  let wordEnd = 0;
  const group: Item[] = [];
  let seps = 0;
  /** 字の続く所の、新しく隣り合う2字の間に使う語の字間（いちばん近い元の字の語の） */
  let runs: ReadonlyMap<Item, number> | undefined;
  const lead = (item: Item, before: Item | null): number => {
    // 元の文書の行で隣り合っていた字どうし：描かれていた字間（行ごと別の場所へ動いても：形を保って送る、監査役の
    // pdf-editor#26）。元の文書は、この段落を続けて直す前の文書（Composition.anchors）：途中の編集で行の切れ目に
    // 分かれて、また並んでも、同じ字間（1字ずつ打っても、まとめて入れても、同じ組み）
    const ia = item.kind === "old" && item.e.kind === "cell" ? ctx.anchorOf(item) : null;
    const ba = ia && before?.kind === "old" && before.e.kind === "cell" ? ctx.anchorOf(before) : null;
    if (ia && ba && ia[0] === ba[0] && ia[1] === ba[1] && ia[2] === ba[2] + 1) return ia[3];
    if (isLetter(item) && isLetter(before)) {
      if (own !== null && breakable(before!, item)) return ctx.usual[own] ?? 0;
      // 語の中：字の続く所の中のいちばん近い元の字の、語の字間（打つ順によらない。元の字詰めは、隣が変われば使わない）。
      // 分からなければ、段落のふつうの字間（監査役の pdf-editor#20：字間を空けて並べた数の多い行で、語の中に入れた字が、
      // 数の間と同じ広さで並んだ）
      runs ??= runLeads(items, (x) => isLetter(x) && !UNSPACED.test(textOf(x)), (x) => (x.kind === "old" ? ctx.words(x) : undefined));
      return runs.get(item) ?? ctx.common[lineOf(item as Cell)] ?? 0;
    }
    return 0;
  };
  /**
   * 区切りを、from から順に置く。room は、語の間の幅（前の語の終わりから次の語の始まりまで）：隙間は、空白の字が
   * 残した幅を、元の幅の割合で分け合う（描かれないので、幅は前後の字で決まる。書いてから読み直すと、こう読める）
   */
  /**
   * 隙間の、分け合う割合：元の隙間は、広げる前の幅（両端ぞろえで広げた行の隙間は、その行の広げ方で割る）。新しい隙間は、
   * 広げる前の幅で入る：広げた行の隙間と並ぶと、どちらも1つの語の間として同じだけ分け合う（#14）
   */
  const weight = (s: Item): number => (s.kind === "old" && ctx.justify ? advanceOf(s) / (ctx.stretch[s.line] || 1) : advanceOf(s));
  const settle = (from: number, room?: number): number => {
    let share: number | null = null;
    if (room !== undefined) {
      let [glyphs, gaps] = [0, 0];
      let before: Item | null = word;
      for (const s of group) {
        if (isGap(s)) gaps += weight(s);
        else glyphs += lead(s, before) + advanceOf(s);
        before = s;
      }
      if (gaps > 0) share = Math.max(0, room - glyphs) / gaps;
    }
    let cursor = from;
    let before: Item | null = word;
    for (const s of group) {
      const l = lead(s, before);
      at?.set(s, cursor + l);
      cursor += l + (isGap(s) && share !== null ? weight(s) * share : advanceOf(s));
      before = s;
    }
    return cursor;
  };
  for (const item of items) {
    if (isSep(item)) {
      group.push(item);
      continue;
    }
    let position: number;
    if (word === null) {
      // 行の頭の区切り（空白での字下げなど）は、元の幅のまま
      position = settle(0) + lead(item, prev);
    } else if (group.length === 0) position = wordEnd + lead(item, prev);
    else {
      const natural = between(group, word, item as Cell, ctx, own);
      if (at) settle(wordEnd, natural * scale);
      position = wordEnd + natural * scale;
      seps += natural;
    }
    at?.set(item, position);
    wordEnd = position + advanceOf(item);
    word = item as Cell;
    prev = item;
    group.length = 0;
    continue;
  }
  const width = word === null ? 0 : wordEnd;
  if (at && group.length > 0) settle(wordEnd);
  return { width, seps };
}

/** 語 a と語 b の間の区切り（group）の、ふつうの幅 */
function between(group: readonly Item[], a: Cell, b: Cell, ctx: Arrange, own: number | null): number {
  // 元の行の場所に残る、元から隣り合う語：描かれていた間隔（両端ぞろえなら、その行の広げ方で割る）
  if (a.kind === "old" && b.kind === "old" && a.line === own && a.line === b.line && b.k - a.k - 1 === group.length && group.every((s, i) => s.kind === "old" && s.line === a.line && s.k === a.k + 1 + i)) {
    return (b.e.start - (a.e.start + a.e.advance)) / (ctx.stretch[a.line] ?? 1);
  }
  // そのほかの語の間：元の行の場所を離れた隙間（行の終わりを経て、行の切れ目から作り直した隙間も）は、段落のふつうの
  // 語の間（元の隙間の幅は、行ごとに少しずつ違う：作り直した隙間と同じ幅にする。そうしないと、1字ずつ打ったときと、
  // まとめて入れたときで組みが変わる：#14）。元の行の場所に残る隙間（隣の語の字を直した：2字の入れ替えなど）と空白の
  // 字は、その送り（両端ぞろえでは、ふつうの語の間）
  let sum = 0;
  for (const s of group) sum += ctx.justify || (isGap(s) && !(s.kind === "old" && s.line === own)) ? ctx.space : advanceOf(s);
  return sum;
}

/** 行に入るかを比べる幅：字の終わりまで。両端ぞろえでは、語の間を、詰めてよいところまで詰めた幅 */
function fitWidth(items: readonly Item[], ctx: Arrange, shrink: number, own: number | null): number {
  const { width, seps } = arrange(items, ctx, 1, own);
  return width - seps * (1 - shrink);
}

/** 段落の組みの形を、行から読む。stretch には、行（group の first からの添字）ごとの、語の間の広げ方を入れる */
function shapeOf(page: ParagraphPage, lines: readonly EditableLine[], stretch: number[], first: number): Shape {
  const size = lines[0]!.line.size;
  const tolerance = 0.25 * size;
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  const start = (l: EditableLine) => l.stops[0] ?? 0;
  const middle = (l: EditableLine) => (start(l) + inkEnd(l)) / 2;
  const spaces = lines.map(wordSpaces);
  const all = spaces.flat();
  const spaceGlyph = lines.some((l) => l.elements.some((e) => e.kind === "cell" && SPACE.test(e.text)));
  // 行送り：続く行のベースラインの間隔の中央値。1行だけなら、ページの同じ大きさの段落から
  const steps: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const step = lines[i]!.baseline - lines[i - 1]!.baseline;
    if (step > 0 && step < 3 * size) steps.push(step);
  }
  const pitch = median(steps) ?? pagePitch(page, size);

  let align: Shape["align"];
  let indent = 0;
  if (lines.length === 1) {
    align = inferAnchor(page.layout, lines[0]!.line, page.bounds);
    // 箇条の印・番号で始まる1行：折り返した行は、印の後ろの文の始まりにそろえる（ぶら下げ）
    if (align === "start") {
      const es = lines[0]!.elements;
      let k = 0;
      let marker = "";
      while (k < es.length && es[k]!.kind === "cell" && !blankCell(es[k] as LineCell)) marker += (es[k++] as LineCell).text;
      const sep = k;
      while (k < es.length && (es[k]!.kind === "gap" || blankCell(es[k] as LineCell))) k++;
      if (sep > 0 && k > sep && k < es.length && MARKER.test(marker)) indent = start(lines[0]!) - es[k]!.start;
    }
  } else {
    const body = lines.slice(1);
    const aligned = lines.length >= 3 ? body.every((l) => near(start(l), start(body[0]!))) : near(start(lines[0]!), start(lines[1]!));
    const block = lines.some((l) => page.layout.rooms.get(l.line)?.block != null);
    if (aligned || (lines.length === 2 && block)) align = "start";
    else if (lines.every((l) => near(inkEnd(l), inkEnd(lines[0]!)))) align = "end";
    else if (lines.every((l) => near(middle(l), middle(lines[0]!)))) align = "center";
    else align = "start";
    if (align === "start" && Math.abs(start(lines[0]!) - start(lines[1]!)) <= 6 * size) indent = start(lines[0]!) - start(lines[1]!);
  }

  // 両端ぞろえ：最後の行のほかは、どの行も同じ終わりまで届いている。最後の行のほかが1行だけなら、その行の語の間が
  // そろって広がっている（最後の行の語の間と違う）とき
  const bodyOf = (l: EditableLine, k: number) => start(l) - (k === 0 ? indent : 0);
  const extent = lines.map((l, k) => inkEnd(l) - bodyOf(l, k));
  // 語の間のふつうの幅：空いていない語の間（幅のない空白の字の後ろに、見えない字を置いた文書がある）は数えない。
  // 語の間のない段落（和文）では、段落にある空白の字（行の終わりの空白も）の送り：その書体の空白の幅で、作者が空白を
  // 打てば、この幅になる（#58）。空白の字もなければ、字の大きさの 0.28 倍
  const blanks = lines.flatMap((l) => l.elements.flatMap((e) => (e.kind === "cell" && e.text === " " && e.advance > 0.01 * size ? [e.advance] : [])));
  let space = median(all.filter((v) => v > 0.01 * size)) ?? median(blanks) ?? 0.28 * size;
  let shrink = 1;
  if (align === "start" && lines.length >= 2) {
    const inner = extent.slice(0, -1);
    const full = Math.max(...inner);
    const even = inner.every((v) => full - v <= 0.1 * size);
    const lastSpaces = spaces[spaces.length - 1]!;
    const natural = median([...lastSpaces]);
    let justified = even && inner.length >= 2;
    if (even && inner.length === 1 && natural !== null) {
      const s = spaces[0]!;
      const mean = s.reduce((a, b) => a + b, 0) / Math.max(1, s.length);
      // 広げていない幅：その行が空白の字で空けていれば、その字の送り（書体が違えば、空白の幅も違う：等幅の見出しと
      // 本文の2行を、広げた行と取り違えない）。隙間で空けていれば、最後の行の語の間
      const plain = glyphSpace(page, lines[0]!) ?? natural;
      justified = s.length >= 2 && Math.max(...s) - Math.min(...s) <= 0.02 * mean && Math.abs(mean - plain) > 0.03 * plain;
    }
    if (justified) {
      align = "justify";
      // 広げる前の語の間：最後の行（広げていない）の語の間。最後の行も端まで届いているか、語の間がなければ、
      // いちばん詰まった行の語の間
      const medians = spaces.map((s) => median([...s])).filter((v): v is number => v !== null && v > 0);
      const lastFull = full - extent[extent.length - 1]! <= 0.5 * size;
      space = natural !== null && natural > 0 && !lastFull ? natural : medians.length > 0 ? Math.min(...medians) : space;
      spaces.forEach((s, k) => {
        const m = median([...s]);
        const f = m !== null && m > 0 && space > 0 ? m / space : 1;
        stretch[first + k] = f;
        if (f < shrink) shrink = f;
      });
    }
  }
  const measure = lines.length >= 2 ? (align === "end" || align === "center" ? Math.max(...lines.map((l) => inkEnd(l) - start(l))) : Math.max(...extent)) : null;
  return { align, indent, pitch, measure, space, lead: usualLead(...lines.map((l) => l.elements)), spaceGlyph, shrink, loose: 1 };
}

/**
 * 行の幅の限りを、元の行の切れ目と食い違わない、いちばん広い限りまで上げる（中央・終わりぞろえと始まりぞろえ）。いちばん
 * 長い行の幅（今の measure）は限りの下の端でしかない：その行の字が少し広がっただけ（2字を入れ替えて詰めが変わった・
 * 1字を足した）で折り返してはいけない（監査役の pdf-editor#12、#15）。上の端は、手がかりの限り（candidate）と、次の語が
 * 入らなかった切れ目の、次の語まで入れた幅（それより手前なら、その切れ目は「入らなかった」ままの読み方になる）。次の語が
 * 今の限りの内に入るのに折った切れ目は、作者が選んだ切れ目で、限りを決めない。次の行の語の引き上げは、いちばん長い行の
 * 幅の内だけ（pull：1字を消して短くなった行に、次の行の語を上げない：監査役の条件 1-3）。docs/decisions.md 2026-12-08・
 * 2026-12-09
 */
function raise(shape: Shape, reaches: readonly number[], candidate: number | null, eps: number, cap: number | null = null): void {
  if (shape.measure === null) return;
  const natural = reaches.filter((v) => v > shape.measure! + eps);
  const upper = Math.min(candidate !== null && candidate > shape.measure ? candidate : Infinity, cap ?? Infinity, ...natural.map((v) => v - 2 * eps));
  if (Number.isFinite(upper) && upper > shape.measure) {
    shape.pull = shape.measure;
    shape.measure = upper;
  }
}

/** 段落の行の先にある罫線（枠・表のマスの線）の手前まで（行の幅の限りと同じ測り方）。罫線がなければ null */
function ruleRoom(page: ParagraphPage, lines: readonly EditableLine[], bodies: readonly number[]): number | null {
  const rooms = lines.flatMap((l, k) => {
    const after = page.layout.rooms.get(l.line)?.after;
    return after == null ? [] : [after - RULE_GAP * l.line.size - bodies[k]!];
  });
  return rooms.length > 0 ? Math.min(...rooms) : null;
}

/**
 * 段落の行の字の切り抜きの、行の向きの先の端まで（行の幅の限りと同じ測り方：bodies からの幅。字1つぶんの余白を
 * 除く）。切り抜きのない段落は null。切り抜きの形が矩形でなければ、限りを上げない（-Infinity）
 */
function clipRoom(page: ParagraphPage, lines: readonly EditableLine[], bodies: readonly number[]): number | null {
  let room: number | null = null;
  lines.forEach((l, k) => {
    const d = l.direction;
    for (const e of l.elements) {
      if (e.kind !== "cell") continue;
      for (const i of e.chars) {
        const run = page.text.chars[i]!.run;
        if (!run.clip) continue;
        const [x0, y0, x1, y1] = run.clip;
        const end = run.clipExact ? Math.max(x0 * d[0] + y0 * d[1], x1 * d[0] + y0 * d[1], x0 * d[0] + y1 * d[1], x1 * d[0] + y1 * d[1]) : -Infinity;
        const v = end - bodies[k]! - 0.5 * l.line.size;
        room = room === null ? v : Math.min(room, v);
      }
    }
  });
  return room;
}

/**
 * 隣の段の始まり：段落の行の高さの範囲（上下に字の大きさ1つ分まで）で、from（段落の行のふつうの終わり）から先に始まる
 * ほかの行の、最も近い始まり。なければ null。行の途中から始まる行（行に重ねて描いた字）は、隣の段ではない。隣の段の
 * 行と同じ高さでなくても（隣の段の行の間の高さでも）、段の範囲に掛かれば、段の外
 */
function besideStart(page: ParagraphPage, lines: readonly EditableLine[], from: number): number | null {
  const d = lines[0]!.direction;
  const size = Math.max(...lines.map((l) => l.line.size));
  const top = Math.min(...lines.map((l) => l.baseline)) - size;
  const bottom = Math.max(...lines.map((l) => l.baseline)) + size;
  let near: number | null = null;
  for (const o of page.lines) {
    if (lines.includes(o) || o.direction[0] * d[0] + o.direction[1] * d[1] < 0.9999 || o.baseline < top || o.baseline > bottom) continue;
    const s = o.stops[0] ?? 0;
    if (s >= from && (near === null || s < near)) near = s;
  }
  return near;
}

/** ページの範囲の、行の向き d の先の端 */
function pageEnd(page: ParagraphPage, d: Vector): number {
  const [x0, y0, x1, y1] = page.bounds;
  return Math.max(x0 * d[0] + y0 * d[1], x1 * d[0] + y0 * d[1], x0 * d[0] + y1 * d[1], x1 * d[0] + y1 * d[1]);
}

/** 行が、使える幅の外へ出ているか：インクの終わりが、隣の段の始まり（besideStart）か、ページの範囲の先の端を越える */
function overruns(page: ParagraphPage, line: EditableLine, beside: number | null): boolean {
  const end = inkEnd(line);
  return end > pageEnd(page, line.direction) + 1e-6 * line.line.size || (beside !== null && beside < end);
}

/**
 * 行の語の間の、広げる前の幅：空白の字だけで空けた語の間の、空白の字の送り（語の間隔 Tw を足す前のもの）の合計の
 * 中央値。空白の字で空けた語の間がなければ null
 */
function glyphSpace(page: ParagraphPage, line: EditableLine): number | null {
  const { chars } = page.text;
  const widths: number[] = [];
  let sum: number | null = null;
  let seen = false;
  for (const e of line.elements) {
    if (e.kind === "cell" && !blankCell(e)) {
      if (seen && sum !== null && sum > 0) widths.push(sum);
      [seen, sum] = [true, 0];
    } else if (e.kind === "gap") sum = null;
    else if (sum !== null) {
      const c = chars[e.chars[0]!]!;
      const [tx, ty] = glyphAdvance(c.glyph, c.font, c.run.fontSize, c.run.charSpacing, 0, c.run.hScale);
      sum += (c.font.vertical ? ty : tx) * penScale(c.run, line.direction);
    }
  }
  return median(widths);
}

/** ページの、同じ大きさ（5% 以内）の字の段落の行送り。なければ、字の大きさの 1.2 倍 */
function pagePitch(page: ParagraphPage, size: number): number {
  const steps: number[] = [];
  for (const p of page.paragraphs) {
    for (let i = 1; i < p.length; i++) {
      const [a, b] = [page.lines[p[i - 1]!]!, page.lines[p[i]!]!];
      if (Math.abs(a.line.size - size) > 0.05 * size || Math.abs(b.line.size - size) > 0.05 * size) continue;
      if (a.direction[0] * b.direction[0] + a.direction[1] * b.direction[1] < 0.9999) continue;
      const step = b.baseline - a.baseline;
      if (step > 0 && step < 3 * size) steps.push(step);
    }
  }
  return median(steps) ?? 1.2 * size;
}

/**
 * 推定の手がかりから読む、行の幅の限り（Shape.measure と同じ測り方）。分からなければ null。
 * 始まりぞろえ・両端ぞろえ：同じ組みの行の届く端か、見立ての端（隣の段の手前・罫線の手前・ページの反対側の余白）。
 * 終わりぞろえ・中央ぞろえ：罫線のマスか、ページの余白（ページでいちばん端に寄った行の余白）の内側。
 */
function roomOf(page: ParagraphPage, lines: readonly EditableLine[], shape: Shape, bodies: readonly number[]): number | null {
  const size = lines[0]!.line.size;
  const rooms = lines.map((l) => page.layout.rooms.get(l.line));
  if (shape.align === "start" || shape.align === "justify") {
    const limits = rooms.map((r) => (r ? (r.block ?? r.frame) : null)).map((v, k) => (v === null ? null : v - bodies[k]!));
    const known = limits.filter((v): v is number => v !== null);
    return known.length > 0 ? Math.min(...known) : null;
  }
  // ページの余白：同じ向きの行の、ページの端からの最も小さい距離
  const d = lines[0]!.direction;
  const [x0, y0, x1, y1] = page.bounds;
  const along = [x0 * d[0] + y0 * d[1], x1 * d[0] + y0 * d[1], x0 * d[0] + y1 * d[1], x1 * d[0] + y1 * d[1]];
  const [lo, hi] = [Math.min(...along), Math.max(...along)];
  // 段落の自分の行は数えない：自分の行から測ると、限りが今の行の幅そのものになる（1行の題は、字が少し広がっただけで
  // 折り返す）。ほかに行がなければ、ページの端まで
  let margin = Infinity;
  for (const l of page.lines) {
    if (l.direction[0] * d[0] + l.direction[1] * d[1] < 0.9999 || lines.includes(l)) continue;
    margin = Math.min(margin, (l.stops[0] ?? 0) - lo, hi - inkEnd(l));
  }
  if (!(margin >= 0) || !Number.isFinite(margin)) margin = 0;
  let width = Infinity;
  lines.forEach((l, k) => {
    const r = rooms[k];
    const left = r?.before != null ? r.before + RULE_GAP * size : lo + margin;
    const right = r?.after != null ? r.after - RULE_GAP * size : hi - margin;
    const [start, end] = [l.stops[0] ?? 0, inkEnd(l)];
    width = Math.min(width, shape.align === "end" ? end - left : 2 * Math.min((start + end) / 2 - left, right - (start + end) / 2));
  });
  return Number.isFinite(width) && width > 0 ? width : null;
}

/** 足した行（row）の帯が、ページの範囲に収まっていないか */
/** 行の帯：行の向きの範囲と、元の行の高さ（overlaps・leaves が見るもの） */
interface Band {
  readonly start: number;
  readonly end: number;
  readonly slot: { readonly baseline: number; readonly ascent: number; readonly descent: number };
}

/**
 * 元の行（slot：字の範囲 start〜end と高さ）が、組み直し・書き換えで extent まで伸びたとき、元の範囲の外へ伸びた所が
 * ほかの字・図形・画像に重なるか（overlap）、ページの外へ出るか（outside）。足した行と同じく、収まらない編集
 * （pdf-editor#44：欄の罫線を越えた。#30：ページの端を越えた）。元から重なっていた所は数えない：元の行の帯に
 * かかっていた図形（下地・下線のような罫線）と、元からページの外にかかっていた側。段落の組み直し（planParagraphEdit）
 * と、1行の書き換え（PageEditor.replace）の両方が使う：同じ変更は、どちらの道でも同じ判定になる
 */
export function grownRoom(
  page: ParagraphPage,
  slot: Band["slot"] & { readonly start: number; readonly end: number },
  extent: readonly [number, number],
  d: Vector,
  n: Vector,
  own: ReadonlySet<number>,
  attached: ReadonlySet<number> = new Set(),
  moved: {
    carried?: ReadonlyMap<number, number>;
    sentShape?: (i: number) => readonly [number, number] | undefined;
    sentImage?: (i: number) => readonly [number, number] | undefined;
    stretched?: (i: number) => { readonly level: number; readonly by: number } | undefined;
    /** 後ろの行と一緒に送る注釈（annotations() の番号 → 送る向きと長さ）：送った先で見る */
    sentAnnotations?: ReadonlyMap<number, readonly [number, number]>;
    /** 段落の字に付いた注釈（リンク・蛍光ペンなど。字と一緒に動く）：重なりに数えない */
    attachedAnnotations?: ReadonlySet<number>;
    /** ページを分けてあるページ：伸びた行と同じページに載るものか（overlaps の beside）。ほかのページのものは、見ない */
    beside?: { readonly line: (i: number) => boolean; readonly shape: (i: number) => boolean; readonly image: (i: number) => boolean };
  } = {},
  /** 段落の場所（Composition.homes）：元はこの段落の場所だった帯 */
  places: readonly HomeBand[] = [],
  /** 段落の場所に元からかかっていたほかの行（Composition.neighbors）：この帯の中の行は、元から重なっていた */
  neighbors: readonly HomeBand[] = [],
  /**
   * 段落の場所を覚えない行の書き換えで、own の行の帯（行の向きの範囲。字のない終わりの空白も含む）を、今の行の代わりに
   * 使うもの（覚えた最初の書き換えの前の帯：PageEditor.replace の LineHome）
   */
  ownBands?: readonly (readonly [number, number])[],
  /** 行の載るページのずれ（lineLift）：ページの範囲と比べるときに引く。ページを分けていなければ 0 */
  lift = 0,
): { overlap: boolean; outside: boolean } {
  const tol = 0.05 * Math.abs(slot.ascent + slot.descent);
  const [a, b] = extent;
  // 元から重なっていたもの：段落の元の場所（places。1字ずつ打っても、最初の編集の前の場所）にかかる図形（下地・
  // 下線のような罫線）・行の字・注釈。打つ途中で段落の行が分かれても、段落の場所にあったものは数えない。今の帯を
  // 元の場所と見ると、前の打鍵で欄に入りかけた字の帯が、次の打鍵では「元から」になり、まとめて入れれば断る重なり
  // まで打てる（#51）。元の場所を覚えていない行の書き換えでは、この行の今の帯と、同じ段落の今の行の帯（字のない
  // 終わりの空白も含む）
  const homes: Band[] = places.length > 0 ? places.map(([baseline, start, end, ascent, descent]) => ({ slot: { baseline, ascent, descent }, start, end })) : [{ slot, start: slot.start, end: slot.end }];
  if (places.length === 0 && ownBands) {
    for (const [s0, s1] of ownBands) homes.push({ slot, start: s0, end: s1 });
  } else if (places.length === 0) {
    for (const i of own) {
      const l = page.lines[i];
      if (l && l.stops.length > 0) homes.push({ slot: l, start: Math.min(l.stops[0]!, l.stops[l.stops.length - 1]!), end: Math.max(l.stops[0]!, l.stops[l.stops.length - 1]!) });
    }
  }
  // 伸びた所：行の元の場所（同じベースラインの元の帯）の外。段落の場所を覚えていても、そのベースラインに元の帯のない
  // 行（後ろを送って場所を空けた、足した行）と、覚えていない行は、今の行の帯の外
  const covers = places.length > 0 ? homes.filter((h) => Math.abs(h.slot.baseline - slot.baseline) <= tol) : [];
  const added = places.length > 0 && covers.length === 0;
  const was: readonly Band[] = covers.length > 0 ? covers : [{ slot, start: slot.start, end: slot.end }];
  // 伸びた所の帯の高さは、元の行のもの（1字ずつ打つと、行の高さが打った字で変わることがある：まとめて入れたときと
  // 同じ帯で見る）
  const band = covers.length > 0 ? { ...slot, ascent: covers[0]!.slot.ascent, descent: covers[0]!.slot.descent } : slot;
  const slices: Band[] = [];
  let from = a;
  for (const [s0, s1] of was.map((h) => [Math.min(h.start, h.end), Math.max(h.start, h.end)] as const).sort((x, y) => x[0] - y[0])) {
    if (s0 > from + tol && Math.min(s0, b) > from) slices.push({ slot: band, start: from, end: Math.min(s0, b) });
    from = Math.max(from, s1);
  }
  if (b > from + tol) slices.push({ slot: band, start: from, end: b });
  // 足した行の場所は流れ（flow.ts）が空けたが、流れは記入欄などの注釈を動かさないことがある：注釈は行の全体で見る
  // （#51：160F-2019 の折り返した語が、次の行の記入欄に入る）
  const noted: Band[] = added ? [{ slot, start: a, end: b }] : slices;
  if (noted.length === 0) return { overlap: false, outside: false };
  const touching = new Set(attached);
  const homeBoxes = homes.map((h) => bandBox(h, d, n));
  for (const box of homeBoxes) {
    page.text.shapes.forEach((shape, i) => {
      const sb = shape.box;
      if (sb[0] <= box[2] && sb[2] >= box[0] && sb[1] <= box[3] && sb[3] >= box[1]) touching.add(i);
    });
  }
  // ただし、行を囲む枠の線（1つの四角で描いた欄など）は、元の行の帯を通っていなければ、伸びて越えると新しく重なる：
  // 欄を別々の線で描いた文書と、同じ判定にする（#44）。元から帯を通っていた線（下線など）・模様は、数えない
  // 元の行のない場所へ動いた行（間に仕切りの線がある段落をつないだ行など）は、行の全体を、どの図形の線とも比べる
  const crossed = (added ? page.text.shapes.map((_, i) => i) : [...touching]).some((i) => {
    const shape = page.text.shapes[i]!;
    if (attached.has(i) || !painted(shape) || (moved.beside && !moved.beside.shape(i))) return false;
    // 引いた線のほか、動いた行では、細い塗りで描いた線も（伸びた所の細い塗りは、overlaps が見る）
    const b = shape.box;
    if (!(shape.stroke !== null && shape.stroke.alpha > 0) && !(added && Math.min(b[2] - b[0], b[3] - b[1]) <= THIN)) return false;
    return shapeCuts(shape, pulledShape(shape, moved.stretched?.(i), n), noted, d, n, moved.sentShape?.(i), homes);
  });
  // 元の行の帯に、元から重なっていた行の字も、新しく重なったのではない
  const before = new Set(own);
  page.lines.forEach((_, i) => {
    if (before.has(i)) return;
    if (homes.some((h) => lineHits(page, i, h, d, n)) || neighbors.some((h) => within(page.lines[i]!, h, tol))) before.add(i);
  });
  own = before;
  return {
    overlap:
      crossed ||
      slices.some((r) => overlaps(page, r, d, n, own, moved.carried, moved.sentShape, moved.sentImage, moved.stretched, touching, moved.beside)) ||
      annotationHit(page, noted.map((r) => bandBox(r, d, n)), homeBoxes, tol, moved.sentAnnotations, moved.attachedAnnotations),
    outside: !was.some((h) => leaves(page, h, d, n, lift)) && slices.some((r) => leaves(page, r, d, n, lift)),
  };
}

/**
 * 図形 shape（組み直しで伸ばした形。by だけ動かす。before は、元の形）の直線の辺が、帯 bands のどれかを通るか（縁に沿う
 * だけの線は、通っていない）。帯は行の向き d・行送りの向き n で見る（傾いた行でも、帯のとおり）。was は、元の帯（図形の
 * 元の形で見る）：そこを通っていた辺（下線など）は数えない。行を横切る辺が元から通っていたなら、行は図形（斜線の模様・
 * 表）の上に書いてある：図形の全体を数えない
 */
function shapeCuts(before: PageShape, shape: PageShape, bands: readonly Band[], d: Vector, n: Vector, by: readonly [number, number] | undefined, was: readonly Band[] = []): boolean {
  const area = (r: Band): Box => {
    const [s0, s1, t0, t1] = [Math.min(r.start, r.end), Math.max(r.start, r.end), r.slot.baseline - r.slot.ascent, r.slot.baseline + r.slot.descent];
    const eps = 1e-6 * Math.max(1, Math.abs(s0), Math.abs(s1), Math.abs(t0), Math.abs(t1));
    return [s0 + eps, t0 + eps, s1 - eps, t1 - eps];
  };
  const [inner, known] = [bands.map(area), was.map(area)];
  // 切り抜きの縁の上に引いた線は、太さの半分が見える
  const half = Math.max(1e-3, (shape.stroke?.width ?? 0) / 2);
  const clip: Box | null = shape.clip && [shape.clip[0] - half, shape.clip[1] - half, shape.clip[2] + half, shape.clip[3] + half];
  /** 図形 of の k 番目の辺の、見える所（行の向き・行送りの向きで。at だけ動かす）。切り抜きで見えなければ null */
  const edge = (of: PageShape, k: number, [dx, dy]: readonly [number, number]) => {
    const [x0, y0, x1, y1] = [of.lines[k]!, of.lines[k + 1]!, of.lines[k + 2]!, of.lines[k + 3]!];
    const seen = clip ? segmentIn(clip, x0, y0, x1, y1) : [0, 1];
    if (!seen) return null;
    const at = (u: number) => {
      const [x, y] = [x0 + u * (x1 - x0) + dx, y0 + u * (y1 - y0) + dy];
      return [x * d[0] + y * d[1], x * n[0] + y * n[1]] as const;
    };
    return [...at(seen[0]!), ...at(seen[1]!)] as const;
  };
  let cut = false;
  for (let k = 0; k + 3 < shape.lines.length; k += 4) {
    const old = known.length > 0 ? edge(before, k, [0, 0]) : null;
    if (old && known.some((b) => segmentMeets(b, ...old))) {
      if (Math.abs(old[3] - old[1]) > 0.1 * Math.abs(old[2] - old[0])) return false;
      continue;
    }
    const now = edge(shape, k, by ?? [0, 0]);
    if (now && inner.some((b) => segmentMeets(b, ...now))) cut = true;
    if (cut && known.length === 0) return true;
  }
  return cut;
}

/** 伸ばす図形 shape の、伸ばした形（境目 level より先の頂点が動く。範囲は、行送りの向き n の先の端が動く） */
function pulledShape(shape: PageShape, pull: { readonly level: number; readonly by: number } | undefined, n: Vector): PageShape {
  if (!pull || pull.by === 0) return shape;
  const lines = [...shape.lines];
  for (let k = 0; k + 1 < lines.length; k += 2) {
    if (lines[k]! * n[0] + lines[k + 1]! * n[1] < pull.level) continue;
    lines[k] = lines[k]! + pull.by * n[0];
    lines[k + 1] = lines[k + 1]! + pull.by * n[1];
  }
  const b = shape.box;
  const [dx, dy] = [pull.by * n[0], pull.by * n[1]];
  const far = (v: number, along: number, high: boolean) => ((high ? n[0] + n[1] > 0 : n[0] + n[1] < 0) ? v + along : v);
  return { ...shape, lines, box: [far(b[0], dx, false), far(b[1], dy, false), far(b[2], dx, true), far(b[3], dy, true)] };
}

/** 線分 (x0, y0)–(x1, y1) が四角 box の中（縁を除く）を通るか */
const segmentMeets = (box: Box, x0: number, y0: number, x1: number, y1: number): boolean => segmentIn(box, x0, y0, x1, y1) !== null;

/** 線分 (x0, y0)–(x1, y1) の、四角 box の中（縁を除く）を通る所（始まり 0〜終わり 1 の割合。Liang–Barsky の切り取り）。通らなければ null */
function segmentIn(box: Box, x0: number, y0: number, x1: number, y1: number): readonly [number, number] | null {
  let [u0, u1] = [0, 1];
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0;
    const r = q / p;
    if (p < 0) u0 = Math.max(u0, r);
    else u1 = Math.min(u1, r);
    return u0 < u1;
  };
  return clip(x0 - x1, x0 - box[0]) && clip(x1 - x0, box[2] - x0) && clip(y0 - y1, y0 - box[1]) && clip(y1 - y0, box[3] - y0) ? [u0, u1] : null;
}

/** 行 l（字の始まり〜字の終わり、上〜下）が、帯 h の中にあるか（tol の余裕） */
function within(l: EditableLine, h: HomeBand, tol: number): boolean {
  if (l.stops.length === 0) return false;
  const [baseline, start, end, ascent, descent] = h;
  const [a, b] = [Math.min(l.stops[0]!, inkEnd(l)), Math.max(l.stops[0]!, inkEnd(l))];
  return a >= start - tol && b <= end + tol && l.baseline - l.ascent >= baseline - ascent - tol && l.baseline + l.descent <= baseline + descent + tol;
}

/** 帯（行送りの向きの ascent〜descent、行の向きの start〜end）を囲む四角（ユーザー空間） */
function bandBox(h: Band, d: Vector, n: Vector): Box {
  const t0 = h.slot.baseline - h.slot.ascent;
  const t1 = h.slot.baseline + h.slot.descent;
  const cs = [point2(d, n, h.start, t0), point2(d, n, h.end, t0), point2(d, n, h.start, t1), point2(d, n, h.end, t1)];
  return [Math.min(...cs.map((c) => c[0])), Math.min(...cs.map((c) => c[1])), Math.max(...cs.map((c) => c[0])), Math.max(...cs.map((c) => c[1]))];
}

/**
 * 行 index の載るページのずれ（その行の行送りの向きの長さ。pages.ts）：ページを分けてあるページの行の位置は、縦に続く
 * 1枚の上のもの。ページの範囲と比べるときは、この長さを引く。分けていなければ 0
 */
export function lineLift(page: Pick<ParagraphPage, "lines" | "paging">, index: number): number {
  const paging = page.paging?.();
  const line = page.lines[index];
  if (!paging || !line || paging.offsets.length < 2) return 0;
  const v = paging.vector(paging.line(index));
  return v[0] * line.normal[0] + v[1] * line.normal[1];
}

/**
 * 伸びた所（slices の四角）が、見える注釈（記入欄・書き込み・スタンプ・リンクの範囲など）の /Rect に入るか（#35）。
 * 段落の字に付いた注釈と、元の場所（homes の四角）に元からかかっていた注釈（入力欄の中の字など）は数えない。
 * 重なりは、両方の向きに tol より深いものだけ（隣の行のリンクの余白が、帯の縁に触れるだけのものは数えない）
 */
function annotationHit(
  page: ParagraphPage,
  slices: readonly Box[],
  homes: readonly Box[],
  tol: number,
  sent: ReadonlyMap<number, readonly [number, number]> = new Map(),
  attached: ReadonlySet<number> = new Set(),
): boolean {
  const deep = (a: Box, b: Box, by = tol) => Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > by && Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > by;
  return (page.annotations?.() ?? []).some((a, i) => {
    if (!a.visible || attached.has(i)) return false;
    if (homes.some((h) => deep(h, a.box, 0))) return false;
    const [dx, dy] = sent.get(i) ?? [0, 0];
    const at: Box = [a.box[0] + dx, a.box[1] + dy, a.box[2] + dx, a.box[3] + dy];
    // 線だけの注釈（線・折れ線・手書き）は、/Rect ではなく線そのものが帯を通るか
    if (a.strokes) {
      const half = a.strokes.width / 2;
      return slices.some((r) => {
        const box: Box = [r[0] - half + tol, r[1] - half + tol, r[2] + half - tol, r[3] + half - tol];
        return a.strokes!.paths.some((path) => {
          for (let k = 0; k + 3 < path.length; k += 2) {
            if (segmentMeets(box, path[k]! + dx, path[k + 1]! + dy, path[k + 2]! + dx, path[k + 3]! + dy)) return true;
          }
          return path.length === 2 && segmentMeets(box, path[0]! + dx, path[1]! + dy, path[0]! + dx, path[1]! + dy);
        });
      });
    }
    return slices.some((r) => deep(r, at));
  });
}

/** 帯（row）が、ページの範囲に収まっていないか。lift は、行の載るページのずれ（pages.ts） */
function leaves(page: ParagraphPage, row: Band, d: Vector, n: Vector, lift = 0): boolean {
  const [x0, y0, x1, y1] = page.bounds;
  const tol = 1e-6 * Math.max(1, Math.abs(x0), Math.abs(y0), Math.abs(x1), Math.abs(y1));
  const [t0, t1] = [row.slot.baseline - row.slot.ascent - lift, row.slot.baseline + row.slot.descent - lift];
  return [point2(d, n, row.start, t0), point2(d, n, row.end, t0), point2(d, n, row.start, t1), point2(d, n, row.end, t1)].some(
    ([x, y]) => x < x0 - tol || x > x1 + tol || y < y0 - tol || y > y1 + tol,
  );
}

/** 行 row の、行の向きの座標 s にある字の中ほどが、ページの範囲にあるか。lift は leaves と同じ */
function onPage(page: ParagraphPage, s: number, row: Pick<Slot, "baseline" | "ascent" | "descent">, d: Vector, n: Vector, lift: number): boolean {
  const [x0, y0, x1, y1] = page.bounds;
  const [x, y] = point2(d, n, s, row.baseline + (row.descent - row.ascent) / 2 - lift);
  return x >= x0 && x <= x1 && y >= y0 && y <= y1;
}

/** 行（page.lines[i]、行送りの向きに moved だけ送った所）の字が、帯（row）に重なるか */
function lineHits(page: ParagraphPage, i: number, row: Band, d: Vector, n: Vector, moved = 0): boolean {
  const l = page.lines[i]!;
  if (l.locked === "invisible") return false;
  const [s0, s1] = [row.start, row.end];
  const [t0, t1] = [row.slot.baseline - row.slot.ascent, row.slot.baseline + row.slot.descent];
  const cos = l.direction[0] * d[0] + l.direction[1] * d[1];
  if (Math.abs(cos) > 0.9999) {
    const [a, b] = [l.stops[0] ?? 0, inkEnd(l)].map((v) => v * cos).sort((x, y) => x - y) as [number, number];
    const base = l.baseline * cos + moved;
    const [u0, u1] = [base - l.ascent, base + l.descent];
    return a < s1 && b > s0 && u0 < t1 && u1 > t0;
  }
  return l.line.chars.some((c) => {
    const x = page.text.chars[c]!.matrix[4] + moved * n[0];
    const y = page.text.chars[c]!.matrix[5] + moved * n[1];
    const s = x * d[0] + y * d[1];
    const t = x * n[0] + y * n[1];
    return s > s0 && s < s1 && t > t0 && t < t1;
  });
}

/** 足した行（row）の帯が、ほかの行の字か、図形・画像に重なるか */
function overlaps(
  page: ParagraphPage,
  row: Band,
  d: Vector,
  n: Vector,
  own: ReadonlySet<number>,
  carried: ReadonlyMap<number, number> = new Map(),
  sentShape: (i: number) => readonly [number, number] | undefined = () => undefined,
  sentImage: (i: number) => readonly [number, number] | undefined = () => undefined,
  stretched: (i: number) => { readonly level: number; readonly by: number } | undefined = () => undefined,
  /** 段落の字に付いた飾り（shapes の番号）：字と一緒に動く。重なりには数えない */
  attached: ReadonlySet<number> = new Set(),
  /** ページを分けてあるページ（pages.ts）：行と同じページに載るものか（lines・shapes・images の番号）。ほかのページのものは、見ない */
  same?: { readonly line: (i: number) => boolean; readonly shape: (i: number) => boolean; readonly image: (i: number) => boolean },
): boolean {
  const [s0, s1] = [row.start, row.end];
  const [t0, t1] = [row.slot.baseline - row.slot.ascent, row.slot.baseline + row.slot.descent];
  // ほかの行の字：字の枠（行の向きの範囲 × 行の上端から下端）が、帯に重なる（後ろへ送る行は、送った先で見る）
  for (let i = 0; i < page.lines.length; i++) if (!own.has(i) && !(same && !same.line(i)) && lineHits(page, i, row, d, n, carried.get(i) ?? 0)) return true;
  // 図形：帯にかかり、帯の全体を覆ってはいないもの（帯の全体を覆う面は、下地）
  const corners = [point2(d, n, s0, t0), point2(d, n, s1, t0), point2(d, n, s0, t1), point2(d, n, s1, t1)];
  const box: readonly [number, number, number, number] = [Math.min(...corners.map((c) => c[0])), Math.min(...corners.map((c) => c[1])), Math.max(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[1]))];
  const crosses = (at: Box, by: readonly [number, number] | undefined) => {
    const b: Box = by ? [at[0] + by[0], at[1] + by[1], at[2] + by[0], at[3] + by[1]] : at;
    if (!(b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])) return false;
    // 面で塗った図形・画像が帯を覆うなら下地（色を敷いた欄・読み取った紙の画像）。線だけの枠は、帯が枠の中に
    // 収まっていれば重ならない
    return !(b[0] <= box[0] && b[1] <= box[1] && b[2] >= box[2] && b[3] >= box[3]);
  };
  for (let i = 0; i < page.text.shapes.length; i++) {
    let shape = page.text.shapes[i]!;
    if (!painted(shape) || attached.has(i) || (same && !same.shape(i))) continue;
    shape = pulledShape(shape, stretched(i), n);
    if (crosses(shape.box, sentShape(i))) return true;
    // 線だけで描いた図形（塗っていない枠・表）が帯を囲んでいても、その中の線（1つの経路で引いた表の罫線）が帯を
    // 通れば、重なる
    if (!(shape.fill !== null && shape.fill.alpha > 0) && shapeCuts(shape, shape, [row], d, n, sentShape(i))) return true;
  }
  // 画像：範囲の決まらないもの（切り抜きのないシェーディング：ページの全体を塗る）は下地
  for (let i = 0; i < page.text.images.length; i++) {
    const image = page.text.images[i]!;
    if (image.hidden || image.fromAnnotation || image.throughText || !(image.alpha > 0) || !image.box || (same && !same.image(i))) continue;
    const by = sentImage(i);
    // 帯の所が透明なら（判子の画像の余白など）、何もない
    if (crosses(image.box, by) && !page.imageClear?.(i, by ? [box[0] - by[0], box[1] - by[1], box[2] - by[0], box[3] - by[1]] : [...box])) return true;
  }
  return false;
}

const point2 = (d: Vector, n: Vector, s: number, t: number): [number, number] => [s * d[0] + t * n[0], s * d[1] + t * n[1]];

/** 見える図形か（表示されない・不透明度 0 のものを除く） */
function painted(shape: PageShape): boolean {
  if (shape.hidden || shape.fromAnnotation) return false;
  return (shape.fill !== null && shape.fill.alpha > 0) || (shape.stroke !== null && shape.stroke.alpha > 0);
}
