// ページのコンテンツ（§7.8.2）。/Contents が配列なら、各ストリームを展開して改行を挟んでつなぐ
// （ストリームの境目は字句の境目にしか来ないので、空白を挟んでも意味は変わらない）。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfRef, PdfStream, type PdfObject } from "../objects";

export interface ContentPart {
  /** ストリームのオブジェクト（直接置かれた壊れたファイルでは null） */
  readonly ref: PdfRef | null;
  /** つないだバイト列での範囲 */
  readonly start: number;
  readonly end: number;
  /** 展開できなかったときの理由（中身は空として扱う） */
  readonly error?: string;
}

export interface PageContent {
  readonly data: Uint8Array;
  readonly parts: readonly ContentPart[];
}

/** ページ（またはフォーム XObject 以外の、/Contents を持つ辞書）のコンテンツをつないだもの。 */
export function pageContent(doc: PdfDocument, page: PdfDict): PageContent {
  const contents = page.get("Contents");
  const resolved = doc.resolve(contents);
  const items: PdfObject[] = Array.isArray(resolved) ? resolved : contents === undefined ? [] : [contents];
  const chunks: Uint8Array[] = [];
  const parts: ContentPart[] = [];
  let length = 0;
  for (const item of items) {
    const ref = item instanceof PdfRef ? item : null;
    const stream = doc.resolve(item);
    if (!(stream instanceof PdfStream)) continue;
    if (chunks.length > 0) {
      chunks.push(NEWLINE);
      length += 1;
    }
    let data: Uint8Array;
    let error: string | undefined;
    try {
      data = doc.decodeStream(stream);
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      data = new Uint8Array(0);
      error = e.message;
    }
    chunks.push(data);
    parts.push({ ref, start: length, end: length + data.length, ...(error === undefined ? {} : { error }) });
    length += data.length;
  }
  const data = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    data.set(c, at);
    at += c.length;
  }
  return { data, parts };
}

const NEWLINE = Uint8Array.of(0x0a);
