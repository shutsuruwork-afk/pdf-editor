// 注釈（ISO 32000-2 §12.5）。読める幾何と描ける外観の両方を同じ座標から作る。
// 付箋の文字は利用者が開く /Contents。アイコンをページに焼き込まない。
import type { PdfDocument } from "../document";
import { PdfDict, PdfName, PdfString, type PdfObject, type PdfRef } from "../objects";
import { inherited } from "../text/extract";
import { CannotAdd, check, dict, form, name, numbers, point, positive, rgb, strokes, type Mark } from "./primitives";
import type { AddedArea, AddedAnnotation, AddBox, AddColor, PageAddition } from "./types";

function text(s: string): PdfString {
  check(typeof s === "string" && !/\p{Cs}/u.test(s), "注釈の文字列が不正です。");
  const data = new Uint8Array(s.length * 2 + 2);
  const v = new DataView(data.buffer);
  v.setUint16(0, 0xfeff);
  for (let i = 0; i < s.length; i++) v.setUint16(i * 2 + 2, s.charCodeAt(i));
  return new PdfString(data, true);
}

function dimensions(rect: AddBox): number[] {
  check(Array.isArray(rect) && rect.length === 4 && [...rect].every(Number.isFinite) &&
    rect[0] < rect[2] && rect[1] < rect[3], "矩形を [左, 下, 右, 上] で指定してください。");
  return [rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]];
}

function border(width: number): PdfDict {
  positive(width);
  return dict({ S: name("S"), W: width });
}

function appearance(a: AddedAnnotation, props: Record<string, PdfObject>, color: AddColor): Mark {
  switch (a.kind) {
    case "note": {
      const { x, y, size = 20 } = a;
      check(typeof a.contents === "string" && a.contents.trim(), "付箋の本文がありません。");
      point([x, y]);
      positive(size);
      props.Subtype = name("Text");
      props.Name = name("Note");
      props.Open = false;
      props.Border = [0, 0, 0];
      // 折り返しと罫。原点・大きさを変えても、線の外周まで矩形に入る。
      return {
        bounds: [x, y, x + size, y + size],
        commands: [
          numbers([size / 20, 0, 0, size / 20, x, y]) + " cm",
          numbers(color) + " rg 0.12 0.12 0.1 RG 1 w 1 j",
          "1 1 m 19 1 l 19 13 l 13 19 l 1 19 l h B",
          "13 19 m 13 13 l 19 13 l S 4 10 m 15 10 l 4 6 m 12 6 l S",
        ].join("\n"),
      };
    }
    case "highlight": {
      const opacity = a.opacity ?? 0.45;
      check(Number.isFinite(opacity) && opacity > 0 && opacity <= 1, "蛍光ペンの濃さが不正です。");
      const box = dimensions(a.rect);
      const [x, y, u, v] = a.rect;
      props.Subtype = name("Highlight");
      // 表示ソフトが読む順（上の辺を左→右、次に下の辺を左→右）。
      props.QuadPoints = [x, v, u, v, x, y, u, y];
      props.Border = [0, 0, 0];
      props.CA = opacity;
      return {
        bounds: [...a.rect], commands: "/Tint gs " + numbers(color) + " rg " + numbers(box) + " re f",
        resources: dict({ ExtGState: dict({ Tint: dict({ Type: name("ExtGState"), ca: opacity, BM: name("Normal") }) }) }),
      };
    }
    case "square": {
      const w = a.width ?? 1;
      dimensions(a.rect);
      const [x, y, u, v] = a.rect;
      props.Subtype = name("Square");
      props.BS = border(w);
      check(w < Math.min(u - x, v - y), "枠の幅が大きすぎます。");
      return {
        bounds: [...a.rect],
        commands: numbers(color) + " RG " + numbers([w]) + " w 0 j [] 0 d " +
          numbers([x + w / 2, y + w / 2, u - x - w, v - y - w]) + " re S",
      };
    }
    case "line": {
      const w = a.width ?? 1;
      const mark = strokes([[a.from, a.to]], w, color);
      check(a.from[0] !== a.to[0] || a.from[1] !== a.to[1], "線の長さがありません。");
      props.Subtype = name("Line");
      props.L = [...a.from, ...a.to];
      props.BS = border(w);
      return mark;
    }
    case "ink": {
      const w = a.width ?? 1;
      const mark = strokes(a.paths, w, color);
      props.Subtype = name("Ink");
      props.InkList = a.paths.map(p => p.flat());
      props.BS = border(w);
      return mark;
    }
    default: throw new CannotAdd("input", "対応していない注釈です。");
  }
}

export function isAnnotation(item: PageAddition): item is AddedAnnotation {
  return ["note", "highlight", "square", "line", "ink"].includes(item?.kind);
}

export function addAnnotation(doc: PdfDocument, page: PdfRef, a: AddedAnnotation): { ref: PdfRef; bounds: AddBox } {
  const color = a.color ?? (a.kind === "note" || a.kind === "highlight" ? [1, 0.85, 0.15] : [0.9, 0.1, 0.1]);
  const props: Record<string, PdfObject> = { Type: name("Annot"), P: page, F: 4, C: rgb(color) };
  const mark = appearance(a, props, color);
  // Poppler は /Text に外観があっても左上を固定して回転を打ち消し、ページ上で
  // アイコンの幅だけ外に描く。回転ページでは同じ本文と外観を持つ位置固定のメモにする。
  if (a.kind === "note") {
    const target = doc.resolve(page);
    const rotation = target instanceof PdfDict ? doc.resolve(inherited(doc, target, "Rotate")) : 0;
    if (typeof rotation === "number" && rotation % 360 !== 0) {
      props.Subtype = name("Stamp");
      props.Name = name("Comment");
      props.Subj = text("付箋");
      delete props.Open;
    }
  }
  if (a.contents !== undefined) props.Contents = text(a.contents);
  if (a.author !== undefined) props.T = text(a.author);
  props.Rect = [...mark.bounds];
  props.AP = dict({ N: form(doc, mark) });
  return { ref: doc.createObject(dict(props)), bounds: mark.bounds };
}

export function attach(doc: PdfDocument, page: PdfDict, added: PdfRef[]): void {
  const old = doc.resolve(page.get("Annots"));
  check(old === null || Array.isArray(old), "元の注釈配列を読み取れません。", "content");
  // 巨大な配列は注釈をすべて無視する読み手がある（Annex C の互換範囲）。
  check((old?.length ?? 0) + added.length <= 32_767, "1 ページの注釈が多すぎます。", "content");
  page.map.set("Annots", [...(old ?? []), ...added]);
}

/** 本文を注釈の下から上へ移すために、既存のスタンプや入力欄を消したり焼き込んだりはしない。 */
export function warnIfCovered(doc: PdfDocument, page: PdfDict, areas: AddedArea[]): void {
  const annotations = doc.resolve(page.get("Annots"));
  if (!Array.isArray(annotations)) return;
  for (const ref of annotations) {
    const a = doc.resolve(ref);
    if (!(a instanceof PdfDict)) continue;
    const flags = doc.resolve(a.get("F"));
    if (typeof flags === "number" && (flags & (2 | 32))) continue; // Hidden または NoView
    const type = doc.resolve(a.get("Subtype"));
    if (type instanceof PdfName && type.name === "Popup" && doc.resolve(a.get("Open")) !== true) continue;
    const rect = doc.resolve(a.get("Rect"));
    if (!Array.isArray(rect) || rect.length !== 4) continue;
    const values = rect.map(x => doc.resolve(x));
    if (!values.every(x => typeof x === "number" && Number.isFinite(x))) continue;
    const [x, y, u, v] = values as [number, number, number, number];
    const left = Math.min(x, u), bottom = Math.min(y, v), right = Math.max(x, u), top = Math.max(y, v);
    for (const placed of areas) {
      const [l, b, r, t] = placed.bounds;
      if (placed.warning?.coverage === "full" || left >= r || right <= l || bottom >= t || top <= b) continue;
      const full = left <= l && bottom <= b && right >= r && top >= t;
      placed.warning = {
        reason: "annotation-overlap", coverage: full ? "full" : "partial",
        message: full ? "注釈の下に入るため、書き足した内容が全て隠れることがあります。" :
          "注釈と重なるため、書き足した内容の一部が隠れることがあります。",
      };
    }
  }
}
