import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { inherited } from "../text/extract";
import { changed, indices, input, write, type PageOperationOptions } from "./common";

export type { PageOperationOptions } from "./common";

/**
 * 指定したページ（0始まり）を、今の向きから時計回りに回す。角度は90の倍数（負も可）。
 * §7.7.3.3：/Rotate だけを変える。描く命令・注釈の座標や、同じ親を持つ別のページは変えない。
 */
export function rotatePages(
  doc: PdfDocument, selection: readonly number[], degrees: number, options: PageOperationOptions = {},
): Uint8Array {
  if (!Number.isSafeInteger(degrees) || degrees % 90 !== 0) throw new PdfError("rotation must be a multiple of 90");
  const { pages } = input(doc, options);
  const chosen = indices(pages, selection);
  return write(doc, options, () => {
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
