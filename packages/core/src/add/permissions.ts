import type { PdfDocument } from "../document";
import { isSigned } from "../signature";
import { check } from "./primitives";

export function checkDocument(doc: PdfDocument): void {
  check(!doc.needsPassword && !doc.securityError && (!doc.isEncrypted || doc.security?.hasKey),
    "暗号を解除できないため書き足せません。", "locked");
  // 署名の決め方は src/signature.ts（個人情報の消去・通常の編集と同じ）
  check(!isSigned(doc), "電子署名または時刻印があります。書き直すと検証できなくなるため書き足せません。", "signed");
}
