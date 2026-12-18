// ページの見え方の写し（PageView）：ページの字・行・段落の、ただのデータ（構造化複製で別の流れへ送れる）。
// 文書を持つ流れ（画面の Web Worker）が PageEditor から作って送り、画面の流れは、それで描き、点から行を探し、
// キャレットを動かす。問い合わせ（locateLine・nearestStop・neighbourLine・paragraphIndex）は、PageEditor も同じ関数を使う
// （写しで答えが変わらない）。
import { textSpacePath } from "../font/draw";
import type { PathSegment } from "../font/type2";
import type { Color } from "../text/color";
import type { Matrix } from "../text/extract";
import type { Vector } from "../text/layout";
import type { FontEncoders } from "./encode";
import type { EditableLine } from "./line";
import { planParagraphEdit, refusesPlan, widestPlan, type ParagraphPage, type ParagraphPlan, type Position } from "./paragraph";

/** 写しの字：描くのに要るものだけ */
export interface ViewChar {
  readonly text: string;
  readonly matrix: Matrix;
  readonly renderMode: number;
  readonly fill: Color;
  readonly fillAlpha: number;
  readonly hidden: boolean;
  /** 字形の輪郭の番号（OutlineTable の通し番号：同じ書体の同じ字形は、どの写しでも同じ番号）。-1 は字形が分からない */
  readonly outline: number;
  /**
   * 字を描いた命令の、数のままの置き方（読むだけ。書き直した後の写しなら、書き直しが書いた数を読んだもの）。同じ命令の
   * 字は、同じオブジェクト。ページの写しの字にだけある（打つ字の見本・画面が作った字にはない）
   */
  readonly run?: ViewRun;
  /** 命令の中での字の番号（0 が命令の最初の字）。run と一緒にある */
  readonly order?: number;
  /** 命令の中で、この字の直前（同じ命令の前の字の後）に書かれた TJ の数（書かれた数のまま、順に）。run と一緒にある */
  readonly kerns?: readonly number[];
}

/**
 * 字を描いた命令の置き方（TextRun の、数のままの値）：表示するソフト（pdf.js）は、行の行列の積を求めずに、Tm で移して
 * から移しの和（lineOffset）と、命令の始まりからの送り（TJ の数・字幅）を、自分の足し方で足して字を置く。画面が同じ
 * 足し方で字を置くためのもの
 */
export interface ViewRun {
  /** BT の後の最後の Tm の行列（なければ null）と、そこからの Td・TD・T*・'・" の移しの和（TextRun と同じ） */
  readonly textMatrix: Matrix | null;
  readonly lineOffset: readonly [number, number];
  /**
   * 行の行列を共有する続きの命令（区間）の、最初の命令か。最初でなければ、始まりのペン（start）は前の命令の送りの和で、
   * 表示するソフトは、それを自分の足し方で求める
   */
  readonly opening: boolean;
  /** 命令の始まりのペン（行の行列からの変位） */
  readonly start: readonly [number, number];
  readonly fontSize: number;
  readonly charSpacing: number;
  readonly wordSpacing: number;
  readonly hScale: number;
  readonly rise: number;
  /**
   * 書体の字形の曲線が2次（TrueType の glyf）か。写しの輪郭（outlines）は3次に直してある：表示するソフトは元の曲線で
   * 描く（2次は2次のまま、3次の字形を2次に直さない）
   */
  readonly quadratic: boolean;
}

export interface PageViewData {
  readonly index: number;
  readonly bounds: readonly [number, number, number, number];
  /**
   * 行。字の番号（line.chars・line.gaps・要素の chars）は空：ページの字の番号は、前の字を書き換えると後ろの字が
   * みなずれるので、写しには持たない（変わらない行は、編集の前後で同じ写しになり、送り直さずに済む）
   */
  readonly lines: readonly EditableLine[];
  readonly paragraphs: readonly (readonly number[])[];
  /**
   * 字を入れた行（pageView の only。なければすべての行）の、要素ごとの字（要素の chars の順。隙間は空）：
   * [行の番号, 要素ごとの字]
   */
  readonly cells: readonly (readonly [number, readonly (readonly ViewChar[])[]])[];
  /**
   * 字形の輪郭（番号と、文字空間の輪郭：textSpacePath(font, glyph, "glyf")。画面のページの画を描く pdf.js と同じ置き方）。
   * 輪郭は数の並びに詰める：0 x y は move、1 x y は line、2 x1 y1 x2 y2 x y は curve。同じ表から作った前の写しで
   * 送った番号は、入れない（受け取る側が覚えておく）
   */
  readonly outlines: readonly (readonly [number, Float64Array])[];
}

const NO_KERNS: readonly number[] = Object.freeze([]);

type ViewFont = Parameters<typeof textSpacePath>[0];
type ViewGlyph = Parameters<typeof textSpacePath>[1];

/** 写しを作るのに要る、PageEditor の部分 */
export interface ViewSource {
  readonly index: number;
  readonly bounds: readonly [number, number, number, number];
  readonly lines: readonly EditableLine[];
  readonly paragraphs: readonly (readonly number[])[];
  readonly text: {
    readonly chars: readonly {
      readonly text: string;
      readonly matrix: Matrix;
      readonly renderMode: number;
      readonly fill: Color;
      readonly fillAlpha: number;
      readonly hidden: boolean;
      readonly font: ViewFont;
      readonly glyph: ViewGlyph;
      /** 字を描いた命令の状態（打つ字の見本の送りを求める：caretPalette） */
      readonly run: {
        readonly fontSize: number;
        readonly charSpacing: number;
        readonly wordSpacing: number;
        readonly hScale: number;
        readonly matrix: Matrix;
        readonly rise: number;
        readonly segment: number;
        readonly textMatrix: Matrix | null;
        readonly lineOffset: readonly [number, number];
        readonly start: readonly [number, number];
        readonly first: number;
        readonly adjustments: readonly (readonly [number, number])[];
        readonly font: ViewFont;
      };
    }[];
    /** 文字を描く命令の実行（実行した順。ViewRun.opening を決める） */
    readonly runs: readonly ViewSource["text"]["chars"][number]["run"][];
  };
}

/**
 * 字形の輪郭の表：書体と字形ごとに通し番号を付け、詰めた輪郭を覚える。写しに入れた番号も覚え、同じ輪郭を2度送らない
 * （写しを作る流れに1つ。受け取る側は、番号で覚えておく）
 */
export class OutlineTable {
  private readonly ids = new WeakMap<object, Map<number, number>>();
  private readonly packed: (Float64Array | null)[] = [];
  private readonly given = new Set<number>();

  /** 書体 font の字形 glyph の番号。輪郭がなければ -1 */
  id(font: ViewFont, glyph: ViewGlyph): number {
    let byGlyph = this.ids.get(font);
    if (!byGlyph) this.ids.set(font, (byGlyph = new Map()));
    const key = glyph.code * 8 + glyph.length;
    let id = byGlyph.get(key);
    if (id === undefined) {
      const path = textSpacePath(font, glyph, "glyf");
      id = path ? this.packed.push(pack(path)) - 1 : -1;
      byGlyph.set(key, id);
    }
    return id;
  }

  /** 番号 id の輪郭。もう写しに入れた番号なら null */
  take(id: number): Float64Array | null {
    if (id < 0 || this.given.has(id)) return null;
    this.given.add(id);
    return this.packed[id] ?? null;
  }
}

/**
 * ページの写しを作る。only があれば、その行（lines の番号）の字だけを入れる。table（同じ流れで続けて作る写しで共有
 * する）がなければ、この写しだけの表を使う
 */
export function pageView(page: ViewSource, only?: Iterable<number>, table = new OutlineTable()): PageViewData {
  const outlines: [number, Float64Array][] = [];
  // 命令ごとの置き方（写しの中で共有する）。区間の最初の命令は、要るときに1度だけ調べる
  type SourceRun = ViewSource["text"]["runs"][number];
  const runs = new Map<SourceRun, { view: ViewRun; kerns: Map<number, number[]> }>();
  let opening: Set<SourceRun> | null = null;
  const runOf = (r: SourceRun) => {
    let known = runs.get(r);
    if (!known) {
      if (!opening) {
        opening = new Set();
        let segment = NaN;
        for (const x of page.text.runs) {
          if (x.segment !== segment) opening.add(x);
          segment = x.segment;
        }
      }
      const kerns = new Map<number, number[]>();
      for (const [at, n] of r.adjustments) {
        const list = kerns.get(at);
        if (list) list.push(n);
        else kerns.set(at, [n]);
      }
      const view: ViewRun = {
        textMatrix: r.textMatrix, lineOffset: r.lineOffset, opening: opening.has(r), start: r.start, fontSize: r.fontSize,
        charSpacing: r.charSpacing, wordSpacing: r.wordSpacing, hScale: r.hScale, rise: r.rise, quadratic: !!r.font.trueType,
      };
      runs.set(r, (known = { view, kerns }));
    }
    return known;
  };
  const charOf = (i: number): ViewChar => {
    const c = page.text.chars[i]!;
    const outline = table.id(c.font, c.glyph);
    const packed = table.take(outline);
    if (packed) outlines.push([outline, packed]);
    const run = runOf(c.run);
    const order = i - c.run.first;
    const kerns = run.kerns.get(order) ?? NO_KERNS;
    return { text: c.text, matrix: c.matrix, renderMode: c.renderMode, fill: c.fill, fillAlpha: c.fillAlpha, hidden: c.hidden, outline, run: run.view, order, kerns };
  };
  const cells: [number, ViewChar[][]][] = [];
  for (const l of only ?? page.lines.keys()) {
    const line = page.lines[l];
    if (line) cells.push([l, line.elements.map((e) => (e.kind === "cell" ? e.chars.map(charOf) : []))]);
  }
  return { index: page.index, bounds: page.bounds, lines: page.lines.map(withoutChars), paragraphs: page.paragraphs, cells, outlines };
}

/**
 * 打つ字の見本の1つ：キャレットの書体で描かれた字の、字形・描き方と、行の向きの送り。matrix の移し（e・f）は 0：
 * 置く所は、使う側が決める
 */
export interface PaletteChar extends ViewChar {
  readonly advance: number;
}

/**
 * キャレットで打つ字の見本（画面が、worker の編集を待たずに、打った字を先に映すのに使う）。キャレットの書体は、
 * キャレットの前の字の、なければ後の字の、書体・字の大きさと向き・色・描き方。字ごとに1つ（空白・2字以上のものは
 * 除く）。core が実際に入れる字（書体の選び方・字詰め・段落の組み直し）とは違いうる：映しは、編集の答えが届けば
 * 置き換わる
 */
export interface CaretPalette {
  readonly page: number;
  readonly line: number;
  readonly index: number;
  readonly chars: readonly (readonly [string, PaletteChar])[];
  /** 足しても段落の行の切れ目が変わらない幅と、行の寄せ方（caretRoom）。分からなければ null */
  readonly room: CaretRoom | null;
  /** 見本の字形の輪郭（OutlineTable の番号。まだ送っていないものだけ） */
  readonly outlines: readonly (readonly [number, Float64Array])[];
}

/** 書体の字を書くコード（DocumentEditor.encoders：既存の字で打つときと同じもの） */
export interface PaletteEncoders {
  of(font: ViewFont): { encode(text: string): { readonly glyph: ViewGlyph & { readonly width: number; readonly space: boolean } } | null };
}

/** 見本にする字：英数字と記号（ASCII）・Latin-1 の字と、ページにその書体で描かれている字 */
const COMMON = [...Array.from({ length: 0x7e - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i)), ...Array.from({ length: 0xff - 0xa1 + 1 }, (_, i) => String.fromCharCode(0xa1 + i))];

// 同名で同じ大きさの書体でも、埋め込まれたプログラム・字幅・符号は同じとは限らない。
// ページのこの版と書体の実体ごとに「見本にする文字」だけを覚える。実際のコードは、別のページを
// 読んで FontEncoder が覚えた字も使うので、打つときと同じく、その時点の encoder で引く。
const paletteTexts = new WeakMap<object, WeakMap<object, ReadonlySet<string>>>();

/**
 * キャレット（行 line の境目 index）で打つ字の見本。字形と送りは、キャレットの書体の命令の状態（字の大きさ・字間・
 * 語間・水平の倍率・行列）で、書体の字幅から求める（core が字を入れるときと同じ）。書く字のコードは encoders
 * （既存の字で打つときと同じ：表示するソフトも同じ字形を描くコードだけ）。キャレットの書体が分からなければ（字の
 * ない行・編集できない行・Type 3）null
 */
export function caretPalette(page: ViewSource & ParagraphPage, line: number, index: number, table: OutlineTable, encoders: PaletteEncoders & FontEncoders): CaretPalette | null {
  const l = page.lines[line];
  if (!l || l.locked) return null;
  const at = (k: number) => {
    const e = l.elements[k];
    return e?.kind === "cell" && e.chars.length > 0 && !e.blank ? e.chars[0]! : null;
  };
  const styleChar = at(index - 1) ?? at(index);
  if (styleChar === null) return null;
  const chars = page.text.chars;
  const style = chars[styleChar]!;
  const run = style.run;
  if (style.font.kind === "Type3" || style.font.vertical) return null;
  const [a, b, c, d] = style.matrix;
  let byFont = paletteTexts.get(chars);
  if (!byFont) paletteTexts.set(chars, (byFont = new WeakMap()));
  let texts = byFont.get(style.font);
  if (!texts) {
    const own = new Set(COMMON);
    for (const ch of chars) if (ch.font === style.font && [...ch.text].length === 1) own.add(ch.text);
    byFont.set(style.font, (texts = own));
  }
  const outlines: [number, Float64Array][] = [];
  const out: [string, PaletteChar][] = [];
  const encoder = encoders.of(style.font);
  const [ra, rb] = run.matrix;
  for (const text of texts) {
    if (text.trim() === "") continue;
    const glyph = encoder.encode(text)?.glyph;
    if (!glyph) continue;
    // 送り（テキスト空間 → ユーザー空間 → 行の向き）：§9.4.4
    const tx = ((glyph.width / 1000) * run.fontSize + run.charSpacing + (glyph.space ? run.wordSpacing : 0)) * run.hScale;
    const advance = tx * ra * l.direction[0] + tx * rb * l.direction[1];
    const outline = table.id(style.font, glyph);
    if (outline < 0) continue;
    const packed = table.take(outline);
    if (packed) outlines.push([outline, packed]);
    out.push([text, { text, matrix: [a, b, c, d, 0, 0], renderMode: style.renderMode, fill: style.fill, fillAlpha: style.fillAlpha, hidden: false, outline, advance }]);
  }
  // 幅を確かめる字：送りのいちばん大きい英字（足して折り返すかを、控えめに見積もる）
  const letters = out.filter(([t]) => /\p{L}/u.test(t));
  const probe = letters.length > 0 ? letters.reduce((a, b) => (b[1].advance > a[1].advance ? b : a)) : null;
  const room = probe ? caretRoom(page, { line, index }, encoders, probe[0], probe[1].advance) : null;
  return { page: page.index, line, index, chars: out, outlines, room };
}

/**
 * キャレットに字を足しても、段落の行の切れ目が変わらない幅（行の向きの長さ）と、足したときの行の寄せ方。justify は、
 * 行の両端を保ち、語の間を同じだけ詰める（両端ぞろえの、最後でない行）
 */
export interface CaretRoom {
  readonly limit: number;
  readonly anchor: "start" | "center" | "end" | "justify";
  /**
   * 幅を越えて足す字は、断られる：行が増え、足す行が収まらない（ほかのものに重なる・ページの外へ出る。
   * EditResult.refused の "room"）。画面は、その字を先に映さない（映すと、断られて消える）
   */
  readonly full?: boolean;
  /**
   * 幅を1字越えると、行の終わりの語（キャレットの語も）が、同じ段落の次の行の頭へ移るだけ（始まりぞろえ。ほかの行は
   * 変わらず、行は増えない）なら、その段落の行の終わりの限り（行の向きの座標）。画面は、打った語が折り返すとき、次の行が
   * この内に収まる間だけ、移した形を先に映す（apps/web の predict.ts）
   */
  readonly wrap?: number;
  /**
   * キャレットの前の1字を消しても、段落のほかの行が変わらず、この行だけがその寄せ方で縮む（両端ぞろえの
   * 最後でない行は両端を保つ）なら、その寄せ方。ほかの行が動く・断られるなら false。確かめていなければ undefined
   */
  readonly erase?: "start" | "center" | "end" | "justify" | false;
}

/** 幅を確かめる、足す字の数の上限（2 のべき） */
const ROOM_PROBES = 32;

/**
 * キャレット pos に、字 probe（行の向きの送り advance）を足していったとき、段落のほかの行が変わらず、キャレットの行が
 * 足した幅だけ伸びる（両端ぞろえの最後でない行は、両端が変わらない）、いちばん大きい幅。段落の組み直しを、文書に
 * 書かずに試して決める（planParagraphEdit。編集と同じ組み方）。段落として組み直せない行は、行の中の編集（折り返さ
 * ない。寄せは始まり）として、上限まで。足して1字でも折り返すなら、幅は 0。
 * 幅を1字越えた編集が断られるか（full）は、編集と同じ計画（後ろを送る。重なれば広げて組む：widestPlan）で確かめる
 */
export function caretRoom(page: ParagraphPage, pos: Position, encoders: FontEncoders, probe: string, advance: number): CaretRoom | null {
  const line = page.lines[pos.line];
  if (!line || line.locked || !(advance > 0)) return null;
  const size = line.line.size;
  const eps = 0.02 * size;
  const plan = (text: string) => planParagraphEdit(page, pos, pos, text, encoders, 0, { flow: false, decor: false, measure: true });
  const base = plan("");
  if (base.problem) return { limit: ROOM_PROBES * advance, anchor: "start" };
  const at = base.caretAt.line;
  if (!base.lines[at]) return null;
  let anchor: CaretRoom["anchor"] | null = null;
  /** k 字を足しても、キャレットの行が伸びるだけか（寄せ方も決める） */
  const fits = (k: number): boolean => {
    const p = plan(probe.repeat(k));
    if (p.problem || p.rejected.length > 0 || p.lines.length !== base.lines.length || p.added !== 0) return false;
    const w = k * advance;
    for (let j = 0; j < p.lines.length; j++) {
      const [a, b] = [p.lines[j]!, base.lines[j]!];
      if (Math.abs(a.baseline - b.baseline) > eps) return false;
      if (j !== at) {
        if (Math.abs(a.start - b.start) > eps || Math.abs(a.end - b.end) > eps) return false;
        continue;
      }
      let found: CaretRoom["anchor"] | null;
      if (Math.abs(a.start - b.start) <= eps && Math.abs(a.end - b.end) <= eps) found = "justify";
      else {
        if (Math.abs(a.end - a.start - (b.end - b.start + w)) > eps) return false;
        const moved = (b.start - a.start) / w;
        found = Math.abs(moved) < 0.05 ? "start" : Math.abs(moved - 0.5) < 0.05 ? "center" : Math.abs(moved - 1) < 0.05 ? "end" : null;
      }
      if (!found || (anchor !== null && anchor !== found)) return false;
      anchor = found;
    }
    return true;
  };
  let fit = 0;
  for (let k = 1; k <= ROOM_PROBES; k *= 2) {
    if (!fits(k)) break;
    fit = k;
  }
  // 2 のべきの間を詰める
  for (let step = fit / 2; step >= 1 && fit < ROOM_PROBES; step /= 2) if (fits(fit + step)) fit += step;
  /**
   * キャレットの前の1字を消す編集が、段落のほかの行を変えず、断られもせず、この行だけを縮めるか（予測できる形か）。
   * 画面の予測（predictErase）と同じ条件の1字の削除だけ、実際の計画（planParagraphEdit）で確かめる
   */
  const eraseAnchor = (): CaretRoom["erase"] => {
    if (pos.index < 1) return undefined;
    const gone = line.elements[pos.index - 1];
    if (!gone || gone.kind !== "cell" || gone.blank || /^\s+$/u.test(gone.text) || [...gone.text].length !== 1 || /^[-\u2010\u00ad]$/u.test(gone.text)) return undefined;
    const blank = (e: (typeof line.elements)[number] | undefined) => !!e && (e.kind === "gap" || e.blank || /^\s+$/u.test(e.text));
    if (!line.elements.some((e, k) => k !== pos.index - 1 && e.kind === "cell" && !blank(e))) return undefined;
    if (blank(line.elements[pos.index - 2]) && (pos.index === line.elements.length || blank(line.elements[pos.index]))) return undefined;
    const w = line.stops[pos.index]! - line.stops[pos.index - 1]!;
    if (!(w > 2 * eps)) return undefined;
    const flow = (page.flows?.().length ?? 0) > 0;
    const p = widestPlan((widen) => planParagraphEdit(page, pos, pos, "", encoders, -1, { ...(flow ? {} : { flow: false }), ...(widen ? { widen: true } : {}) })).plan;
    if (p.problem || p.rejected.length > 0 || refusesPlan(p) || p.lines.length !== base.lines.length || p.added !== 0 || p.caretAt.line !== at) return false;
    let found: CaretRoom["anchor"] | null = null;
    for (let j = 0; j < p.lines.length; j++) {
      const [a, b] = [p.lines[j]!, base.lines[j]!];
      if (Math.abs(a.baseline - b.baseline) > eps) return false;
      if (j !== at) {
        if (Math.abs(a.start - b.start) > eps || Math.abs(a.end - b.end) > eps) return false;
        continue;
      }
      if (Math.abs(a.start - b.start) <= eps && Math.abs(a.end - b.end) <= eps) {
        if (!line.elements.some((e, k) => k !== pos.index - 1 && k < line.elements.length - 1 && blank(e))) return false;
        found = "justify";
      } else {
        if (Math.abs(a.end - a.start - (b.end - b.start - w)) > eps) return false;
        const moved = (a.start - b.start) / w;
        found = Math.abs(moved) < 0.05 ? "start" : Math.abs(moved - 0.5) < 0.05 ? "center" : Math.abs(moved - 1) < 0.05 ? "end" : null;
      }
    }
    return found ?? false;
  };
  const erase = eraseAnchor();
  /**
   * k 字を足す編集は、足す行が収まらない・伸びた行がほかのものに重なる・字に付いた注釈を動かせないなどで断られるか
   * （編集と同じ計画）
   */
  const refused = (k: number) => refusesPlan(widestPlan((widen) => planParagraphEdit(page, pos, pos, probe.repeat(k), encoders, 0, widen ? { widen: true } : {})).plan);
  // 行が伸びるだけでも、伸びた所がほかの字・図形・記入欄などの注釈に重なる・ページの外へ出るなら断られる：断られない
  // 所までに縮める（#35：記入欄の隣の見出しを伸ばす字を、先に映してから消さない）。試し組みは重なりを見ないので、
  // 幅の端を編集と同じ計画で1度だけ確かめ、断られるときだけ詰める
  if (fit >= 1 && refused(fit)) {
    let ok = 0;
    for (let step = 2 ** Math.floor(Math.log2(fit)); step >= 1; step /= 2) if (ok + step < fit && !refused(ok + step)) ok += step;
    return { limit: ok * advance, anchor: ok === 0 ? "start" : (anchor ?? "start"), full: true, ...(erase !== undefined ? { erase } : {}) };
  }
  /** 幅を1字越えた編集は、足す行が収まらない・字に付いた注釈を動かせないで断られるか */
  const over = fit < ROOM_PROBES ? widestPlan((widen) => planParagraphEdit(page, pos, pos, probe.repeat(fit + 1), encoders, 0, widen ? { widen: true } : {})) : null;
  const full = !!over && refusesPlan(over.plan);
  const wrap = over && !full && !over.widen ? wrapsToNext(over.plan, base, at, eps) : null;
  return { limit: fit * advance, anchor: fit === 0 ? "start" : (anchor ?? "start"), ...(full ? { full: true } : {}), ...(wrap !== null ? { wrap } : {}), ...(erase !== undefined ? { erase } : {}) };
}

/**
 * 幅を1字越えた計画 plan が、キャレットの行 at の終わりの語を次の行の頭へ移すだけか（元の組み base と比べる）：
 * 行の数・ベースライン・行の始まりは同じ、ほかの行の終わりも同じ。キャレットの行は縮み、次の行は伸び、キャレットは
 * その2行のどちらか。どちらも同じ始まりぞろえの段落で、語の間を広げない。そうなら、その段落の行の終わりの限り
 */
function wrapsToNext(plan: ParagraphPlan, base: { readonly lines: readonly { readonly baseline: number; readonly start: number; readonly end: number }[] }, at: number, eps: number): number | null {
  if (plan.problem || plan.rejected.length > 0 || plan.added !== 0 || plan.lines.length !== base.lines.length || (plan.caretAt.line !== at && plan.caretAt.line !== at + 1)) return null;
  const [a, b] = [plan.lines[at], plan.lines[at + 1]];
  if (!a || !b || a.paragraph !== b.paragraph || a.stretch !== 1 || b.stretch !== 1) return null;
  for (let j = 0; j < plan.lines.length; j++) {
    const [p, q] = [plan.lines[j]!, base.lines[j]!];
    if (Math.abs(p.baseline - q.baseline) > eps || Math.abs(p.start - q.start) > eps) return null;
    if (j !== at && j !== at + 1 && Math.abs(p.end - q.end) > eps) return null;
  }
  if (!(a.end < base.lines[at]!.end - eps && b.end > base.lines[at + 1]!.end + eps)) return null;
  const shape = plan.shapes[b.paragraph];
  if (!shape || shape.align !== "start" || shape.measure === null) return null;
  return b.start + shape.measure;
}

const NONE: readonly number[] = [];

/** 行から、ページの字の番号を外したもの（PageViewData.lines） */
export function withoutChars(line: EditableLine): EditableLine {
  return {
    ...line,
    line: { ...line.line, chars: NONE, gaps: NONE },
    elements: line.elements.map((e) => (e.kind === "cell" ? { ...e, chars: NONE } : e)),
  };
}

/** 字の番号を外した行どうしが、同じか（写しを送り直すかを決める） */
export function sameViewLine(a: EditableLine, b: EditableLine): boolean {
  if (
    a.baseline !== b.baseline ||
    a.ascent !== b.ascent ||
    a.descent !== b.descent ||
    a.locked !== b.locked ||
    a.elements.length !== b.elements.length ||
    a.stops.length !== b.stops.length ||
    a.direction[0] !== b.direction[0] ||
    a.direction[1] !== b.direction[1] ||
    a.normal[0] !== b.normal[0] ||
    a.normal[1] !== b.normal[1]
  )
    return false;
  const [p, q] = [a.line, b.line];
  if (p.text !== q.text || p.rtl !== q.rtl || p.size !== q.size || p.start !== q.start || p.end !== q.end || p.position !== q.position || p.direction[0] !== q.direction[0] || p.direction[1] !== q.direction[1]) return false;
  for (let i = 0; i < a.stops.length; i++) if (a.stops[i] !== b.stops[i]) return false;
  for (let i = 0; i < a.elements.length; i++) {
    const [e, f] = [a.elements[i]!, b.elements[i]!];
    if (e.kind !== f.kind || e.start !== f.start) return false;
    if (e.kind === "gap" && f.kind === "gap" && e.width !== f.width) return false;
    if (e.kind === "cell" && f.kind === "cell" && (e.text !== f.text || e.advance !== f.advance || e.lead !== f.lead || e.blank !== f.blank)) return false;
  }
  return true;
}

/** sameViewLine が比べる項目（項目を足したら、比べ方も足す。test/view.test.ts が確かめる） */
export const VIEW_LINE_KEYS = {
  line: ["line", "elements", "locked", "direction", "normal", "baseline", "ascent", "descent", "stops"],
  textLine: ["chars", "text", "rtl", "direction", "size", "start", "end", "position", "gaps"],
  cell: ["kind", "chars", "text", "start", "advance", "lead", "blank"],
  gap: ["kind", "start", "width"],
} as const;

function pack(path: readonly PathSegment[]): Float64Array {
  const out: number[] = [];
  for (const s of path) {
    if (s.op === "move") out.push(0, s.x, s.y);
    else if (s.op === "line") out.push(1, s.x, s.y);
    else out.push(2, s.x1, s.y1, s.x2, s.y2, s.x, s.y);
  }
  return Float64Array.from(out);
}

/** 詰めた輪郭を、輪郭の区切りの並びに戻す */
export function unpackOutline(packed: Float64Array): PathSegment[] {
  const out: PathSegment[] = [];
  for (let i = 0; i < packed.length; ) {
    const op = packed[i]!;
    if (op === 2) {
      out.push({ op: "curve", x1: packed[i + 1]!, y1: packed[i + 2]!, x2: packed[i + 3]!, y2: packed[i + 4]!, x: packed[i + 5]!, y: packed[i + 6]! });
      i += 7;
    } else {
      out.push(op === 0 ? { op: "move", x: packed[i + 1]!, y: packed[i + 2]! } : { op: "line", x: packed[i + 1]!, y: packed[i + 2]! });
      i += 3;
    }
  }
  return out;
}

/**
 * 点（ユーザー空間）に最も近い行と、その行でいちばん近い境目。行の枠（字の上端から下端、行の始まりから終わり）
 * から reach より離れた行は選ばない。
 */
export function locateLine(lines: readonly EditableLine[], point: Vector, reach = 0): { line: number; index: number } | null {
  let best: { line: number; distance: number; size: number } | null = null;
  lines.forEach((l, i) => {
    const s = point[0] * l.direction[0] + point[1] * l.direction[1];
    const t = point[0] * l.normal[0] + point[1] * l.normal[1];
    const first = l.stops[0]!;
    const last = l.stops[l.stops.length - 1]!;
    const ds = Math.max(0, Math.min(first, last) - s, s - Math.max(first, last));
    const dt = Math.max(0, l.baseline - l.ascent - t, t - (l.baseline + l.descent));
    const distance = Math.hypot(ds, dt);
    if (distance > reach) return;
    // 同じ近さなら、小さい字の行（大きい字の枠の中に入った添え字など）
    if (!best || distance < best.distance || (distance === best.distance && l.line.size < best.size)) best = { line: i, distance, size: l.line.size };
  });
  if (!best) return null;
  const found = best as { line: number };
  return { line: found.line, index: nearestStop(lines[found.line]!, point) };
}

/** 行の中で、点にいちばん近い境目 */
export function nearestStop(l: EditableLine, point: Vector): number {
  const s = point[0] * l.direction[0] + point[1] * l.direction[1];
  let index = 0;
  l.stops.forEach((stop, i) => {
    if (Math.abs(stop - s) < Math.abs(l.stops[index]! - s)) index = i;
  });
  return index;
}

/**
 * 行送りの向きに隣の行（step が 1 なら次、-1 なら前）と、その行で座標 s（行の向き）にいちばん近い境目。
 * 同じ向きの行のうち、s の真上・真下にあるものを優先して、いちばん近いもの。なければ null。
 */
export function neighbourLine(lines: readonly EditableLine[], line: number, step: 1 | -1, s: number): { line: number; index: number } | null {
  const from = lines[line];
  if (!from) return null;
  let best: { line: number; score: number } | null = null;
  lines.forEach((l, i) => {
    if (i === line || l.direction[0] * from.direction[0] + l.direction[1] * from.direction[1] < 0.99) return;
    const away = (l.baseline - from.baseline) * step;
    if (away < 0.25 * Math.min(l.line.size, from.line.size)) return;
    const first = Math.min(l.stops[0]!, l.stops[l.stops.length - 1]!);
    const last = Math.max(l.stops[0]!, l.stops[l.stops.length - 1]!);
    const aside = Math.max(0, first - s, s - last);
    const score = away + 3 * aside;
    if (!best || score < best.score) best = { line: i, score };
  });
  if (!best) return null;
  const found = (best as { line: number }).line;
  const target = lines[found]!;
  let index = 0;
  target.stops.forEach((stop, i) => {
    if (Math.abs(stop - s) < Math.abs(target.stops[index]! - s)) index = i;
  });
  return { line: found, index };
}

/** 行（lines の番号）のある段落（paragraphs の番号）。なければ -1 */
export function paragraphIndex(paragraphs: readonly (readonly number[])[], line: number): number {
  return paragraphs.findIndex((p) => line >= p[0]! && line <= p[p.length - 1]!);
}

/** 行の向きの座標 s・行送りの向きの座標 t の点（ユーザー空間） */
export function linePoint(line: EditableLine, s: number, t: number): Vector {
  return [s * line.direction[0] + t * line.normal[0], s * line.direction[1] + t * line.normal[1]];
}
