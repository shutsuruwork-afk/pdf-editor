// ISO 32000-2 §12.5（注釈）、§12.7（フォーム）。欄の木とページの注釈は同じウィジェットを共有する。
import { PdfError } from "../errors";
import { PdfDict, PdfRef, type PdfObject } from "../objects";
import { array, changed, dict, name } from "./common";
import type { Navigation } from "./navigation";
import { checkDepth, type Projection } from "./projection";
import type { Leaf } from "./tree";

/** 子を使い切った枝だけを取り除く。1つの欄に複数のページで表示するウィジェットがありうる。 */
export function fields(plan: Projection, nav: Navigation): PdfObject | undefined {
  const { doc, catalog } = plan.source;
  const raw = catalog.get("AcroForm");
  const form = dict(doc, raw);
  if (!form) return undefined;
  const seen = new Set<PdfDict>();
  const alive = new Set<PdfDict>();
  function visit(items: PdfObject[], parent: PdfObject | undefined, depth: number): PdfObject[] {
    checkDepth(depth);
    const result: PdfObject[] = [];
    for (const item of items) {
      const field = dict(doc, item);
      if (!field || seen.has(field) || plan.dropped.has(field)) continue;
      // 壊れた /Fields にページや中間節が混ざっても、欄としてその /Parent・/Kids を書き換えない。
      if (field === catalog || field === form || plan.kept.has(field) ||
          name(doc, field.get("Type")) === "Pages" || name(doc, field.get("Type")) === "Page") continue;
      seen.add(field);
      const owner = plan.owner.get(field);
      const kids = array(doc, field.get("Kids"));
      const children = visit(kids, item, depth + 1);
      if (!owner && !children.length && (kids.length || plan.gone(field.get("P")))) {
        plan.remove(item, field);
        continue;
      }
      const target = dict(doc, field.get("P"));
      const value = changed(nav.links(field), {
        Parent: parent instanceof PdfRef ? parent : undefined,
        Kids: children.length ? children : undefined,
        P: owner?.ref ?? (target && plan.kept.get(target)?.ref),
      });
      alive.add(field);
      result.push(plan.replace(item, value));
    }
    return result;
  }
  const list = array(doc, form.get("Fields"));
  const kept = visit(list, undefined, 0);
  const co = array(doc, form.get("CO")).filter(f => {
    const field = dict(doc, f);
    return field && alive.has(field);
  });
  // XML のページ定義は PDF の木と別。分割したファイルに削除したページの XML を持ち込まない。
  if (form.get("XFA") && !list.length) throw new PdfError("cannot project an XFA form without PDF fields");
  if (list.length && !kept.length) {
    plan.remove(raw, form);
    return undefined;
  }
  return plan.replace(raw, changed(form, { Fields: kept, CO: co.length ? co : undefined, XFA: undefined }));
}

export function annotations(plan: Projection, nav: Navigation): Leaf[] {
  const { doc } = plan;
  return plan.pages.map(page => {
    const annots: PdfObject[] = [];
    for (const raw of array(doc, page.dict.get("Annots"))) {
      const original = dict(doc, raw);
      if (!original || plan.dropped.has(original) || plan.owner.get(original) !== page) continue;
      const value = nav.links(plan.current(raw, original));
      value.map.set("P", page.ref);
      // ポップアップ、親、返信先が違うページにいることもある。
      for (const key of ["Popup", "Parent", "IRT"]) {
        if (!plan.gone(value.get(key))) continue;
        value.map.delete(key);
        if (key === "IRT") value.map.delete("RT");
      }
      annots.push(plan.replace(raw, value));
    }
    const item = changed(nav.links(page.dict), { Annots: annots.length ? annots : undefined });
    return { ...page, dict: item };
  });
}
