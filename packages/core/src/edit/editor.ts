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
import { layoutText, type TextLayout, type Vector } from "../text/layout";
import { FontEncoders } from "./encode";
import { GlyphSources, familyOf } from "./sources";
import { extendFont, type FontAddition } from "./supplement";
import type { PdfFont } from "../font/font";
import { editableLine, inferAnchor, planLineEdit, withTrailing, type Anchor, type EditableLine, type LineChange } from "./line";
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
  private readonly done: Change[][] = [];
  private readonly undone: Change[][] = [];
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
    const changes = this.done.pop();
    if (!changes) return false;
    for (let i = changes.length - 1; i >= 0; i--) this.doc.setObject(changes[i]!.ref, changes[i]!.before);
    this.undone.push(changes);
    this.refresh(changes);
    return true;
  }

  /** 取り消した編集をやり直す */
  redo(): boolean {
    const changes = this.undone.pop();
    if (!changes) return false;
    for (const c of changes) this.doc.setObject(c.ref, c.after);
    this.done.push(changes);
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
    const changes = this.done.pop();
    if (changes) this.revert(changes);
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

  /** apply した置き換えを、取り消せる編集として履歴に入れる */
  commit(changes: Change[]): void {
    this.done.push(changes);
    this.undone.length = 0;
  }

  /**
   * 直前の2つの編集を、取り消しの1つの単位にまとめる（続けて打った字を、まとめて取り消せるように）。
   * 編集が2つなければ false。
   */
  joinLast(): boolean {
    if (this.done.length < 2) return false;
    const last = this.done.pop()!;
    this.done[this.done.length - 1] = [...this.done[this.done.length - 1]!, ...last];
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
  readonly layout: TextLayout;
  readonly lines: readonly EditableLine[];
  /** ページの範囲（CropBox、なければ MediaBox。ユーザー空間の [x0, y0, x1, y1]） */
  readonly bounds: readonly [number, number, number, number];

  constructor(
    private readonly editor: DocumentEditor,
    readonly index: number,
    private readonly entry: PageEntry,
  ) {
    const doc = editor.doc;
    this.text = editor.extractor.page(entry.dict);
    for (const c of this.text.chars) editor.encoders.of(c.font).observe(c.glyph);
    this.bounds = pageBounds(doc, entry.dict);
    this.layout = layoutText(this.text.chars, { bounds: this.bounds, shapes: this.text.shapes });
    const held = editor.held(index);
    this.lines = this.layout.lines.map((l) => {
      const found = editableLine(this.text, this.layout, l);
      const locked = !doc.mayModify ? "restricted" : editor.license ? "license" : null;
      const line: EditableLine = locked ? { ...found, locked } : found;
      const last = line.elements[line.elements.length - 1];
      return held && !line.locked && last?.kind === "cell" && last.chars.includes(held.char) ? withTrailing(line, held.widths) : line;
    });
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

    // 書き換える命令のあるコンテンツ：ページの内容（最初の実行）か、フォームの1回の描画
    const first = plan.patches.keys().next().value as TextRun | undefined;
    if (!first) return { changed: false, rejected: plan.rejected, caret, index };
    const pageRef = this.entry.ref;
    if (!pageRef) throw new EditError("the page is not an indirect object");
    const execution = first.execution;
    const runs = text.runs.filter((r) => r.execution === execution);
    const page = new PdfDict(new Map(this.entry.dict.map));
    if (execution === 0) {
      const content = this.content();
      const patched = patchContent(content, parseContent(content), runs, text.chars, plan.patches);
      if (patched === content) return unwritten();
      page.map.set("Contents", doc.createObject(contentStream(new PdfDict(), patched)));
    } else {
      // 字のあるフォームの複製
      let at = text.executions[execution];
      if (!at?.stream || !at.caller || at.fromAnnotation) throw new EditError("the text is not in a form XObject drawn by the page");
      const data = this.decode(at.stream);
      const patched = patchContent(data, parseContent(data), runs, text.chars, plan.patches);
      if (patched === data) return unwritten();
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
      const problem = verifyWritten(text, editor.page(this.index).text, plan.patches, placedAt);
      if (problem) throw new EditError(`the edit was not written back as planned: ${problem}`);
    } catch (e) {
      editor.revert(changes);
      if (e instanceof PdfError) throw e instanceof EditError ? e : new EditError(e.message);
      throw e;
    }
    editor.commit(changes);
    // 行の終わりに残った隙間は、書き戻した行の最後の字につけて覚える
    const last = plan.last && placedAt.get(plan.patches.get(plan.last.run)![plan.last.index]!);
    if (last !== null && last !== undefined) editor.hold(this.index, last, plan.trailing);
    return { changed: true, rejected: plan.rejected, caret, index };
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
