// 画面の流れ（main thread）と、文書を持つ流れ（worker.ts）の間のやりとり。文書の読み込み・解析・編集・書き出しは
// すべて worker で行い、画面の流れは、ページの写し（PageViewData）と編集の状態（Snapshot）を受け取って描くだけ
// （画面を固まらせない：docs/decisions.md 2026-12-07）。
import type { CaretPalette, EditableLine, PageViewData } from "@pdf-editor/core";
import type { CutSource, Snapshot } from "./session";

/**
 * 文書のページ（ページ木の順）の1つ：ページのオブジェクトの番号と、元のページ（0 から。編集の単位）の何枚目か。
 * sheet が 0 なら元のページ、1 からは、収まらない分を載せた続きのページ（core の DocumentEditor.documentPages）
 */
export interface DocPage {
  readonly ref: { readonly num: number; readonly gen: number } | null;
  readonly page: number;
  readonly sheet: number;
}

/** 開いた文書のこと（App の見出しに出す） */
export interface DocInfo {
  readonly version: string | null;
  /** 元の原稿がありそうな場合。再編集の許可は原稿専用workerが照合して決める。 */
  readonly authorSource?: boolean;
  /** ページ（ページのオブジェクトの番号）。ページ木が読めなければ null */
  readonly pages: readonly DocPage[] | null;
  readonly recovered: boolean;
  readonly isEncrypted: boolean;
  readonly securityError: string | null;
  readonly needsPassword: boolean;
  readonly security: { readonly revisionNumber: number; readonly isOwner: boolean } | null;
}

/**
 * 送るページの写し。行は、同じページの前に送った写し（版 base）に同じ行があれば、その番号で示す（1字打つたびに
 * 変わるのは段落の行だけ：大きなページの、ほかの行を送り直さない）。base がなければ、すべての行を送る
 */
export interface ViewData extends PageViewData {
  /**
   * 映しの字を確かめて描けるか（text-only.ts の surface）：single は字だけの一行のページ、text は字だけの小さなページで
   * 行が離れている、behind は行の字の後ろにだけ図・画像がある（行の字を除いた画を下地にして確かめる：row-ink.ts）、
   * obstructed は手前のもの・切り抜きなどが行に掛かる。undefined は、どれとも決めていない
   */
  readonly surface?: "single" | "text" | "behind" | "obstructed";
}

export interface SentView extends Omit<ViewData, "lines"> {
  readonly lines: readonly (EditableLine | number)[];
  readonly version: number;
  readonly base: number | null;
}

/** EditSession の、画面から呼ぶ操作（worker でそのまま呼ぶ） */
export type SessionCall =
  | { readonly method: "press"; readonly args: [page: number, point: readonly [number, number], reach: number, mode: "caret" | "extend" | "word" | "paragraph", sheet?: number] }
  | { readonly method: "drag"; readonly args: [page: number, point: readonly [number, number], sheet?: number] }
  | { readonly method: "clear"; readonly args: [] }
  | { readonly method: "notify"; readonly args: [text: string] }
  | { readonly method: "move"; readonly args: [step: 1 | -1, extend: boolean, unit: "element" | "word"] }
  | { readonly method: "moveToEdge"; readonly args: [edge: "start" | "end", extend: boolean] }
  | { readonly method: "moveLine"; readonly args: [step: 1 | -1, extend: boolean] }
  | { readonly method: "selectParagraph"; readonly args: [] }
  | { readonly method: "insert"; readonly args: [text: string] }
  | { readonly method: "remove"; readonly args: [step: 1 | -1, unit: "element" | "word", copied?: CutSource] }
  | { readonly method: "acceptSignature"; readonly args: [] }
  | { readonly method: "declineSignature"; readonly args: [] }
  | { readonly method: "fill"; readonly args: [name: string, value: import("@pdf-editor/core").FieldValue] }
  | { readonly method: "undo"; readonly args: [] }
  | { readonly method: "redo"; readonly args: [] }
  | { readonly method: "saved"; readonly args: [revision: number] }
  | { readonly method: "rendered"; readonly args: [page: number, revision: number, sheet?: number] }
  | { readonly method: "unshown"; readonly args: [revision: number] };

/** 返事まで文書を離れると失われうる操作。下見・選択を動かすことは含めない。 */
export function canChangePaper(method: SessionCall["method"]): boolean {
  return method === "insert" || method === "remove" || method === "fill" || method === "undo" || method === "redo" || method === "acceptSignature";
}

/** render の答え：描くバイト列と、その版・中身の版（Snapshot.content）・その文書のページ（編集で、続きのページが増え・減りする） */
export interface Rendered {
  readonly data: Uint8Array;
  readonly revision: number;
  readonly content: number;
  readonly pages: readonly DocPage[] | null;
}

/** 画面 → worker。id のあるものには、同じ id で答える */
export type ToWorker =
  /** 復旧用コピー（docs/recovery.md）：有効にする・やめて消す・元のPDFと照合して読む・消す */
  | { readonly type: "recoveryEnable"; readonly id: number }
  | { readonly type: "recoveryDisable"; readonly id: number }
  | { readonly type: "recoveryRead"; readonly id: number; readonly source: Uint8Array<ArrayBuffer> }
  | { readonly type: "recoveryDiscard"; readonly id: number }
  | { readonly type: "load"; readonly id: number; readonly data: Uint8Array; readonly localFonts: boolean }
  | { readonly type: "unlock"; readonly id: number; readonly password: string }
  /** 編集を始める（字を読む表を読み込み、EditSession を作る） */
  | { readonly type: "start"; readonly id: number; readonly similar: boolean; readonly toldSimilar?: boolean }
  /** 描画用：編集の途中なら、書ける所までの版でよい。 */
  | { readonly type: "render"; readonly id: number }
  /**
   * 利用者の保存用：先に送られた編集が終わっていなければ書き出さない（pendingInput）。署名の生きている文書を直して
   * いなければ書き直さず、原本のバイト列を返す（unchanged）
   */
  | { readonly type: "save"; readonly id: number }
  /** 実際に開いたバイト列の照合用。上書きするときにだけ調べる。 */
  | { readonly type: "originalHash"; readonly id: number }
  /** ページの文（EditSession.pageText）。先に送った操作を行ってから読む */
  | { readonly type: "pageText"; readonly id: number; readonly index: number }
  /** 記入欄の一覧（EditSession.fields）。先に送った操作を行ってから読む */
  | { readonly type: "fields"; readonly id: number; readonly page?: number }
  /** つないだ AI の直接編集の1回の依頼（順に直し、1回で取り消せる。答えは AiEdited） */
  | { readonly type: "aiEdit"; readonly id: number; readonly edits: readonly AiEdit[]; readonly by?: string }
  /** AI の1回の依頼を提案として帳面に載せる（文書は変えない。答えは { request, ids } か { refused }） */
  | { readonly type: "aiPropose"; readonly id: number; readonly by: string; readonly edits: readonly AiEdit[] }
  /** 提案を反映する（並んだ順に、1つの取り消しの単位で。答えは AiEdited） */
  | { readonly type: "proposalAccept"; readonly id: number; readonly ids: readonly number[] }
  /** 提案を捨てる（ids か、依頼 request のまだ残っているもの。答えは外した数） */
  | { readonly type: "proposalDrop"; readonly id: number; readonly ids?: readonly number[]; readonly request?: number }
  /** 提案の行方（答えは ProposalState の並び） */
  | { readonly type: "proposalStates"; readonly id: number; readonly ids: readonly number[] }
  /** AI の直しの取り消し（版 revision のあとに何も直していないときだけ。答えは boolean） */
  | { readonly type: "aiUndo"; readonly id: number; readonly revision: number }
  /** ページの写しを頼む（full：前の写しとの違いでなく、すべての行を） */
  | { readonly type: "page"; readonly index: number; readonly full?: boolean }
  | { readonly type: "mathCopy"; readonly id: number; readonly revision: number; readonly page: number; readonly range: import("@pdf-editor/core").MathSelection }
  | { readonly type: "similar"; readonly value: boolean }
  /** IME の変換が始まった（文書は変えない：和文の似た書体を先に読む。EditSession.readAheadComposing） */
  | { readonly type: "composing" }
  /** EditSession の操作。seq は送った順の番号（worker は、どこまで行ったかを snapshot・ack で返す） */
  | ({ readonly type: "call"; readonly seq: number } & SessionCall)
  /** パソコンのフォントの問い合わせへの答え（localFonts の要求に） */
  | { readonly type: "localFonts"; readonly id: number; readonly fonts: readonly LocalFontInfo[] | null }
  | { readonly type: "localFontData"; readonly id: number; readonly data: ArrayBuffer | null };

/** worker → 画面 */
export type FromWorker =
  /** 復旧用コピーの様子：最新の入力を待っている・今の版を残した・この版は残せない */
  | { readonly type: "recoveryStatus"; readonly state: RecoveryState }
  | { readonly type: "reply"; readonly id: number; readonly value: unknown; readonly error?: string }
  /**
   * 編集の状態が変わった。views は、画面に要るページ（キャレット・映しのあるページ）の、新しくなった写し。stale は、
   * 前に送った写しが古くなったページ（文書・読み方・覚えた隙間が変わった）：画面が、要るときに取り直す
   */
  | {
      readonly type: "snapshot";
      readonly snapshot: Snapshot;
      /** 小さく安く書ける版だけ、描画用の書き出しも状態と一緒に渡す。 */
      readonly display?: Uint8Array;
      /** display の文書のページ（Rendered.pages） */
      readonly pages?: readonly DocPage[] | null;
      readonly views: readonly SentView[];
      readonly stale: readonly number[];
      readonly seq: number;
    }
  /**
   * 操作 seq までを行った状態の、キャレット（選択が1点）で打つ字の見本（画面が、打った字を先に映すのに使う：
   * predict.ts）。なければ null。編集の状態（snapshot）を送ったあとで作って送る（作るのに、字の多いページで 0.01 秒ほど）
   */
  | { readonly type: "palette"; readonly seq: number; readonly palette: TypingPalette | null }
  /** 操作 seq までを行った（編集の状態は変わらなかった） */
  | { readonly type: "ack"; readonly seq: number }
  /**
   * 紙面を変えうる操作を受けた後、溜めた操作をすべて行い終えた（字形の取り寄せ・AI の直しの途中でもない）。seq までの
   * 入力は、もう編集の状態（dirty）に表れている。画面が、答えを待つ入力も未保存として守るのに使う（DocWorker.unsaved）
   */
  | { readonly type: "settled"; readonly seq: number }
  | { readonly type: "view"; readonly view: SentView | null; readonly index: number }
  /** 計測の印（worker の時計の、ページを開いた時刻からの ms） */
  | { readonly type: "measure"; readonly name: string; readonly start: number; readonly end: number }
  /** パソコンのフォントを問い合わせる（Local Font Access は画面の流れにしかない） */
  | { readonly type: "localFonts"; readonly id: number; readonly postscriptNames: readonly string[] | null }
  | { readonly type: "localFontData"; readonly id: number; readonly index: number };

/** 図の送りを試さなかった見本は、行内に幅が足りるときにだけ使う。 */
export type TypingPalette = CaretPalette & { readonly inlineOnly?: true };

export interface LocalFontInfo {
  readonly postscriptName: string;
  readonly fullName: string;
  readonly family: string;
  /** 画面の側で持っているフォントの番号（中身は localFontData で取り寄せる） */
  readonly index: number;
}

export type RecoveryState = "waiting" | "ready" | "unavailable";

/** AI の直しの1か所：ページ（0 から）の文の find の occurrence 番目（1 から。なければ、ちょうど1つのとき）を replace に */
export type AiEdit = import("./session").AiChange;

/**
 * AI の依頼の結果。applied 個を直した（1回で取り消せる）。refused は、直せずに止まった所（index 番目の直し）と理由：
 * 見つからない・いくつもある（count）・字の途中・直す側が断った（reason は人に見せた知らせ）・この文書は直させない
 */
export interface AiEdited {
  readonly applied: number;
  readonly revision: number;
  readonly refused?: { readonly index: number; readonly code: string; readonly count?: number; readonly reason?: string };
  /** 注意の要る直し（index 番目）から後を、直さずに提案に回した（直接編集でも。reason は注意の中身） */
  readonly proposed?: { readonly index: number; readonly request: number; readonly ids: readonly number[]; readonly reason: string };
  /** 直した所（index 番目）ごとの、組み直しが何をしたか（字を入れ替えただけの直しは載せない） */
  readonly effects?: readonly { readonly index: number; readonly effect: import("./session").EditEffect }[];
}
