// §7.7.3.3、§7.8.2、§8.4。元の描画列の状態を後の描画へ漏らさない。
// 祖先・共有の資源辞書、内容ストリーム、注釈配列には直接書き込まない。
import { pageContent, parseContent } from "../content";
import type { PdfDocument } from "../document";
import { PdfDict, PdfName, type PdfObject, PdfRef, PdfStream } from "../objects";
import { inherited } from "../text/extract";
import { check, form, stream, type Painted } from "./primitives";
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

/**
 * q/Q は変換・色・クリップ等を戻すが、未描画のパスは戻さない。n で捨ててから Q。
 * 行末のコメント、閉じ忘れたテキスト・任意表示・互換区間の中にも書き込まない。
 */
function isolation(doc: PdfDocument, page: PdfDict, names: Set<string>): { start: string; end: string } {
  const content = pageContent(doc, page);
  check(!content.parts.some(p => p.error), "元の描画列を展開できず、元の画と書き足しを分離できません。", "content");
  let level = 0, low = 0, marked = 0, compatibility = 0, text = false;
  for (const op of parseContent(content.data)) {
    switch (op.operator) {
      case "q": level++; break;
      case "Q": low = Math.min(low, --level); break;
      case "BT": text = true; break;
      case "ET": text = false; break;
      case "BMC": case "BDC": marked++; break;
      case "EMC": marked = Math.max(0, marked - 1); break;
      case "BX": compatibility++; break;
      case "EX": compatibility = Math.max(0, compatibility - 1); break;
      case "Do": if (op.operands[0] instanceof PdfName) names.add(op.operands[0].name); break;
    }
  }
  const guards = 1 - low;
  check(guards + level + marked + compatibility <= 4096 && guards <= 4096, "描画列の区間が閉じていません。", "content");
  return {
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
  const { start, end } = isolation(doc, page, names);
  let next = 0;
  const draws: string[] = [];
  for (const { mark } of marks) {
    let key: string;
    do key = "Add" + ++next; while (names.has(key));
    objects.map.set(key, form(doc, mark));
    draws.push("/" + key + " Do\n");
  }
  resources.map.set("XObject", objects);
  page.map.set("Resources", resources);
  const prefix = list.length ? [stream(doc, {}, start)] : [];
  const suffix = stream(doc, {}, (list.length ? end : "") + draws.join(""));
  page.map.set("Contents", [...prefix, ...list, suffix]);
}
