import { CannotAdd } from "../add/primitives";
import { fontsFor } from "../add/text";
import type { AddedText } from "../add/types";
import type { PdfDocument } from "../document";
import { formulaGlyphs, parseFormula, type Formula } from "./math";
import { context, need } from "./validate";
import type { AuthorModel, NamedBlock, TypeStyle } from "./types";

export interface Face extends TypeStyle {
  font: string; size: number; leading: number; color: string; align: "start" | "center" | "end";
  before: number; after: number; padding: number;
}
export interface Extent {
  width: number;
  dx: number;
  above: number;
  below: number;
}
export interface Line extends Extent {
  text: string;
  /** Baseline and line height measured from the line's top edge. */
  baseline: number;
  height: number;
}
export const widthError = "横幅が足りません。";
export const widthHint = "幅・余白・文字サイズを見直すか、要素を分けてください。";
const defaults: Record<string, TypeStyle> = {
  heading1: { size: 24, leading: 1.24, before: 14, after: 10 },
  heading2: { size: 17, leading: 1.32, before: 14, after: 8 },
  heading3: { size: 13, leading: 1.4, before: 10, after: 5 },
  table: { size: 10, leading: 1.4, padding: 6 },
  equation: { size: 16, align: "center", padding: 7 },
  folio: { size: 9, leading: 1.2, color: "#536573", after: 0 },
  contents: { size: 11, leading: 1.55 },
  image: { align: "center" },
};

/** Effective defaults before named overrides and optional shrinking. The UI
 * can display the actual inherited values without duplicating typography. */
export function authorRoleStyle({ styles }: Pick<AuthorModel, "styles">, role: string): Face {
  return { font: "body", size: 11, leading: 1.62, color: "#1c2c36", align: "start",
    before: 0, after: 9, padding: 0, ...styles?.body, ...defaults[role],
    ...(role.startsWith("heading") ? styles?.heading : {}), ...styles?.[role] };
}

export function face(model: AuthorModel, block: NamedBlock | "folio", scale = 1): Face {
  const role = block === "folio" ? "folio" : block.kind === "heading" ? "heading" + (block.level ?? 1) : block.kind;
  const own = block !== "folio" && block.style ? model.styles?.[block.style] : undefined;
  const f: Face = { ...authorRoleStyle(model, role), ...own };
  if (block !== "folio" && !block.at) {
    f.size *= scale;
    f.before *= scale; f.after *= scale; f.padding *= scale;
  }
  return f;
}

export function folio(pattern: string, model: AuthorModel, page: number, pages: number): string {
  return pattern.replace(/\{(page|pages|title)\}/g, (_, token: string) =>
    token === "title" ? model.title ?? "" : String(token === "page" ? page : pages));
}

export function listMark(ordered: boolean | undefined, n: number): string {
  return ordered ? (n + 1) + "." : "•";
}

export type Embedded = ReturnType<typeof fontsFor> extends Map<AddedText, infer E> ? E : never;
export interface Typeface { data: Uint8Array; embedded: Embedded }
export interface Typeset { fonts: Map<string, Typeface>; equations: Map<string, Formula> }

/** Collect only the current draft's alphabet. The exact embedded widths drive flow, measurement and drawing. */
export function prepare(doc: PdfDocument, model: AuthorModel, files: Map<string, Uint8Array>): Typeset {
  const needed = new Map<string, { letters: Map<string,string>; first: string }>();
  const equations = new Map<string, Formula>();
  const add = (style: Face, label: string, value: string) => {
    if (!value.trim()) return;
    let entry = needed.get(style.font);
    if (!entry) needed.set(style.font, entry = { letters: new Map(), first: label });
    for (const c of value) {
      if (c === "\n") continue;
      need(!/[\p{M}\p{Cf}\p{Script=Arabic}\p{Script=Hebrew}]/u.test(c),
        "この書き方向または結合文字は、まだ正確に組めません。", "shaping",
        "合成済みの字を使うか、対応する組み方を選んでください。", { id: label });
      if (!entry.letters.has(c)) entry.letters.set(c,label);
    }
  };
  const digits = "0123456789";
  const headings = model.blocks.filter(b => b.kind === "heading");
  for (const b of model.blocks) context({ id: b.id }, () => {
    const include = (value: string) => add(f, b.id, value);
    const f = face(model, b);
    switch (b.kind) {
      case "heading": case "paragraph": include(b.text); break;
      case "list":
        b.items.forEach((s,i) => { include(s); include(listMark(b.ordered, i)); });
        break;
      case "contents":
        for (const h of headings) if (h.kind === "heading" && (h.level ?? 1) <= (b.depth ?? 3)) include(h.text);
        include(digits);
        break;
      case "table":
        for (const c of b.columns) include(c.label);
        for (const row of b.rows) for (const v of Object.values(row.cells)) include(String(v));
        break;
      case "equation": {
        const eq = parseFormula(b.latex);
        equations.set(b.id, eq); include(formulaGlyphs(eq));
        break;
      }
    }
  });
  for (const pattern of [model.paper?.header, model.paper?.footer]) if (pattern) {
    add(face(model, "folio"), "@folio", folio(pattern, model, 1, 1) + (/\{pages?\}/.test(pattern) ? digits : ""));
  }
  const fonts = new Map<string, Typeface>();
  for (const [k, entry] of needed) context({ id: entry.first }, () => {
    const data = files.get(k);
    need(data, "書体がありません: " + k, "asset", "同じ名前のローカル書体を指定してください。");
    const item: AddedText = { kind: "text", x: 0, y: 0, text: [...entry.letters.keys()].join(""), size: 10, font: data };
    try {
      const embedded = fontsFor(doc, [[item]]).get(item)!;
      fonts.set(k, { data, embedded });
    } catch (e) {
      // The subset covers many blocks. Point at the first actual use of a missing character.
      const cp=e instanceof CannotAdd && e.reason==="glyph" && /U\+([\dA-F]{4,6})/.exec(e.message)?.[1];
      if (cp) {
        const label=entry.letters.get(String.fromCodePoint(parseInt(cp,16))) ?? entry.first;
        need(false,(e as CannotAdd).message,"glyph","この文字を含む書体を "+k+" に指定してください。",{id:label});
      }
      throw e;
    }
  });
  return { fonts, equations };
}

export function extent(t: Typeset, f: Face, value: string, size = f.size): Extent {
  const letters = t.fonts.get(f.font)?.embedded.letters;
  const k = size / 1000;
  let x = 0, left = 0, right = 0, above = 0, below = 0;
  for (const c of value) {
    const letter = letters?.get(c.codePointAt(0)!);
    need(letter, "書けない文字: " + c, "glyph", "この文字を含む書体に変更してください。");
    const a = letter.ink;
    if (a) {
      left = Math.min(left, x + a[0]);
      right = Math.max(right, x + a[2]);
      above = Math.max(above, a[3]); below = Math.max(below, -a[1]);
    }
    x += letter.width;
  }
  return { width: (Math.max(right, x) - left) * k, dx: -left * k, above: above * k, below: below * k };
}

const noHead = /^[、。，．：；！？）］｝〉》」』】〕ぁぃぅぇぉっゃゅょァィゥェォッャュョー々,.;:!?)\]}]/u;
const noTail = /[（［｛〈《「『【〔([{]$/u;
const word = /[\p{Script=Latin}\p{N}]/u;
const legalBreak = (a: string, b: string) => !noTail.test(a) && !noHead.test(b) && !(word.test(a) && word.test(b));

/** Greedy wrapping with bounded backtracking: normal word/kinsoku boundaries first, emergency split only for one long word. */
export function wrap(t: Typeset, f: Face, value: string, width: number): Line[] {
  need(width > 0, widthError, "width", widthHint);
  const lines: Line[] = [];
  const emit = (s: string) => {
    const m = extent(t, f, s);
    const ascent = Math.max(.84 * f.size, m.above), descent = Math.max(.16 * f.size, m.below);
    const height = Math.max(f.leading * f.size, ascent + descent + .03 * f.size);
    lines.push({ ...m, text: s, height, baseline: ascent + (height - ascent - descent) / 2 });
    need(lines.length <= 12_000, "行が多すぎます。", "limit");
  };
  for (const paragraph of value.split("\n")) {
    if (!paragraph.trim()) { emit(""); continue; }
    const chars = [...paragraph];
    const letters = t.fonts.get(f.font)!.embedded.letters;
    let start = 0;
    while (start < chars.length) {
      let end = start, last = start, x = 0, left = 0, right = 0;
      while (end < chars.length) {
        const char = chars[end]!;
        const letter = letters.get(char.codePointAt(0)!)!;
        if (letter.ink) {
          left = Math.min(left, x + letter.ink[0]);
          right = Math.max(right, x + letter.ink[2]);
        }
        x += letter.width;
        if ((Math.max(x, right) - left) * f.size > width * 1000 + .00001) break;
        ++end;
        if (end === chars.length || legalBreak(char, chars[end]!)) last = end;
      }
      need(end > start, widthError, "width", widthHint);
      if (end < chars.length && last > start) end = last;
      const part = chars.slice(start, end).join("").trimEnd();
      if (part) emit(part);
      start = end;
      while (start < chars.length && chars[start] === " ") ++start;
    }
  }
  return lines;
}

export function aligned(f: Face, x: number, width: number, content: number): number {
  return x + (width - content) * (f.align === "start" ? 0 : f.align === "center" ? .5 : 1);
}
