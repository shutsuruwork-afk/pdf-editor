// A document with normal, ordered page references needs the expensive PDF.js
// page-tree walk only once. Reuse the geometry, never a page or its pixels.
// Paper and thumbnail use the same checked lookup on every new revision.
import type { PDFDocumentProxy } from "./pdfjs";

export interface ViewPage {
  readonly ref: { readonly num: number; readonly gen: number } | null;
}

export interface Slot {
  /** Zero-based PDF.js page, not necessarily the position in the editor. */
  readonly index: number | null;
  readonly width: number;
  readonly height: number;
  readonly transform: readonly number[];
}

type Reader = Pick<PDFDocumentProxy, "getPage" | "numPages">;
type Page = Awaited<ReturnType<Reader["getPage"]>>;

/** Only the owning document keeps this. No strong reference to old readers. */
export interface Layout {
  readonly pages: readonly ViewPage[];
  readonly slots: readonly Slot[];
}

export interface PaperSource {
  readonly slots: readonly Slot[];
  readonly reusable?: Layout;
  /** By editor position. Null: not available, or a full rematch was requested. */
  readonly page: (position: number) => Promise<Page | null>;
}

function same(page: Page, expected: ViewPage, slot: Slot): boolean {
  if (!expected.ref || page.ref?.num !== expected.ref.num || page.ref.gen !== expected.ref.gen) return false;
  const v = page.getViewport({ scale: 1 });
  return slot.width === v.width && slot.height === v.height &&
    slot.transform.length === v.transform.length && slot.transform.every((v0, i) => v0 === v.transform[i]);
}

export async function papers(
  pdf: Reader,
  pages: readonly ViewPage[],
  previous: Layout | undefined,
  rematch: () => void,
): Promise<PaperSource> {
  if (previous && previous.pages === pages && pdf.numPages === pages.length) {
    const { slots } = previous;
    let valid = true;
    return {
      slots,
      reusable: previous,
      async page(i) {
        if (!valid || !slots[i]) return null;
        const p = await pdf.getPage(i + 1).catch(() => null);
        if (!valid) return null;
        if (p && same(p, pages[i]!, slots[i])) return p;
        // Never pass the wrong page to either canvas. One full walk resolves
        // changes in order, page boxes, rotation, or unreadable references.
        valid = false;
        rematch();
        return null;
      },
    };
  }

  const loaded = await Promise.all(
    Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1).catch(() => null)),
  );
  const byRef = new Map<string, number>();
  loaded.forEach((p, i) => {
    if (p?.ref) byRef.set(key(p.ref), i);
  });
  // The full path also handles missing references and direct dictionaries.
  // Never extrapolate such positional matches to another revision.
  let ordered = pages.length === pdf.numPages && byRef.size === pages.length;
  const slots = pages.map((p, i) => {
    const index = p.ref ? (byRef.get(key(p.ref)) ?? null) : loaded[i] ? i : null;
    const page = index === null ? null : loaded[index];
    if (!p.ref || !page || index !== i) ordered = false;
    if (!page) return { index: null, width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] };
    const viewport = page.getViewport({ scale: 1 });
    return { index, width: viewport.width, height: viewport.height, transform: viewport.transform as number[] };
  });
  return {
    slots,
    ...(ordered && { reusable: { pages, slots } }),
    async page(i) {
      const index = slots[i]?.index;
      return index == null ? null : pdf.getPage(index + 1);
    },
  };
}

function key(ref: NonNullable<ViewPage["ref"]>): string {
  return ref.num + " " + ref.gen;
}
