// ページ操作は元の文書の今の状態を入力に、独立したファイルを返す（ISO 32000-2 §7.5、§7.7.3）。
import type { PdfDocument, SaveOptions } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, PdfStream, type PdfObject } from "../objects";

export interface PageOperationOptions extends SaveOptions {
  /** 署名したバイト列を保てない。利用者に伝えて確認を取ったときだけ true（§12.8）。 */
  allowInvalidatingSignatures?: boolean;
}

export type Page = { ref: PdfRef; dict: PdfDict };

export function dict(doc: PdfDocument, item: PdfObject | undefined): PdfDict | undefined {
  const value = doc.resolve(item);
  return value instanceof PdfDict ? value : undefined;
}

export function array(doc: PdfDocument, item: PdfObject | undefined): PdfObject[] {
  const value = doc.resolve(item);
  return Array.isArray(value) ? value : [];
}

export function name(doc: PdfDocument, item: PdfObject | undefined): string | undefined {
  const value = doc.resolve(item);
  return value instanceof PdfName ? value.name : undefined;
}

/** 辞書の編集は写しで行う。undefined は鍵を外す。 */
export function changed(original: PdfDict, updates: Record<string, PdfObject | undefined>): PdfDict {
  const result = new PdfDict(new Map(original.map));
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined) result.map.delete(k);
    else result.map.set(k, v);
  }
  return result;
}

function hasSignatures(doc: PdfDocument, catalog: PdfDict): boolean {
  const perms = dict(doc, catalog.get("Perms"));
  if (perms && ["DocMDP", "UR", "UR3"].some(k => perms.get(k) != null)) return true;
  const form = dict(doc, catalog.get("AcroForm"));
  const todo = array(doc, form?.get("Fields")).slice();
  const seen = new Set<PdfDict>();
  while (todo.length) {
    const field = dict(doc, todo.pop());
    if (!field || seen.has(field)) continue;
    seen.add(field);
    const v = dict(doc, field.get("V"));
    if (v && (name(doc, field.get("FT")) === "Sig" || v.get("ByteRange") != null)) return true;
    for (const kid of array(doc, field.get("Kids"))) todo.push(kid);
  }
  return false;
}

/**
 * 壊れた文書で元は解決できなかった参照に、新しいオブジェクトを偶然結び付けてはいけない（§7.3.10）。
 * 作成が必要になったときだけ、元の参照に現れる未使用番号を控える。大きな番号まで配列を伸ばさない。
 */
function allocator(doc: PdfDocument) {
  let avoid: Set<number> | undefined;
  const next = () => {
    const ref = doc.createObject(null);
    // /Size を信用しないのと同じ上限（附属書 C）。範囲外の xref を書き出さない。
    if (!Number.isSafeInteger(ref.num) || ref.num > 8_388_607) throw new PdfError("no supported object number available");
    return ref;
  };
  return (): PdfRef => {
    let ref = next();
    if (!avoid) {
      avoid = new Set();
      const seen = new Set<PdfObject>();
      const todo: PdfObject[] = [doc.trailer];
      while (todo.length) {
        const value = todo.pop()!;
        if (!value || typeof value !== "object" || seen.has(value)) continue;
        seen.add(value);
        if (value instanceof PdfRef) {
          if (value.num >= ref.num && value.gen === 0) avoid.add(value.num);
          else todo.push(doc.getObject(value.num, value.gen));
        } else if (Array.isArray(value)) {
          for (const item of value) todo.push(item);
        } else if (value instanceof PdfDict) {
          for (const item of value.map.values()) todo.push(item);
        } else if (value instanceof PdfStream) todo.push(value.dict);
      }
    }
    while (avoid.has(ref.num)) ref = next();
    return ref;
  };
}

export function input(doc: PdfDocument, options: PageOperationOptions) {
  // §7.6.4.2：R=2 のときはビット4、R≧3 はページの組み立て専用のビット11。
  if (doc.isEncrypted) {
    if (!doc.security?.hasKey) throw new PdfError("password required for page operations");
    const r = doc.resolve(dict(doc, doc.trailer.get("Encrypt"))?.get("R"));
    if (!doc.security.allows(r === 2 ? 4 : 11)) throw new PdfError("document assembly is not permitted");
  }
  const root = doc.trailer.get("Root");
  const catalog = doc.catalog;
  if (!(root instanceof PdfRef) || !catalog) throw new PdfError("missing document catalog");
  if (!options.allowInvalidatingSignatures && hasSignatures(doc, catalog)) {
    throw new PdfError("rewriting would invalidate digital signatures");
  }
  // 読むだけなら getPages は循環を飛ばすが、書き直すと欠落が確定する。重複した節は断る。
  const seen = new Set<PdfDict>();
  const todo = [catalog.get("Pages")];
  while (todo.length) {
    const node = dict(doc, todo.pop());
    if (!node) continue;
    if (seen.has(node)) throw new PdfError("cycle or repeated node in page tree");
    seen.add(node);
    if (name(doc, node.get("Type")) === "Page") continue;
    const kids = doc.resolve(node.get("Kids"));
    if (Array.isArray(kids)) {
      for (const kid of kids) todo.push(kid);
    } else if (kids instanceof PdfDict) todo.push(kids);
  }
  const top = catalog.get("Pages");
  const pages = doc.getPages().map(({ ref, dict }) => {
    if (!ref) throw new PdfError("page must have an indirect reference");
    // 壊れた /Pages が、ページとは無関係の辞書（例：開くときのアクション）を指す場合がある。
    if (ref.num === root.num || (top instanceof PdfRef && ref.num === top.num &&
        name(doc, dict.get("Type")) !== "Page" && !dict.get("MediaBox") && !dict.get("Contents"))) {
      throw new PdfError("page tree does not identify a page");
    }
    return { ref, dict };
  });
  if (!pages.length) throw new PdfError("document has no pages");
  return { doc, root, catalog, pages, reserve: allocator(doc) };
}

export type Input = ReturnType<typeof input>;

export function checkIndex(index: number, count: number): void {
  if (!Number.isSafeInteger(index) || index < 0 || index >= count) throw new PdfError("invalid page index");
}

export function indices(pages: readonly Page[], selection: readonly number[]): Set<number> {
  const chosen = new Set<number>();
  for (const i of selection) {
    checkIndex(i, pages.length);
    if (chosen.has(i)) throw new PdfError("duplicate page index");
    chosen.add(i);
  }
  return chosen;
}

/** 書き直す間だけ変更を置く。失敗しても、既存の編集も次の空き番号も元どおり。 */
export function write(doc: PdfDocument, options: PageOperationOptions, apply: () => void): Uint8Array {
  const before = doc.changeMark();
  try {
    apply();
    return doc.rewrite(options);
  } finally {
    doc.restoreChanges(before);
  }
}
