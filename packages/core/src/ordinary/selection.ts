import type { PageEditor, EditResult } from "../edit/editor";
import type { Position } from "../edit/paragraph";

/** Browser input, keyboard and local proposals all use the same edit. A break
 * means a paragraph, not a glyph in some guessed replacement typeface. */
export function typedText(s: string): string {
  return s.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/[\t\v\f]/g, " ");
}

export type PdfSelectionChange =
  | { from: Position; to: Position; text: string }
  | { at: Position; erase: 1 | -1 };

export function changePdfSelection(page: PageEditor, change: PdfSelectionChange, similar=false): EditResult {
  return "at" in change ? page.erase(change.at,change.erase)
    : page.edit(change.from,change.to,typedText(change.text),similar ? {similar:true} : {});
}
