// ISO 32000-2 §14.7。構造要素の子（/K）は、下の構造要素・MCID・注釈などへの参照が混ざる。
// 非表示の構造や、そこから逆引きする表を経由して、削除した内容が残らないようにする。
import { PdfDict, type PdfObject } from "../objects";
import { array, changed, dict, name } from "./common";
import { checkDepth, type Projection } from "./projection";
import { pairs } from "./tree";

export function structure(plan: Projection): PdfObject | undefined {
  const { catalog, doc } = plan.source;
  const root = catalog.get("StructTreeRoot");
  const tree = dict(doc, root);
  if (!tree) return undefined;
  const seen = new Set<PdfObject>();
  function visit(raw: PdfObject | undefined, removed: boolean, depth: number): PdfObject | undefined {
    checkDepth(depth);
    const item = doc.resolve(raw);
    if (typeof item === "number") return removed ? undefined : raw;
    if (!item || seen.has(item)) return undefined;
    seen.add(item);
    if (Array.isArray(item)) {
      const kept = item.map(k => visit(k, removed, depth + 1)).filter((k): k is PdfObject => k !== undefined);
      return kept.length ? plan.replace(raw, kept) : undefined;
    }
    if (!(item instanceof PdfDict)) return undefined;
    const page = item.get("Pg");
    const gone = page ? plan.gone(page) : removed;
    const child = item.get("K");
    const k = visit(child, gone, depth + 1);
    const type = name(doc, item.get("Type"));
    if (plan.gone(item.get("Obj")) || (k === undefined && (gone || child != null))) {
      plan.remove(raw, item);
      return undefined;
    }
    if (type === "MCR" || type === "OBJR") return raw;
    return plan.replace(raw, changed(item, { Pg: gone ? undefined : page, K: k }));
  }
  const k = visit(tree.get("K"), false, 0);
  if (k === undefined) return undefined;
  const dead = new Set<number>();
  for (const d of plan.dropped) {
    for (const key of ["StructParent", "StructParents"]) {
      const i = doc.resolve(d.get(key));
      if (typeof i === "number") dead.add(i);
    }
  }
  const nums: PdfObject[] = [];
  for (const [index, value] of pairs(doc, tree.get("ParentTree"), "Nums")) {
    if (typeof index !== "number" || dead.has(index) || plan.gone(value)) continue;
    // 位置が MCID なので詰めず、消えた子は null に。
    const list = array(doc, value);
    nums.push(index, list.length ? list.map(v => plan.gone(v) ? null : v) : value);
  }
  const names: PdfObject[] = [];
  for (const [id, value] of pairs(doc, tree.get("IDTree"), "Names")) {
    if (!plan.gone(value)) names.push(id, value);
  }
  return plan.replace(root, changed(tree, {
    K: k,
    ParentTree: nums.length ? changed(new PdfDict(), { Nums: nums }) : undefined,
    IDTree: names.length ? changed(new PdfDict(), { Names: names }) : undefined,
  }));
}
