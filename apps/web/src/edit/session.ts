// 編集の状態：どの行のどこにキャレット（選択）があるか、取り消しの履歴、利用者への知らせ。
// 文字の書き換えそのもの（どの命令をどう書き直すか・段落をどう組み直すか）は core の DocumentEditor が行う。
// ここは操作を編集に結ぶだけ。
import { appendContours } from "./contours";
import { changePdfSelection, typedText, DocumentEditor, EditError, prepareTextSave, textEditRestriction, PLAIN_MARGIN, PageEditor, PdfError, textSpacePath, type EditResult, type SelectionFonts, type EditableLine, type LineLock, type PageText, type PdfDocument, type PdfFont, type Position, type ReflowProblem, type SimilarSignature, type Vector } from "@pdf-editor/core";
import { recordAddition, recordInput, removals, RemovalMismatch, type InputChange, type InputTrace } from "./removals";
import { exactColor } from "./color";
import { lineKey, lineQuad, lineString, ordered, samePosition } from "./lines";
import { navDrag, navLine, navMove, navParagraph, navPress, navToEdge, wordEdge, type Nav } from "./navigate";

// 行の形・選択の小さな関数は lines.ts（画面の流れでも使う）
export { lineKey, lineQuad, ordered };
import similarFonts from "./similar-fonts.json";
import { timed } from "../perf";

// Type 3 にも同梱書体から字形を足せる。パソコンで探す書体名（wantedFonts）の有無とは別。
function hasType3(page: PageEditor | null, line: number): boolean {
  return page?.lines[line]?.line.chars.some((i) => !!page.text.chars[i]?.font.type3) ?? false;
}

/**
 * 選択。anchor（動かない側）・focus（キャレットのある側）は、行と、その行の要素の境目の番号（同じならキャレット）。
 * 行をまたいでよい（同じページの中）。行の終わり（行の切れ目の前）と次の行の始まり（切れ目の後ろ）は、別の位置
 */
export interface Selection {
  readonly page: number;
  readonly anchor: Position;
  readonly focus: Position;
}

/** 字のない所のキャレット（字のない行は文書に書けないので、行のモデルにはない。点で描く） */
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

/**
 * 即時の映し：編集したばかりの行。画面のページの画（pdf.js）は描き直しが届くまで前の版のままなので、そのあいだ、
 * ページの画の写しに、編集の順に「前の字を消す・後ろへ送ったかたまりを移す」を当て、今の版の変わった行の字形を
 * 上に描いて見せる（echo.ts・PageOverlay）。ページの画がどの版まで届いていても合うように、行と操作に版を持つ。
 */
export interface Echo {
  readonly page: number;
  /** Undo/Redo: show the returned lines now, but start the PDF render without a typing delay. */
  readonly history?: true;
  /** 続けて編集し始める前の版。ページの画がこれより古いあいだは、映さない（画と、ここに持つ行の形が合わない） */
  readonly since: number;
  /**
   * 今の版の行のうち、続けて編集している間に形の変わったもの（lineKey）と、今の形になった版：ページの画がその版より
   * 古ければ、字形を描く。ここにない行は、始める前からページの画にある（かたまりごと移っただけの行も）
   */
  readonly fresh: ReadonlyMap<string, number>;
  /**
   * 編集で変わった・なくなった行の、前の字（画から消すもの）。born はその形になった版、revision はその形でなくなった版：
   * ページの画が、その間の版のときにだけ消す。glyphs は字形の輪郭（ユーザー空間。lineGlyphs。字形の分からない字が
   * あれば null）で、quad は行の枠（ユーザー空間の4点、字の大きさの分だけ広げたもの）。字形があれば字形だけを消し
   * （すぐそばの罫線や図を消さない）、なければ枠ごと消す
   */
  readonly covers: readonly EchoCover[];
  /**
   * 編集で後ろへ送ったかたまり（EditResult.moved）と、その編集でなった版：その編集の前の位置の矩形（ユーザー空間の
   * 4点）の中の画を、by だけ移す。矩形の中に見えるものは、すべて同じだけ動いている
   */
  readonly moves: readonly EchoMove[];
  /**
   * 編集で、字と一緒に動いた見える飾り（下線・取り消し線・地の色。EditResult.decorated）と、その編集でなった版：
   * その編集の前の範囲（from）を周りの色で埋め、後の範囲（to）を飾りの色で塗る。同じ所に残る部分は、入れない。
   * 同じ編集の飾りは、描いた順（下から上）
   */
  readonly marks: readonly EchoMark[];
}

export interface EchoMark {
  readonly revision: number;
  /** ユーザー空間の四角（4点） */
  readonly from: readonly (readonly Vector[])[];
  /** from の四角ごとの、周りの色だけが見える所（core の DecoratedShape.paper）：その画素の色で、前の範囲を埋める */
  readonly paper: readonly (readonly Vector[])[];
  readonly to: readonly (readonly Vector[])[];
  readonly color: { readonly space: string; readonly values: readonly number[] };
  /** 段落の字より後に描かれている（字の上に重なる） */
  readonly over: boolean;
  /** 線で描いている（塗りでない） */
  readonly line: boolean;
}

export interface EchoCover {
  readonly born: number;
  readonly revision: number;
  readonly quad: readonly Vector[];
  readonly glyphs: readonly (readonly number[])[] | null;
}

export interface EchoMove {
  readonly revision: number;
  readonly quad: readonly Vector[];
  readonly by: Vector;
  /**
   * 伸ばした・縮めた図形（表の欄・枠）の下の部分を含むかたまり（core の MovedBlock.stretch）：伸ばしたなら、動いた跡に、
   * from の帯（送る前のページの画の中の四角）を横切る1行が続く。縮めたなら、かたまりの先にあった画が続く
   */
  readonly stretch?: { readonly longer: boolean; readonly from: readonly (readonly [Vector, Vector, Vector, Vector])[] | null };
}

/** これより多くの行を消すことになったら、映さずに描き直しを待つ（打つたびの手間が、行の数だけ増える） */
const MAX_COVERS = 256;

export interface Snapshot {
  /** A browser download started for this revision; a file write was not confirmed. */
  readonly downloadedRevision?:number;
  readonly readOnly?: { reason: "signature" | "permission" | "unreadable"; message: string };

  /** 文書の版（変わるたびに増える） */
  readonly revision: number;
  readonly selection: Selection | null;
  readonly ghost: Ghost | null;
  readonly notice: Notice | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** 保存していない変更があるか */
  readonly dirty: boolean;
  /** 即時の映し（取り消し・やり直しのあとは null：描き直しを待つ） */
  readonly echo: Echo | null;
  /**
   * 画面の流れが、worker の答えを待たずに映している打鍵の数（predict.ts。映しと選択は予測のもの）。worker の送る
   * 状態にはない
   */
  readonly predicted?: number;
}

/** 字のない所のキャレットで、次に打つ字をどこへ入れるか */
type Pending =
  /** 段落の終わりに続く空の段落（改行で作った）：anchor（最後の字の終わり）に、その数の改行を付けて入れる */
  | { readonly kind: "open"; readonly page: number; readonly anchor: Position; readonly open: number }
  /** 字をすべて消した段落：消したことを取り消して、消した範囲（from 〜 to）を置き換える */
  | { readonly kind: "emptied"; readonly page: number; readonly from: Position; readonly to: Position };

interface Step {
  /** A single-page text-only step can re-use the line echo in either direction. */
  readonly echoPage?: number;
  readonly trace?: InputTrace;
  readonly before: Selection | null;
  readonly after: Selection | null;
  readonly ghost: Ghost | null;
  readonly pending: Pending | null;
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
  license: "この行の書体は、ライセンスで編集が禁じられているため、直せません。",
};

/** 段落として組み直せない理由（行の中の文字は、行を伸び縮みさせて書き換えられる） */
const REFUSED: Record<ReflowProblem, string> = {
  locked: "この段落には編集できない行があるため",
  container: "この段落は文書の中の複数の部品にまたがっているため",
  direction: "この段落は行の向きがそろっていないため",
  clip: "この段落は行ごとに切り抜いて描かれているため",
  size: "字の大きさの違う段落（見出し・柱と本文など）どうしはつなげないため",
};

const CANNOT = "この箇所は、ほかを変えずに書き換えることができないため、編集しませんでした。";
/** 後ろに続くものを、送りきれない理由（足した行が、下のものに重なるとき） */
const HELD: Record<NonNullable<EditResult["held"]>, string> = {
  page: "後ろに続くものを、ページの下の端より先へは送れません",
  container: "後ろに続くものを、伸ばせない囲み（曲線の枠・画像）や切り抜きの外へは送れません",
  pinned: "ページ番号や柱など、どのページにも同じ所にあるものは動かしません",
  held: "下にあるものが隣の段とつながっている（送ると、隣の段の行と1つの行に並ぶ）ため、送れません",
  annotation: "段落から下の行にまたがる注釈（蛍光ペンなど）や、動かせない種類の注釈があるため、送れません",
  fixed: "段落の脇から下へ続く、伸ばせない図（斜めの線・曲線）や、位置を変えられない図があるため、送れません",
  unwritable: "この文書の文字の描き方では、後ろに続く行を送れません",
};
/**
 * 断った編集の知らせ（EditResult.refused）。"room" は、行が増えて、足した行が収まらない：下のものに重なる（後ろを
 * 送りきれない理由を添える）か、ページの外に出る。収まらない編集は、文書を変えずに断る（ユーザーの決定：
 * docs/decisions.md の「収まらない編集は断る」）。ほかは、段落として組み直せない理由
 */
const refused = (result: EditResult): string => {
  if (result.refused !== "room") return `${REFUSED[result.refused!]}、改行や行をまたぐ編集はできません（行の中の文字は書き換えられます）。`;
  if (result.overlap) return `行が増えると、下にある文字や図に重なるため、編集しませんでした${result.held ? `（${HELD[result.held]}）` : ""}。`;
  return "行が増えると、ページの外にはみ出すため、編集しませんでした。";
};

/** 字に付いた飾りを、字と一緒に動かしきれなかったときの知らせ（EditResult.left） */
const LEFT = "文字に付いた下線や書き込みのうち、文字と一緒に動かせないものがありました（元の位置に残るか、続いた文字の一部だけに付きます）。";


/** 行の中ほどの点（ユーザー空間） */
function lineCenter(line: EditableLine): Vector {
  return PageEditor.point(line, (line.stops[0]! + line.stops[line.stops.length - 1]!) / 2, line.baseline - (line.ascent - line.descent) / 2);
}

/** 点 p が、四角形 quad（順に並んだ4点）の中にあるか */
function insideQuad(quad: readonly Vector[], p: Vector): boolean {
  let sign = 0;
  for (let i = 0; i < quad.length; i++) {
    const [a, b] = [quad[i]!, quad[(i + 1) % quad.length]!];
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (cross === 0) continue;
    if (sign !== 0 && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return true;
}

/** 行の位置が同じとみなす差（ユーザー空間）。読み直した数の最後の桁の違いより十分に大きく、行の間隔より十分に小さい */
const SAME_PLACE = 0.01;

/**
 * 行の字形の輪郭（ユーザー空間。輪郭ごとに [x0, y0, 種類, …] の数の並び：種類 1 は線で x y、2 は3次の曲線で x1 y1 x2 y2 x y）。
 * 見えない字は含めない。字形の分からない字があれば null
 */
export function lineGlyphs(text: PageText, line: EditableLine, display?: (font: PdfFont) => PdfFont): number[][] | null {
  const out: number[][] = [];
  for (const element of line.elements) {
    if (element.kind !== "cell") continue;
    for (const i of element.chars) {
      const ch = text.chars[i]!;
      if (ch.hidden || ch.renderMode === 3 || ch.renderMode === 7) continue;
      const path = textSpacePath(display?.(ch.font) ?? ch.font, ch.glyph, "glyf");
      if (!path) {
        if (ch.text.trim() === "") continue;
        return null;
      }
      appendContours(out, path, ch.matrix);
    }
  }
  return out;
}


const same = samePosition;
const caretAt = (page: number, at: Position): Selection => ({ page, anchor: at, focus: at });

/** The external durability barrier failed; the unexposed edit was rolled back. */
class RecoveryCommitFailure extends Error {}

export class EditSession {
  private readonly pageIds: readonly (string | null)[];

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
  /** 字のない所にキャレットがある（snapshot.ghost に描いている）とき、次に打つ字の入れ方 */
  private pending: Pending | null = null;
  /**
   * 書体にない字で断られた編集の、字形を取り寄せて、やり直す（か、入れられないと知らせる）まで。その間に次の操作を
   * 行うと、やり直す前に版が進み、打った字が消える：worker は、その間に届いた操作を、これが済んでから届いた順に行う
   */
  private supplying: Promise<void> | null = null;

  /** 字形を取り寄せている途中なら、やり直し（知らせ）までを待つもの */
  get busy(): Promise<void> | null {
    return this.supplying;
  }

  constructor(readonly doc: PdfDocument, private readonly display?: (font: PdfFont) => PdfFont) {
    this.editor = new DocumentEditor(doc);
    this.pageIds = this.pageRefs();
    // 目録の JSON は、書体ごとに持つ字が違う（和文の書体だけがかなを持つ）：字ごとの値の表として渡す
    this.editor.setSimilarIndex(similarFonts.fonts as readonly SimilarSignature[]);
    // 変更を禁じた文書・編集を禁じた書体を含む文書は、開いたときに知らせる（字を押してから知るのでなく）。書体の
    // ときは、その書体の字の行だけを直せない（ユーザーの判断。docs/decisions.md 2026-12-08）
    const font = this.editor.license;
    const restriction = textEditRestriction(doc);
    const readOnly = restriction ? {
      reason: restriction,
      message: restriction === "signature" ? "署名を無効にしないため、表示のみです。"
        : restriction === "permission" ? LOCKED.restricted
        : "文書の構造を確認できなかったため、表示のみです。",
    } : undefined;
    const notice = readOnly
      ? this.say(readOnly.message)
      : font
        ? this.say(`この文書には、ライセンスで編集を禁じた書体（${font.name || "名前のない書体"}）があります。その書体の字の行は直せません。`, "info")
        : null;
    this.snapshot = { readOnly, revision: 0, selection: null, ghost: null, notice, canUndo: false, canRedo: false, dirty: false, echo: null };
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): Snapshot => this.snapshot;

  private set(change: Partial<Snapshot>): void {
    // 版が変わったのに映しを渡さない変更（取り消しなど）は、映しを消す
    const echo = "echo" in change ? change.echo! : this.editor.revision === this.snapshot.revision ? this.snapshot.echo : null;
    this.snapshot = { ...this.snapshot, ...change, echo, revision: this.editor.revision, canUndo: this.editor.canUndo, canRedo: this.editor.canRedo };
    for (const l of this.listeners) l();
    const at = this.snapshot.selection?.page ?? this.snapshot.ghost?.page;
    if (at !== undefined) this.warm(at);
  }

  /** 前後のページを先に読んである（読んでいる）ページ */
  private warmed = -1;

  /**
   * キャレットを置いたページの前後2ページを、手の空いたときに先に読んでおく：行が増えて後ろを送るとき、core は
   * 柱・ページ番号を見分けるのに前後のページの行を読む（PageEditor.pinned）。打ってから読むと、最初の1回だけ
   * 待たせる。1ページずつ、手の空くのを待って読む（まとめて読むと、その間に打った字が待つ）
   */
  private warm(page: number): void {
    if (this.warmed === page) return;
    this.warmed = page;
    const around = [-1, 1, -2, 2].map((k) => page + k);
    const next = () => {
      const index = around.shift();
      if (index === undefined || this.warmed !== page) return;
      this.editor.marksOf(index);
      idle(next);
    };
    idle(next);
  }

  /** キャレット・選択を置く（字のない所のキャレットは、やめる） */
  private show(selection: Selection | null, notice: Notice | null = null): void {
    this.pending = null;
    this.set({ selection, ghost: null, notice });
  }

  private say(text: string, tone?: "info"): Notice {
    return { text, id: ++this.notices, ...(tone ? { tone } : {}) };
  }

  /**
   * 編集の後の知らせ：字に付いた飾りを動かしきれなかったことと、似た書体で補った字（小さく）
   */
  private told(result: EditResult): Notice | null {
    const used = result.similar ?? [];
    const full = (result.left ?? 0) > 0 ? LEFT : "";
    if (full) return this.say(used.length > 0 ? `${full}${similarNotice(used)}` : full);
    return used.length > 0 ? this.say(similarNotice(used), "info") : null;
  }

  /**
   * 書体にない字で断られた編集を、字形を取り寄せてやり直す：まず、パソコンに入っている同じ書体を探す。なければ、
   * 同梱の似た書体から補う（similar は、今の編集が、似た書体を許して行ったものか）。here は、やり直してよいか
   * （キャレットが、断られたときのまま）。retry は、もう一度行う（似た書体を許すか）。できなければ知らせる
   */
  private supply(result: EditResult, similar: boolean, type3: boolean, here: () => boolean, retry: (similar: boolean) => void): void {
    const revision = this.editor.revision;
    const again = (allowSimilar: boolean) => {
      if (this.editor.revision === revision && here()) retry(allowSimilar);
    };
    const give = () => {
      if (here()) this.set({ notice: this.say(missing(result.rejected, this.similar)) });
    };
    if (!similar) {
      const names = (result.wantedFonts ?? []).filter((n) => !this.asked.has(n));
      if (names.length > 0 && hasLocalFonts()) {
        if (!this.recoveryMutation()) return;
        for (const n of names) this.asked.add(n);
        return this.wait(
          this.addLocalFonts(names).then(
            (added) => (added > 0 ? again(false) : this.similar ? again(true) : give()),
            () => (this.similar ? again(true) : give()),
          ),
        );
      }
      // なければ、似た書体から
      if (this.similar && (result.wantedFonts || type3)) return retry(true);
      return give();
    }
    // 似た書体：候補の書体をまだ読んでいなければ、読んでからもう一度
    const ids = (result.wantedSimilar ?? []).filter((id) => !this.loaded.has(id));
    if (ids.length > 0) {
      // Pending replacements can remove earlier content: keep the existing
      // fail-closed rule while the accepted input has no final PDF yet.
      if (!this.recoveryMutation()) return;
      return this.wait(
        this.loadSimilar(ids).then(
          (ok) => (ok ? again(true) : give()),
          () => give(),
        ),
      );
    }
    give();
  }

  /** 取り寄せて、やり直す（知らせる）までを busy にする。やり直しがまた取り寄せ始めたら、そちらを待つ */
  private wait(work: Promise<void>): void {
    const done: Promise<void> = work.finally(() => {
      if (this.supplying === done) this.supplying = null;
    });
    this.supplying = done;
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

  /** 点（ユーザー空間）にある行。reach は行の枠からの許す距離 */
  hit(page: number, point: Vector, reach: number): { line: number; index: number; locked: LineLock | null } | null {
    const p = this.page(page);
    const at = p?.locate(point, reach);
    if (!p || !at) return null;
    return { ...at, locked: p.lines[at.line]!.locked };
  }

  /** キャレット・選択を動かした結果を置く（navigate.ts。画面の流れも、同じ計算で先に見せる） */
  private navigate(nav: Nav): void {
    if (!nav) return;
    if (nav.kind === "set") return this.set({ selection: nav.selection });
    this.show(nav.selection, nav.locked ? this.say(LOCKED[nav.locked]) : null);
  }

  /** 押した：キャレットを置く（extend は選択を伸ばす、word は語、paragraph は段落を選ぶ） */
  press(page: number, point: Vector, reach: number, mode: "caret" | "extend" | "word" | "paragraph"): void {
    this.navigate(navPress(this.page(page), page, point, reach, mode, this.snapshot.selection));
  }

  /** 押したまま動かした：選択を、ポインターにいちばん近い行の、いちばん近い境目まで伸ばす */
  drag(page: number, point: Vector): void {
    this.navigate(navDrag(this.snapshot.selection?.page === page ? this.page(page) : null, page, point, this.snapshot.selection));
  }

  /** Confirmed exact caret boundaries from the local literal search. */
  pickMatch(page:number,anchor:Position,focus:Position):void {
    this.run=null;
    this.pending=null;
    this.show({page,anchor,focus});
  }

  clear(): void {
    if (this.snapshot.selection || this.snapshot.ghost || this.snapshot.notice) this.show(null);
  }

  notify(text: string): void {
    this.set({ notice: this.say(text) });
  }

  /**
   * キャレットを、文の中で1つ（unit が word なら語の境目まで）動かす。行の端からは、読む順で隣の行の端へ
   * （行の切れ目も、境目の1つ）
   */
  move(step: 1 | -1, extend: boolean, unit: "element" | "word" = "element"): void {
    const sel = this.snapshot.selection;
    this.navigate(navMove(sel && this.page(sel.page), sel, step, extend, unit));
  }

  /** キャレットを、行の始まり・終わりへ */
  moveToEdge(edge: "start" | "end", extend: boolean): void {
    const sel = this.snapshot.selection;
    this.navigate(navToEdge(sel && this.page(sel.page), sel, edge, extend));
  }

  /** キャレットを、隣の行（step が 1 なら次、-1 なら前）へ。選択を伸ばしていて隣の行がなければ、行の端へ */
  moveLine(step: 1 | -1, extend = false): void {
    const sel = this.snapshot.selection;
    this.navigate(navLine(sel && this.page(sel.page), sel, step, extend));
  }

  /** キャレットのある段落の全体を選ぶ */
  selectParagraph(): void {
    const sel = this.snapshot.selection;
    this.navigate(navParagraph(sel && this.page(sel.page), sel));
  }

  /** 選んでいる文字列（行の切れ目は文のとおりに、段落の切れ目は改行で） */
  selectedText(): string {
    const sel = this.snapshot.selection;
    const page = sel && this.valid(sel) ? this.page(sel.page) : null;
    return sel && page ? page.textBetween(...ordered(sel)) : "";
  }

  /** 文字列を入れる（選択があれば置き換える）。改行は、段落の切れ目 */
  insert(text: string): void {
    if (this.snapshot.readOnly) return this.set({notice:this.say(this.snapshot.readOnly.message)});
    const clean = typedText(text);
    if (clean === "") return;
    const pending = this.pending;
    if (pending?.kind === "emptied") return this.refill(pending, clean);
    const single = [...clean].length === 1 && clean !== "\n";
    // 空の段落に打つ：その数の改行と一緒に、最後の字の終わりへ
    if (pending) return this.apply(pending.page, { from: pending.anchor, to: pending.anchor, text: "\n".repeat(pending.open) + clean }, single ? "type" : null);
    const sel = this.snapshot.selection;
    if (!sel) return;
    const [from, to] = ordered(sel);
    this.apply(sel.page, { from, to, text: clean }, single && same(from, to) ? "type" : null);
  }

  /**
   * 選択を消す。選択がなければ、キャレットの前（step が -1）・後ろ（1）の字（unit が word なら語）を消す。行の端では
   * 行の切れ目を、段落の端では段落の切れ目を消す（隣の段落とつながる）
   */
  remove(step: 1 | -1, unit: "element" | "word" = "element"): void {
    if (this.snapshot.readOnly) return this.set({notice:this.say(this.snapshot.readOnly.message)});
    const pending = this.pending;
    if (pending) {
      // 空の段落で後退：空の段落を1つ減らす。なくなれば、キャレットは最後の字の終わりへ戻る
      if (pending.kind !== "open" || step > 0) return;
      if (pending.open <= 1) return this.show(caretAt(pending.page, pending.anchor));
      return this.apply(pending.page, { from: pending.anchor, to: pending.anchor, text: "\n".repeat(pending.open - 1) }, null);
    }
    const sel = this.snapshot.selection;
    const line = sel && this.page(sel.page)?.lines[sel.focus.line];
    if (!sel || !line) return;
    const [from, to] = ordered(sel);
    if (!same(from, to)) return this.apply(sel.page, { from, to, text: "" }, null);
    if (unit === "word") {
      const edge = wordEdge(line, from.index, step);
      // 行の端からの語は、まず行の切れ目（下の、1つ分を消す）
      if (edge !== from.index) return this.apply(sel.page, step < 0 ? { from: { line: from.line, index: edge }, to: from, text: "" } : { from, to: { line: from.line, index: edge }, text: "" }, null);
    }
    this.apply(sel.page, { at: from, erase: step }, unit === "element" ? "erase" : null);
  }

  /**
   * 編集を1つ行い、結果のとおりにキャレットを置く。kind：1字ずつ打った（type）・1字ずつ消した（erase）なら、
   * 続きを取り消しの1つの単位にまとめる。similar：書体にない字を、似た書体から補ってよいか（同じ書体を探した
   * あとに、もう一度呼ぶ）
   */
  /** Installed only for an opted-in, eligible open document. */
  recoveryBarrier?: { readonly present: () => boolean; readonly invalidate: () => void };
  private recoveryMutation(): boolean {
    try { this.recoveryBarrier?.invalidate(); return true; }
    catch { this.recoveryRefused(); return false; }
  }
  private recoveryRefused(): void {
    this.notify("前の復旧用コピーを消せなかったため、この変更は行っていません。");
  }

  private apply(pageIndex: number, change: InputChange, kind: "type" | "erase" | null, similar = false): void {
    if (this.snapshot.readOnly) return this.set({notice:this.say(this.snapshot.readOnly.message)});
    const page = this.page(pageIndex);
    const [from, to] = "at" in change ? [change.at, change.at] : [change.from, change.to];
    const origin = page?.lines[from.line];
    if (!page || !origin || !page.lines[to.line]) return;
    const sel = this.snapshot.selection;
    const pending = this.pending;
    // 字がすべてなくなったときに、打ち直す範囲：選んで消したならその範囲、1つずつ消したなら最後の字のあった行の全体
    const whole = from.line === to.line ? { from: { line: from.line, index: 0 }, to: { line: from.line, index: origin.elements.length } } : { from, to };
    // 即時の映しのために、編集の前の行の形と枠を覚える
    const shapes = page.lines.map((l) => ({ key: lineKey(l), line: l }));
    const textBefore = page.text;
    const revisionBefore = this.editor.revision;
    let result: EditResult;
    try {
      const recovery = this.recoveryBarrier;
      const edit = () => changePdfSelection(page, change, similar);
      // A no-op or a synchronously refused edit must never erase a valid
      // current recovery copy. Actual changes cannot publish until the old
      // copy has been durably invalidated. Measure the whole path.
      result = timed("edit", recovery ? () => this.editor.guardedEdit(edit, () => {
        try { recovery.invalidate(); } catch { throw new RecoveryCommitFailure(); }
      }, recovery.present()) : edit);
    } catch (e) {
      if (e instanceof RecoveryCommitFailure) return this.recoveryRefused();
      if (!(e instanceof EditError)) throw e;
      const locked = origin.locked ?? page.lines[to.line]!.locked;
      return this.set({ notice: this.say(locked ? LOCKED[locked] : CANNOT) });
    }
    if (result.refused) return this.set({ notice: this.say(refused(result)) });
    if (result.rejected.length > 0) {
      return this.supply(result, similar, hasType3(page, from.line), () => this.snapshot.selection === sel && this.pending === pending, (allow) => this.apply(pageIndex, change, kind, allow));
    }
    // キャレット：編集器の決めた行と境目。字のない所なら、点に描く
    const after = this.page(pageIndex);
    const at = result.position && after?.lines[result.position.line] && !after.lines[result.position.line]!.locked ? result.position : null;
    let selection: Selection | null = at ? caretAt(pageIndex, at) : null;
    let ghost: Ghost | null = null;
    let next: Pending | null = null;
    const emptied = result.changed && result.emptied === true;
    if (result.open && result.anchor) {
      // 終わりに続く空の段落：文書には書けない。次に打つ字と一緒に入れる
      selection = null;
      next = { kind: "open", page: pageIndex, anchor: result.anchor, open: result.open };
      ghost = ghostAt(pageIndex, after?.lines[result.anchor.line] ?? origin, result.caret);
    } else if (emptied) {
      // 段落の字をすべて消した：段落の始まりにキャレットを残し、続けて打てるようにする
      next = { kind: "emptied", page: pageIndex, ...whole };
      ghost = ghostAt(pageIndex, origin, result.caret);
    }
    if (!result.changed) {
      // 文書は変わらない：同じ字への置き換え、行の終わりの（あとに字がなく、文書に書けない）空白、空の段落
      if (!selection && !next) return this.set({ notice: null });
      this.pending = next;
      return this.set({ selection, ghost, notice: null });
    }
    const space = "text" in change && /^\s+$/u.test(change.text);
    const run = this.run;
    // 字をすべて消した編集は、まとめない（打ち直すときに、この編集だけを取り消す）
    const joins = kind !== null && !emptied && run !== null && run.kind === kind && run.at === sel && !(kind === "type" && run.space && !space) && this.editor.joinLast();
    const prior = this.done.at(-1)?.trace;
    const trace = recordInput(prior, page, change, {join:joins&&!!prior&&!this.written.has(prior)});
    const previous = joins ? this.done.pop() : undefined;
    // 取り消したときのキャレット：編集の前の選択。空の段落に打ったのなら、その手前の字の終わり
    const before = previous ? previous.before : (sel ?? (pending?.kind === "open" ? caretAt(pending.page, pending.anchor) : null));
    // If any part of the undo group moved other content, its reverse is not
    // just the difference between two sets of lines. Wait for PDF.js instead.
    const echoPage = before?.page === pageIndex && selection?.page === pageIndex &&
      (!joins || previous?.echoPage === pageIndex) && !result.scattered && !result.sent && !result.added &&
      !result.moved?.length && !result.decorated?.length && !result.left && !result.held && !result.supplied?.length
      ? pageIndex : undefined;
    this.done.push({ trace,before,after:selection,ghost,pending:next,echoPage });
    this.undone.length = 0;
    this.run = kind !== null && selection ? { kind, at: selection, space } : null;
    this.pending = next;
    // 送ったものを、かたまりで言い表せない編集（ほかの段落の流れのものも動いた：EditResult.scattered）は、映さない：
    // 描き直しを待つ（映しがなければ、打つ手が止まるのを待たない）
    const echo = result.scattered ? null : timed("echo", () => this.echoed(pageIndex, revisionBefore, shapes, textBefore, after, result.moved ?? [], result.decorated ?? []));
    this.set({ selection, ghost, notice: this.told(result), dirty: true, echo });
  }

  /** ページの画（pdf.js が描いたもの）が、どの版まで届いたか（ページ → 版）。画面が知らせる */
  private readonly drawn = new Map<number, number>();

  /** ページ page の画が、版 revision のものになった（画面が、描き直しが届くたびに呼ぶ） */
  rendered(page: number, revision: number): void {
    this.drawn.set(page, revision);
  }

  /**
   * 版 revision の映しを、画面が描けなかった（確かには描けない：背景が一色でない・字形の分からない書体…）。映しを
   * やめる：描き直しは、映しがなければ、打つ手が止まるのを待たない
   */
  unshown(revision: number): void {
    if (this.snapshot.echo && this.snapshot.revision === revision) this.set({ echo: null });
  }

  /**
   * 編集の後の即時の映し：続けて編集している間、編集ごとの操作（前の字を消す・かたまりを移す）と、形の変わった行を
   * 重ねて持つ。
   * - 編集の前の行と後の行を、同じ文で、同じ所（後ろへ送ったかたまりの中の行は、送った先）にあるもので対にする。
   *   対になった行は、ページの画の中でそのまま（か、かたまりごと移って）残る。位置は数で比べる（丸めた文字列で
   *   比べると、丸めの境目の行が「変わった」ことになり、移した画の上に字形を重ねて描いてしまう）
   * - 対にならなかった前の行は消し（covers）、後の行は字形を描く（fresh）
   * - 字と一緒に動いた飾り（decorated）は、前の範囲を消して、後の範囲を塗る（marks）。確かに描けるのは、core が
   *   「周りに、ほかに見えるものの境目がない、不透明な一色」（plain）と言い、前の範囲を埋める色を読める所（paper）を
   *   返したものだけ：ほかは、映さずに描き直しを待つ。そのまま残る行に、消す・塗る範囲が掛かるなら、その行も、
   *   消して描き直す（画の中の字が欠けない）
   * - ページの画が届いた版より前の操作は、もう要らない：忘れる
   */
  private echoed(page: number, before: number, shapes: readonly { key: string; line: EditableLine }[], textBefore: PageText, after: PageEditor | null, moved: NonNullable<EditResult["moved"]>, decorated: NonNullable<EditResult["decorated"]>): Echo | null {
    if (decorated.some((x) => !x.plain || exactColor(x.color) === null)) return null;
    // 飾りの、変わった部分（同じ所に残る部分は、画のまま）
    const quadKey = (q: readonly Vector[]) => q.map((p) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`).join(" ");
    const changes = decorated.map((x) => {
      const [was, now] = [new Set(x.from.map(quadKey)), new Set(x.to.map(quadKey))];
      const gone = x.from.map((q, i) => ({ q, paper: x.paper[i] ?? null })).filter(({ q }) => !now.has(quadKey(q)));
      return { from: gone.map(({ q }) => q), paper: gone.map(({ paper }) => paper), to: x.to.filter((q) => !was.has(quadKey(q))), color: x.color, over: x.over, line: x.line };
    });
    // 前の範囲を埋める色を、読める所がない（字のインクが詰まっている・字形の分からない書体）：確かには描けない
    if (changes.some((x) => x.paper.some((p) => p === null))) return null;
    /**
     * 行 line の字の枠に、四角 quads のどれかが掛かる。画面は、四角を、画素の外側へ広げて消す・塗る：その分
     * （PLAIN_MARGIN の内）だけ近くても、掛かるとみなす
     */
    const touches = (line: EditableLine, quads: readonly (readonly Vector[])[]) =>
      quads.some((q) => {
        const s = q.map((p) => p[0] * line.direction[0] + p[1] * line.direction[1]);
        const t = q.map((p) => p[0] * line.normal[0] + p[1] * line.normal[1]);
        return (
          Math.min(Math.max(...s), line.stops[line.stops.length - 1]!) - Math.max(Math.min(...s), line.stops[0]!) > -PLAIN_MARGIN &&
          Math.min(Math.max(...t), line.baseline + line.descent) - Math.max(Math.min(...t), line.baseline - line.ascent) > -PLAIN_MARGIN
        );
      });
    const [wiped, painted] = [changes.flatMap((x) => x.from), changes.flatMap((x) => x.to)];
    const revision = this.editor.revision;
    const drawn = this.drawn.get(page) ?? -1;
    const shown = this.snapshot.echo?.page === page ? this.snapshot.echo : null;
    const since = shown?.since ?? before;
    const lines = after?.lines ?? [];
    const byText = new Map<string, number[]>();
    lines.forEach((l, j) => {
      const text = lineString(l);
      byText.set(text, [...(byText.get(text) ?? []), j]);
    });
    const taken = new Set<number>();
    const fresh = new Map<string, number>();
    const covers = (shown?.covers ?? []).filter((c) => c.revision > drawn);
    for (const x of shapes) {
      const by = moved.find((m) => insideQuad(m.quad, lineCenter(x.line)))?.by ?? [0, 0];
      const along = by[0] * x.line.direction[0] + by[1] * x.line.direction[1];
      const across = by[0] * x.line.normal[0] + by[1] * x.line.normal[1];
      const [from, to] = [x.line.stops[0]!, x.line.stops[x.line.stops.length - 1]!];
      const j = (byText.get(lineString(x.line)) ?? []).find((j) => {
        const l = lines[j]!;
        return (
          !taken.has(j) &&
          Math.abs(l.baseline - (x.line.baseline + across)) < SAME_PLACE &&
          Math.abs(l.stops[0]! - (from + along)) < SAME_PLACE &&
          Math.abs(l.stops[l.stops.length - 1]! - (to + along)) < SAME_PLACE
        );
      });
      const born = shown?.fresh.get(x.key);
      if (j !== undefined) {
        taken.add(j);
        if (!touches(x.line, wiped) && !touches(lines[j]!, painted)) {
          // そのまま残る行：形の変わった版を引き継ぐ（ページの画に届いていれば、忘れる）
          if (born !== undefined && born > drawn) fresh.set(lineKey(lines[j]!), born);
          continue;
        }
        // 画の中の字に、消す・塗る飾りが掛かる：字が欠けないよう、この行も、消して描き直す（下で covers に入れる。
        // 前の編集で形の変わった行でも：その版の画が先に届けば、字は画の中にある）。かたまりごと送る行は、描き直しを
        // 待つ
        if (by[0] !== 0 || by[1] !== 0) return null;
        fresh.set(lineKey(lines[j]!), revision);
      }
      const glyphs = lineGlyphs(textBefore, x.line, this.display);
      // A display-only substitution may only erase exact contours. A missing
      // glyph in the old line must never erase the entire surrounding box.
      if (!glyphs && this.display && x.line.line.chars.some(i => textBefore.chars[i]?.font.standardGlyphName)) return null;
      covers.push({ born: born ?? since, revision, quad: lineQuad(x.line), glyphs });
    }
    if (covers.length > MAX_COVERS) return null;
    lines.forEach((l, j) => {
      if (!taken.has(j)) fresh.set(lineKey(l), revision);
    });
    const moves = [...(shown?.moves ?? []).filter((m) => m.revision > drawn), ...moved.map((m) => ({ revision, quad: m.quad, by: m.by, ...(m.stretch ? { stretch: m.stretch } : {}) }))];
    const marks = [...(shown?.marks ?? []).filter((m) => m.revision > drawn), ...changes.filter((x) => x.from.length + x.to.length > 0).map((x) => ({ revision, ...x, paper: x.paper.map((p) => p!) }))];
    return { page, since, fresh, covers, moves, marks };
  }

  /** 字をすべて消した段落に、打ち直す：消したことを取り消して、消した範囲を置き換える */
  private refill(pending: Pending & { kind: "emptied" }, text: string, similar = false): void {
    this.run = null;
    const step = this.done[this.done.length - 1];
    if (step && !this.recoveryMutation()) return;
    if (!step || !this.editor.undo()) return this.show(null);
    const page = this.page(pending.page);
    let result: EditResult | null = null;
    try {
      result = page ? page.edit(pending.from, pending.to, text, similar ? { similar: true } : {}) : null;
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
    }
    if (!result || result.refused || result.rejected.length > 0) {
      // 入れられなかった：消したままに戻す。書体にない字なら、字形を取り寄せて、もう一度
      const type3 = hasType3(page, pending.from.line);
      this.editor.redo();
      if (result && !result.refused) return this.supply(result, similar, type3, () => this.pending === pending, (allow) => this.refill(pending, text, allow));
      return this.set({ notice: this.say(!result ? CANNOT : refused(result)) });
    }
    this.done.pop();
    const after = this.page(pending.page);
    const at = result.position && after?.lines[result.position.line] && !after.lines[result.position.line]!.locked ? result.position : null;
    const selection = at ? caretAt(pending.page, at) : null;
    if (!result.changed) {
      // 同じ文に戻したケースも、直前の消した版が保存されていたら新しい未保存の変更。
      this.undone.push(step);
      this.pending=null;
      return this.set({selection,ghost:null,notice:null,dirty:true});
    }
    let ghost: Ghost | null = null;
    let next: Pending | null = null;
    if (result.open && result.anchor && after) {
      next = { kind: "open", page: pending.page, anchor: result.anchor, open: result.open };
      ghost = ghostAt(pending.page, after.lines[result.anchor.line]!, result.caret);
    }
    const trace=recordInput(this.done.at(-1)?.trace,page!,{from:pending.from,to:pending.to,text},{refill:step.trace});
    this.done.push({trace,before:step.before,after:next?null:selection,ghost,pending:next});
    this.undone.length = 0;
    this.pending = next;
    this.set({ selection: next ? null : selection, ghost, notice: this.told(result), dirty: true });
  }

  /**
   * A live proposal uses the same face lookup and parts as direct typing,
   * but the bytes are supplied only to the disposable draft. Never expose
   * face names or any part of this lookup to the recipient of the request.
   */
  selectionFonts(permitLocal:boolean,here:()=>void):SelectionFonts {
    const tried=new Set<string>(),loaded=new Set<string>();
    const permitSimilar=this.similar;
    return async (draft,result,similar)=>{
      here();
      if (!similar) {
        const names=(result.wantedFonts??[]).filter(name=>!tried.has(name));
        if (permitLocal && hasLocalFonts() && names.length) {
          names.forEach(name=>tried.add(name));
          const added=await this.addLocalFonts(names,draft).catch(()=>0);
          here();
          if (added>0) return false;
        }
        if (!permitSimilar || !this.similar) return null;
        draft.setSimilarIndex(similarFonts.fonts as readonly SimilarSignature[]);
        return true;
      }
      if (!permitSimilar || !this.similar) return null;
      const ids=(result.wantedSimilar??[]).filter(id=>!loaded.has(id));
      if (!ids.length) return null;
      const ready=await this.loadSimilar(ids,draft,loaded).catch(()=>false);
      here();
      return ready?true:null;
    };
  }

  /** A selection already composed and reopened on a separate sheet.
   * The normal application undo stack must own exactly one matching step. */
  acceptPaperSelection(before:Selection,text:string,install:()=>void):void {
    const page=this.page(before.page);
    if (!page || this.snapshot.selection!==before || this.pending) throw new Error("選択が変わりました。");
    const [from,to]=ordered(before);
    const trace=recordInput(this.done.at(-1)?.trace,page,{from,to,text});
    this.acceptPaperChange(before,trace,install,"選んだ1か所に反映しました。まだ保存していません。");
  }
  acceptMarks(input:{page:number;before:string;after:string},install:()=>void):void {
    const trace=recordAddition(this.done.at(-1)?.trace,input.page,input.before,input.after);
    this.acceptPaperChange(this.snapshot.selection,trace,install,"選んだ枠に書き足しました。まだ保存していません。");
  }
  private acceptPaperChange(before:Selection|null,trace:InputTrace|undefined,install:()=>void,text:string) {
    if(this.snapshot.readOnly)throw new Error(this.snapshot.readOnly.message);
    if (!this.recoveryMutation()) throw new Error("先に前の復旧用コピーを消してください。");
    install();
    this.run=null;
    this.pending=null;
    this.done.push({trace,before,after:null,ghost:null,pending:null});
    this.undone.length=0;
    this.set({selection:null,ghost:null,dirty:true,echo:null,notice:this.say(text,"info")});
  }

  // Core owns history. Keep no page snapshots in the stack: obtain the
  // actual before/after lines at traversal time, just as for a typed edit.
  private historyEcho(step: Step | undefined): (() => Echo | null) | undefined {
    const page = step?.echoPage;
    if (page === undefined) return;
    const before = this.editor.peek(page);
    if (!before) return;
    const revision = this.editor.revision;
    const shapes = before.lines.map(line => ({ key: lineKey(line), line }));
    const text = before.text;
    return () => {
      const after = this.editor.peek(page);
      if (!after) return null;
      const echo = timed("echo", () => this.echoed(page, revision, shapes, text, after, [], []));
      return echo && { ...echo, history: true };
    };
  }

  undo(): void {
    if (this.editor.canUndo && !this.recoveryMutation()) return;
    this.run = null;
    const preview = this.historyEcho(this.done.at(-1));
    if (!this.editor.undo()) return;
    const step = this.done.pop();
    if (step) this.undone.push(step);
    this.pending = null;
    const selection = this.valid(step?.before ?? null);
    this.set({ selection, ghost: null, notice: null, dirty: true, echo: selection && preview ? preview() : null });
  }

  redo(): void {
    if (this.editor.canRedo && !this.recoveryMutation()) return;
    this.run = null;
    const preview = this.historyEcho(this.undone.at(-1));
    if (!this.editor.redo()) return;
    const step = this.undone.pop();
    if (step) this.done.push(step);
    this.pending = step?.pending ?? null;
    const selection = this.valid(step?.after ?? null);
    this.set({ selection, ghost: step?.ghost ?? null, notice: null, dirty: true, echo: selection && preview ? preview() : null });
  }

  private pageRefs() {
    return this.doc.getPages().map(({ ref }) => ref ? ref.num + ":" + ref.gen : null);
  }

  private readonly written = new WeakSet<InputTrace>();

  /** 保存しても編集中の文書には古い付属情報がある。2回目以降の保存も Undo と同じ履歴から検査する。 */
  prepareSave(password = "") {
    if (this.snapshot.readOnly) throw new Error(this.snapshot.readOnly.message);
    if (this.busy) throw new Error("文字を準備中です。入力を確認してからもう一度保存してください。");
    // 本文編集用の履歴は、ページの移動・差し替え・追加を表さない。
    try {
      const pages = this.pageRefs();
      if (pages.length !== this.pageIds.length || pages.some((ref, i) => ref === null || ref !== this.pageIds[i])) {
        throw new RemovalMismatch();
      }
      const deleted = removals(this.done.at(-1)?.trace, index => this.page(index), this.written);
      return prepareTextSave(this.doc, deleted, { password });
    } catch (error) {
      if (error instanceof RemovalMismatch) throw error;
      // 不明な辞書キーや文字列を、解析エラー経由でも画面へ送らない。
      throw new Error("書き直した文書を確認できません。元のファイルは変更していません。");
    }
  }

  /** 版 revision を保存した（そのあとに編集していれば、まだ保存していない変更がある） */
  saved(revision: number, downloadStarted=false): void {
    if (this.editor.revision !== revision) return;
    if (!downloadStarted && !this.recoveryMutation()) return;
    // 保存境界を覚えても、打鍵や消去をまとめる取り消し単位（run）は切らない。
    const seen = new Set<number>();
    for (let t = this.done.at(-1)?.trace; t; t = t.previous) if (!seen.has(t.page)) {
      seen.add(t.page);
      this.written.add(t);
    }
    if(downloadStarted)this.set({downloadedRevision:revision});
    else this.set({dirty:false,downloadedRevision:undefined});
  }

  /**
   * パソコンに入っているフォント（Local Font Access。最初の1回はブラウザが許可を求める）のうち、名前が書体の名前と
   * 合うものを読み、字形の取り寄せ元に加える。使えるフォントの数を返す。同じ書体かどうか（版）は、core が確かめる。
   */
  private async addLocalFonts(names: readonly string[], target=this.editor): Promise<number> {
    const query = (globalThis as { queryLocalFonts?: (options?: { postscriptNames?: string[] }) => Promise<LocalFont[]> }).queryLocalFonts;
    if (!query) return 0;
    let fonts = await query.call(globalThis, { postscriptNames: [...names] });
    if (fonts.length === 0) {
      // PostScript の名前が書体の名前と違う（空白・記号を落としたなど）：すべてのフォントの名前で比べる
      const wanted = new Set(names.map(normalize));
      fonts = (await query.call(globalThis)).filter((f) => [f.postscriptName, f.fullName, f.family].some((n) => wanted.has(normalize(n))));
    }
    let added = 0;
    for (const f of fonts.slice(0, 16)) added += target.addFontSource(new Uint8Array(await (await f.blob()).arrayBuffer()));
    return added;
  }

  /** 同梱の似た書体を読み、編集器に渡す（src/edit/similar-fonts.json の id。配信先の fonts/ 以下）。どれか読めれば true */
  private async loadSimilar(ids: readonly string[], target=this.editor, loaded=this.loaded): Promise<boolean> {
    // 書体は土台と部分に分けて配ってある（vite.config.ts）：id は土台、"<id>#<番号>" はその書体の部分（core が頼む）
    const manifest = await this.similarParts();
    let ok = false;
    await Promise.all(
      ids.map(async (key) => {
        const hash = key.lastIndexOf("#");
        const [id, part] = hash < 0 ? [key, null] : [key.slice(0, hash), Number(key.slice(hash + 1))];
        const entry = similarFonts.fonts.find((f) => f.id === id);
        const where = manifest?.fonts[id];
        if (!entry || !where) return;
        const res = await fetch(`${import.meta.env.BASE_URL}fonts/${where.dir}/${part === null ? "base" : part}.ttf`);
        if (!res.ok) return;
        const data = new Uint8Array(await res.arrayBuffer());
        if (part === null ? target.addSimilarFont(id, entry.name, data, where.parts) : target.addSimilarPart(id, part, data)) {
          loaded.add(key);
          ok = true;
        }
      }),
    );
    return ok;
  }

  /** 同梱の書体の、置き場と部分の一覧（fonts/parts.json。1度だけ読む） */
  private partsList: Promise<{ readonly fonts: Readonly<Record<string, { readonly dir: string; readonly parts: readonly number[] }>> } | null> | null = null;
  private similarParts() {
    this.partsList ??= fetch(`${import.meta.env.BASE_URL}fonts/parts.json`).then(
      (res) => (res.ok ? res.json() : null),
      () => null,
    );
    return this.partsList;
  }

  /** 選択が、今のページの行に当たるか（当たらなければ null） */
  private valid(sel: Selection | null): Selection | null {
    const page = sel && this.page(sel.page);
    if (!sel || !page) return null;
    for (const at of [sel.anchor, sel.focus]) {
      const line = page.lines[at.line];
      if (!line || line.locked || at.index > line.elements.length) return null;
    }
    return sel;
  }
}

/** 点 at（ベースラインの上）に立つキャレット。高さと向きは、行 line のもの */
function ghostAt(page: number, line: EditableLine, at: Vector): Ghost {
  const s = at[0] * line.direction[0] + at[1] * line.direction[1];
  const t = at[0] * line.normal[0] + at[1] * line.normal[1];
  return { page, top: PageEditor.point(line, s, t - line.ascent), bottom: PageEditor.point(line, s, t + line.descent) };
}

/** Local Font Access のフォント（使う分だけ） */
interface LocalFont {
  readonly postscriptName: string;
  readonly fullName: string;
  readonly family: string;
  blob(): Promise<Blob>;
}

/** 手の空いたときに呼ぶ（requestIdleCallback。なければ、少し後で） */
function idle(run: () => void): void {
  const request = (globalThis as { requestIdleCallback?: (run: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
  if (request) request.call(globalThis, run, { timeout: 2000 });
  else setTimeout(run, 200);
}

const hasLocalFonts = () => typeof (globalThis as { queryLocalFonts?: unknown }).queryLocalFonts === "function";
/** 名前の比べ方：英数字だけ、小文字で */
const normalize = (name: string) => name.replace(/[^A-Za-z0-9]/g, "").toLowerCase();

/**
 * 似た書体で補った知らせ。手本の字との形の違いが大きいとき（16/1000 em 以上：コーパスで本物との違いが平均 25/1000 em）は、
 * 形が違って見えうることも書く。アクセントだけを似た書体から取った字（é の e は元の書体）は、そう書く
 */
function similarNotice(used: readonly { readonly char: string; readonly typeface: string; readonly difference: number; readonly accentOnly?: boolean }[]): string {
  const chars = (list: typeof used) => list.map((u) => `「${u.char}」`).join("");
  const typefaces = (list: typeof used) => [...new Set(list.map((u) => u.typeface))].join("・");
  const whole = used.filter((u) => !u.accentOnly);
  const accent = used.filter((u) => u.accentOnly);
  const rough = whole.some((u) => u.difference >= 0.016);
  return [
    whole.length > 0 ? `${chars(whole)}は、この書体に字形がないため、似た書体（${typefaces(whole)}）の形を合わせて補いました。${rough ? "形が少し違って見えることがあります。" : ""}` : "",
    accent.length > 0 ? `${chars(accent)}は、この書体にアクセントの字形がないため、似た書体（${typefaces(accent)}）のアクセントを形を合わせて付けました。` : "",
  ].join("");
}

function missing(chars: readonly string[], similar: boolean): string {
  const shown = chars.slice(0, 8).map((c) => `「${c}」`).join("");
  const why = similar ? "同じ書体のフォントが文書の中にもこのパソコンにも見つからず、似た書体にもその字がありませんでした" : "同じ書体のフォントが、文書の中にもこのパソコンにも見つかりませんでした";
  return `この行の書体には${shown}${chars.length > 8 ? "など" : ""}の字形がないため、入力できません（${why}）。`;
}
