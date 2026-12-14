import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, type PdfRef } from "../objects";
import { addAnnotation, attach, isAnnotation, warnIfCovered } from "./annotation";
import { fits, overlay, visible } from "./page";
import { checkDocument } from "./permissions";
import { CannotAdd, check, strokes, type Painted } from "./primitives";
import { imageMark, type ImageCache } from "./image";
import { fontsFor, textMark } from "./text";
import type { AddedArea, AdditionFailure, AdditionOutput, AdditionResult, PageAddition, PageAdditions } from "./types";

export type * from "./types";

function paint(doc: PdfDocument, item: PageAddition, fonts: ReturnType<typeof fontsFor>, images: ImageCache): Painted {
  if (item?.kind === "image") return { kind: item.kind, mark: imageMark(doc, item, images) };
  if (item?.kind === "text") return { kind: item.kind, mark: textMark(item, fonts.get(item)!) };
  check(item && item.kind === "stroke", "対応していない書き足しです。");
  return { kind: item.kind, mark: strokes(item.paths, item.width, item.color) };
}

function apply(doc: PdfDocument, requests: readonly PageAdditions[]): AddedArea[] {
  checkDocument(doc);
  const pages = doc.getPages();
  // getPages は壊れた木からも読めたページを返す。他の読み手が同じページを
  // 見つけられない木まで、書き足しとして保存してしまわない。
  const root = doc.catalog;
  const type = doc.resolve(root?.get("Type"));
  const tree = doc.resolve(root?.get("Pages"));
  check(type instanceof PdfName && type.name === "Catalog" && tree instanceof PdfDict &&
    Array.isArray(doc.resolve(tree.get("Kids"))) && doc.resolve(tree.get("Count")) === pages.length,
    "文書目録かページの一覧が壊れているため、書き足すページを確定できません。", "page");
  const groups = new Map<number, PageAddition[]>();
  for (const { page, items } of requests) {
    check(Number.isInteger(page) && page >= 0 && page < pages.length, "指定したページがありません。", "page");
    check(Array.isArray(items) && items.length, "書き足すものがありません。");
    if (!groups.has(page)) groups.set(page, []);
    const group = groups.get(page)!;
    for (const item of items) group.push(item);
  }
  check(groups.size, "書き足すページがありません。");
  // 暗号化辞書の許可は本文（ビット 4）と注釈（ビット 6）が別。混在時は双方が必要。
  for (const items of groups.values()) {
    for (const item of items) {
      if (isAnnotation(item)) check(!doc.security || doc.security.allows(6), "注釈の変更が許可されていません。", "permission");
      else check(doc.mayModify, "本文の変更が許可されていません。", "permission");
    }
  }
  const fonts = fontsFor(doc, groups.values());
  const images: ImageCache = new Map();
  const areas: AddedArea[] = [];
  for (const [page, items] of groups) {
    const { ref, dict } = pages[page]!;
    check(ref, "ページに独立した参照がありません。", "page");
    const updated = new PdfDict(new Map(dict.map));
    const bounds = visible(doc, dict);
    const onPaper: AddedArea[] = [];
    const marks: Painted[] = [];
    const annotations: PdfRef[] = [];
    for (const item of items) {
      const entry = isAnnotation(item) ? addAnnotation(doc, ref, item) : paint(doc, item, fonts, images);
      const area = "mark" in entry ? entry.mark.bounds : entry.bounds;
      check(fits(area, bounds), "書き足しがページの表示範囲に収まりません。", "bounds");
      const placed = { page, kind: item.kind, bounds: area };
      areas.push(placed);
      if ("ref" in entry) annotations.push(entry.ref);
      else {
        onPaper.push(placed);
        marks.push(entry);
      }
    }
    if (marks.length) overlay(doc, updated, marks);
    if (annotations.length) attach(doc, updated, annotations);
    if (onPaper.length) warnIfCovered(doc, updated, onPaper);
    doc.setObject(ref, updated);
  }
  // 読み直した相互参照表に非常に大きな番号があっても、新しい参照を上限外に作らない。
  check(doc.changeMark().next <= 8_388_608, "書き足し用のオブジェクト番号が足りません。", "rewrite");
  return areas;
}

function failure(e: unknown, saving: boolean): AdditionFailure {
  if (e instanceof CannotAdd) return { ok: false, reason: e.reason, message: e.message };
  if (e instanceof PdfError) return { ok: false, reason: saving ? "rewrite" : "content", message: e.message };
  throw e;
}

/** 成功時だけ、この編集中の文書に反映する。保存は doc.rewrite()。 */
export function addToPage(doc: PdfDocument, page: number, items: readonly PageAddition[]): AdditionResult {
  const before = doc.changeMark();
  try {
    return { ok: true, areas: apply(doc, [{ page, items }]) };
  } catch (e) {
    doc.restoreChanges(before);
    return failure(e, false);
  }
}

/** 全ページ分をまとめて書き直した PDF を返す。成功・失敗を問わず、呼び出し元の変更状態を保つ。 */
export function rewriteWithAdditions(doc: PdfDocument, requests: readonly PageAdditions[]): AdditionOutput {
  const before = doc.changeMark();
  let saving = false;
  try {
    const areas = apply(doc, requests);
    saving = true;
    return { ok: true, areas, bytes: doc.rewrite() };
  } catch (e) {
    return failure(e, saving);
  } finally {
    doc.restoreChanges(before);
  }
}

export { createBlankPdf, type PaperSize } from "./blank";
