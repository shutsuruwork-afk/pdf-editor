import type { PDFDocumentProxy } from "./pdfjs";

export interface ViewPage {
  /** ページのオブジェクト（番号）。pdf.js のページと突き合わせるのに使う。 */
  readonly ref: { readonly num: number; readonly gen: number } | null;
}

/** 表示する1ページ。index は pdf.js でのページ番号（0始まり）、null なら pdf.js では描けない。大きさは回転後の pt。 */
export interface Slot {
  index: number | null;
  width: number;
  height: number;
  /** ユーザー空間 → 倍率 1 の表示（pt、左上が原点） */
  transform: readonly number[];
}

export interface Layout {
  readonly pages: readonly ViewPage[];
  readonly slots: readonly Slot[];
  readonly ordered: boolean;
}

/** 文書のページを pdf.js のページと、ページのオブジェクトで突き合わせる（ページの数え方が食い違っても取り違えない）。 */
export async function layout(pdf: PDFDocumentProxy, pages: readonly ViewPage[]): Promise<Layout> {
  const loaded = await Promise.all(
    Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1).catch(() => null)),
  );
  const byRef = new Map<string, number>();
  loaded.forEach((p, i) => {
    if (p?.ref) byRef.set(`${p.ref.num} ${p.ref.gen}`, i);
  });
  const slots = pages.map((p, i) => {
    const index = p.ref ? (byRef.get(`${p.ref.num} ${p.ref.gen}`) ?? null) : loaded[i] ? i : null;
    const page = index === null ? null : loaded[index];
    if (!page) return { index: null, width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] };
    const viewport = page.getViewport({ scale: 1 });
    return { index, width: viewport.width, height: viewport.height, transform: viewport.transform as number[] };
  });
  // 参照が全ページで一対一に一致し、順序・枚数も同じ場合だけ。直接辞書、欠落、重複は毎回突き合わせる。
  const ordered = pdf.numPages === pages.length && slots.every(({ index }, i) => index === i && pages[i]!.ref !== null);
  return { pages, slots, ordered };
}

type Page = Awaited<ReturnType<PDFDocumentProxy["getPage"]>>;
export type ReadPage = (index: number) => Promise<Page | null>;

/**
 * 本文を直すだけの版では、ページ木・用紙を変えない。使い回すのは枠の寸法だけ。紙面も縮小図も描く前に、
 * その版でのページのオブジェクト・回転・座標系を直接確かめる。一つでも違えば返さず、全体を再照合する。
 */
export function checkedReader(pdf: PDFDocumentProxy, known: Layout, invalidate: () => void): ReadPage {
  let failed = false;
  return async (index) => {
    if (failed) return null;
    try {
      const page = await pdf.getPage(index + 1);
      if (failed) return null;
      const slot = known.slots[index];
      const ref = known.pages[index]?.ref;
      if (page.ref && ref && slot && slot.index === index && page.ref.num === ref.num && page.ref.gen === ref.gen) {
        const { width, height, transform } = page.getViewport({ scale: 1 });
        if (slot.width === width && slot.height === height && transform.length === slot.transform.length &&
            slot.transform.every((v, i) => v === transform[i])) return page;
      }
    } catch {
      // ページが取れない・座標系が読めないときも、枠が同じとはいえない。
    }
    if (failed) return null;
    failed = true;
    invalidate();
    return null;
  };
}

export function samePaper(known: Layout | undefined, pages: readonly ViewPage[], count: number): known is Layout {
  return !!(known?.ordered && known.pages === pages && pages.length === count);
}
