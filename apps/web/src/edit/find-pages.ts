import { findPaperPage, type DocumentEditor, type PageEditor } from "@pdf-editor/core";
import { resultCap, type FindChunk } from "./find-chunk";

// 本文・結果・権限は覚えない。一度読めた *同じ編集器* だけを、追加の照会に使ってよい。
// 判定も照合も毎ページ、本来の入口を通す。選択位置の確認は別の findLocation に残す。
const searched = new WeakSet<PageEditor>();

export function findChunk(
  editor: DocumentEditor, first: number, query: string, remaining: number,
  clock: () => number = () => performance.now(),
): FindChunk {
  const limit = Number.isSafeInteger(remaining) ? Math.min(resultCap, Math.max(0, remaining)) : 0;
  const deadline = clock() + 2;
  const read = (page: number, cap: number) => {
    const result = findPaperPage(editor, page, query, cap);
    const opened = editor.peek(page);
    if (opened) searched.add(opened);
    return result;
  };
  const { matches, total } = read(first, limit);
  const result: FindChunk = { matches, total, pages: 1, unreadable: 0 };
  // 先頭の進捗と、最初の一致はすぐに返す。それ以外も１往復で先へ進み過ぎない。
  // 未読ページへは移らず、１ページの途中では中断しない。2msは次のページを始める目安。
  while (first > 0 && result.pages < 64 && first + result.pages < editor.pageCount &&
    (limit < resultCap || !matches.length) && clock() < deadline) {
    const next = first + result.pages;
    const opened = editor.peek(next);
    if (!opened || !searched.has(opened)) break;
    let extra;
    try {
      extra = read(next, limit - matches.length);
    } catch {
      // 読めなかったページだけを1回数え、それまでの結果は返す。
      result.pages++;
      result.unreadable++;
      break;
    }
    result.total += extra.total;
    matches.push(...extra.matches);
    result.pages++;
  }
  return result;
}
