// §12.7.5.5、§12.8。署名・時刻印があるかを、書き足し（add/）・個人情報の消去（privacy/）・通常の編集（画面）が
// 同じ規則で決める。書き直せば署名対象のバイト列が変わり、署名は検証できなくなる。
// 署名欄があるだけ（/SigFlags や値のない /FT /Sig）は署名ではない。
import type { PdfDocument } from "./document";
import { PdfDict, PdfName, PdfStream, type PdfObject } from "./objects";

function is(doc: PdfDocument, value: PdfObject | undefined, ...names: string[]): boolean {
  const n = doc.resolve(value);
  return n instanceof PdfName && names.includes(n.name);
}

/** 文書の /Perms に、署名で守る項目（DocMDP・UR・UR3）がある */
export function signedPermissions(doc: PdfDocument): boolean {
  const perms = doc.resolve(doc.catalog?.get("Perms"));
  return perms instanceof PdfDict && ["DocMDP", "UR", "UR3"].some(key => perms.get(key) != null);
}

/**
 * この辞書そのものが署名か時刻印のしるし：署名辞書（型を省いたものも /ByteRange で）・時刻印、または値のある署名欄
 * （/FT は親から継承できる）。
 */
export function marksSignature(doc: PdfDocument, d: PdfDict): boolean {
  if (is(doc, d.get("Type"), "Sig", "DocTimeStamp") || d.get("ByteRange") != null) return true;
  if (d.get("V") == null) return false;
  let field: PdfObject | undefined = d;
  const parents = new Set<PdfDict>();
  while (field instanceof PdfDict && !parents.has(field)) {
    parents.add(field);
    if (is(doc, field.get("FT"), "Sig")) return true;
    if (field.get("FT") != null) return false;
    field = doc.resolve(field.get("Parent"));
  }
  return false;
}

/**
 * 作成者の署名（/Perms /DocMDP）が、署名のあとに認めた変更の段階（§12.8.2.2）。1：変更不可、2：フォームの記入と署名
 * だけ、3：それに注釈も。DocMDP の署名がなければ null。/P を省いたら 2。本文の変更は、どの段階でも認められない。
 */
export function docMdpLevel(doc: PdfDocument): 1 | 2 | 3 | null {
  const perms = doc.resolve(doc.catalog?.get("Perms"));
  if (!(perms instanceof PdfDict)) return null;
  const sig = doc.resolve(perms.get("DocMDP"));
  if (!(sig instanceof PdfDict)) return null;
  const refs = doc.resolve(sig.get("Reference"));
  for (const r of Array.isArray(refs) ? refs : []) {
    const ref = doc.resolve(r);
    if (!(ref instanceof PdfDict) || !is(doc, ref.get("TransformMethod"), "DocMDP")) continue;
    const params = doc.resolve(ref.get("TransformParams"));
    const p = params instanceof PdfDict ? doc.resolve(params.get("P")) : undefined;
    return p === 1 || p === 3 ? p : 2;
  }
  return 2;
}

/** 文書に署名か時刻印がある。ページ外の入力欄・/Perms も、文書全体で調べる。 */
export function isSigned(doc: PdfDocument): boolean {
  if (signedPermissions(doc)) return true;
  const queue: PdfObject[] = [doc.catalog];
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
    if (marksSignature(doc, d)) return true;
    for (const x of d.map.values()) queue.push(x);
  }
  return false;
}
