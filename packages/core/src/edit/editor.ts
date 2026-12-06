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

import { pageContent } from "../content/page";
import { parseContent } from "../content/parse";
import type { PageEntry, PdfDocument } from "../document";
import { PdfError } from "../errors";
import { deflate } from "../filters";
import { isFallbackFont } from "../font/font";
import { forbiddingFont, type ForbiddingFont } from "../font/license";
import { parseSfnt } from "../font/sfnt";
import { SimilarFont, type SimilarSignature } from "../font/similar";
import { PdfDict, PdfName, PdfStream, type PdfObject, type PdfRef } from "../objects";
import { TextExtractor, inherited, type PageText, type TextExecution, type TextRun } from "../text/extract";
import { formatName } from "../writer";
import { sameColor, type Color } from "../text/color";
import { joinLines, layoutText, splitLines, type TextLayout, type TextLine, type Vector } from "../text/layout";
import { FontEncoders } from "./encode";
import { GlyphSources, familyOf } from "./sources";
import { extendFont, type FontAddition } from "./supplement";
import type { PdfFont } from "../font/font";
import { editableLine, inferAnchor, lineText, planLineEdit, withTrailing, type Anchor, type EditableLine, type LineChange } from "./line";
import { planParagraphEdit, type ComposedLine, type Composition, type ParagraphPlan, type Position, type ReflowProblem } from "./paragraph";
import { EditError, originalGlyphs, patchContent, type PlacedGlyph } from "./patch";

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
  /** 編集後のキャレットの位置（edit で書き戻した後のページの、行と境目）。字のない所（空の段落）にあれば null */
  readonly position?: Position | null;
  /** 段落として組み直したとき：足した行の数（元の行の場所でない行）と、それが、ほかの字や図形に重なるか */
  readonly added?: number;
  readonly overlap?: boolean;
  /**
   * 終わりに続く空の段落の数：字のない行は文書に書けないので、呼ぶ側が覚えておき、続けて入れる文字列の前に
   * その数の "\n" を付けて、anchor（空の段落の手前の、最後の字の終わり）に入れる
   */
  readonly open?: number;
  readonly anchor?: Position | null;
  /** 段落として編集できなかった理由（行をまたぐ編集・改行を断ったとき） */
  readonly refused?: ReflowProblem;
}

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

/** 覚えた組みの形：組み直した段落の行（場所）と、そのときの形・選んだ切れ目。次の編集でも、同じ形で組む */
export interface Composed extends Composition {
  readonly lines: readonly LineKey[];
}

/** ページの、覚えた読み方：行の続き・切れ目と、組み直した段落の形 */
export interface Reading {
  readonly pins: readonly Pin[];
  readonly composed: readonly Composed[];
}

const UNREAD: Reading = { pins: [], composed: [] };

/** 取り消しの単位：オブジェクトの置き換えと、覚えた読み方の変化 */
interface Step {
  readonly changes: Change[];
  readonly reading: { readonly page: number; readonly before: Reading; readonly after: Reading }[];
}

/** 似た書体から作った字 */
export interface SimilarUse {
  readonly char: string;
  /** 似た書体の名前 */
  readonly typeface: string;
  /** 元の書体の字（手本）との形の違い（em あたりの輪郭の平均のずれ） */
  readonly difference: number;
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
  private used: { revision: number; byFont: Map<PdfFont, Set<number>> } | null = null;
  /** 版：文書が変わる（編集・取り消し・やり直し）たびに増える */
  revision = 0;
  private readonly done: Step[] = [];
  private readonly undone: Step[] = [];
  /**
   * ページごとの、覚えた読み方。段落を組み直した・改行で分けた・つないだ結果を、行の位置で覚え、書き戻した後に
   * 推定し直した読み方に当て直す（組み直した段落が、次の編集でも同じ段落で、同じ形に組まれるように）。
   * 取り消し・やり直しで戻る
   */
  private readonly readings = new Map<number, Reading>();
  private pages: PageEntry[];
  private readonly editors = new Map<number, PageEditor>();
  /**
   * 行の終わりの、まだ文書に書けていない隙間（空白の字のない書体で、行の終わりに打った空白など）。
   * char はその行の最後の字（ページの chars の添字）。文書が次に変わるまで覚えていて、その行の要素として見せる。
   */
  private pending: { readonly page: number; readonly char: number; readonly widths: readonly number[] } | null = null;

  /** 文書の編集を禁じるフォント（ライセンスの印が「表示・印刷のみ」か「埋め込み禁止」）。あれば、すべての行を編集させない */
  readonly license: ForbiddingFont | null;

  constructor(readonly doc: PdfDocument) {
    this.license = forbiddingFont(doc);
    this.extractor = new TextExtractor(doc);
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
    }
    return e;
  }

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /** 直前の編集を取り消す。取り消すものがなければ false */
  undo(): boolean {
    const step = this.done.pop();
    if (!step) return false;
    const changes = step.changes;
    for (let i = changes.length - 1; i >= 0; i--) this.doc.setObject(changes[i]!.ref, changes[i]!.before);
    for (let i = step.reading.length - 1; i >= 0; i--) this.readings.set(step.reading[i]!.page, step.reading[i]!.before);
    this.undone.push(step);
    this.refresh(changes);
    return true;
  }

  /** 取り消した編集をやり直す */
  redo(): boolean {
    const step = this.undone.pop();
    if (!step) return false;
    const changes = step.changes;
    for (const c of changes) this.doc.setObject(c.ref, c.after);
    for (const r of step.reading) this.readings.set(r.page, r.after);
    this.done.push(step);
    this.refresh(changes);
    return true;
  }

  /** オブジェクトを置き換える（まだ履歴には入れない） */
  apply(changes: readonly Change[]): void {
    for (const c of changes) this.doc.setObject(c.ref, c.after);
    this.refresh(changes);
  }

  /** apply した置き換えを戻す（確かめて合わなかったとき） */
  revert(changes: readonly Change[]): void {
    for (let i = changes.length - 1; i >= 0; i--) this.doc.setObject(changes[i]!.ref, changes[i]!.before);
    this.refresh(changes);
  }

  /** 直前の編集を、やり直しに残さずに戻す（字形を足したが、続く書き換えができなかったとき） */
  discardLast(): void {
    const step = this.done.pop();
    if (!step) return;
    for (let i = step.reading.length - 1; i >= 0; i--) this.readings.set(step.reading[i]!.page, step.reading[i]!.before);
    this.revert(step.changes);
  }

  /**
   * 書体に足りない字の字形を、取り寄せ元から書体に足し、取り消せる編集として履歴に入れる（続く書き換えと joinLast で
   * まとめる）。どれか1字でも取り寄せられなければ、何も変えずに null。
   */
  supplement(missing: ReadonlyMap<PdfFont, readonly string[]>, options: { similar?: boolean } = {}): { supplied: string[]; similar: SimilarUse[] } | null {
    const plans: { ref: PdfRef; font: PdfFont; additions: FontAddition[] }[] = [];
    const similar: SimilarUse[] = [];
    this.wantedSimilar = [];
    const give = (why: string) => {
      this.supplementProblem = why;
      return null;
    };
    for (const [font, chars] of missing) {
      const ref = this.extractor.fonts.refOf(font);
      if (!ref) return give("the font is not an indirect object");
      const additions: FontAddition[] = [];
      for (const ch of chars) {
        // 同じ書体（文書の中・パソコン）を先に。なければ、頼まれたときだけ似た書体から
        let source = this.sources.find(ref, ch);
        if (!source && options.similar) {
          source = this.sources.findSimilar(ref, ch);
          if (!source) {
            const wanted = this.sources.similarWanted(ref);
            if (wanted.length > 0) {
              this.wantedSimilar = wanted;
              return give("the similar typefaces are not given yet");
            }
          }
        }
        if (!source) return give(`no source for ${JSON.stringify(ch)}`);
        additions.push({ text: ch, glyph: source });
        if (source.kind === "similar") similar.push({ char: ch, typeface: source.typeface ?? "", difference: source.difference ?? 0 });
      }
      plans.push({ ref, font, additions });
    }
    const changes: Change[] = [];
    try {
      for (const p of plans) {
        const extended = extendFont(this.doc, p.ref, p.additions, this.codesInUse(p.font));
        changes.push(...extended.changes.map((c) => ({ ...c, font: true })));
      }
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
    return { supplied: plans.flatMap((p) => p.additions.map((a) => a.text)), similar };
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
   * 読めなければ false
   */
  addSimilarFont(id: string, name: string, data: Uint8Array): boolean {
    let font: SimilarFont;
    try {
      font = new SimilarFont(id, name, parseSfnt(data));
    } catch (e) {
      if (e instanceof PdfError) return false;
      throw e;
    }
    this.similarFonts.push(font);
    this.sources.addSimilarFont(font);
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

  /** 文書の中で、このフォントで描かれているコード（すべてのページ・フォーム・注釈の外観） */
  private codesInUse(font: PdfFont): Set<number> {
    if (!this.used || this.used.revision !== this.revision) {
      const byFont = new Map<PdfFont, Set<number>>();
      for (const page of this.pages) {
        for (const c of this.extractor.page(page.dict).chars) (byFont.get(c.font) ?? byFont.set(c.font, new Set()).get(c.font)!).add(c.glyph.code);
      }
      this.used = { revision: this.revision, byFont };
    }
    return this.used.byFont.get(font) ?? new Set();
  }

  /**
   * apply した置き換えを、取り消せる編集として履歴に入れる。reading は、ページの覚えた読み方を替える
   * （文書は変わらず、読み方だけが変わる編集もある：そのときも版を進め、ページの編集器を作り直す）
   */
  commit(changes: Change[], reading?: { readonly page: number } & Reading): void {
    const after: Reading | null = reading ? { pins: reading.pins, composed: reading.composed } : null;
    const step: Step = { changes, reading: reading && after ? [{ page: reading.page, before: this.reading(reading.page), after }] : [] };
    if (reading && after) {
      this.readings.set(reading.page, after);
      this.revision++;
      this.editors.delete(reading.page);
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
  joinLast(): boolean {
    if (this.done.length < 2) return false;
    const last = this.done.pop()!;
    const first = this.done[this.done.length - 1]!;
    this.done[this.done.length - 1] = { changes: [...first.changes, ...last.changes], reading: [...first.reading, ...last.reading] };
    return true;
  }

  /** 行の終わりの隙間を覚える（widths が空なら忘れる）。そのページの PageEditor は取り直すこと */
  hold(page: number, char: number | null, widths: readonly number[]): void {
    const next = char !== null && widths.length > 0 ? { page, char, widths } : null;
    if (!next && !this.pending) return;
    if (this.pending) this.editors.delete(this.pending.page);
    if (next) this.editors.delete(next.page);
    this.pending = next;
  }

  /** ページ page の、終わりに隙間を足す行の最後の字と、隙間の幅 */
  held(page: number): { readonly char: number; readonly widths: readonly number[] } | null {
    return this.pending?.page === page ? this.pending : null;
  }

  private refresh(changes: readonly Change[] = []): void {
    if (changes.some((c) => c.font)) {
      // フォントが変わった：読んだフォント・書き方・取り寄せ元を作り直す
      this.extractor = new TextExtractor(this.doc);
      this.encoders = new FontEncoders();
      this.sources = new GlyphSources(this.doc, this.extractor.fonts, this.encoders);
      for (const data of this.external) this.sources.addFont(data, "installed");
      this.sources.setSimilarIndex(this.similarIndex);
      for (const f of this.similarFonts) this.sources.addSimilarFont(f);
    }
    this.revision++;
    this.pages = this.doc.getPages();
    this.editors.clear();
    this.pending = null;
  }
}

/** 1ページの字・行と、その編集 */
export class PageEditor {
  readonly text: PageText;
  /** 行と段落の読み方：推定に、覚えた読み方（DocumentEditor.reading）を当てたもの */
  readonly layout: TextLayout;
  /** 行（読む順。layout.lines と同じ並び） */
  readonly lines: readonly EditableLine[];
  /** 段落ごとの行（lines の番号。読む順で、続き番号） */
  readonly paragraphs: readonly (readonly number[])[];
  /** ページの範囲（CropBox、なければ MediaBox。ユーザー空間の [x0, y0, x1, y1]） */
  readonly bounds: readonly [number, number, number, number];
  private words: Set<string> | null = null;
  /** 段落（paragraphs の番号）ごとの、覚えた組みの形 */
  private readonly compositions = new Map<number, Composition>();

  constructor(
    private readonly editor: DocumentEditor,
    readonly index: number,
    private readonly entry: PageEntry,
  ) {
    const doc = editor.doc;
    this.text = editor.extractor.page(entry.dict);
    for (const c of this.text.chars) editor.encoders.of(c.font).observe(c.glyph);
    this.bounds = pageBounds(doc, entry.dict);
    let inferred = layoutText(this.text.chars, { bounds: this.bounds, shapes: this.text.shapes });
    const held = editor.held(index);
    const built = new Map<TextLine, EditableLine>();
    const build = (layout: TextLayout) =>
      layout.lines.map((l) => {
        const known = built.get(l);
        if (known) return known;
        const found = editableLine(this.text, layout, l);
        const locked = !doc.mayModify ? "restricted" : editor.license ? "license" : null;
        const line: EditableLine = locked ? { ...found, locked } : found;
        const last = line.elements[line.elements.length - 1];
        const made = held && !line.locked && last?.kind === "cell" && last.chars.includes(held.char) ? withTrailing(line, held.widths) : line;
        built.set(l, made);
        return made;
      });
    let lines = build(inferred);
    const reading = editor.reading(index);
    const keys = reading.composed.flatMap((c) => c.lines);
    // 組み直した行が、推定で、同じ高さの隣の字と1行に読まれていたら（行の終わりの空白が、隣の近くまで届いた）、
    // 組み直した行の端で分ける。隣の字を、組み直した段落の字として動かさないため
    const cuts = new Map<number, number[]>();
    for (const k of keys) {
      // 覚えた行が、そのまま1行に読まれていれば、重なるほかの行は、重ねて描かれた別の行
      if (lines.some((l) => within(l, k, true))) continue;
      lines.forEach((l, i) => {
        const at = beyond(l, k);
        if (at.length > 0) cuts.set(i, [...(cuts.get(i) ?? []), ...at]);
      });
    }
    if (cuts.size > 0) {
      inferred = splitLines(inferred, this.text.chars, cuts);
      lines = build(inferred);
    }
    // 組み直した行が、推定で2つ以上の行に読まれていたら（語の間を広げた行は、欄の並びに見えることがある）、1行に戻す
    const rows = keys.map((k) => lines.map((l, i) => (within(l, k) ? i : -1)).filter((i) => i >= 0));
    if (rows.some((r) => r.length > 1)) {
      inferred = joinLines(inferred, this.text.chars, rows.filter((r) => r.length > 1));
      lines = build(inferred);
    }
    const read = regroup(inferred, lines, reading.pins);
    this.layout = read.layout;
    this.lines = read.lines;
    let at = 0;
    this.paragraphs = this.layout.paragraphs.map((p) => p.lines.map(() => at++));
    // 覚えた組みの形：行が、覚えたときのまま（同じ数・同じ場所）の段落にだけ当てる
    for (const c of reading.composed) {
      const head = c.lines[0] ? findLine(this.lines, c.lines[0]) : -1;
      const p = head < 0 ? -1 : this.paragraphOf(head);
      const own = this.paragraphs[p];
      if (own && own[0] === head && own.length === c.lines.length && own.every((l, i) => matches(this.lines[l]!, c.lines[i]!))) this.compositions.set(p, c);
    }
  }

  /** 段落を前に組み直したときの形（覚えていなければ null） */
  composition(paragraph: number): Composition | null {
    return this.compositions.get(paragraph) ?? null;
  }

  /** 行のある段落の番号 */
  paragraphOf(line: number): number {
    return this.paragraphs.findIndex((p) => line >= p[0]! && line <= p[p.length - 1]!);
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
   * から reach より離れた行は選ばない。
   */
  locate(point: Vector, reach = 0): { line: number; index: number } | null {
    let best: { line: number; distance: number; size: number } | null = null;
    this.lines.forEach((l, i) => {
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
    return { line: found.line, index: this.nearestStop(found.line, point) };
  }

  /** 行の中で、点にいちばん近い境目 */
  nearestStop(line: number, point: Vector): number {
    const l = this.lines[line]!;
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
  neighbour(line: number, step: 1 | -1, s: number): { line: number; index: number } | null {
    const from = this.lines[line];
    if (!from) return null;
    let best: { line: number; score: number } | null = null;
    this.lines.forEach((l, i) => {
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
    const target = this.lines[found]!;
    let index = 0;
    target.stops.forEach((stop, i) => {
      if (Math.abs(stop - s) < Math.abs(target.stops[index]! - s)) index = i;
    });
    return { line: found, index };
  }

  /** 行の向きの座標 s・行送りの向きの座標 t の点（ユーザー空間） */
  static point(line: EditableLine, s: number, t: number): Vector {
    return [s * line.direction[0] + t * line.normal[0], s * line.direction[1] + t * line.normal[1]];
  }

  /**
   * 行の要素の範囲を文字列で置き換え、文書に書き戻す。書き戻した後、この PageEditor は古い：
   * DocumentEditor.page() で取り直すこと。
   */
  replace(lineIndex: number, change: LineChange, options: { anchor?: Anchor; supplement?: boolean; similar?: boolean } = {}): EditResult {
    const line = this.lines[lineIndex];
    if (!line) throw new EditError("no such line");
    const { editor, text } = this;
    const doc = editor.doc;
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
      // 足せる書体（TrueType か CFF の輪郭を埋め込んだもの）の名前：画面がパソコンのフォントを探す手がかり
      const wanted = [...plan.missing.keys()].filter((f) => f.trueType || f.cff).map((f) => familyOf(f.name));
      if (wanted.length > 0) return { changed: false, rejected: plan.rejected, caret: PageEditor.point(line, plan.caret.position, line.baseline), index: plan.caret.index, wantedFonts: [...new Set(wanted)] };
    }
    const caret = PageEditor.point(line, plan.caret.position, line.baseline);
    const index = plan.caret.index;
    if (!plan.changed) return { changed: false, rejected: plan.rejected, caret, index };
    /** 文書は変わらない：変わるのは、行の終わりの（文書に書けない）隙間だけ */
    const unwritten = (): EditResult => {
      // この行の終わりに隙間がある・あったときだけ（ほかの行の隙間は、覚えたままにする）
      if (plan.trailing.length > 0 || line.elements[line.elements.length - 1]?.kind === "gap") {
        editor.hold(this.index, plan.last ? plan.last.run.first + plan.last.index : null, plan.trailing);
      }
      return { changed: false, rejected: plan.rejected, caret, index };
    };

    const written = this.write(plan.patches);
    if (!written) return unwritten();
    // 1行だけを伸び縮みさせた行は、組み直したときの形ではない：覚えた組みの形を忘れる（次は、行から読む）
    const current = editor.reading(this.index);
    const composed = current.composed.filter((c) => !c.lines.some((k) => matches(line, k)));
    if (composed.length < current.composed.length) editor.commit(written.changes, { page: this.index, pins: current.pins, composed });
    else editor.commit(written.changes);
    // 行の終わりに残った隙間は、書き戻した行の最後の字につけて覚える
    const last = plan.last && written.placedAt.get(plan.patches.get(plan.last.run)![plan.last.index]!);
    if (last !== null && last !== undefined) editor.hold(this.index, last, plan.trailing);
    return { changed: true, rejected: plan.rejected, caret, index };
  }

  /**
   * 段落の要素の範囲（from 〜 to。行をまたいでよい）を文字列で置き換え、段落を組み直して、文書に書き戻す。
   * "\n" は段落の切れ目（後ろの字は、次の行から新しい段落として始まる）。段落の切れ目だけを消すと、2つの段落が
   * 1つになる。行が足りなければ、段落の下に行を足す（後ろに続くものは動かさない。重なれば overlap で知らせる）。
   * 段落として組み直せない（行ごとに切り抜いて描いた文書など）ときは、1行の中の編集なら replace と同じに直し、
   * 行をまたぐ編集・改行は、何も変えずに refused を返す。書き戻した後、この PageEditor は古い。
   */
  edit(from: Position, to: Position, text: string, options: { supplement?: boolean; erase?: -1 | 1 } = {}): EditResult {
    const { editor } = this;
    const origin = this.lines[from.line];
    if (!origin || !this.lines[to.line]) throw new EditError("no such line");
    const plan = planParagraphEdit(this, from, to, text, editor.encoders, options.erase ?? 0);
    const here = PageEditor.point(origin, origin.stops[Math.min(from.index, origin.stops.length - 1)] ?? 0, origin.baseline);
    if (plan.problem) {
      // 段落として組み直せない：1行の中の編集なら、行を伸び縮みさせて直す
      let [a, b] = [Math.min(from.index, to.index), Math.max(from.index, to.index)];
      if (options.erase && from.line === to.line && a === b) [a, b] = [Math.max(0, a + Math.min(0, options.erase)), Math.min(origin.elements.length, b + Math.max(0, options.erase))];
      if (from.line === to.line && !/[\r\n]/.test(text) && (!options.erase || a < b)) {
        const r = this.replace(from.line, { from: a, to: b, text }, options.supplement === undefined ? {} : { supplement: options.supplement });
        return { ...r, position: { line: from.line, index: r.index } };
      }
      return { changed: false, rejected: [], caret: here, index: from.index, position: from, refused: plan.problem };
    }
    // 書体にない字：字形を足して、やり直す（replace と同じ。1つの取り消しの単位に）
    if (plan.rejected.length > 0 && plan.missing.size > 0 && options.supplement !== false) {
      const supplied = editor.supplement(plan.missing);
      if (supplied) {
        let result: EditResult;
        try {
          result = editor.page(this.index).edit(from, to, text, { supplement: false });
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
    }
    if (plan.rejected.length > 0) {
      const wanted = [...plan.missing.keys()].filter((f) => f.trueType || f.cff).map((f) => familyOf(f.name));
      return { changed: false, rejected: plan.rejected, caret: here, index: from.index, position: from, ...(wanted.length > 0 ? { wantedFonts: [...new Set(wanted)] } : {}) };
    }
    // 覚える読み方：組んだ行は、段落ごとに続き。段落の間と、範囲の前後の行との間は、切れ目。組んだ段落の形も覚える
    const reading = { page: this.index, ...this.readingFor(plan, from.line, to.line) };
    const written = plan.patches.size > 0 ? this.write(plan.patches) : null;
    // 文書が変わらないなら、今の読み方が変わるときだけ覚える（今と同じ読み方を覚えても、取り消しの単位が増えるだけ）
    if (!written && regroup(this.layout, [...this.lines], reading.pins).layout === this.layout) {
      // 文書も読み方も変わらない：変わるのは、行の終わりの（文書に書けない）隙間だけ
      if (plan.last?.char !== undefined) editor.hold(this.index, plan.last.char, plan.trailing);
      else if (editor.held(this.index)) editor.hold(this.index, null, []);
      const page = editor.page(this.index);
      return { changed: false, rejected: [], caret: plan.caret, index: from.index, position: plan.open > 0 ? null : page.caretOf(plan), added: 0, overlap: false, open: plan.open, anchor: page.locate(plan.anchor, Infinity) };
    }
    editor.commit(written?.changes ?? [], reading);
    if (plan.last) {
      const { placed, char } = plan.last;
      const last = !written ? char : placed ? written.placedAt.get(placed) : char !== undefined ? indexAfter(this.text, plan.patches, char) : undefined;
      if (last !== undefined) editor.hold(this.index, last, plan.trailing);
    }
    const page = editor.page(this.index);
    const position = plan.open > 0 ? null : page.caretOf(plan);
    return { changed: true, rejected: [], caret: plan.caret, index: position?.index ?? 0, position, added: plan.added, overlap: plan.overlap, open: plan.open, anchor: page.locate(plan.anchor, Infinity) };
  }

  /**
   * 組み直した結果のキャレットの、このページ（書き戻した後に読み直したもの）での位置。キャレットの点に最も近い
   * 境目。同じ所に境目が重なっていれば、組んだ行の中の番号に近いもの
   */
  caretOf(plan: ParagraphPlan): Position | null {
    const row = plan.lines[plan.caretAt.line];
    const found = row && !row.empty ? findLine(this.lines, { direction: row.direction, baseline: row.baseline, start: row.start, end: row.end }) : -1;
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
    const composed = current.composed.filter((c) => !c.lines.some((k) => matches(a, k) || matches(b, k)));
    this.editor.commit([], { page: this.index, pins, composed });
    return true;
  }

  /**
   * 組み直した結果（編集した範囲の段落）から、覚える読み方を作る。今までに覚えたものは、範囲の行に当たるものだけ
   * 替える（行の場所が変わっていれば、もう当たらないので、除く）
   */
  private readingFor(plan: ParagraphPlan, first: number, last: number): Reading {
    const inked = plan.lines.filter((l) => !l.empty);
    const key = (l: ComposedLine): LineKey => ({ direction: l.direction, baseline: l.baseline, start: l.start, end: l.end });
    const current = this.editor.reading(this.index);
    const fresh: Pin[] = [];
    // 範囲の前後の行（読む順の隣）との間は、今のまま（別の段落）
    const pa = this.paragraphs[this.paragraphOf(first)]!;
    const pb = this.paragraphs[this.paragraphOf(last)]!;
    const [above, below] = [this.lines[pa[0]! - 1], this.lines[pb[pb.length - 1]! + 1]];
    if (above && inked[0]) fresh.push({ a: keyOf(above), b: key(inked[0]), split: true });
    for (let i = 1; i < inked.length; i++) fresh.push({ a: key(inked[i - 1]!), b: key(inked[i]!), split: inked[i - 1]!.paragraph !== inked[i]!.paragraph });
    if (below && inked.length > 0) fresh.push({ a: key(inked[inked.length - 1]!), b: keyOf(below), split: true });
    const kept = current.pins.filter((p) => !fresh.some((q) => sameKey(p.a, q.a) && sameKey(p.b, q.b)));
    const touched: EditableLine[] = [];
    for (let i = pa[0]!; i <= pb[pb.length - 1]!; i++) touched.push(this.lines[i]!);
    const stale = (k: LineKey) => touched.some((l) => matches(l, k));
    const composed: Composed[] = [];
    plan.shapes.forEach((shape, q) => {
      const rows = inked.filter((l) => l.paragraph === q);
      if (rows.length > 0) composed.push({ lines: rows.map(key), shape, chosen: rows.map((l) => l.chosen) });
    });
    return {
      pins: [...kept.filter((p) => !(stale(p.a) && stale(p.b))), ...fresh],
      composed: [...current.composed.filter((c) => !c.lines.some(stale)), ...composed],
    };
  }

  /**
   * 命令ごとの新しい字の並びを、文書に書き戻す（まだ履歴には入れない）。触ったページの道筋だけを複製し、読み直して
   * 確かめ、合わなければ元に戻して EditError。書いても同じバイト列になるなら null（文書は変わらない）
   */
  private write(patches: Map<TextRun, PlacedGlyph[]>): { changes: Change[]; placedAt: Map<PlacedGlyph, number> } | null {
    const { editor, text } = this;
    const doc = editor.doc;
    // 書き換える命令のあるコンテンツ：ページの内容（最初の実行）か、フォームの1回の描画
    const first = patches.keys().next().value as TextRun | undefined;
    if (!first) return null;
    const pageRef = this.entry.ref;
    if (!pageRef) throw new EditError("the page is not an indirect object");
    const execution = first.execution;
    const runs = text.runs.filter((r) => r.execution === execution);
    const page = new PdfDict(new Map(this.entry.dict.map));
    if (execution === 0) {
      const content = this.content();
      const patched = patchContent(content, parseContent(content), runs, text.chars, patches);
      if (patched === content) return null;
      page.map.set("Contents", doc.createObject(contentStream(new PdfDict(), patched)));
    } else {
      // 字のあるフォームの複製
      let at = text.executions[execution];
      if (!at?.stream || !at.caller || at.fromAnnotation) throw new EditError("the text is not in a form XObject drawn by the page");
      const data = this.decode(at.stream);
      const patched = patchContent(data, parseContent(data), runs, text.chars, patches);
      if (patched === data) return null;
      let copy = doc.createObject(contentStream(at.stream.dict, patched));
      // 呼んだ側を、ページまで辿る
      for (let depth = 0; ; depth++) {
        const caller: NonNullable<TextExecution["caller"]> | null = at.caller;
        const outer: TextExecution | undefined = caller ? text.executions[caller.execution] : undefined;
        if (!caller || !outer || depth > 64) throw new EditError("the form XObject is not drawn by the page");
        const content = outer.stream ? this.decode(outer.stream) : this.content();
        const linked = relink(doc, content, outer.resources, caller, copy);
        if (!outer.stream) {
          page.map.set("Resources", linked.resources);
          if (linked.content) page.map.set("Contents", doc.createObject(contentStream(new PdfDict(), linked.content)));
          break;
        }
        const dict = new PdfDict(new Map(outer.stream.dict.map));
        dict.map.set("Resources", linked.resources);
        copy = doc.createObject(contentStream(dict, linked.content ?? content));
        at = outer;
      }
    }
    const changes: Change[] = [{ ref: pageRef, before: doc.getObject(pageRef.num, pageRef.gen), after: page }];

    editor.apply(changes);
    const placedAt = new Map<PlacedGlyph, number>();
    try {
      const problem = verifyWritten(text, editor.page(this.index).text, patches, placedAt);
      if (problem) throw new EditError(`the edit was not written back as planned: ${problem}`);
    } catch (e) {
      editor.revert(changes);
      if (e instanceof PdfError) throw e instanceof EditError ? e : new EditError(e.message);
      throw e;
    }
    return { changes, placedAt };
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

/** 書き換えたコンテンツのストリーム。辞書は元のものから、符号化に関わる項目を除いて Flate にする */
function contentStream(dict: PdfDict, data: Uint8Array): PdfStream {
  const map = new Map(dict.map);
  for (const key of ["Filter", "DecodeParms", "Length", "DL", "F", "FFilter", "FDecodeParms"]) map.delete(key);
  map.set("Filter", new PdfName("FlateDecode"));
  return new PdfStream(new PdfDict(map), deflate(data), 0);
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
 * 行が、覚えた行の中にあるか：向きとベースラインが同じで、字の範囲が、覚えた範囲に収まる。whole なら、覚えた行
 * そのもの（字の範囲の両端が、覚えた範囲の両端）か
 */
function within(l: EditableLine, k: LineKey, whole = false): boolean {
  if (l.direction[0] * k.direction[0] + l.direction[1] * k.direction[1] < 0.9999) return false;
  const slack = 0.25 * l.line.size;
  if (Math.abs(l.baseline - k.baseline) > slack) return false;
  // 字の範囲は、終わりの空白を除く（覚えた範囲は、字の終わりまで）
  let last = l.elements.length - 1;
  while (last >= 0 && (l.elements[last]!.kind === "gap" || (l.elements[last] as { text: string }).text.trim() === "")) last--;
  if (last < 0) return false;
  const [a0, a1] = [l.stops[0] ?? 0, l.stops[last + 1] ?? 0];
  if (whole) return Math.abs(a0 - k.start) <= slack && Math.abs(a1 - k.end) <= slack;
  return a0 >= k.start - slack && a1 <= k.end + slack;
}

/**
 * 行が、覚えた行より外まで続いているとき、分ける所（行の字の添字。その字の前で分ける）。覚えた行の範囲に字があり、
 * その手前・先にも字のある行だけ。終わりの空白は、覚えた行の側（覚えた範囲は字の終わりまでで、空白はその先にある）
 */
function beyond(l: EditableLine, k: LineKey): number[] {
  if (l.line.rtl || l.direction[0] * k.direction[0] + l.direction[1] * k.direction[1] < 0.9999) return [];
  const slack = 0.25 * l.line.size;
  if (Math.abs(l.baseline - k.baseline) > slack) return [];
  const ink = (j: number) => {
    const e = l.elements[j];
    return !!e && e.kind === "cell" && e.text.trim() !== "";
  };
  const inside = l.elements.map((_, j) => ink(j) && l.stops[j]! >= k.start - slack && l.stops[j + 1]! <= k.end + slack);
  const [first, last] = [inside.indexOf(true), inside.lastIndexOf(true)];
  if (first < 0) return [];
  const head = (j: number) => {
    const e = l.elements[j];
    return e?.kind === "cell" ? e.chars[0] : undefined;
  };
  const out: (number | undefined)[] = [];
  if (l.elements.some((_, j) => j < first && ink(j))) out.push(head(first));
  out.push(head(l.elements.findIndex((_, j) => j > last && ink(j))));
  return out.filter((c): c is number => c !== undefined);
}

function sameKey(a: LineKey, b: LineKey): boolean {
  return a.direction[0] === b.direction[0] && a.direction[1] === b.direction[1] && a.baseline === b.baseline && a.start === b.start && a.end === b.end;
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

/**
 * 書き戻した後のページ（after）が、決めたとおりか。字を、描く順に1つずつ突き合わせる：
 * 書き換えた実行の字は patches の字が、決めた状態（PlacedGlyph.style。なければ置いた実行の状態）で決めた位置に、
 * ほかの字（同じフォームのほかの描画も）は元の字が元の状態・元の位置にあること。設定して戻した状態が後ろに
 * 残っていないことは、後ろの字の状態と、図形（色・切り抜き）が元のままであることで確かめる。
 * 合わなければ、その説明を返す。placedAt には、patches の字 → 書き戻した後の字の番号 を入れる。
 */
export function verifyWritten(before: PageText, after: PageText, patches: ReadonlyMap<TextRun, readonly PlacedGlyph[]>, placedAt: Map<PlacedGlyph, number>): string | null {
  if (!after.complete) return "the page is not read to the end";
  let at = 0;
  for (let r = 0; r < before.runs.length; r++) {
    const run = before.runs[r]!;
    const glyphs = patches.get(run) ?? originalGlyphs(run, before.chars);
    const hidden = run.count > 0 ? before.chars[run.first]!.hidden : null;
    const scale = Math.max(Math.abs(run.matrix[0]) + Math.abs(run.matrix[2]), Math.abs(run.matrix[1]) + Math.abs(run.matrix[3]));
    for (let k = 0; k < glyphs.length; k++, at++) {
      const want = glyphs[k]!;
      const c = after.chars[at];
      const where = `operation ${r}, glyph ${k}`;
      if (!c) return `${where}: missing (${after.chars.length} glyphs on the page)`;
      placedAt.set(want, at);
      const style = want.style ?? run;
      const got = c.run;
      if (c.glyph.code !== want.glyph.code || c.glyph.length !== want.glyph.length) return `${where}: another character code`;
      // 状態：書体・大きさ・横の倍率・立ち上がり・描画モード・色は style のもの。字間・語間と、戻せない状態は置いた実行のもの
      const sameFont = got.font === style.font || (isFallbackFont(got.font) && isFallbackFont(style.font));
      if (
        !sameFont || got.fontSize !== style.fontSize || got.scaling !== style.scaling || got.rise !== style.rise || got.renderMode !== style.renderMode ||
        !sameColor(got.fill, style.fill) || !sameColor(got.stroke, style.stroke) || got.fillAlpha !== style.fillAlpha || got.strokeAlpha !== style.strokeAlpha ||
        got.charSpacing !== run.charSpacing || got.wordSpacing !== run.wordSpacing || got.context !== run.context || got.execution !== run.execution ||
        (hidden !== null && c.hidden !== hidden)
      )
        return `${where}: the text state changed`;
      const unit = Math.abs(style.font.vertical ? style.fontSize : style.fontSize * style.hScale);
      if (style === run && got.matrix.every((v, i) => v === run.matrix[i])) {
        // 置いた実行の行の上：ペンの位置で比べる
        for (const axis of [0, 1] as const) {
          const tolerance = want.edited ? 1e-7 * unit + 1e-9 : 1e-9 * Math.max(1, Math.abs(want.pen[axis]));
          if (!(Math.abs(c.pen[axis] - want.pen[axis]) <= tolerance)) return `${where}: at ${c.pen[axis]}, expected ${want.pen[axis]}`;
        }
        continue;
      }
      // 別の行・別の状態で描いた字：ユーザー空間の字の行列で比べる。行の行列 × CTM の向きと拡大は style のもの、
      // 原点は want.pen を置いた実行の空間から移した点（立ち上がりの分だけ、字の縦の向きにずれる）
      if (!want.edited) return `${where}: a glyph that was not edited is drawn elsewhere`;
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
        if (!(Math.abs(c.matrix[i]! - expected[i]!) <= (i < 4 ? linear : position))) return `${where}: matrix ${c.matrix.join(" ")}, expected ${expected.join(" ")}`;
      }
    }
  }
  if (at !== after.chars.length) return `${after.chars.length} glyphs on the page, expected ${at}`;
  // 図形：数・色・不透明度・範囲・切り抜きが元のまま
  if (after.shapes.length !== before.shapes.length) return `${after.shapes.length} shapes, expected ${before.shapes.length}`;
  for (let i = 0; i < before.shapes.length; i++) {
    const a = before.shapes[i]!;
    const b = after.shapes[i]!;
    const paint = (x: { color: Color; alpha: number } | null, y: { color: Color; alpha: number } | null) => (x === null || y === null ? x === y : sameColor(x.color, y.color) && x.alpha === y.alpha);
    const box = (x: readonly number[] | null, y: readonly number[] | null) => (x === null || y === null ? x === y : x.every((v, k) => v === y[k]));
    // （命令の番号は、状態を設定する命令を足すとずれるので比べない）
    if (a.execution !== b.execution || !paint(a.fill, b.fill) || !paint(a.stroke, b.stroke) || !box(a.box, b.box) || !box(a.clip, b.clip) || a.lines.length !== b.lines.length || a.throughText !== b.throughText || a.hidden !== b.hidden)
      return `shape ${i} changed`;
  }
  return null;
}
