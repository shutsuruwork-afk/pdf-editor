// ISO 32000-2 §7.3.10・§7.5：間接オブジェクトの番号はファイルの中でだけ通用する。
// 先に番号をすべて割り当て、値を写すのはその後。共有は共有のまま、循環は循環のまま写せる。
import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfRef, PdfStream, type PdfObject } from "../objects";
import { dict, type Input } from "./common";
import { checkDepth } from "./projection";

export function importDocument(out: PdfDocument, source: Input, parentKeys: Map<number, number>): Input {
  const { doc } = source;
  if (doc.isEncrypted) throw new PdfError("cannot merge another encrypted PDF without removing its protection");
  const refs = new Map<number, { gen: number; to: PdfRef }>();
  for (const [num, gen] of doc.reachableObjects()) refs.set(num, { gen, to: out.createObject(null) });

  function copy(o: PdfObject, depth = 0): PdfObject {
    checkDepth(depth);
    if (o instanceof PdfRef) {
      const r = refs.get(o.num);
      return r && r.gen === o.gen ? r.to : null;
    }
    if (Array.isArray(o)) return o.map(v => copy(v, depth + 1));
    if (o instanceof PdfDict) {
      const result = new PdfDict();
      for (const [k, v] of o.map) {
        // §14.7.5.4：ページ・注釈・フォーム XObject の構造への逆引きも文書ごとの番号。
        if (k === "StructParent" || k === "StructParents") {
          const index = doc.resolve(v);
          if (typeof index === "number" && parentKeys.has(index)) result.map.set(k, parentKeys.get(index)!);
        } else result.map.set(k, copy(v, depth + 1));
      }
      return result;
    }
    // ストリームの辞書だけを直し、元の圧縮済みのバイト列（画像・書体・描画命令など）は変えない。
    if (o instanceof PdfStream) return new PdfStream(copy(o.dict, depth + 1) as PdfDict, o.raw, o.offset);
    return o;
  }

  for (const [num, { gen, to }] of refs) out.setObject(to, copy(doc.getObject(num, gen)));
  function imported(ref: PdfRef) {
    const mapped = copy(ref);
    const item = dict(out, mapped);
    if (!(mapped instanceof PdfRef) || !item) throw new PdfError("missing page or catalog during import");
    return { ref: mapped, dict: item };
  }
  const root = imported(source.root);
  return { doc: out, root: root.ref, catalog: root.dict, pages: source.pages.map(p => imported(p.ref)) };
}
