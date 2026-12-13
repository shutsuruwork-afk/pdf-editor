// 指す先のページと、その上の注釈を、置き換え前の辞書で見分ける。
// 複数の経路（例：/Annots と /AcroForm）から同じものを直すので、調べ終わるまでは書き込まない。
import { PdfError } from "../errors";
import { PdfDict, PdfRef, type PdfObject } from "../objects";
import { array, dict, type Input, type Page } from "./common";
import type { Leaf } from "./tree";

export class Projection {
  readonly doc;
  readonly kept = new Map<PdfDict, Page>();
  readonly owner = new Map<PdfDict, Page>();
  readonly dropped = new Set<PdfDict>();
  private readonly pending = new Map<number, { ref: PdfRef; value: PdfObject }>();

  constructor(readonly source: Input, readonly pages: Leaf[]) {
    const { doc } = source;
    this.doc = doc;
    for (const page of pages) {
      this.kept.set(page.dict, page);
      for (const item of array(doc, page.dict.get("Annots"))) {
        const annot = dict(doc, item);
        if (annot) this.owner.set(annot, page);
      }
    }
    for (const page of source.pages) {
      if (this.kept.has(page.dict)) continue;
      this.remove(page.ref, page.dict);
      for (const item of array(doc, page.dict.get("Annots"))) {
        const annot = dict(doc, item);
        if (annot && !this.owner.has(annot)) this.remove(item, annot);
      }
    }
  }

  /** 仕様では間接参照でも、直接書かれた値は親を通じて置き換える。 */
  replace(raw: PdfObject | undefined, value: PdfObject): PdfObject {
    if (!(raw instanceof PdfRef)) return value;
    this.pending.set(raw.num, { ref: raw, value });
    return raw;
  }

  remove(raw: PdfObject | undefined, original: PdfDict): void {
    this.dropped.add(original);
    // 知らない拡張や循環から戻る経路でも、捨てたページの内容を保存させない。
    // rewrite は値のない参照を null にする（§7.3.10）。
    this.replace(raw, null);
  }

  gone(raw: PdfObject | undefined): boolean {
    const original = dict(this.doc, raw);
    return !!original && this.dropped.has(original);
  }

  current(raw: PdfObject, original: PdfDict): PdfDict {
    const change = raw instanceof PdfRef ? this.pending.get(raw.num) : undefined;
    return change?.value instanceof PdfDict ? change.value : original;
  }

  apply(): void {
    for (const { ref, value } of this.pending.values()) this.doc.setObject(ref, value);
  }
}

/** 辞書木に化けた長い鎖。壊れた文書の一部だけを黙って切り落とさない。 */
export function checkDepth(depth: number): void {
  if (depth > 128) throw new PdfError("page-related object tree is too deep");
}
