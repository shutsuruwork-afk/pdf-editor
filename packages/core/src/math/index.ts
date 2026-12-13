// 数式のコピーは選択範囲を読むだけ。編集器に変更・履歴を積まず、再保存も原稿の復元もしない。
import type { DocumentEditor } from "../edit/editor";
import { reduceBars } from "./bars";
import { compose, proseLine } from "./group";
import { CannotRead, Reading, type MathCopy, type MathSelection } from "./model";
import { render } from "./rows";
import { selected } from "./selection";
export type { MathCaution, MathCopy, MathFailure, MathSelection, MathSpot } from "./model";

/** PDF の利用者権限（§7.6.4.2 表 22 bit 5）。変更・アクセシビリティの許可とは独立。 */
export function copyMath(editor: DocumentEditor, page: number, selection: MathSelection): MathCopy {
  const doc = editor.doc;
  if (doc.needsPassword || doc.securityError || doc.isEncrypted && !doc.security?.allows(5)) return { status: "unavailable", reason: "permission" };
  if (!Number.isInteger(page) || page < 0 || page >= doc.getPages().length) return { status: "unavailable", reason: "selection" };
  const read = new Reading();
  try {
    const { atoms, bars } = selected(editor.page(page), selection, read);
    if (!bars.length && proseLine(atoms)) throw new CannotRead("prose");
    const formed = compose(atoms, read);
    const parts = reduceBars(formed, bars, read, (items) => render(items, read, 1));
    const latex = render(parts, read).tex;
    if (latex.length > 8192) throw new CannotRead("complex");
    if (atoms.length > 2 && !bars.length && atoms.every((a) => a.kind === "roman" || /^[0-9.,]$/.test(a.tex)) &&
        !atoms.some((a) => Math.abs(a.base - atoms[0]!.base) > a.em * 0.11)) throw new CannotRead("prose");
    if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(latex)) read.cautions.add("notation");
    if (!/[+*/=<>^_\\]/.test(latex)) {
      const call = /^[A-Za-z]\([A-Za-z0-9](?:,[A-Za-z0-9])*\)$/.test(latex);
      if (!call && atoms.length > 2 && !atoms.some((a) => a.kind === "letter") && !/[A-Za-z0-9]-[A-Za-z0-9]/.test(latex)) throw new CannotRead("prose");
      read.cautions.add("notation");
    }
    const cautions = [...read.cautions];
    const area = selection.kind === "box" ? selection.box : editor.page(page).bounds;
    const spots = read.spots.map(({ concern, box: [x, y, r, t] }) => ({
      concern, box: [Math.max(x, area[0]), Math.max(y, area[1]), Math.min(r, area[2]), Math.min(t, area[3])] as const,
    })).filter(({ box }) => box[0] <= box[2] && box[1] <= box[3]);
    return { status: cautions.length ? "review" : "ready", latex, cautions, spots };
  } catch (err) {
    if (err instanceof CannotRead) return { status: "unavailable", reason: err.reason };
    throw err;
  }
}
