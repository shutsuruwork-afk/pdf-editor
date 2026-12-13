import type { PdfDocument } from "../document";
import { PdfDict } from "../objects";

/** A routing hint only. Never trust, parse, or edit the private source until
 * AuthorSession.open has independently rebuilt and verified the entire PDF. */
export function hasAuthorSource(doc: PdfDocument): boolean {
  if (doc.isEncrypted) return false;
  try {
    const info = doc.resolve(doc.catalog?.get("PieceInfo"));
    return info instanceof PdfDict && info.get("PDFEditor") !== undefined;
  } catch {
    // An unreadable vendor-specific entry cannot prevent ordinary PDF viewing.
    return false;
  }
}
