// 編集の状態：どの行のどこにキャレット（選択）があるか、取り消しの履歴、利用者への知らせ。
// 文字の書き換えそのもの（どの命令をどう書き直すか）は core の DocumentEditor が行う。ここは操作を編集に結ぶだけ。
import { DocumentEditor, EditError, PageEditor, PdfError, elementText, type EditableLine, type LineLock, type PdfDocument, type Vector } from "@pdf-editor/core";
import similarFonts from "./similar-fonts.json";

/** 行の中の選択。anchor・focus は要素の境目の番号（同じならキャレット） */
export interface Selection {
  readonly page: number;
  readonly line: number;
  readonly anchor: number;
  readonly focus: number;
}

/** 字をすべて消した行のキャレット（行はもう文書にないので、消す前の位置に描く） */
export interface Ghost {
  readonly page: number;
  /** キャレットの上端と下端（ユーザー空間） */
  readonly top: Vector;
  readonly bottom: Vector;
}

export interface Notice {
  readonly text: string;
  /** 同じ文面でも、出すたびに変わる番号 */
  readonly id: number;
  /** 小さく知らせるもの（できたことの説明。できなかったことの知らせは undefined） */
  readonly tone?: "info";
}

export interface Snapshot {
  /** 文書の版（変わるたびに増える） */
  readonly revision: number;
  readonly selection: Selection | null;
  readonly ghost: Ghost | null;
  readonly notice: Notice | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** 保存していない変更があるか */
  readonly dirty: boolean;
}

interface Step {
  readonly before: Selection | null;
  readonly after: Selection | null;
  readonly ghost: Ghost | null;
}

const LOCKED: Record<LineLock, string> = {
  annotation: "注釈やフォームの欄の文字は、まだ編集できません。",
  invisible: "見えない文字（スキャンした画像に重ねた文字認識の層など）は編集できません。",
  direction: "1字ずつ置いて並べた文字（縦に積んだ横書きの字など）は、まだ編集できません。",
  bidi: "右から左に書く文字（アラビア文字・ヘブライ文字など）は、まだ編集できません。",
  metrics: "この文字は、書体の字幅が文書から分からない（書かれていないか、字の並べ方と合っていない）ため、編集できません。",
  container: "この行は文書の中の複数の部品にまたがっているため、まだ編集できません。",
  damaged: "この部分はデータが壊れていて読み方が確かでないため、編集できません（書き換えると、ほかの閲覧ソフトでの見え方が変わるおそれがあります）。",
  incomplete: "このページは文字が多く、最後まで読めなかったため、編集できません。",
  restricted: "この文書は、作成者が変更を禁止しているため編集できません。",
  license: "この文書には、ライセンスで文書の編集を禁じたフォントが含まれているため、編集できません。",
};

const isSpace = (line: EditableLine, i: number) => {
  const e = line.elements[i];
  return !e || e.kind === "gap" || /^\s+$/u.test(e.text);
};

export class EditSession {
  readonly editor: DocumentEditor;
  private snapshot: Snapshot;
  private readonly listeners = new Set<() => void>();
  private readonly done: Step[] = [];
  private readonly undone: Step[] = [];
  private notices = 0;
  /** パソコンのフォントを探した書体の名前（同じ名前で何度も探さない） */
  private readonly asked = new Set<string>();
  /**
   * 書体にない字を、同梱の似た書体から形を合わせて補うか（ユーザーが切れる。既定は補う）。補ったら小さく知らせる。
   * 同じ書体（文書の中・パソコン）があれば、そちらが先
   */
  similar = true;
  /** 読み込んだ同梱の書体の id */
  private readonly loaded = new Set<string>();
  /**
   * 続けて打っている・消している途中：次の同じ操作が、この選択（前の操作の結果そのもの）から始まるなら、
   * 取り消しの同じ単位にまとめる。語の区切り（空白のあとの字）で改める。
   */
  private run: { kind: "type" | "erase"; at: Selection; space: boolean } | null = null;

  constructor(readonly doc: PdfDocument) {
    this.editor = new DocumentEditor(doc);
    this.editor.setSimilarIndex(similarFonts.fonts);
    // 変更を禁じた文書は、開いたときに知らせる（字を押してから知るのでなく）
    const font = this.editor.license;
    const notice = !doc.mayModify
      ? this.say(LOCKED.restricted)
      : font
        ? this.say(`この文書には、ライセンスで文書の編集を禁じたフォント（${font.name || "名前のないフォント"}）が含まれているため、編集できません。`)
        : null;
    this.snapshot = { revision: 0, selection: null, ghost: null, notice, canUndo: false, canRedo: false, dirty: false };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): Snapshot => this.snapshot;

  private set(change: Partial<Snapshot>): void {
    this.snapshot = { ...this.snapshot, ...change, revision: this.editor.revision, canUndo: this.editor.canUndo, canRedo: this.editor.canRedo };
    for (const l of this.listeners) l();
  }

  private say(text: string, tone?: "info"): Notice {
    return { text, id: ++this.notices, ...(tone ? { tone } : {}) };
  }

  /** ページの字と行。読めないページは null */
  page(index: number): PageEditor | null {
    try {
      return this.editor.page(index);
    } catch (e) {
      if (e instanceof PdfError) return null;
      throw e;
    }
  }

  private line(sel: Selection): EditableLine | null {
    return this.page(sel.page)?.lines[sel.line] ?? null;
  }

  /** 点（ユーザー空間）にある行。reach は行の枠からの許す距離 */
  hit(page: number, point: Vector, reach: number): { line: number; index: number; locked: LineLock | null } | null {
    const p = this.page(page);
    const at = p?.locate(point, reach);
    if (!p || !at) return null;
    return { ...at, locked: p.lines[at.line]!.locked };
  }

  /** 押した：キャレットを置く（extend は選択を伸ばす、word は語、line は行を選ぶ） */
  press(page: number, point: Vector, reach: number, mode: "caret" | "extend" | "word" | "line"): void {
    const at = this.hit(page, point, reach);
    if (!at) return this.set({ selection: null, ghost: null, notice: null });
    if (at.locked) return this.set({ selection: null, ghost: null, notice: this.say(LOCKED[at.locked]) });
    const line = this.page(page)!.lines[at.line]!;
    const current = this.snapshot.selection;
    let selection: Selection = { page, line: at.line, anchor: at.index, focus: at.index };
    if (mode === "extend" && current && current.page === page && current.line === at.line) selection = { ...current, focus: at.index };
    else if (mode === "line") selection = { page, line: at.line, anchor: 0, focus: line.elements.length };
    else if (mode === "word") {
      // 押した位置の語（空白でない字の続き）。空白の上なら、その空白の続き
      const n = line.elements.length;
      const i = Math.min(n - 1, Math.max(0, at.index - (at.index === n || (at.index > 0 && isSpace(line, at.index) && !isSpace(line, at.index - 1)) ? 1 : 0)));
      const space = isSpace(line, i);
      let from = i;
      let to = i + 1;
      while (from > 0 && isSpace(line, from - 1) === space) from--;
      while (to < n && isSpace(line, to) === space) to++;
      selection = { page, line: at.line, anchor: from, focus: to };
    }
    this.set({ selection, ghost: null, notice: null });
  }

  /** 押したまま動かした：選択を伸ばす */
  drag(page: number, point: Vector): void {
    const current = this.snapshot.selection;
    const p = current && current.page === page ? this.page(page) : null;
    if (!current || !p || !p.lines[current.line]) return;
    const focus = p.nearestStop(current.line, point);
    if (focus !== current.focus) this.set({ selection: { ...current, focus } });
  }

  clear(): void {
    if (this.snapshot.selection || this.snapshot.ghost || this.snapshot.notice) this.set({ selection: null, ghost: null, notice: null });
  }

  notify(text: string): void {
    this.set({ notice: this.say(text) });
  }

  /** キャレットを、行の中で1つ（unit が word なら語の境目まで）動かす */
  move(step: 1 | -1, extend: boolean, unit: "element" | "word" = "element"): void {
    const sel = this.snapshot.selection;
    const line = sel && this.line(sel);
    if (!sel || !line) return;
    const n = line.elements.length;
    let focus = sel.focus;
    if (!extend && sel.anchor !== sel.focus) focus = step < 0 ? Math.min(sel.anchor, sel.focus) : Math.max(sel.anchor, sel.focus);
    else if (unit === "word") focus = this.wordEdge(line, sel.focus, step);
    else focus = Math.min(n, Math.max(0, sel.focus + step));
    this.set({ selection: { ...sel, focus, anchor: extend ? sel.anchor : focus }, notice: null });
  }

  private wordEdge(line: EditableLine, from: number, step: 1 | -1): number {
    const n = line.elements.length;
    let i = from;
    if (step > 0) {
      while (i < n && isSpace(line, i)) i++;
      while (i < n && !isSpace(line, i)) i++;
    } else {
      while (i > 0 && isSpace(line, i - 1)) i--;
      while (i > 0 && !isSpace(line, i - 1)) i--;
    }
    return i;
  }

  /** キャレットを、行の始まり・終わりへ */
  moveToEdge(edge: "start" | "end", extend: boolean): void {
    const sel = this.snapshot.selection;
    const line = sel && this.line(sel);
    if (!sel || !line) return;
    const focus = edge === "start" ? 0 : line.elements.length;
    this.set({ selection: { ...sel, focus, anchor: extend ? sel.anchor : focus }, notice: null });
  }

  /** キャレットを、隣の行（step が 1 なら次、-1 なら前）へ */
  moveLine(step: 1 | -1): void {
    const sel = this.snapshot.selection;
    const page = sel && this.page(sel.page);
    const line = page?.lines[sel!.line];
    if (!sel || !page || !line) return;
    const to = page.neighbour(sel.line, step, line.stops[sel.focus]!);
    if (!to || page.lines[to.line]!.locked) return;
    this.set({ selection: { page: sel.page, line: to.line, anchor: to.index, focus: to.index }, notice: null });
  }

  selectLine(): void {
    const sel = this.snapshot.selection;
    const line = sel && this.line(sel);
    if (sel && line) this.set({ selection: { ...sel, anchor: 0, focus: line.elements.length }, notice: null });
  }

  /** 選んでいる文字列 */
  selectedText(): string {
    const sel = this.snapshot.selection;
    const line = sel && this.line(sel);
    if (!sel || !line) return "";
    return line.elements.slice(Math.min(sel.anchor, sel.focus), Math.max(sel.anchor, sel.focus)).map(elementText).join("");
  }

  /** 文字列を入れる（選択があれば置き換える）。改行は入れられないので、空白にする */
  insert(text: string): void {
    const clean = text.replace(/\r\n?|[\n\t\v\f]/g, " ");
    if (clean === "") return;
    if (this.snapshot.ghost) return this.refill(clean);
    const sel = this.snapshot.selection;
    if (sel) this.replace(sel, Math.min(sel.anchor, sel.focus), Math.max(sel.anchor, sel.focus), clean, sel.anchor === sel.focus && [...clean].length === 1 ? "type" : null);
  }

  /** 選択を消す。選択がなければ、キャレットの前（step が -1）・後ろ（1）の字（unit が word なら語）を消す */
  remove(step: 1 | -1, unit: "element" | "word" = "element"): void {
    const sel = this.snapshot.selection;
    const line = sel && this.line(sel);
    if (!sel || !line) return;
    let from = Math.min(sel.anchor, sel.focus);
    let to = Math.max(sel.anchor, sel.focus);
    const caret = from === to;
    if (caret) {
      const edge = unit === "word" ? this.wordEdge(line, from, step) : Math.min(line.elements.length, Math.max(0, from + step));
      [from, to] = [Math.min(from, edge), Math.max(to, edge)];
    }
    if (from !== to) this.replace(sel, from, to, "", caret && unit === "element" ? "erase" : null);
  }

  /**
   * kind：1字ずつ打った（type）・1字ずつ消した（erase）なら、続きを取り消しの1つの単位にまとめる。
   * similar：書体にない字を、似た書体から補ってよいか（同じ書体を探したあとに、もう一度呼ぶ）
   */
  private replace(sel: Selection, from: number, to: number, text: string, kind: "type" | "erase" | null, similar = false): void {
    const page = this.page(sel.page);
    const line = page?.lines[sel.line];
    if (!page || !line) return;
    let result;
    try {
      result = page.replace(sel.line, { from, to, text }, similar ? { similar: true } : {});
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
      return this.set({ notice: this.say(line.locked ? LOCKED[line.locked] : "この箇所は、ほかを変えずに書き換えることができないため、編集しませんでした。") });
    }
    if (result.rejected.length > 0) {
      const revision = this.editor.revision;
      const again = (allowSimilar: boolean) => {
        if (this.editor.revision === revision && this.snapshot.selection === sel) this.replace(sel, from, to, text, kind, allowSimilar);
      };
      const give = () => {
        if (this.snapshot.selection === sel) this.set({ notice: this.say(missing(result.rejected, this.similar)) });
      };
      if (!similar) {
        // 書体に字形を足せる書体なら、まずパソコンに入っている同じ書体を探し、見つかればもう一度
        const names = (result.wantedFonts ?? []).filter((n) => !this.asked.has(n));
        if (names.length > 0 && hasLocalFonts()) {
          for (const n of names) this.asked.add(n);
          void this.addLocalFonts(names).then(
            (added) => (added > 0 ? again(false) : this.similar ? again(true) : give()),
            () => (this.similar ? again(true) : give()),
          );
          return;
        }
        // なければ、似た書体から
        if (this.similar && result.wantedFonts) return this.replace(sel, from, to, text, kind, true);
        return give();
      }
      // 似た書体：候補の書体をまだ読んでいなければ、読んでからもう一度
      const ids = (result.wantedSimilar ?? []).filter((id) => !this.loaded.has(id));
      if (ids.length > 0) {
        void this.loadSimilar(ids).then(
          (ok) => (ok ? again(true) : give()),
          () => give(),
        );
        return;
      }
      return give();
    }
    if (!result.changed) {
      // 文書は変わらない：同じ字への置き換えか、行の終わりの（あとに字がなく、文書に書けない）空白。
      // キャレットは、編集器の決めた境目へ（行の終わりの空白は、編集器が行の要素として覚えている）
      const n = this.page(sel.page)?.lines[sel.line]?.elements.length ?? 0;
      const index = Math.min(result.index, n);
      return this.set({ selection: { ...sel, anchor: index, focus: index }, notice: null });
    }
    const after = this.page(sel.page);
    const at = after?.locate(result.caret, 0.05) ?? after?.locate(result.caret, 0.5 * line.line.size) ?? null;
    const selection = at && !after!.lines[at.line]!.locked ? { page: sel.page, line: at.line, anchor: at.index, focus: at.index } : null;
    let ghost: Ghost | null = null;
    if (!selection && text === "" && to - from === line.elements.length) {
      // 行の字をすべて消した：行の始まりにキャレットを残し、続けて打てるようにする
      const s = result.caret[0] * line.direction[0] + result.caret[1] * line.direction[1];
      ghost = { page: sel.page, top: PageEditor.point(line, s, line.baseline - line.ascent), bottom: PageEditor.point(line, s, line.baseline + line.descent) };
    }
    const space = /^\s+$/u.test(text);
    const run = this.run;
    const joins = kind !== null && run !== null && run.kind === kind && run.at === sel && !(kind === "type" && run.space && !space) && this.editor.joinLast();
    const previous = joins ? this.done.pop() : undefined;
    this.done.push({ before: previous ? previous.before : sel, after: selection, ghost });
    this.undone.length = 0;
    this.run = kind !== null && selection ? { kind, at: selection, space } : null;
    // 似た書体で補った字は、小さく知らせる
    const used = result.similar ?? [];
    const notice = used.length > 0 ? this.say(similarNotice(used), "info") : null;
    this.set({ selection, ghost, notice, dirty: true });
  }

  /** 字をすべて消した行に、打ち直す：消したことを取り消して、行の全体を置き換える */
  private refill(text: string): void {
    this.run = null;
    const step = this.done[this.done.length - 1];
    if (!step?.before || !this.editor.undo()) return this.set({ ghost: null });
    const sel = step.before;
    const page = this.page(sel.page);
    const line = page?.lines[sel.line];
    let result = null;
    try {
      result = page && line ? page.replace(sel.line, { from: 0, to: line.elements.length, text }) : null;
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
    }
    if (!result || result.rejected.length > 0) {
      // 入れられなかった：消したままに戻す
      this.editor.redo();
      return this.set({ notice: this.say(result ? missing(result.rejected, this.similar) : "この箇所は、ほかを変えずに書き換えることができないため、編集しませんでした。") });
    }
    this.done.pop();
    const end = line!.elements.length;
    if (!result.changed) {
      // 消す前と同じ文字列：消したことを取り消しただけ
      this.undone.push(step);
      return this.set({ selection: { ...sel, anchor: end, focus: end }, ghost: null, notice: null });
    }
    const after = this.page(sel.page);
    const at = after?.locate(result.caret, 0.05) ?? after?.locate(result.caret, 0.5 * line!.line.size) ?? null;
    const selection = at ? { page: sel.page, line: at.line, anchor: at.index, focus: at.index } : null;
    this.done.push({ before: sel, after: selection, ghost: null });
    this.undone.length = 0;
    this.set({ selection, ghost: null, notice: null, dirty: true });
  }

  undo(): void {
    this.run = null;
    if (!this.editor.undo()) return;
    const step = this.done.pop();
    if (step) this.undone.push(step);
    this.set({ selection: this.valid(step?.before ?? null), ghost: null, notice: null, dirty: true });
  }

  redo(): void {
    this.run = null;
    if (!this.editor.redo()) return;
    const step = this.undone.pop();
    if (step) this.done.push(step);
    this.set({ selection: this.valid(step?.after ?? null), ghost: step?.ghost ?? null, notice: null, dirty: true });
  }

  /** 版 revision を保存した（そのあとに編集していれば、まだ保存していない変更がある） */
  saved(revision: number): void {
    if (this.editor.revision === revision) this.set({ dirty: false });
  }

  /**
   * パソコンに入っているフォント（Local Font Access。最初の1回はブラウザが許可を求める）のうち、名前が書体の名前と
   * 合うものを読み、字形の取り寄せ元に加える。使えるフォントの数を返す。同じ書体かどうか（版）は、core が確かめる。
   */
  private async addLocalFonts(names: readonly string[]): Promise<number> {
    const query = (globalThis as { queryLocalFonts?: (options?: { postscriptNames?: string[] }) => Promise<LocalFont[]> }).queryLocalFonts;
    if (!query) return 0;
    let fonts = await query.call(globalThis, { postscriptNames: [...names] });
    if (fonts.length === 0) {
      // PostScript の名前が書体の名前と違う（空白・記号を落としたなど）：すべてのフォントの名前で比べる
      const wanted = new Set(names.map(normalize));
      fonts = (await query.call(globalThis)).filter((f) => [f.postscriptName, f.fullName, f.family].some((n) => wanted.has(normalize(n))));
    }
    let added = 0;
    for (const f of fonts.slice(0, 16)) added += this.editor.addFontSource(new Uint8Array(await (await f.blob()).arrayBuffer()));
    return added;
  }

  /** 同梱の似た書体を読み、編集器に渡す（src/edit/similar-fonts.json の id。配信先の fonts/ 以下）。どれか読めれば true */
  private async loadSimilar(ids: readonly string[]): Promise<boolean> {
    let ok = false;
    await Promise.all(
      ids.map(async (id) => {
        const entry = similarFonts.fonts.find((f) => f.id === id);
        if (!entry) return;
        // 名前の "," は書いたまま（"%2C" にすると、配信元によってはファイルに着かず、ページが返る）
        const url = `${import.meta.env.BASE_URL}fonts/${encodeURI(id)}`;
        const res = await fetch(url);
        if (!res.ok) return;
        if (this.editor.addSimilarFont(id, entry.name, new Uint8Array(await res.arrayBuffer()))) {
          this.loaded.add(id);
          ok = true;
        }
      }),
    );
    return ok;
  }

  private valid(sel: Selection | null): Selection | null {
    const line = sel && this.line(sel);
    if (!sel || !line || line.locked) return null;
    const n = line.elements.length;
    return sel.anchor <= n && sel.focus <= n ? sel : null;
  }
}

/** Local Font Access のフォント（使う分だけ） */
interface LocalFont {
  readonly postscriptName: string;
  readonly fullName: string;
  readonly family: string;
  blob(): Promise<Blob>;
}

const hasLocalFonts = () => typeof (globalThis as { queryLocalFonts?: unknown }).queryLocalFonts === "function";
/** 名前の比べ方：英数字だけ、小文字で */
const normalize = (name: string) => name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/**
 * 似た書体で補った知らせ。手本の字との形の違いが大きいとき（16/1000 em 以上：コーパスで本物との違いが平均 25/1000 em）は、
 * 形が違って見えうることも書く
 */
function similarNotice(used: readonly { readonly char: string; readonly typeface: string; readonly difference: number }[]): string {
  const chars = used.map((u) => `「${u.char}」`).join("");
  const typefaces = [...new Set(used.map((u) => u.typeface))].join("・");
  const rough = used.some((u) => u.difference >= 0.016);
  return `${chars}は、この書体に字形がないため、似た書体（${typefaces}）の形を合わせて補いました。${rough ? "形が少し違って見えることがあります。" : ""}`;
}

function missing(chars: readonly string[], similar: boolean): string {
  const shown = chars.slice(0, 8).map((c) => `「${c}」`).join("");
  const why = similar ? "同じ書体のフォントが文書の中にもこのパソコンにも見つからず、似た書体にもその字がありませんでした" : "同じ書体のフォントが、文書の中にもこのパソコンにも見つかりませんでした";
  return `この行の書体には${shown}${chars.length > 8 ? "など" : ""}の字形がないため、入力できません（${why}）。`;
}
