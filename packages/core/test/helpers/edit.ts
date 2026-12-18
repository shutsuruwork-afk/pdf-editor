// 編集のテストの共通部品：1ページの文書を組み立て、行を探して書き換える。
import { expect } from "vitest";
import { DocumentEditor, PdfDocument, PdfStream, TextExtractor, lineText, pageContent, type EditResult, type PageEditor, type PdfObject } from "../../src";
import { PdfBuilder, enc } from "./build";

export const HELVETICA = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
export const COURIER = "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>";
export const HELVETICA_BOLD = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>";

export type Objects = Record<number, string | [string, string]>;

/**
 * 1: カタログ、2: ページ木、3: ページ、4: コンテンツ、10: Helvetica（/F1）、11: Courier（/F2）。ほかは objects
 * （[辞書, 中身] はストリーム）。resources はページの資源、annots はページの /Annots の中身（なければ置かない）。
 * parent が false なら、ページに /Parent がない（読み手はページ木を根から辿るので読めるが、編集器は、続きのページを
 * 足す所を読めない：ページを足せないページ）。
 */
export function build(content: string, objects: Objects = {}, resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>", annots?: string, parent = true): Uint8Array {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, `<< /Type /Page ${parent ? "/Parent 2 0 R " : ""}/MediaBox [0 0 600 800] /Contents 4 0 R /Resources ${resources}${annots === undefined ? "" : ` /Annots [${annots}]`} >>`);
  b.stream(4, "", enc(content));
  const all: Objects = { 10: HELVETICA, 11: COURIER, ...objects };
  for (const [n, o] of Object.entries(all)) {
    if (typeof o === "string") b.obj(Number(n), o);
    else b.stream(Number(n), o[0], enc(o[1]));
  }
  b.xrefTable(`<< /Size ${Math.max(4, ...Object.keys(all).map(Number)) + 1} /Root 1 0 R >>`);
  return b.bytes();
}

export function open(content: string, objects: Objects = {}, resources?: string, annots?: string, parent = true): DocumentEditor {
  return new DocumentEditor(PdfDocument.load(build(content, objects, resources, annots, parent)));
}

/**
 * 文書のページ（ページ木の並び。足した続きのページも）ごとの、描かれる字と位置（字の原点。小数6桁）。アプリの保存
 * （rewrite）を読み直したもの：編集器の覚えを通さない
 */
export function drawn(editor: DocumentEditor): [string, number, number][][] {
  const doc = PdfDocument.load(editor.doc.rewrite());
  const extractor = new TextExtractor(doc);
  const fine = (x: number) => Math.round(x * 1e6) / 1e6 + 0;
  return doc.getPages().map((p) => extractor.page(p.dict).chars.map((c) => [c.text, fine(c.matrix[4]), fine(c.matrix[5])]));
}

/** drawn を、ページごとの行（"ベースライン:文"。上から。行の終わりの空白は除く）で */
export function saved(editor: DocumentEditor): string[][] {
  return drawn(editor).map((chars) => {
    const rows = new Map<number, string>();
    for (const [text, , y] of chars) rows.set(Math.round(y * 1000) / 1000 + 0, (rows.get(Math.round(y * 1000) / 1000 + 0) ?? "") + text);
    return [...rows].sort((a, b) => b[0] - a[0]).map(([y, t]) => `${y}:${t.trimEnd()}`);
  });
}

/** 文字列が text の行の番号（なければ失敗） */
export function lineOf(page: PageEditor, text: string): number {
  const i = page.lines.findIndex((l) => lineText(l) === text);
  expect(i, `line ${JSON.stringify(text)} in ${JSON.stringify(page.lines.map(lineText))}`).toBeGreaterThanOrEqual(0);
  return i;
}

/** 行 line の文字列の中の find を replacement に書き換える */
export function edit(editor: DocumentEditor, line: string, find: string, replacement: string, pageIndex = 0, anchor?: "start" | "center" | "end"): EditResult {
  const page = editor.page(pageIndex);
  const index = lineOf(page, line);
  const at = line.indexOf(find);
  expect(at, `${JSON.stringify(find)} in ${JSON.stringify(line)}`).toBeGreaterThanOrEqual(0);
  // 要素は1字ずつ（合字のない書体で使うこと）
  return page.replace(index, { from: at, to: at + find.length, text: replacement }, anchor ? { anchor } : {});
}

/** ページの内容（展開したもの）を文字列で */
export function contentOf(editor: DocumentEditor, pageIndex = 0): string {
  const page = editor.doc.getPages()[pageIndex]!;
  return Buffer.from(pageContent(editor.doc, page.dict).data).toString("latin1");
}

/** ストリームの中身（展開したもの）を文字列で */
export function streamText(editor: DocumentEditor, num: number): string {
  const s = editor.doc.getObject(num, 0) as PdfObject;
  if (!(s instanceof PdfStream)) throw new Error(`object ${num} is not a stream`);
  return Buffer.from(editor.doc.decodeStream(s)).toString("latin1");
}

const round = (x: number) => Math.round(x * 1000) / 1000 + 0;

/** ページの字と位置（字の原点。小数3桁） */
export function placed(page: PageEditor): [string, number, number][] {
  return page.text.chars.map((c) => [c.text, round(c.matrix[4]), round(c.matrix[5])]);
}

export function lines(editor: DocumentEditor, pageIndex = 0): string[] {
  return editor.page(pageIndex).lines.map(lineText);
}
