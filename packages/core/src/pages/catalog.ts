// 文書ごとに1つしかない表をまとめる（ISO 32000-2 §7.7.2）。
import { latin1 } from "../bytes";
import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfRef, PdfString, type PdfObject } from "../objects";
import { array, changed, dict, name, type Input } from "./common";
import { pairs } from "./tree";

/** 内部の飛び先は既にページ参照。公開名の重複は先に来た文書を優先する。 */
export function combineNames(doc: PdfDocument, catalogs: PdfDict[]) {
  const legacy = new PdfDict();
  for (const c of catalogs) {
    for (const [key, v] of dict(doc, c.get("Dests"))?.map ?? []) if (!legacy.map.has(key)) legacy.map.set(key, v);
  }
  const names = new PdfDict(new Map(dict(doc, catalogs[0]!.get("Names"))?.map));
  for (const category of ["Dests", "EmbeddedFiles"]) {
    const byName = new Map<string, [PdfString, PdfObject]>();
    for (const catalog of catalogs) {
      const tree = dict(doc, catalog.get("Names"))?.get(category);
      for (const [key, value] of pairs(doc, tree, "Names")) {
        if (!(key instanceof PdfString)) continue;
        let k = latin1(key.bytes);
        let s = key;
        if (byName.has(k)) {
          if (category === "Dests") continue;
          const original = k;
          let i = 2;
          while (byName.has(k)) k = original + "_" + i++;
          s = new PdfString(Uint8Array.from(k, c => c.charCodeAt(0)), key.hex);
        }
        byName.set(k, [s, value]);
      }
    }
    const items = [...byName.keys()].sort().flatMap(k => byName.get(k)!);
    if (items.length) names.map.set(category, changed(new PdfDict(), { Names: items }));
  }
  return { Names: names.map.size ? names : undefined, Dests: legacy.map.size ? legacy : undefined };
}

/** 片方の非表示レイヤーが結合後に突然現れないよう、既定の ON/OFF を1つの構成で表す（§8.11.4）。 */
export function combineLayers(doc: PdfDocument, catalogs: PdfDict[]): PdfObject | undefined {
  const props = catalogs.map(c => dict(doc, c.get("OCProperties"))).filter((p): p is PdfDict => !!p);
  if (props.length < 2) return props[0];
  const groups: PdfObject[] = [];
  const off: PdfObject[] = [];
  const config = new PdfDict();
  for (const p of props) {
    const list = array(doc, p.get("OCGs"));
    const d = dict(doc, p.get("D"));
    const disabled = new Set<PdfObject>();
    if (name(doc, d?.get("BaseState")) === "OFF") for (const g of list) disabled.add(doc.resolve(g));
    for (const g of array(doc, d?.get("ON"))) disabled.delete(doc.resolve(g));
    for (const g of array(doc, d?.get("OFF"))) disabled.add(doc.resolve(g));
    for (const g of list) {
      groups.push(g);
      if (disabled.has(doc.resolve(g))) off.push(g);
    }
    for (const key of ["Order", "AS", "RBGroups", "Locked"]) {
      const items = key === "Order" && !d?.get(key) ? list : array(doc, d?.get(key));
      if (!items.length) continue;
      const prior = array(doc, config.get(key));
      for (const value of items) prior.push(value);
      config.map.set(key, prior);
    }
  }
  config.map.set("BaseState", new PdfName("ON"));
  config.map.set("OFF", off);
  return changed(new PdfDict(), { OCGs: groups, D: config });
}

/** 索引・構造要素とも保持する。各文書の最上位だけを新しい共通の構造木の下に付け替える（§14.7）。 */
export function combineStructure(first: Input, catalogs: PdfDict[], keys: Map<number, number>[]): PdfObject | undefined {
  const { doc } = first;
  const trees = catalogs.map(c => dict(doc, c.get("StructTreeRoot")));
  if (!trees.some(Boolean)) return undefined;
  const root = first.reserve();
  const kids: PdfObject[] = [];
  const parents = new Map<number, PdfObject>();
  const tree = changed(new PdfDict(), { Type: new PdfName("StructTreeRoot"), K: kids });
  const ids = new Map<string, [PdfString, PdfObject]>();
  for (const [i, source] of trees.entries()) {
    if (!source) continue;
    const k = source.get("K");
    const raw = doc.resolve(k);
    for (const item of Array.isArray(raw) ? raw : [k]) {
      const node = dict(doc, item);
      if (!node) continue;
      const value = changed(node, { P: root });
      if (item instanceof PdfRef) doc.setObject(item, value);
      kids.push(item instanceof PdfRef ? item : value);
    }
    for (const [index, value] of pairs(doc, source.get("ParentTree"), "Nums")) {
      const next = typeof index === "number" ? keys[i]!.get(index) : undefined;
      if (next !== undefined) parents.set(next, value);
    }
    for (const key of ["RoleMap", "ClassMap"]) {
      const table = dict(doc, source.get(key));
      if (!table) continue;
      const merged = dict(doc, tree.get(key)) ?? new PdfDict();
      for (const [k, v] of table.map) if (!merged.map.has(k)) merged.map.set(k, v);
      tree.map.set(key, merged);
    }
    for (const [id, value] of pairs(doc, source.get("IDTree"), "Names")) {
      if (!(id instanceof PdfString)) continue;
      let s = id;
      let key = latin1(id.bytes);
      if (ids.has(key)) {
        const node = dict(doc, value);
        if (!(value instanceof PdfRef) || !node) continue;
        while (ids.has(key)) key = i + "_" + key;
        s = new PdfString(Uint8Array.from(key, c => c.charCodeAt(0)), id.hex);
        doc.setObject(value, changed(node, { ID: s }));
      }
      ids.set(key, [s, value]);
    }
  }
  const sorted = [...parents.keys()].sort((a, b) => a - b);
  if (sorted.length) {
    tree.map.set("ParentTree", changed(new PdfDict(), { Nums: sorted.flatMap(n => [n, parents.get(n)!]) }));
    tree.map.set("ParentTreeNextKey", sorted.at(-1)! + 1);
  }
  if (ids.size) tree.map.set("IDTree", changed(new PdfDict(), { Names: [...ids.keys()].sort().flatMap(k => ids.get(k)!) }));
  doc.setObject(root, tree);
  return root;
}

/**
 * §14.11.5：結合前は文書全体の出力条件だったものを、その文書から来たページの指定にする。
 * 何も指定していなかったページに、他の文書の色変換を適用しない。すべてが出力条件を持つときは、
 * ページ単位の指定に対応しない読み手のため、印刷条件（PDF/X）を優先して既定値も残す。
 */
export function outputIntents(doc: PdfDocument, catalogs: PdfDict[]) {
  const intents = catalogs.map(c => c.get("OutputIntents"));
  const common = intents.every(x => array(doc, x).length > 0);
  const print = intents.find(x => array(doc, x).some(i => name(doc, dict(doc, i)?.get("S")) === "GTS_PDFX"));
  return { global: common ? print ?? intents[0] : undefined, perPage: intents.some(Boolean) };
}
