import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfStream, type PdfObject } from "../objects";
import { check } from "./primitives";

function is(doc: PdfDocument, value: PdfObject | undefined, ...names: string[]): boolean {
  const n = doc.resolve(value);
  return n instanceof PdfName && names.includes(n.name);
}

/**
 * §12.7.5.5、§12.8。書き直せば署名対象のバイト列が変わる。
 * ページ外の入力欄・/Perms・型を省いた署名辞書・時刻印も、文書全体で調べる。
 * 署名欄があるだけ（/SigFlags や値のない /FT /Sig）は署名ではない。
 */
function signed(doc: PdfDocument): boolean {
  const root = doc.catalog;
  const perms = doc.resolve(root?.get("Perms"));
  if (perms instanceof PdfDict && ["DocMDP", "UR", "UR3"].some(key => perms.get(key) != null)) return true;
  const queue: PdfObject[] = [root];
  const seen = new Set<PdfObject>();
  while (queue.length) {
    const v = doc.resolve(queue.pop());
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v) queue.push(x);
      continue;
    }
    const d = v instanceof PdfStream ? v.dict : v;
    if (!(d instanceof PdfDict)) continue;
    if (is(doc, d.get("Type"), "Sig", "DocTimeStamp") ||
        (d.get("ByteRange") != null && d.get("Contents") != null)) return true;
    if (d.get("V") != null) {
      // /FT は親から継承できる。
      let field: PdfObject = d;
      const parents = new Set<PdfDict>();
      while (field instanceof PdfDict && !parents.has(field)) {
        parents.add(field);
        if (is(doc, field.get("FT"), "Sig")) return true;
        if (field.get("FT") != null) break;
        field = doc.resolve(field.get("Parent"));
      }
    }
    for (const x of d.map.values()) queue.push(x);
  }
  return false;
}

export function checkDocument(doc: PdfDocument): void {
  check(!doc.needsPassword && !doc.securityError && (!doc.isEncrypted || doc.security?.hasKey),
    "暗号を解除できないため書き足せません。", "locked");
  check(!signed(doc), "電子署名または時刻印があります。書き直すと検証できなくなるため書き足せません。", "signed");
}
