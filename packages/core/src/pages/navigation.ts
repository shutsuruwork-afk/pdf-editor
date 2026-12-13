// 飛び先（ISO 32000-2 §12.3.2）、しおり（§12.3.3）、アクション（§12.6）。
import { latin1 } from "../bytes";
import { PdfDict, PdfName, PdfRef, PdfString, type PdfObject } from "../objects";
import { array, changed, dict, name } from "./common";
import { checkDepth, type Projection } from "./projection";
import { pairs } from "./tree";

export class Navigation {
  private readonly names = new Map<string, { key: PdfString; value: PdfObject }>();
  private readonly legacy;
  private readonly doc;
  private readonly actions = new Map<PdfDict, PdfObject | undefined>();

  constructor(private readonly plan: Projection) {
    const { catalog, doc } = plan.source;
    this.doc = doc;
    this.legacy = dict(doc, catalog.get("Dests"));
    const names = dict(doc, catalog.get("Names"));
    for (const [key, value] of pairs(doc, names?.get("Dests"), "Names")) {
      if (key instanceof PdfString) this.names.set(latin1(key.bytes), { key, value });
    }
  }

  /** 同じ綴りの /Name（旧式辞書）と (string)（名前木）は別。開いた先は必ずこの入力のページ。 */
  private destination(raw: PdfObject | undefined): PdfObject[] | undefined {
    let target = this.doc.resolve(raw);
    const seen = new Set<PdfObject>();
    while (target && !seen.has(target)) {
      seen.add(target);
      if (Array.isArray(target)) {
        const first = this.doc.resolve(target[0]);
        // 文書内なのに、文書外の形式（0始まりの番号）で書いた飛び先もページ参照に直す。
        const p = typeof first === "number" ? this.plan.source.pages[first]?.dict : first;
        const page = p instanceof PdfDict && this.plan.kept.get(p);
        return page ? [page.ref, ...target.slice(1)] : undefined;
      }
      if (target instanceof PdfDict) target = this.doc.resolve(target.get("D"));
      else if (target instanceof PdfName) target = this.doc.resolve(this.legacy?.get(target.name));
      else if (target instanceof PdfString) target = this.doc.resolve(this.names.get(latin1(target.bytes))?.value);
      else break;
    }
    return undefined;
  }

  private action(raw: PdfObject | undefined, depth = 0): PdfObject | undefined {
    const a = dict(this.doc, raw);
    if (!a) return undefined;
    if (this.actions.has(a)) return this.actions.get(a);
    checkDepth(depth);
    this.actions.set(a, undefined);
    let result = a;
    // GoToR・GoToE の /D は他の文書。URI・Named などもこのページ木とは独立。
    if (name(this.doc, a.get("S")) === "GoTo") {
      const dest = this.destination(a.get("D"));
      if (!dest) return undefined;
      result = changed(a, { D: dest });
    }
    const next = a.get("Next");
    if (next) {
      const resolved = this.doc.resolve(next);
      const list = Array.isArray(resolved) ? resolved : [next];
      const kept = list.map(v => this.action(v, depth + 1)).filter((v): v is PdfObject => v !== undefined);
      result = changed(result, { Next: kept.length > 1 ? kept : kept[0] });
    }
    const value = this.plan.replace(raw, result);
    this.actions.set(a, value);
    return value;
  }

  /** ページ・注釈・欄・しおりの、指定のある鍵だけ直す。飛べないリンクでも外観（枠など）は残す。 */
  links(item: PdfDict): PdfDict {
    const result = changed(item, {});
    if (item.get("Dest")) {
      const dest = this.destination(item.get("Dest"));
      if (dest) result.map.set("Dest", dest);
      else result.map.delete("Dest");
    }
    for (const key of ["A", "PA"]) {
      if (!item.get(key)) continue;
      const a = this.action(item.get(key));
      if (a) result.map.set(key, a);
      else result.map.delete(key);
    }
    const aa = dict(this.doc, item.get("AA"));
    if (aa) {
      const updated = new PdfDict();
      for (const [key, value] of aa.map) {
        const a = this.action(value);
        if (a) updated.map.set(key, a);
      }
      if (updated.map.size) result.map.set("AA", updated);
      else result.map.delete("AA");
    }
    return result;
  }

  catalog(): PdfDict {
    const { catalog } = this.plan.source;
    const oldNames = dict(this.doc, catalog.get("Names"));
    let names = oldNames;
    if (oldNames?.get("Dests")) {
      const entries: PdfObject[] = [];
      for (const key of [...this.names.keys()].sort()) {
        const item = this.names.get(key)!;
        const dest = this.destination(item.value);
        if (dest) entries.push(item.key, dest);
      }
      names = changed(oldNames, { Dests: entries.length ? changed(new PdfDict(), { Names: entries }) : undefined });
    }
    const legacy = new PdfDict();
    for (const [key, value] of this.legacy?.map ?? []) {
      const dest = this.destination(value);
      if (dest) legacy.map.set(key, dest);
    }
    const open = catalog.get("OpenAction");
    return changed(this.links(catalog), {
      OpenAction: dict(this.doc, open)?.get("S") ? this.action(open) : this.destination(open),
      Names: names?.map.size ? names : undefined,
      Dests: legacy.map.size ? legacy : undefined,
    });
  }
}

type Bookmark = { ref: PdfRef; item: PdfDict; children: Bookmark[]; closed: boolean };

/** /Next と /First から順序だけを読む。節を消したあとの逆向きの参照と表示件数は作り直す。 */
export function bookmarks(plan: Projection, nav: Navigation): Bookmark[] {
  const { doc, catalog } = plan.source;
  const visited = new Set<PdfDict>();
  function read(first: PdfObject | undefined, depth: number): Bookmark[] {
    checkDepth(depth);
    const list: Bookmark[] = [];
    for (let raw = first; raw;) {
      const original = dict(doc, raw);
      if (!original || visited.has(original)) break;
      visited.add(original);
      const children = read(original.get("First"), depth + 1);
      const item = nav.links(original);
      const count = doc.resolve(item.get("Count"));
      // 見出し自身の飛び先が無くなっても、下に生きた見出しがあれば見出しだけを残す。
      if (children.length || item.get("Dest") || item.get("A") ||
          !(original.get("First") || original.get("Dest") || original.get("A"))) {
        const ref = raw instanceof PdfRef ? raw : doc.createObject(null);
        list.push({ ref, item, children, closed: typeof count === "number" && count < 0 });
      } else plan.remove(raw, original);
      raw = original.get("Next");
    }
    return list;
  }
  return read(dict(doc, catalog.get("Outlines"))?.get("First"), 0);
}

export function outlines(plan: Projection, list: Bookmark[]): PdfRef | undefined {
  if (!list.length) return undefined;
  const root = plan.doc.createObject(null);
  function connect(parent: PdfRef, items: Bookmark[]): number {
    let visible = items.length;
    for (const [i, { ref, item, children, closed }] of items.entries()) {
      const count = connect(ref, children);
      if (!closed) visible += count;
      plan.replace(ref, changed(item, {
        Parent: parent, Prev: items[i - 1]?.ref, Next: items[i + 1]?.ref,
        First: children[0]?.ref, Last: children.at(-1)?.ref, Count: count ? (closed ? -count : count) : undefined,
      }));
    }
    return visible;
  }
  plan.replace(root, changed(new PdfDict(), {
    Type: new PdfName("Outlines"), First: list[0]!.ref, Last: list.at(-1)!.ref, Count: connect(root, list),
  }));
  return root;
}
