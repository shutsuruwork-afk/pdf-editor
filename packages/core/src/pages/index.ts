import { select } from "./select";
import { install, leaves, sameOrder } from "./tree";
import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { inherited } from "../text/extract";
import { changed, checkIndex, indices, input, write, type PageOperationOptions } from "./common";

export type { PageOperationOptions } from "./common";

/**
 * 指定したページ（0始まり）を、今の向きから時計回りに回す。角度は90の倍数（負も可）。
 * §7.7.3.3：/Rotate だけを変える。描く命令・注釈の座標や、同じ親を持つ別のページは変えない。
 */
export function rotatePages(
  doc: PdfDocument, selection: readonly number[], degrees: number, options: PageOperationOptions = {},
): Uint8Array {
  if (!Number.isSafeInteger(degrees) || degrees % 90 !== 0) throw new PdfError("rotation must be a multiple of 90");
  const source = input(doc, options);
  const { pages } = source;
  const chosen = indices(pages, selection);
  return sameOrder(source, options, () => {
    for (const i of chosen) {
      const { ref, dict } = pages[i]!;
      const angle = doc.resolve(inherited(doc, dict, "Rotate")) ?? 0;
      if (typeof angle !== "number" || !Number.isSafeInteger(angle) || angle % 90 !== 0) {
        throw new PdfError("invalid page rotation");
      }
      const rotation = ((angle % 360 + degrees % 360) % 360 + 360) % 360;
      doc.setObject(ref, changed(dict, { Rotate: rotation }));
    }
  });
}

/** ページ番号（0始まり）を、出力の順に、すべて1回ずつ指定する。 */
export function reorderPages(
  doc: PdfDocument, order: readonly number[], options: PageOperationOptions = {},
): Uint8Array {
  const source = input(doc, options);
  if (indices(source.pages, order).size !== source.pages.length) throw new PdfError("expected a permutation of all pages");
  const pages = leaves(source);
  return write(doc, options, () => install(source, order.map(i => pages[i]!)));
}

/** 指定のページ（0始まり）を削除する。最後の1ページまで削除する指定は受け付けない。 */
export function deletePages(
  doc: PdfDocument, selection: readonly number[], options: PageOperationOptions = {},
): Uint8Array {
  const source = input(doc, options);
  const removed = indices(source.pages, selection);
  if (removed.size === source.pages.length) throw new PdfError("cannot remove all pages");
  return select(source, leaves(source).filter((_, i) => !removed.has(i)), options);
}

/** 先頭も末尾も含むページ範囲（0始まり）。 */
export interface PageRange {
  readonly first: number;
  readonly last: number;
}

/** 範囲ごとの独立した PDF を指定の順で返す。範囲どうしは重なってもよい。 */
export function splitPdf(
  doc: PdfDocument, ranges: readonly PageRange[], options: PageOperationOptions = {},
): Uint8Array[] {
  const source = input(doc, options);
  if (!ranges.length) throw new PdfError("expected at least one page range");
  for (const { first, last } of ranges) {
    checkIndex(first, source.pages.length);
    checkIndex(last, source.pages.length);
    if (last < first) throw new PdfError("invalid page range");
  }
  const pages = leaves(source);
  return ranges.map(({ first, last }) => select(source, pages.slice(first, last + 1), options));
}

export { mergePdfs } from "./merge";
