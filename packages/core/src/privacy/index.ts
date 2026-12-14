// 通常の編集・保存と混同しない、削除後の再検査付きの書き直し。
import { PdfDocument, type ChangeMark, type SaveOptions } from "../document";
import { PdfError } from "../errors";
import { findStartxref, readXrefSection } from "../xref";
import { fields, remainder } from "./fields";
import { content, checkPositions } from "./content";
import { Scan, textEditRestriction } from "./graph";
export { textEditRestriction } from "./graph";
import { metadata } from "./metadata";
import type { RemovalAudit, RemovalLocation, TextRemoval } from "./report";
export type { RemovalArea, RemovalAudit, RemovalDoubt, RemovalLocation, TextRemoval } from "./report";

function inspect(doc: PdfDocument, removed: readonly TextRemoval[]): Scan {
  const scan = new Scan(doc, removed);
  fields(scan);
  content(scan);
  metadata(scan);
  remainder(scan);
  return scan;
}

function findings(scan: Scan): RemovalAudit {
  const { scope, pages, hidden, visible, unverified } = scan.report;
  return { scope, pages, hidden, visible, unverified };
}

/** 変更中の版で調べるだけ。前の版のバイト列や、既に届かなくなったオブジェクトは調べない。 */
export function auditRemovedText(doc: PdfDocument, removed: readonly TextRemoval[]): RemovalAudit {
  return findings(inspect(doc, removed));
}

export interface RemovalSaveOptions extends SaveOptions {
  /** 暗号化文書を保存後に読み直すためのパスワード。 */
  password?: string;
  /** 確認が必要なときも、内容が残っているおそれのある検討用のコピーを要求する。 */
  includeReviewCopy?: boolean;
}

export type RemovalResult = {
  /** 一緒に取り除いた場所と、保存した版の検査結果。 */
  removed: readonly RemovalLocation[];
  audit: RemovalAudit;
} & (
  | { status: "text-checked"; bytes: Uint8Array }
  | { status: "review"; reviewCopy?: Uint8Array }
);

/**
 * 取り消されていない変更前の文を渡す。消した場所と同じ非表示の文を取り除いた
 * 新しい版を作り、再度開いて調べる。編集中の記録・Undo には反映しない。
 * text-checked は調べた文字列についての結果に限る。画像・描画からの復元等の保証ではない。
 * 確認を要する場合は既定でファイルを返さない。例外時も通常の保存で代用しないこと。
 */
export function rewriteAfterRemoval(doc: PdfDocument, removed: readonly TextRemoval[],
  options: RemovalSaveOptions = {}): RemovalResult {
  return prepareRemovalRewrite(doc,removed,options).result;
}

/** Internal proof for a transaction which will install exactly this cleaned
 * object mark in the editor's history. Never changes the passed document. */
export function prepareRemovalRewrite(doc: PdfDocument, removed: readonly TextRemoval[],
  options: RemovalSaveOptions = {}): { result:RemovalResult; mark:ChangeMark } {
  const scan = inspect(doc, removed);
  if (scan.signed || !doc.mayModify || doc.recovered || scan.invalidTree) {
    throw new PdfError("cannot rewrite a signed, protected, malformed or recovered document after removal");
  }
  const mark = doc.changeMark();
  let bytes: Uint8Array, reviewed:ChangeMark;
  try {
    scan.apply();
    reviewed=doc.changeMark();
    bytes = doc.rewrite({ randomBytes: options.randomBytes });
  } finally {
    doc.restoreChanges(mark);
  }

  // §7.5.6 増分保存でないことと、今の版に残っていないことは別の検査。
  const xref = findStartxref(bytes);
  if (xref === null || readXrefSection(bytes, xref).trailer.get("Prev") !== undefined) {
    throw new PdfError("previous revisions may remain");
  }
  const next = PdfDocument.load(bytes, { password: options.password, maxOutput: doc.maxOutput });
  if (next.recovered || next.needsPassword || next.isEncrypted !== doc.isEncrypted ||
      next.getPages().length !== scan.pages.length) throw new PdfError("cannot verify rewritten document");
  checkPositions(scan, next);
  const after = inspect(next, removed);
  if (after.invalidTree || next.recovered) throw new PdfError("unverified rewritten page tree");
  for (const problem of scan.report.unverified) after.report.add(problem.reason, problem);
  const audit = findings(after);
  const result = { removed: scan.report.hidden, audit };
  if (audit.hidden.length || audit.visible.length || audit.unverified.length) {
    // JavaScript からの呼び出しでも、文字列 "false" などを同意と解釈しない。
    const pending:RemovalResult=options.includeReviewCopy === true
      ? { ...result, status: "review", reviewCopy: bytes }
      : { ...result, status: "review" };
    return {result:pending,mark:reviewed};
  }
  return {result:{ ...result, status: "text-checked", bytes },mark:reviewed};
}

/** File-save candidate, never used for live display. Unresolved evidence stays
 * blocked; visible repetitions or genuinely unreadable media require consent. */
export type TextSavePlan =
  | { status:"ready"; bytes:Uint8Array; removed:readonly RemovalLocation[]; audit:RemovalAudit|null }
  | { status:"blocked"; audit:RemovalAudit }
  | { status:"confirm"; acceptNotices:()=>Uint8Array; removed:readonly RemovalLocation[]; audit:RemovalAudit };
export function prepareTextSave(doc:PdfDocument,removed:readonly TextRemoval[],
  options:SaveOptions & {password?:string}={}):TextSavePlan {
  if (!removed.length) {
    if (textEditRestriction(doc)) throw new PdfError("cannot rewrite this document");
    return {status:"ready",bytes:doc.rewrite({randomBytes:options.randomBytes}),removed:[],audit:null};
  }
  const {result}=prepareRemovalRewrite(doc,removed,{...options,includeReviewCopy:true});
  if(result.status==="text-checked")return {...result,status:"ready"};
  const {audit}=result;
  if (audit.hidden.length||audit.unverified.some(x=>x.target!==undefined||
    (x.reason!=="uninspected"&&x.reason!=="uncertain-text"&&x.reason!=="unknown-encoding"))||!result.reviewCopy) {
    return {status:"blocked",audit};
  }
  const bytes=result.reviewCopy;
  return {status:"confirm",audit,removed:result.removed,acceptNotices:()=>bytes};
}
