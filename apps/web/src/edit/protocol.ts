// 画面の流れ（main thread）と、文書を持つ流れ（worker.ts）の間のやりとり。文書の読み込み・解析・編集・書き出しは
// すべて worker で行い、画面の流れは、ページの写し（PageViewData）と編集の状態（Snapshot）を受け取って描くだけ
// （画面を固まらせない：docs/decisions.md 2026-12-07）。
import type { PaperFrame, CaretPalette, EditableLine, PageViewData, RemovalAudit } from "@pdf-editor/core";
import type { SnapshotUpdate } from "./snapshot-update";

/** 保存と同じ書き直しで描く版。書き直す途中に xref の復旧が必要になれば
 * 開いた直後のページ木と同じとは限らず、寸法は全紙を測り直す。 */
export interface DisplayBytes {
  readonly data: Uint8Array;
  readonly revision: number;
  readonly writeMs?: number;
  readonly sameTree?: boolean;
}

/** 開いた文書のこと（App の見出しに出す） */
export interface DocInfo {
  readonly version: string | null;
  /** 元の原稿がありそうな場合。再編集の許可は原稿専用workerが照合して決める。 */
  readonly authorSource?: boolean;
  /** ページ（ページのオブジェクトの番号）。ページ木が読めなければ null */
  readonly pages: readonly PaperFrame[] | null;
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
export interface SentView extends Omit<PageViewData, "lines"> {
  readonly lines: readonly (EditableLine | number)[];
  readonly version: number;
  readonly base: number | null;
}

/** EditSession の、画面から呼ぶ操作（worker でそのまま呼ぶ） */
export type SessionCall =
  | { readonly method: "press"; readonly args: [page: number, point: readonly [number, number], reach: number, mode: "caret" | "extend" | "word" | "paragraph"] }
  | { readonly method: "drag"; readonly args: [page: number, point: readonly [number, number]] }
  | { readonly method: "clear"; readonly args: [] }
  | { readonly method: "notify"; readonly args: [text: string] }
  | { readonly method: "move"; readonly args: [step: 1 | -1, extend: boolean, unit: "element" | "word"] }
  | { readonly method: "moveToEdge"; readonly args: [edge: "start" | "end", extend: boolean] }
  | { readonly method: "moveLine"; readonly args: [step: 1 | -1, extend: boolean] }
  | { readonly method: "selectParagraph"; readonly args: [] }
  | { readonly method: "insert"; readonly args: [text: string] }
  | { readonly method: "remove"; readonly args: [step: 1 | -1, unit: "element" | "word"] }
  | { readonly method: "undo"; readonly args: [] }
  | { readonly method: "redo"; readonly args: [] }
  | { readonly method: "saved"; readonly args: [revision: number, downloadStarted?: boolean] }
  | { readonly method: "unshown"; readonly args: [revision: number] };

/** 返事まで文書を離れると失われうる操作。下見・選択を動かすことは含めない。 */
export function canChangePaper(method: SessionCall["method"]): boolean {
  return method === "insert" || method === "remove" || method === "undo" || method === "redo";
}

/** 検査の結果。対象の文字そのものや未確認のバイト列を画面へ渡さない。 */
export type PreparedSave = { readonly revision: number; readonly audit: RemovalAudit | null; readonly removed: number } & (
  | { readonly status: "blocked" }
  | { readonly status: "confirm"; readonly token: number }
  | { readonly status: "ready"; readonly data: Uint8Array }
);

/** 画面 → worker。id のあるものには、同じ id で答える */
export type ToWorker =
  | { readonly type:"recoveryEnable"; readonly id:number; readonly passphrase:string }
  | { readonly type:"recoveryDisable"; readonly id:number }
  | { readonly type:"recoveryRead"; readonly id:number; readonly source:Uint8Array<ArrayBuffer>; readonly passphrase:string }
  | { readonly type:"recoveryDiscard"; readonly id:number }
  | { readonly type:"findPaper"; readonly id:number; readonly page:number; readonly revision:number; readonly query:string; readonly limit:number }
  | { readonly type:"findLocation"; readonly id:number; readonly hit:import("@pdf-editor/core").SearchMatch; readonly revision:number; readonly query:string; readonly select:boolean; readonly keepPlace?:true }
  | { readonly type:"cancelFindSelection"; readonly id:number }
  | { readonly type:"pageMarks"; readonly id:number; readonly command:import("./page-marks").MarkCommand }
  | { readonly type:"paperTransfer"; readonly id:number; readonly command:import("./paper-transfer").Command }
  | { readonly type: "blank"; readonly id: number }
  | { readonly type: "load"; readonly id: number; readonly data: Uint8Array; readonly localFonts: boolean }
  | { readonly type: "unlock"; readonly id: number; readonly password: string }
  /** 編集を始める（字を読む表を読み込み、EditSession を作る） */
  | { readonly type: "start"; readonly id: number; readonly similar: boolean }
  /** 描く・保存するバイト列（前の版を残さない書き直し） */
  | { readonly type: "render"; readonly id: number }
  | { readonly type:"save"; readonly id:number; readonly accept?:number }
  | { readonly type:"cancelSave"; readonly token:number }
  /** ページの写しを頼む（full：前の写しとの違いでなく、すべての行を） */
  | { readonly type: "page"; readonly index: number; readonly full?: boolean }
  | { readonly type: "mathCopy"; readonly id: number; readonly revision: number; readonly page: number; readonly range: import("@pdf-editor/core").MathSelection }
  | { readonly type: "similar"; readonly value: boolean }
  /** どの紙が届いたかを、操作と同じ順で伝える。編集の状態や選択を変えないので、番号や返事は要らない。 */
  | { readonly type: "rendered"; readonly page: number; readonly revision: number }
  /** EditSession の操作。seq は送った順の番号（worker は、どこまで行ったかを snapshot・ack で返す） */
  | ({ readonly type: "call"; readonly seq: number } & SessionCall)
  /** パソコンのフォントの問い合わせへの答え（localFonts の要求に） */
  | { readonly type: "localFonts"; readonly id: number; readonly fonts: readonly LocalFontInfo[] | null }
  | { readonly type: "localFontData"; readonly id: number; readonly data: ArrayBuffer | null };

/** worker → 画面 */
export type FromWorker =
  | { readonly type:"recoveryStatus"; readonly state:"waiting"|"ready"|"unavailable" }
  | { readonly type: "reply"; readonly id: number; readonly value: unknown; readonly error?: string }
  /**
   * 編集の状態が変わった。views は、画面に要るページ（キャレット・映しのあるページ）の、新しくなった写し。stale は、
   * 前に送った写しが古くなったページ（文書・読み方・覚えた隙間が変わった）：画面が、要るときに取り直す
   */
  | SnapshotUpdate & {
      readonly type: "snapshot";
      /** 小さく安く書ける版だけ、描画用の書き出しも状態と一緒に渡す。 */
      readonly display?: Uint8Array;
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
  | { readonly type: "view"; readonly view: SentView | null; readonly index: number }
  /** 計測の印（worker の時計の、ページを開いた時刻からの ms） */
  | { readonly type: "measure"; readonly name: string; readonly start: number; readonly end: number }
  /** パソコンのフォントを問い合わせる（Local Font Access は画面の流れにしかない） */
  | { readonly type: "localFonts"; readonly id: number; readonly postscriptNames: readonly string[] | null }
  | { readonly type: "localFontData"; readonly id: number; readonly index: number };

/** 図の送りを試さなかった見本は、行内に幅が足りるときにだけ使う。 */
export type TypingPalette = CaretPalette & {
  readonly inlineOnly?: true;
  /** 画面のためにだけ輪郭を用意した書体：未確認の字や仮の書体まで予測しない。 */
  readonly exactOnly?: true;
};

export interface LocalFontInfo {
  readonly postscriptName: string;
  readonly fullName: string;
  readonly family: string;
  /** 画面の側で持っているフォントの番号（中身は localFontData で取り寄せる） */
  readonly index: number;
}
