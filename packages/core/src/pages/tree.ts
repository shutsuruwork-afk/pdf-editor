// ISO 32000-2 §7.7.3（ページ木）、§7.9.6・§7.9.7（名前木・数値木）、§12.4.2（ページ番号）。
import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, type PdfObject } from "../objects";
import { inherited } from "../text/extract";
import { array, changed, dict, name, write, type Input, type Page, type PageOperationOptions } from "./common";

/** 内部節をたどって葉の対を列挙。壊れた /Limits や /Count に頼らない。 */
export function* pairs(doc: PdfDocument, root: PdfObject | undefined, key: "Names" | "Nums") {
  const seen = new Set<PdfDict>();
  const todo = [root];
  while (todo.length) {
    const node = dict(doc, todo.pop());
    if (!node || seen.has(node)) continue;
    seen.add(node);
    const items = array(doc, node.get(key));
    for (let i = 0; i + 1 < items.length; i += 2) yield [doc.resolve(items[i]), items[i + 1]!] as const;
    const kids = array(doc, node.get("Kids"));
    for (let i = kids.length - 1; i >= 0; i--) todo.push(kids[i]);
  }
}

export type Leaf = Page & { label?: PdfDict };

/** 節の持つ「このページから何番で始める」を、並べ替えのできる1ページごとの指定に直す。 */
export function leaves({ doc, catalog, pages }: Input): Leaf[] {
  if (!catalog.get("PageLabels")) return pages;
  const labels = new Map<number, PdfDict>();
  for (const [i, value] of pairs(doc, catalog.get("PageLabels"), "Nums")) {
    const label = dict(doc, value);
    if (typeof i === "number" && label) labels.set(i, label);
  }
  let first = 0;
  let start = 1;
  let label = changed(new PdfDict(), { S: new PdfName("D") });
  return pages.map((page, i) => {
    const next = labels.get(i);
    if (next) {
      label = next;
      first = i;
      const st = doc.resolve(label.get("St"));
      start = typeof st === "number" && Number.isSafeInteger(st) && st > 0 ? st : 1;
    }
    return { ...page, label: label.get("S") ? changed(label, { St: start + i - first }) : label };
  });
}

/** 必須の用紙が壊れている場合は、編集時と同じく切り抜き範囲、次いで US Letter を使う。 */
function paper(doc: PdfDocument, page: PdfDict): PdfObject | undefined {
  for (const key of ["MediaBox", "CropBox"]) {
    const raw = inherited(doc, page, key);
    const box = array(doc, raw);
    if (box.length < 4 || !box.slice(0, 4).every(v => typeof doc.resolve(v) === "number")) continue;
    return key === "MediaBox" ? undefined : raw;
  }
  return [0, 0, 612, 792];
}

/**
 * 既存のページ自体の参照はそのまま。ページを指すリンク・注釈・しおりも一緒に動く。
 * 親を替える前に、親から引き継いだ4つの属性を葉の側で確定する（§7.7.3.4）。
 */
export function install({ doc, root, catalog, reserve }: Input, order: readonly Leaf[]): void {
  if (!order.length) throw new PdfError("cannot remove all pages");
  const old = catalog.get("Pages");
  // /Pages が /Page を直接指す壊れた文書も読める。葉の番号を親に使うと自身を子にし、元のページを失う。
  const parent = old instanceof PdfRef && !order.some(p => p.ref.num === old.num) ? old : reserve();
  const nums: PdfObject[] = [];
  const labeled = order.some(page => page.label);
  for (const [i, { ref, dict: page, label }] of order.entries()) {
    const leaf = changed(page, { Type: new PdfName("Page"), Parent: parent });
    for (const key of ["Resources", "MediaBox", "CropBox", "Rotate"]) {
      const value = inherited(doc, page, key);
      if (value !== undefined) leaf.map.set(key, value);
    }
    const fallback = paper(doc, page);
    if (fallback) leaf.map.set("MediaBox", fallback);
    doc.setObject(ref, leaf);
    if (labeled && (label || i === 0 || order[i - 1]?.label)) {
      nums.push(i, label ?? changed(new PdfDict(), { S: new PdfName("D"), St: i + 1 }));
    }
  }
  doc.setObject(parent, changed(new PdfDict(), {
    Type: new PdfName("Pages"), Count: order.length, Kids: order.map(p => p.ref),
  }));
  doc.setObject(root, changed(catalog, {
    Type: new PdfName("Catalog"), Pages: parent, PageLabels: nums.length ? changed(new PdfDict(), { Nums: nums }) : undefined,
  }));
}

/** ページ順を変えない場合も、親が存在しない1枚だけの木は正常な形で保存する。 */
export function sameOrder(source: Input, options: PageOperationOptions, apply?: () => void): Uint8Array {
  const { doc, catalog, root, pages } = source;
  return write(doc, options, () => {
    apply?.();
    const top = catalog.get("Pages");
    if ((top instanceof PdfRef && pages.some(page => page.ref.num === top.num)) ||
        dict(doc, dict(doc, top)?.get("Kids"))) {
      // 回転済みなら、変更後の向きのほうを採る。
      install(source, leaves(source).map(page => ({ ...page, dict: dict(doc, page.ref)! })));
      return;
    }
    for (const { ref } of pages) {
      const page = dict(doc, ref)!;
      const fallback = paper(doc, page);
      if (fallback) doc.setObject(ref, changed(page, { MediaBox: fallback }));
    }
    if (name(doc, catalog.get("Type")) !== "Catalog") {
      doc.setObject(root, changed(catalog, { Type: new PdfName("Catalog") }));
    }
  });
}
