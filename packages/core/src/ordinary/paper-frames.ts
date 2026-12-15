// §7.7.3。同じ版の中で「同じ大きさ・向き・座標変換になる」と言える紙だけをまとめる。
// 枠そのものを計算しない。描画器に各組の代表を読んでもらい、描く時には必ずその紙も照合する。
import type { PageEntry, PdfDocument } from "../document";
import { PdfRef, type PdfObject } from "../objects";
import { validTree } from "../privacy/graph";

export interface PaperFrame {
  readonly ref: { readonly num: number; readonly gen: number } | null;
  /** 同じ枠の最初のページ（0始まり）。省略時は全紙を読む。 */
  readonly frame?: number;
}

function rectangle(value: PdfObject | undefined): boolean {
  return value === undefined || (Array.isArray(value) && value.length === 4 && value.every(Number.isFinite));
}

function group({ dict }: PageEntry): string | undefined {
  const parent = dict.get("Parent");
  if (!(parent instanceof PdfRef) || dict.get("Kids") !== undefined) return;
  const media = dict.get("MediaBox"), crop = dict.get("CropBox");
  const rotate = dict.get("Rotate"), unit = dict.get("UserUnit");
  if (!rectangle(media) || !rectangle(crop) ||
    (rotate !== undefined && !Number.isFinite(rotate)) || (unit !== undefined && !Number.isFinite(unit))) return;
  // 省略値を親から継ぐかどうかも含めて同じ。間接参照・未知の値は決め打ちしない。
  return JSON.stringify([parent.num, parent.gen, media, crop, rotate, unit]);
}

/** ページ木が欠けているときなどは参照だけを返し、描画器と全紙を突き合わせる。 */
export function paperFrames(doc: PdfDocument): readonly PaperFrame[] {
  const pages = doc.getPages();
  const refs = pages.map(({ ref }) => ({ ref: ref ? { num: ref.num, gen: ref.gen } : null }));
  if (pages.length < 2 || doc.isEncrypted || doc.recovered) return refs;
  try {
    if (!validTree(doc, pages)) return refs;
    const first = new Map<string, number>();
    const frames: PaperFrame[] = [];
    for (const [i, page] of pages.entries()) {
      const key = group(page);
      if (key === undefined) return refs;
      const frame = first.get(key) ?? i;
      if (frame === i) first.set(key, i);
      frames.push({ ref: refs[i]!.ref, frame });
    }
    return first.size < pages.length ? frames : refs;
  } catch {
    // 読める所だけを開ける性質は保つ。
    return refs;
  }
}
