// §7.7.3.3、§7.8.2、§8.4。元の描画列の状態を後の描画へ漏らさない。
// 祖先・共有の資源辞書、内容ストリーム、注釈配列には直接書き込まない。
import { OPERATORS, pageContent, parseContent } from "../content";
import type { PdfDocument } from "../document";
import { PdfDict, PdfName, type PdfObject, PdfRef, PdfStream } from "../objects";
import { inherited } from "../text/extract";
import { check, form, name, stream, type Painted } from "./primitives";
import type { AddBox } from "./types";

function box(doc: PdfDocument, page: PdfDict, key: string): AddBox | null {
  const value = doc.resolve(inherited(doc, page, key));
  if (value === null) return null;
  check(Array.isArray(value) && value.length === 4, key + " を読めません。", "page");
  const p = value.map(x => doc.resolve(x));
  check(p.every(x => typeof x === "number" && Number.isFinite(x)), key + " を読めません。", "page");
  const [x, y, u, v] = p as [number, number, number, number];
  return [Math.min(x, u), Math.min(y, v), Math.max(x, u), Math.max(y, v)];
}

export function visible(doc: PdfDocument, page: PdfDict): AddBox {
  const m = box(doc, page, "MediaBox");
  check(m, "用紙の範囲がわかりません。", "page");
  const c = box(doc, page, "CropBox") ?? m;
  return [Math.max(m[0], c[0]), Math.max(m[1], c[1]), Math.min(m[2], c[2]), Math.min(m[3], c[3])];
}

export function fits([x, y, u, v]: AddBox, b: AddBox): boolean {
  return x >= b[0] && y >= b[1] && u <= b[2] && v <= b[3] && x < u && y < v;
}

function copy(doc: PdfDocument, o: PdfObject | undefined): PdfDict {
  const d = doc.resolve(o);
  check(d === null || d instanceof PdfDict, "ページの資源辞書を読めません。", "content");
  return new PdfDict(new Map(d?.map));
}

// 資源辞書が自分を含むだけでは循環とは限らない。実際に Do で呼ぶ枝だけを辿る。
function recursiveCall(doc: PdfDocument, pageResources: PdfDict, calls: Set<string>): boolean {
  const active = new Set<PdfStream>(), done = new Set<PdfStream>();
  function visit(resources: PdfDict, keys: Set<string>): boolean {
    const objects = doc.resolve(resources.get("XObject"));
    if (!(objects instanceof PdfDict)) return false;
    for (const key of keys) {
      const x = doc.resolve(objects.get(key));
      if (!(x instanceof PdfStream) || done.has(x)) continue;
      const type = doc.resolve(x.dict.get("Subtype"));
      if (!(type instanceof PdfName) || type.name !== "Form") continue;
      if (active.has(x)) return true;
      check(active.size < 64, "フォームの呼出しが深すぎます。", "content");
      const local = doc.resolve(x.dict.get("Resources")) ?? pageResources;
      if (local instanceof PdfDict && local.get("XObject") != null) {
        const inner = new Set<string>();
        for (const op of parseContent(doc.decodeStream(x))) {
          if (op.operator === "Do" && op.operands[0] instanceof PdfName) inner.add(op.operands[0].name);
        }
        active.add(x);
        if (visit(local, inner)) return true;
        active.delete(x);
      }
      done.add(x);
    }
    return false;
  }
  return visit(pageResources, calls);
}

/**
 * q/Q は変換・色・クリップ等を戻すが、未描画のパスは戻さない。n で捨ててから Q。
 * 行末のコメント、閉じ忘れたテキスト・任意表示・互換区間の中にも書き込まない。
 */
function isolation(doc: PdfDocument, page: PdfDict, resources: PdfDict, names: Set<string>) {
  const content = pageContent(doc, page);
  check(!content.parts.some(p => p.error || p.guessed), "元の描画列を正確に展開できず、書き足しを分離できません。", "content");
  const calls = new Set<string>();
  let level = 0, low = 0, marked = 0, compatibility = 0, text = false;
  let unguarded = false, unsafe = false;
  for (const op of parseContent(content.data)) {
    const { operator: k, operands: a } = op;
    if (level === 0 && k !== "q") unguarded = true;
    // 書体名のない Tf などを見た時点でページの解釈を打ち切る読み手がある。
    if (!compatibility && ((!OPERATORS.has(k) && text) ||
        (k === "Tf" && (a.length !== 2 || !(a[0] instanceof PdfName) || typeof a[1] !== "number")) ||
        ((k === "cm" || k === "Tm") && (a.length !== 6 || a.some(x => typeof x !== "number"))))) unsafe = true;
    switch (k) {
      case "q": level++; break;
      case "Q": low = Math.min(low, --level); break;
      case "BT": text = true; break;
      case "ET": text = false; break;
      case "BMC": case "BDC": marked++; break;
      case "EMC": marked = Math.max(0, marked - 1); break;
      case "BX": compatibility++; break;
      case "EX": compatibility = Math.max(0, compatibility - 1); break;
      case "Do": if (a[0] instanceof PdfName) calls.add(a[0].name); break;
    }
  }
  for (const key of calls) names.add(key);
  // 元から閉じた q … Q の並びは包み直さない。余分な q でインライン画像の
  // まとめ方が変わると、表示ソフトによっては補間後の画素まで変わる。
  const guards = !unguarded && !level && !low ? 0 : 1 - low;
  check(guards + level + marked + compatibility <= 4096 && guards <= 4096, "描画列の区間が閉じていません。", "content");
  return {
    wrap: unsafe || recursiveCall(doc, resources, calls) ? content.data : null,
    start: "q\n".repeat(guards),
    end: "\n" + (text ? "ET\n" : "") + "EMC\n".repeat(marked) + "EX\n".repeat(compatibility) +
      "n\n" + "Q\n".repeat(guards + level),
  };
}

export function overlay(doc: PdfDocument, page: PdfDict, marks: Painted[]): void {
  const resources = copy(doc, inherited(doc, page, "Resources"));
  const objects = copy(doc, resources.get("XObject"));
  const names = new Set(objects.map.keys());
  const old = page.get("Contents");
  const resolved = doc.resolve(old);
  const list = Array.isArray(resolved) ? resolved : resolved === null ? [] : [old!];
  check(list.every(x => x instanceof PdfRef && doc.resolve(x) instanceof PdfStream),
    "元の Contents を失わずに書き足せません。", "content");
  const { start, end, wrap } = isolation(doc, page, resources, names);
  let next = 0;
  const draws: string[] = [];
  if (wrap) {
    // 元の命令は一字も直さず、解釈の打ち切り・再帰の影響だけを Form 内で止める。
    // 構造タグ付きでは MCID の所属を動かさない。ページを直す作業とは切り分ける。
    check(page.get("StructParents") == null, "構造タグを保ったまま元の描画列を分離できません。", "content");
    let key = "Original";
    while (names.has(key)) key += "_";
    objects.map.set(key, stream(doc, {
      Type: name("XObject"), Subtype: name("Form"), BBox: [...box(doc, page, "MediaBox")!],
      Resources: new PdfDict(new Map(resources.map)),
    }, wrap, true));
    draws.push("/" + key + " Do\n");
  }
  for (const { mark } of marks) {
    let key: string;
    do key = "Add" + ++next; while (names.has(key));
    objects.map.set(key, form(doc, mark));
    draws.push("/" + key + " Do\n");
  }
  resources.map.set("XObject", objects);
  page.map.set("Resources", resources);
  const prefix = !wrap && start && list.length ? [stream(doc, {}, start)] : [];
  const suffix = stream(doc, {}, (!wrap && list.length ? end : "") + draws.join(""));
  page.map.set("Contents", [...prefix, ...(wrap ? [] : list), suffix]);
}
