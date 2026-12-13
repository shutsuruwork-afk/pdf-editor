// ISO 32000-2 §12.7.3。欄の名前と、既定の外観の資源名はページではなく文書の中で一意。
import { latin1 } from "../bytes";
import { parseContent, writeContent } from "../content/parse";
import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfRef, PdfString, type PdfObject } from "../objects";
import { array, changed, dict } from "./common";
import { checkDepth } from "./projection";

function text(s: PdfString): string {
  const b = s.bytes;
  if (b[0] === 254 && b[1] === 255) return new TextDecoder("utf-16be").decode(b);
  if (b[0] === 239 && b[1] === 187 && b[2] === 191) return new TextDecoder().decode(b);
  return latin1(b);
}

/** 衝突した最上位の部分名だけを変更。元の名前の文字コードを保つ。 */
function unique(s: PdfString, used: Set<string>): PdfString {
  const key = text(s);
  if (!used.has(key)) {
    used.add(key);
    return s;
  }
  let i = 2;
  while (used.has(key + "_" + i)) i++;
  used.add(key + "_" + i);
  let suffix = "_" + i;
  if (s.bytes[0] === 254 && s.bytes[1] === 255) suffix = [...suffix].map(c => "\x00" + c).join("");
  const bytes = new Uint8Array(s.bytes.length + suffix.length);
  bytes.set(s.bytes);
  bytes.set(new TextEncoder().encode(suffix), s.bytes.length);
  return new PdfString(bytes, s.hex);
}

/** /DR が重なったとき、書体の振り替えと /DA の Tf を常に対で行う。外観ストリームは変えない。 */
function resources(doc: PdfDocument, combined: PdfDict, form: PdfDict): Map<string, string> {
  const rename = new Map<string, string>();
  const dr = dict(doc, form.get("DR"));
  if (!dr) return rename;
  for (const [kind, raw] of dr.map) {
    const src = dict(doc, raw);
    if (!src) {
      if (!combined.map.has(kind)) combined.map.set(kind, raw);
      continue;
    }
    const dst = dict(doc, combined.get(kind)) ?? new PdfDict();
    combined.map.set(kind, dst);
    for (const [old, v] of src.map) {
      let key = old;
      if (dst.map.has(old)) {
        if (kind !== "Font") continue;
        let i = 2;
        while (dst.map.has(old + "_" + i) || src.map.has(old + "_" + i)) i++;
        key = old + "_" + i;
        rename.set(old, key);
      }
      dst.map.set(key, v);
    }
  }
  return rename;
}

function appearance(doc: PdfDocument, raw: PdfObject | undefined, rename: Map<string, string>) {
  const s = doc.resolve(raw);
  if (!(s instanceof PdfString) || !rename.size) return raw;
  const ops = parseContent(s.bytes);
  let edited = false;
  for (const op of ops) {
    const first = op.operands[0];
    if (op.operator !== "Tf" || !(first instanceof PdfName)) continue;
    const key = rename.get(first.name);
    if (!key) continue;
    op.operands[0] = new PdfName(key);
    edited = true;
  }
  return edited ? new PdfString(writeContent(ops), s.hex) : raw;
}

export function combineForms(doc: PdfDocument, catalogs: PdfDict[]): PdfObject | undefined {
  const forms = catalogs.map(c => dict(doc, c.get("AcroForm"))).filter((f): f is PdfDict => !!f);
  if (forms.length < 2) return forms[0];
  const fields: PdfObject[] = [];
  const co: PdfObject[] = [];
  const dr = new PdfDict();
  const used = new Set<string>();
  const seen = new Set<PdfDict>();
  for (const form of forms) {
    const rename = resources(doc, dr, form);
    function field(raw: PdfObject, depth: number): PdfObject {
      checkDepth(depth);
      const original = dict(doc, raw);
      if (!original || seen.has(original)) return raw;
      seen.add(original);
      const t = doc.resolve(original.get("T"));
      const da = original.get("DA") ?? (depth === 0 ? form!.get("DA") : undefined);
      const kids = array(doc, original.get("Kids"));
      const value = changed(original, {
        T: depth === 0 && t instanceof PdfString ? unique(t, used) : original.get("T"),
        DA: appearance(doc, da, rename),
        Q: original.get("Q") ?? (depth === 0 ? form!.get("Q") : undefined),
        Kids: kids.length ? kids.map(k => field(k, depth + 1)) : undefined,
      });
      if (!(raw instanceof PdfRef)) return value;
      doc.setObject(raw, value);
      return raw;
    }
    for (const f of array(doc, form.get("Fields"))) fields.push(field(f, 0));
    for (const f of array(doc, form.get("CO"))) co.push(f);
  }
  return changed(forms[0]!, {
    Fields: fields, DR: dr.map.size ? dr : undefined, CO: co.length ? co : undefined,
    NeedAppearances: forms.some(f => doc.resolve(f.get("NeedAppearances")) === true) || undefined,
    XFA: undefined,
  });
}
