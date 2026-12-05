// 構造（§14.7）の段落を、行・段落の推定の正解にする。段落の要素（標準の型が P・H・H1〜H6。RoleMap を辿る）ごとに、
// その下の印つきコンテンツ（MCID。§14.7.5）を集める。入れ子の段落の要素の中身は、内側の段落のもの。
// MCID は、ページ（要素か祖先の /Pg、MCR の /Pg）と、コンテンツ（MCR の /Stm のフォーム、なければページの内容）の中の番号。
import { PdfDict, PdfName, PdfRef, PdfStream, inherited, type PdfDocument, type PdfObject, type TextChar } from "../../src";

const PARAGRAPH = /^(?:P|H\d*)$/;

const refKey = (r: PdfRef) => `${r.num} ${r.gen}`;

/** 印つきコンテンツの鍵：ページ・コンテンツ（フォームの参照か "page"）・MCID */
export const contentKey = (page: PdfRef, form: PdfRef | null, mcid: number) => `${refKey(page)}|${form ? refKey(form) : "page"}|${mcid}`;

/** 文書の段落の要素ごとの、印つきコンテンツの鍵の集まり（構造がなければ空） */
export function structParagraphs(doc: PdfDocument): Set<string>[] {
  const root = asDict(doc.resolve(doc.catalog?.get("StructTreeRoot")));
  if (!root) return [];
  const roleMap = asDict(doc.resolve(root.get("RoleMap")));
  const standard = (type: string) => {
    let t = type;
    for (let i = 0; i < 16; i++) {
      const next = doc.resolve(roleMap?.get(t));
      if (!(next instanceof PdfName) || next.name === t) break;
      t = next.name;
    }
    return t;
  };
  const out: Set<string>[] = [];
  const seen = new Set<string>();
  let budget = 2_000_000;
  const visit = (node: PdfObject | undefined, page: PdfRef | null, para: Set<string> | null, depth: number) => {
    if (node === undefined || depth > 256 || --budget < 0) return;
    if (typeof node === "number") {
      if (para && page && Number.isInteger(node)) para.add(contentKey(page, null, node));
      return;
    }
    if (Array.isArray(node)) {
      for (const k of node) visit(k, page, para, depth + 1);
      return;
    }
    if (node instanceof PdfRef) {
      if (seen.has(refKey(node))) return;
      seen.add(refKey(node));
    }
    const dict = asDict(doc.resolve(node));
    if (!dict) return;
    const type = nameOf(doc.resolve(dict.get("Type")));
    const own = dict.get("Pg");
    const pg = own instanceof PdfRef ? own : page;
    if (type === "MCR") {
      const mcid = doc.resolve(dict.get("MCID"));
      const stm = dict.get("Stm");
      if (para && pg && typeof mcid === "number") para.add(contentKey(pg, stm instanceof PdfRef ? stm : null, mcid));
      return;
    }
    if (type === "OBJR") return;
    const s = nameOf(doc.resolve(dict.get("S")));
    let target = para;
    if (s !== null && PARAGRAPH.test(standard(s))) {
      target = new Set();
      out.push(target);
    }
    visit(dict.get("K"), pg, target, depth + 1);
  };
  visit(root.get("K"), null, null, 0);
  return out.filter((p) => p.size > 0);
}

/** 字の印つきコンテンツの鍵（いちばん内側の MCID のある印）。注釈の外観の字と、印のない字は null */
export function charKey(c: TextChar, page: PdfRef): string | null {
  if (c.source.fromAnnotation) return null;
  for (let i = c.marks.length - 1; i >= 0; i--) {
    const m = c.marks[i]!;
    if (m.mcid !== null) return contentKey(page, m.form, m.mcid);
  }
  return null;
}

const asDict = (o: PdfObject | undefined): PdfDict | null => (o instanceof PdfDict ? o : o instanceof PdfStream ? o.dict : null);
const nameOf = (o: PdfObject | undefined) => (o instanceof PdfName ? o.name : null);

/** ページの範囲（CropBox、なければ MediaBox。親から受け継ぐ）。行・段落の推定の手がかり */
export function pageBounds(doc: PdfDocument, page: PdfDict): [number, number, number, number] | undefined {
  for (const key of ["CropBox", "MediaBox"]) {
    const box = doc.resolve(inherited(doc, page, key));
    if (!Array.isArray(box) || box.length < 4) continue;
    const n = box.slice(0, 4).map((x) => doc.resolve(x));
    if (!n.every((x) => typeof x === "number" && Number.isFinite(x))) continue;
    const [a, b, c, d] = n as number[];
    return [Math.min(a!, c!), Math.min(b!, d!), Math.max(a!, c!), Math.max(b!, d!)];
  }
  return undefined;
}
