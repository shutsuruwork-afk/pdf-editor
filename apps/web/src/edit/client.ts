// 画面の流れの、文書と編集の窓口。文書は worker（worker.ts）が持ち、ここは操作を送り、編集の状態（Snapshot）と
// ページの写し（PageView）を受け取って、画面に渡す。点から行を探す・選んだ文字列を写すなど、すぐ答えの要るものは、
// 写しで答える（core の同じ関数。答えは worker と変わらない）。
import { linePoint, locateLine, nearestStop, neighbourLine, paragraphIndex, textBetween, unpackOutline, type EditableLine, type LineLock, type PageViewData, type PathSegment, type Position, type Vector, type ViewChar, type ViewSheets } from "@pdf-editor/core";
import { ordered, plainText } from "./lines";
import { navDrag, navLine, navMove, navParagraph, navPress, navToEdge, type Nav } from "./navigate";
import { predictErase, predictTyping, standIn, type Prediction } from "./predict";
import { canChangePaper, type AiEdit, type AiEdited, type DocInfo, type FromWorker, type LocalFontInfo, type RecoveryState, type Rendered, type SentView, type SessionCall, type ViewData, type ToWorker } from "./protocol";
import type { CutSource, ProposalState, Snapshot } from "./session";

/**
 * ページの写し：行・段落と、映しで描く行の字（描くのに要るものだけ）。行は、ページの字の番号を持たない
 * （PageViewData.lines）：字は cells で、行と要素の番号で引く
 */
/** 予測して映す、1回に入れる字の数の上限（IME で確定した語。長い貼り付けは映さない） */
const MAX_PREDICTED = 32;

export const COPY_RESTRICTED = "この文書では、作成者により内容のコピーが制限されています。";

export class PageView {
  /** 映しの字を確かめて描けるか（protocol.ts の ViewData.surface。row-ink.ts が使う） */
  readonly surface: ViewData["surface"];
  readonly index: number;
  readonly bounds: readonly [number, number, number, number];
  readonly lines: readonly EditableLine[];
  readonly paragraphs: readonly (readonly number[])[];
  /**
   * ページを分けてあるページ（続きのページがある）の、行の載るページ。分けていなければ null。行の位置は、縦に続く
   * 1枚の上の位置：ページ k の枠には、sheetVector(k) を引いた位置で描く
   */
  readonly sheets: ViewSheets | null;
  private readonly cells: ReadonlyMap<number, readonly (readonly ViewChar[])[]>;

  constructor(
    data: ViewData,
    /** 同じページの、worker が送った写しの版（次の写しは、この版との違いで届く） */
    readonly version: number,
    private readonly outlines: OutlineStore,
  ) {
    this.surface = data.surface;
    this.index = data.index;
    this.bounds = data.bounds;
    this.lines = data.lines;
    this.paragraphs = data.paragraphs;
    this.sheets = data.sheets ?? null;
    this.cells = new Map(data.cells);
    outlines.add(data.outlines);
  }

  /** 行 line の要素 element の字（映しで描く行だけ。字の入っていない行は null） */
  cellChars(line: number, element: number): readonly ViewChar[] | null {
    return this.cells.get(line)?.[element] ?? null;
  }

  /** 字の字形の輪郭（文字空間）。分からなければ null */
  outline(char: ViewChar): PathSegment[] | null {
    return this.outlines.get(char.outline);
  }

  /** 行 line を、字 chars（要素ごと）の行 replaced に置き換えた写し（打った字の予測：predict.ts） */
  withLine(line: number, replaced: EditableLine, chars: readonly (readonly ViewChar[])[]): PageView {
    const lines = this.lines.map((l, i) => (i === line ? replaced : l));
    const cells = new Map(this.cells).set(line, chars);
    return new PageView({ surface: this.surface, index: this.index, bounds: this.bounds, lines, paragraphs: this.paragraphs, cells: [...cells], outlines: [], ...(this.sheets ? { sheets: this.sheets } : {}) }, this.version, this.outlines);
  }

  /** 行 line の載るページ（0 は元のページ） */
  sheetOf(line: number): number {
    return this.sheets?.lines[line] ?? 0;
  }

  /** ページ sheet のずれ（ユーザー空間）：続きのページの行は、そのページでの位置から、この分だけ先にある */
  sheetVector(sheet: number): Vector {
    return this.sheets?.vectors[sheet] ?? [0, 0];
  }

  paragraphOf(line: number): number {
    return paragraphIndex(this.paragraphs, line);
  }

  /** 点にある行。sheet があれば、そのページに載る行だけから（PageEditor.locate と同じ） */
  locate(point: Vector, reach = 0, sheet?: number): { line: number; index: number } | null {
    const { sheets } = this;
    return locateLine(this.lines, point, reach, sheet === undefined || !sheets ? undefined : (i) => sheets.lines[i] === sheet);
  }

  nearestStop(line: number, point: Vector): number {
    return nearestStop(this.lines[line]!, point);
  }

  neighbour(line: number, step: 1 | -1, s: number): { line: number; index: number } | null {
    return neighbourLine(this.lines, line, step, s, this.sheets);
  }

  textBetween(from: Position, to: Position): string {
    return textBetween(this, from, to);
  }

  static point(line: EditableLine, s: number, t: number): Vector {
    return linePoint(line, s, t);
  }
}

/** 届いた字形の輪郭（worker の OutlineTable の番号で。どの写しでも同じ番号は同じ輪郭） */
export class OutlineStore {
  private readonly packed = new Map<number, Float64Array>();
  private readonly unpacked = new Map<number, PathSegment[]>();

  add(outlines: PageViewData["outlines"]): void {
    for (const [id, data] of outlines) this.packed.set(id, data);
  }

  get(id: number): PathSegment[] | null {
    if (id < 0) return null;
    let path = this.unpacked.get(id);
    if (!path) {
      const data = this.packed.get(id);
      if (!data) return null;
      this.unpacked.set(id, (path = unpackOutline(data)));
    }
    return path;
  }
}

/** 先に起こしておいた、まだ文書を持たない worker（DocWorker.warm） */
let spare: DocWorker | null = null;

/** 文書を持つ worker との行き来：問いに答えを結ぶ・計測の印を写す・パソコンのフォントの問い合わせに答える */
export class DocWorker {
  /**
   * 次に開く文書のための worker を、先に起こしておく（worker の起動と core の読み込みを、ファイルを選んでいるあいだに
   * 済ませる）。文書は持たないので、どの文書に渡してもよい。1つだけ
   */
  static warm(): void {
    spare ??= new DocWorker();
  }

  /** 文書を開くための worker：先に起こしたものがあればそれを、なければ新しく起こす（使い回しはしない） */
  static take(): DocWorker {
    const w = spare ?? new DocWorker();
    spare = null;
    return w;
  }

  private readonly worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  private next = 0;
  private closed = false;
  private changes = 0;
  /** 最後に送った、紙面を変えうる操作の番号。worker が行い終えた（settled）と知らせるまで残す */
  private pendingChange = 0;
  /** worker が最後に知らせた、保存していない変更があるか（Snapshot.dirty） */
  private dirty = false;
  private readonly unsavedListeners = new Set<() => void>();
  private readonly replies = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** 編集の状態・ページの写し・打つ字の見本を受け取る（SessionClient） */
  onSession: ((m: Extract<FromWorker, { type: "snapshot" | "view" | "ack" | "palette" }>) => void) | null = null;
  /** パソコンのフォント（問い合わせで見つかったもの。worker が中身を取り寄せる） */
  private localFonts: { blob(): Promise<Blob> }[] = [];

  constructor() {
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => this.receive(e.data);
    // worker の中の思わぬ誤りは、画面の流れの誤りとして見せる（黙って止まらない）
    this.worker.onerror = (e) => {
      setTimeout(() => {
        throw new Error(`worker: ${e.message}`);
      });
    };
  }

  send(message: ToWorker, transfer: Transferable[] = []): void {
    if (this.closed) return;
    this.worker.postMessage(message, transfer);
    if (message.type === "call" && canChangePaper(message.method)) {
      this.changes++;
      const was = this.unsaved;
      this.pendingChange = message.seq;
      this.unsavedChanged(was);
    }
  }

  /**
   * 保存していない作業があるか：worker が知らせた変更に加えて、送ったがまだ行い終えていない入力（打った直後・字形を
   * 取り寄せている間）も含める。閉じる・離れる・別の PDF を開く前に確かめるのに使う（紙や React の描き直しを待たない）
   */
  get unsaved(): boolean {
    return !this.closed && (this.dirty || this.pendingChange !== 0);
  }

  /** unsaved が変わったら呼ぶ。やめる関数を返す */
  watchUnsaved(listener: () => void): () => void {
    this.unsavedListeners.add(listener);
    return () => this.unsavedListeners.delete(listener);
  }

  private unsavedChanged(was: boolean): void {
    if (was !== this.unsaved) for (const listener of [...this.unsavedListeners]) listener();
  }

  /** まだ画面に反映されていない編集、文書の入れ替わりも保存候補を無効にする。 */
  saveGuard(): () => boolean {
    const at = this.changes;
    return () => !this.closed && this.changes === at;
  }

  /** 答えのある問い */
  ask<T>(make: (id: number) => ToWorker, transfer: Transferable[] = []): Promise<T> {
    if (this.closed) return Promise.reject(new Error("文書が変わりました。"));
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      this.replies.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.send(make(id), transfer);
    });
  }

  terminate(): void {
    const was = this.unsaved;
    this.closed = true;
    this.unsavedChanged(was);
    this.unsavedListeners.clear();
    this.worker.terminate();
    for (const { reject } of this.replies.values()) reject(new Error("文書が変わりました。"));
    this.replies.clear();
    this.onSession = null;
  }

  load(data: Uint8Array): Promise<DocInfo> {
    const localFonts = typeof (globalThis as { queryLocalFonts?: unknown }).queryLocalFonts === "function";
    return this.ask((id) => ({ type: "load", id, data, localFonts }), [data.buffer]);
  }

  unlock(password: string): Promise<{ ok: boolean; info: DocInfo }> {
    return this.ask((id) => ({ type: "unlock", id, password }));
  }

  /** 描くバイト列（前の版を残さない書き直し）と、その版・中身の版（Snapshot.content）・その文書のページ */
  render(): Promise<Rendered> {
    return this.ask((id) => ({ type: "render", id }));
  }

  /** 先に送った入力が済んでいる版だけを書き出す（保存は描画と違って、途中の版を使わない）。 */
  save(): Promise<{ data: Uint8Array; revision: number; content: number } | { pendingInput: true } | { unchanged: true; original: Uint8Array }> {
    return this.ask((id) => ({ type: "save", id }));
  }

  /** 上書きする先が、開いたときの内容かを確かめるための値。 */
  originalHash(): Promise<Uint8Array> {
    return this.ask(id => ({ type: "originalHash", id }));
  }

  /** つないだ AI（by）の直接編集の1回の依頼（EditSession.aiReplace を順に。1回で取り消せる。注意の要る直しから後は提案に回す） */
  aiEdit(edits: readonly AiEdit[], by: string): Promise<AiEdited> {
    return this.ask(id => ({ type: "aiEdit", id, edits, by }));
  }

  /** AI の1回の依頼を提案として帳面に載せる（文書は変えない） */
  aiPropose(by: string, edits: readonly AiEdit[]): Promise<{ request: number; ids: number[] } | { refused: { index: number; code: string; count?: number } }> {
    return this.ask(id => ({ type: "aiPropose", id, by, edits }));
  }

  /** 提案を反映する（並んだ順に、1つの取り消しの単位で） */
  acceptProposals(ids: readonly number[]): Promise<AiEdited> {
    return this.ask(id => ({ type: "proposalAccept", id, ids }));
  }

  /** 提案を捨てる（ids か、依頼 request のまだ残っているもの）。外した数 */
  dropProposals(which: { ids: readonly number[] } | { request: number }): Promise<number> {
    return this.ask(id => ({ type: "proposalDrop", id, ...which }));
  }

  /** 提案の行方（並んだ順） */
  proposalStates(ids: readonly number[]): Promise<ProposalState[]> {
    return this.ask(id => ({ type: "proposalStates", id, ids }));
  }

  /** AI の直しの取り消し（版 revision のあとに何も直していないときだけ） */
  aiUndo(revision: number): Promise<boolean> {
    return this.ask(id => ({ type: "aiUndo", id, revision }));
  }

  /** 記入欄の一覧（EditSession.fields）。先に送った編集を行ってから読む */
  fields(page?: number): Promise<ReturnType<import("./session").EditSession["fields"]>> {
    return this.ask(id => ({ type: "fields", id, ...(page !== undefined && { page }) }));
  }

  /** ページの文（EditSession.pageText）。先に送った編集を行ってから読む */
  pageText(index: number): Promise<string | "copy" | "page"> {
    return this.ask(id => ({ type: "pageText", id, index }));
  }

  /** 編集を始める（toldSimilar：似た書体で補ったことを、前に知らせた） */
  async start(similar: boolean, toldSimilar = false): Promise<SessionClient> {
    const first = await this.ask<Snapshot>((id) => ({ type: "start", id, similar, toldSimilar }));
    return new SessionClient(this, first);
  }

  /** 復旧用コピーを残している（docs/recovery.md）。様子は onRecovery に届く */
  recoveryActive = false;
  onRecovery: ((state: RecoveryState | "off") => void) | null = null;
  async enableRecovery(): Promise<void> {
    await this.ask((id) => ({ type: "recoveryEnable", id }));
    this.recoveryActive = true;
  }
  /** 復旧用コピーをやめて消す（文書を閉じる・別の文書へ移るとき） */
  async disableRecovery(): Promise<void> {
    if (!this.recoveryActive) return;
    await this.ask((id) => ({ type: "recoveryDisable", id }));
    this.recoveryActive = false;
    this.onRecovery?.("off");
  }

  private receive(m: FromWorker): void {
    if (m.type === "snapshot" || m.type === "settled") {
      const was = this.unsaved;
      if (m.type === "snapshot") this.dirty = m.snapshot.dirty;
      else if (m.seq >= this.pendingChange) this.pendingChange = 0;
      this.unsavedChanged(was);
      if (m.type === "settled") return;
    }
    switch (m.type) {
      case "recoveryStatus":
        this.onRecovery?.(m.state);
        return;
      case "reply": {
        const r = this.replies.get(m.id);
        this.replies.delete(m.id);
        if (m.error !== undefined) r?.reject(new Error(m.error));
        else r?.resolve(m.value);
        return;
      }
      case "snapshot":
      case "view":
      case "ack":
      case "palette":
        this.onSession?.(m);
        return;
      case "measure":
        performance.measure(m.name, { start: m.start - performance.timeOrigin, end: m.end - performance.timeOrigin });
        return;
      case "localFonts": {
        const query = (globalThis as { queryLocalFonts?: (o?: { postscriptNames?: string[] }) => Promise<(LocalFontInfo & { blob(): Promise<Blob> })[]> }).queryLocalFonts;
        if (!query) return this.send({ type: "localFonts", id: m.id, fonts: null });
        query.call(globalThis, m.postscriptNames ? { postscriptNames: [...m.postscriptNames] } : undefined).then(
          (fonts) => {
            const base = this.localFonts.length;
            this.localFonts.push(...fonts);
            this.send({ type: "localFonts", id: m.id, fonts: fonts.map((f, i) => ({ postscriptName: f.postscriptName, fullName: f.fullName, family: f.family, index: base + i })) });
          },
          () => this.send({ type: "localFonts", id: m.id, fonts: null }),
        );
        return;
      }
      case "localFontData": {
        const font = this.localFonts[m.index];
        if (!font) return this.send({ type: "localFontData", id: m.id, data: null });
        font
          .blob()
          .then((b) => b.arrayBuffer())
          .then(
            (data) => this.send({ type: "localFontData", id: m.id, data }, [data]),
            () => this.send({ type: "localFontData", id: m.id, data: null }),
          );
        return;
      }
    }
  }
}

/**
 * 編集の窓口（画面の流れ）。EditSession と同じ操作を持ち、worker に送る。編集の状態は、worker から届いたもの。
 * キャレット・選択を動かす操作（押す・なぞる・矢印など）は、worker が先の操作をすべて行い終えていて、ページの写しが
 * 今の版なら、worker と同じ計算（navigate.ts）で、ここで先に動かして見せる（待たせない。worker の答えも同じになる）。
 */
export class SessionClient {
  private snapshot: Snapshot;

  /** 書き出しも一緒に届いた版。表示用だけ。保存は要求のあったところで必ず書き出し直す。 */
  private display?: Rendered;
  displayFor(revision: number) {
    return this.display?.revision === revision ? this.display : undefined;
  }
  /** 送った操作に、まだ worker の答えが届いていないものがある（答えで、版が進むかもしれない） */
  get answering(): boolean {
    return this.done < this.sent;
  }

  private readonly listeners = new Set<() => void>();
  /** ページの写し（いちばん新しく届いたもの）と、それが今のものか（worker が古いと知らせたら取り直す） */
  private readonly views = new Map<number, { view: PageView; current: boolean }>();
  private readonly outlines = new OutlineStore();
  /** 写しを頼んで、まだ届いていないページ */
  private readonly requested = new Set<number>();
  private similarValue = true;
  /** 送った操作の番号・worker が行い終えた番号・ここで先に動かした最後の操作・先に動かせなかった最後の操作 */
  private sent = 0;
  private done = 0;
  private predicted = 0;
  private unpredicted = 0;
  /** worker から届いた、いちばん新しい編集の状態と、キャレットで打つ字の見本（作った状態の操作の番号） */
  private real: Snapshot;
  private palette: Omit<Extract<FromWorker, { type: "palette" }>, "type"> = { seq: -1, palette: null };
  /** 見本を作った後に、答えの届いた打鍵の送り（見本の、折り返さない幅のうち使った分） */
  private used = 0;
  /** 答えの届いていない打鍵（送った番号と字と、見本の送り）と、それを映した予測（predict.ts） */
  private readonly typed: { seq: number; text: string; advance: number }[] = [];
  private prediction: Prediction | null = null;
  /** 予測を描けなかった：worker がこの番号の操作まで答えるまで、予測しない */
  private unpredictable = 0;
  /**
   * 答えを待たずに見せている取り消し・やり直しの戻る先（Snapshot.foreseen）：送った番号・そのときの版・隠した映し。
   * その操作の答えが届けば（違っても、断られても）外す
   */
  private foresight: { seq: number; revision: number; content: number; echo: Snapshot["echo"] } | null = null;
  /** 映している、前の字を消す予測の操作の番号（なければ 0）。答えが届くまで、後の操作で予測を捨てない */
  private erased = 0;

  constructor(
    private readonly link: Pick<DocWorker, "send" | "onSession">,
    first: Snapshot,
  ) {
    this.snapshot = first;
    this.real = first;
    link.onSession = (m) => this.receive(m);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): Snapshot => this.snapshot;

  get similar(): boolean {
    return this.similarValue;
  }

  set similar(value: boolean) {
    this.similarValue = value;
    this.link.send({ type: "similar", value });
  }

  /** IME の変換が始まった：確定する字の書体を、変換の間に先に用意させる（文書は変えない） */
  composing(): void {
    this.link.send({ type: "composing" });
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  private receive(m: Extract<FromWorker, { type: "snapshot" | "view" | "ack" | "palette" }>): void {
    if (m.type === "ack") {
      this.done = m.seq;
      // 消す予測の操作が、文書を変えずに済んだ：届いた状態に戻す
      if (this.erased > 0 && m.seq >= this.erased) this.dropPrediction();
      // 取り消し・やり直しが何も変えなかった（断られた）：先に見せた戻る先を外し、隠した映しを戻す
      const f = this.foresight;
      if (f && m.seq >= f.seq) {
        this.foresight = null;
        if (this.snapshot.foreseen === undefined) return;
        const { foreseen: _, ...rest } = this.snapshot;
        this.snapshot = { ...rest, echo: f.echo };
        this.changed();
      }
      return;
    }
    if (m.type === "palette") {
      // 今の状態の見本だけを使う（後の操作の答えが先に届いていれば、古い）
      if (m.seq !== this.done) return;
      this.palette = { seq: m.seq, palette: m.palette };
      this.used = 0;
      if (m.palette) this.outlines.add(m.palette.outlines);
      for (const l of this.prepared) l();
      if (this.typed.length > 0) {
        if (this.repredict()) this.changed();
        else this.dropPrediction();
      }
      return;
    }
    if (m.type === "snapshot") {
      if (m.display) this.display = { data: m.display, revision: m.snapshot.revision, content: m.snapshot.content, pages: m.pages ?? null };
      else if (this.display?.revision !== m.snapshot.revision) this.display = undefined;
      const answered = m.seq - this.done;
      this.done = m.seq;
      for (const index of m.stale) {
        const known = this.views.get(index);
        if (known) known.current = false;
      }
      for (const v of m.views) this.accept(v);
      this.real = m.snapshot;
      // 消す予測の操作より前の答え：予測を、その答えまで映したままにする
      if (this.erased > m.seq) return this.changed();
      this.erased = 0;
      // ここで先に動かしたキャレット・選択に、worker がまだ追いついていなければ、それを残す
      this.snapshot = m.seq >= this.predicted ? m.snapshot : { ...m.snapshot, selection: this.snapshot.selection, ghost: this.snapshot.ghost, notice: this.snapshot.notice };
      // 答えの届いた打鍵の予測は捨て（その送りは、見本の幅を使った分）、残りを、届いた状態に当て直す（当てられなければ、
      // 届いた状態を見せる）。見本は、新しいものが届くまで、前の状態のものを使う
      let typedAnswered = 0;
      while (this.typed.length > 0 && this.typed[0]!.seq <= m.seq) {
        this.used += this.typed.shift()!.advance;
        typedAnswered++;
      }
      // ほかの操作（押す・動かす…）の答えも入っていれば、前の見本は、もう今のキャレットのものではない
      if (answered > typedAnswered) this.palette = { seq: -1, palette: null };
      if (!this.repredict()) this.typed.length = 0;
      // 先に見せた取り消し・やり直しの戻る先は、その答えが届くまで残す（届いた答えの状態には、もうない）。待つあいだに
      // 文書が変わった（版が違う）なら外す
      const f = this.foresight;
      if (f && m.seq < f.seq && m.snapshot.revision === f.revision && !this.snapshot.predicted) {
        f.echo = this.snapshot.echo;
        this.snapshot = { ...this.snapshot, echo: null, foreseen: f.content };
      } else this.foresight = null;
    } else {
      this.requested.delete(m.index);
      if (m.view) this.accept(m.view);
      // 写しが届いた：画面に描き直させる（編集の状態は同じなので、写しの届いたことを新しい状態として渡す）
      this.snapshot = { ...this.snapshot };
    }
    this.changed();
  }

  /** 届いた写しを、前の写しの行と合わせて置く。前の写しが合わなければ（届いていない）、すべての行を頼み直す */
  private accept(v: SentView): void {
    const before = this.views.get(v.index)?.view;
    if (v.base !== null && before?.version !== v.base) {
      this.requested.add(v.index);
      this.link.send({ type: "page", index: v.index, full: true });
      return;
    }
    const lines = v.lines.map((l) => (typeof l === "number" ? before!.lines[l]! : l));
    this.views.set(v.index, { view: new PageView({ ...v, lines }, v.version, this.outlines), current: true });
  }

  /**
   * 操作を worker に送る。predict があり、worker が先に動かせなかった操作をすべて行い終えていれば、その答えをここで
   * 先に置く（predict が undefined を返したら、写しがなく、先には動かせない）
   */
  private call(c: SessionCall, predict?: (() => Nav | undefined) | "neutral"): void {
    // 打鍵の予測のあとの、ほかの操作（消す・動かす・元に戻す…）：予測の上には当てられない。届いた状態に戻して待つ
    // （消す予測は、答えが届くまで映したまま：その答えの後に、この操作の答えが届く）
    if (predict !== "neutral" && this.erased === 0) this.dropPrediction();
    const seq = ++this.sent;
    if (predict === "neutral") {
      // キャレット・選択を変えない操作：先に動かすのを妨げない
      this.link.send({ type: "call", seq, ...c } as ToWorker);
      return;
    }
    const nav = predict && this.done >= this.unpredicted ? predict() : undefined;
    if (nav === undefined) this.unpredicted = seq;
    else {
      this.predicted = seq;
      if (nav) {
        this.snapshot =
          nav.kind === "set"
            ? { ...this.snapshot, selection: nav.selection }
            : { ...this.snapshot, selection: nav.selection, ghost: null, notice: nav.locked ? this.snapshot.notice : null };
        this.changed();
      }
    }
    this.link.send({ type: "call", seq, ...c } as ToWorker);
  }

  /** 今の写し（先に動かすのに使う。なければ undefined：先には動かせない） */
  private current(index: number | undefined): PageView | null | undefined {
    if (index === undefined) return null;
    const known = this.views.get(index);
    return known?.current ? known.view : undefined;
  }

  /**
   * ページの写し。今のものがなければ頼んでおき、届いていればいちばん新しいもの（古くても、編集したページ以外は
   * 中身が同じ）を返す。まだ何も届いていなければ null
   */
  /** 今持っているページの写し（page と同じものを返すが、なくても古くても頼まない：画面が、描き直すかを決めるのに使う） */
  known(index: number): PageView | null {
    if (this.prediction?.view.index === index) return this.prediction.view;
    return this.views.get(index)?.view ?? null;
  }

  page(index: number): PageView | null {
    if (this.prediction?.view.index === index) return this.prediction.view;
    const known = this.views.get(index);
    if (!known?.current && !this.requested.has(index)) {
      this.requested.add(index);
      this.link.send({ type: "page", index });
    }
    return known?.view ?? null;
  }

  /**
   * 点（ユーザー空間）にある行。reach は行の枠からの許す距離。sheet は、点のあるページ（元のページの何枚目か。点は、
   * 縦に続く1枚の上の位置）
   */
  hit(page: number, point: Vector, reach: number, sheet = 0): { line: number; index: number; locked: LineLock | null } | null {
    const p = this.page(page);
    const at = p?.locate(point, reach, sheet);
    if (!p || !at) return null;
    return { ...at, locked: p.lines[at.line]!.locked };
  }

  /**
   * 押した。続くなぞりも受けるかを返す。前の操作が済み、今の写しだけが未着なら、なぞる操作まで worker に渡す。
   * キャレットを置くのは worker：空白や編集不可の行を押したら選択を作らず、続けてなぞっても何も選ばない。
   */
  press(page: number, point: Vector, reach: number, mode: "caret" | "extend" | "word" | "paragraph", sheet = 0): boolean {
    const p = this.current(page);
    const awaitingView = this.done >= this.unpredicted && p === undefined;
    const at = this.hit(page, point, reach, sheet);
    this.call({ method: "press", args: [page, point, reach, mode, sheet] }, () =>
      p === undefined ? undefined : navPress(p, page, point, reach, mode, this.snapshot.selection, sheet),
    );
    return (awaitingView && (mode === "caret" || mode === "extend")) || (!!at && !at.locked);
  }

  drag(page: number, point: Vector, sheet = 0): void {
    this.call({ method: "drag", args: [page, point, sheet] }, () => {
      const sel = this.snapshot.selection;
      const p = sel?.page === page ? this.current(page) : null;
      return p === undefined ? undefined : navDrag(p, page, point, sel, sheet);
    });
  }

  clear(): void {
    this.call({ method: "clear", args: [] }, () => {
      const s = this.snapshot;
      return s.selection || s.ghost || s.notice ? { kind: "show", selection: null } : null;
    });
  }

  notify(text: string): void {
    this.call({ method: "notify", args: [text] });
  }

  /** 記入欄に入れる（EditSession.fill：人の記入。断れば知らせが出る） */
  fill(name: string, value: import("@pdf-editor/core").FieldValue): void {
    this.call({ method: "fill", args: [name, value] });
  }

  /** 選択のあるページの写しで、先に動かす */
  private onSelection(nav: (p: PageView | null, sel: Snapshot["selection"]) => Nav): () => Nav | undefined {
    return () => {
      const sel = this.snapshot.selection;
      const p = this.current(sel?.page);
      return p === undefined ? undefined : nav(p, sel);
    };
  }

  move(step: 1 | -1, extend: boolean, unit: "element" | "word" = "element"): void {
    this.call({ method: "move", args: [step, extend, unit] }, this.onSelection((p, sel) => navMove(p, sel, step, extend, unit)));
  }

  moveToEdge(edge: "start" | "end", extend: boolean): void {
    this.call({ method: "moveToEdge", args: [edge, extend] }, this.onSelection((p, sel) => navToEdge(p, sel, edge, extend)));
  }

  moveLine(step: 1 | -1, extend = false): void {
    this.call({ method: "moveLine", args: [step, extend] }, this.onSelection((p, sel) => navLine(p, sel, step, extend)));
  }

  selectParagraph(): void {
    this.call({ method: "selectParagraph", args: [] }, this.onSelection((p, sel) => navParagraph(p, sel)));
  }

  /** 選んでいる文字列（写しで答える。行の切れ目は文のとおりに、段落の切れ目は改行で） */
  selectedText(): string {
    if (this.snapshot.copyRestricted) return "";
    const sel = this.snapshot.selection;
    const page = sel ? this.views.get(sel.page)?.view : undefined;
    if (!sel || !page) return "";
    for (const at of [sel.anchor, sel.focus]) {
      const line = page.lines[at.line];
      if (!line || line.locked || at.index > line.elements.length) return "";
    }
    return plainText(page.textBetween(...ordered(sel)));
  }

  /**
   * 字を入れる。1字を打った・IME で語を確定した（改行のない、短い文字列）のなら、worker の答えを待たずに、キャレットの
   * 書体の見本で映す（predict.ts。前の打鍵の予測があれば、それに続けて）。予測できなければ、映さずに答えを待つ（それより
   * 後の打鍵も：前の字が映らないまま後の字だけを映さない）
   */
  insert(text: string): void {
    const seq = this.sent + 1;
    const chars = [...text];
    // 和文の入力は、IME で確定した語（「東京都」）が1つの文字列で届く。1字ずつの打鍵と同じに映す（貼り付けた長い文字列は
    // 映さない：行に収まらず、予測しないことが多い）
    // 署名のある文書で、まだ確かめていない：worker は字を入れずに確かめを求めるので、映さない
    const held = !!this.real.signature && !this.real.signature.accepted;
    const predictable = !held && chars.length > 0 && chars.length <= MAX_PREDICTED && !/[\r\n]/.test(text);
    if (predictable && this.done >= this.unpredictable && (this.typed.length > 0 ? this.prediction !== null : this.done === this.sent)) {
      // 送り：見本の字の。見本になければ仮の字の（predict.ts の standIn。キャレットの行の向き）
      const palette = this.palette.palette;
      const direction = palette ? this.views.get(palette.page)?.view.lines[palette.line]?.direction : undefined;
      const known = new Map(palette?.chars ?? []);
      const advance = chars.reduce((sum, ch) => sum + (known.get(ch)?.advance ?? (palette && direction ? standIn(ch, palette, direction)?.advance : undefined) ?? 0), 0);
      this.typed.push({ seq, text, advance });
      if (this.repredict()) this.changed();
      else this.dropPrediction();
    } else if (this.erased === 0) this.dropPrediction();
    this.link.send({ type: "call", seq: ++this.sent, method: "insert", args: [text] } as ToWorker);
    this.unpredicted = this.sent;
  }

  /**
   * 届いた状態に、答えの届いていない打鍵を当てた予測を作り直し、編集の状態をそれにする。作れなければ（打鍵がない
   * ときも）予測をやめて false（編集の状態は変えない）
   */
  private repredict(): boolean {
    const real = this.real;
    const view = real.selection ? this.views.get(real.selection.page) : undefined;
    this.prediction = this.typed.length > 0 && view?.current ? predictTyping(real, view.view, this.palette.palette, this.typed.map((t) => t.text), this.used) : null;
    if (this.prediction) this.snapshot = this.prediction.snapshot;
    return this.prediction !== null;
  }

  /** 今の状態の見本が届いたときに呼ぶもの（画面が、次の打鍵の映しを先に用意する：rehearse） */
  readonly prepared = new Set<() => void>();

  /**
   * 次の打鍵の映しを先に用意するための、試しの予測（見本の初めの字を1字打ったもの。編集の状態は変えない）：今の
   * キャレットの見本があり、答えを待つ操作も、映している予測もないときだけ。見本の字形の輪郭も、先に開いておく
   */
  rehearse(): Prediction | null {
    const real = this.real;
    const view = real.selection ? this.views.get(real.selection.page) : undefined;
    const palette = this.palette.palette;
    if (!palette || this.used > 0 || this.done !== this.sent || this.prediction || !view?.current) return null;
    for (const [, c] of palette.chars) this.outlines.get(c.outline);
    const first = palette.chars[0]?.[0];
    return first === undefined ? null : predictTyping(real, view.view, palette, [first], this.used);
  }

  /** 予測をやめて、届いた状態を見せる */
  private dropPrediction(): void {
    this.typed.length = 0;
    this.erased = 0;
    // 作り直せず prediction が null になっても、画面の状態には前の予測が残っている。
    if (!this.prediction && !this.snapshot.predicted) return;
    this.prediction = null;
    this.snapshot = this.real;
    this.changed();
  }

  /**
   * 字を消す。キャレットの前の1字を消す（Backspace）なら、worker が先の操作をすべて行い終えていて、今の状態の見本と
   * 写しがあれば、答えを待たずに、その字を抜いた行を映す（predict.ts の predictErase。予測できなければ、答えを待つ）
   */
  /** 切り取る字：今の選択と、その版・字（クリップボードに置く字）。選んでいなければ null */
  selectedForCut(): CutSource | null {
    const { selection, revision } = this.snapshot;
    const text = this.selectedText();
    return selection && text ? { selection, revision, text } : null;
  }

  /** 切り取り：クリップボードに置いた字が、worker が行うときにも選んだままのときだけ消す */
  cutCopied(copied: CutSource): void {
    this.call({ method: "remove", args: [1, "element", copied] });
  }

  remove(step: 1 | -1, unit: "element" | "word" = "element"): void {
    const real = this.real;
    const view = real.selection ? this.views.get(real.selection.page) : undefined;
    const held = !!real.signature && !real.signature.accepted;
    const prediction =
      step === -1 && unit === "element" && !held && this.typed.length === 0 && this.erased === 0 && !this.snapshot.predicted && this.used === 0 && this.done === this.sent && this.done >= this.unpredictable && view?.current
        ? predictErase(real, view.view, this.palette.palette)
        : null;
    if (!prediction) return this.call({ method: "remove", args: [step, unit] });
    this.prediction = prediction;
    this.snapshot = prediction.snapshot;
    this.erased = ++this.sent;
    this.unpredicted = this.sent;
    this.changed();
    this.link.send({ type: "call", seq: this.sent, method: "remove", args: [step, unit] } as ToWorker);
  }

  /** 署名が無効になると確かめて、編集を始める */
  acceptSignature(): void {
    this.call({ method: "acceptSignature", args: [] });
  }

  declineSignature(): void {
    this.call({ method: "declineSignature", args: [] });
  }

  undo(): void {
    this.restore("undo");
  }

  redo(): void {
    this.restore("redo");
  }

  /**
   * 取り消し・やり直しを送る。worker が先の操作をすべて答えていて、戻る中身の版（undoContent・redoContent）が分かれば、
   * 答えを待たずに、その中身を見せる（foreseen：画面が、その中身で前に描いた画を重ねる。映しは、答えと同じく隠す）。
   * 見せるだけで、履歴は worker の一つ。答えが届けば、答えの状態に替わる（中身が違えば・断られれば、すぐ外れる）
   */
  private restore(method: "undo" | "redo"): void {
    const settled = this.done === this.sent;
    this.call({ method, args: [] });
    const real = this.real;
    const content = method === "undo" ? real.undoContent : real.redoContent;
    if (!settled || content === null || this.snapshot.predicted) return;
    this.foresight = { seq: this.sent, revision: real.revision, content, echo: this.snapshot.echo };
    this.snapshot = { ...this.snapshot, echo: null, foreseen: content };
    this.changed();
  }

  saved(revision: number): void {
    this.call({ method: "saved", args: [revision] }, "neutral");
  }

  rendered(page: number, revision: number, sheet = 0): void {
    this.call({ method: "rendered", args: [page, revision, sheet] }, "neutral");
  }

  /** 映しを描けなかった。打った字の予測なら、予測をやめて答えを待つ（worker の映しは、そのまま） */
  unshown(revision: number): void {
    if (this.snapshot.predicted) {
      this.dropPrediction();
      this.unpredictable = this.sent;
      return;
    }
    this.call({ method: "unshown", args: [revision] }, "neutral");
  }
}
