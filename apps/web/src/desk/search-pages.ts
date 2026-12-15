import type { PaperMatches, SearchMatch } from "@pdf-editor/core";
import { resultCap, type FindChunk } from "../edit/find-chunk";
export { resultCap };

type Reply = PaperMatches | FindChunk;

export interface MatchesSoFar {
  hits: SearchMatch[];
  total: number;
  pages: number;
  unreadable: number;
  searching: boolean;
}

/** One request in flight. Already searched pages can share a bounded reply.
 * Start with the first page immediately, publish the first hit wherever it is,
 * and discard the entire reply before publishing or asking again if the request changed. */
export async function searchPages(
  count: number,
  read: (page: number, limit: number) => Promise<Reply>,
  current: () => boolean,
  publish: (matches: MatchesSoFar) => void,
) {
  const hits: SearchMatch[] = [];
  let total = 0, unreadable = 0, last = performance.now(), shown = 0;
  for (let page = 0; page < count && current(); page++) {
    let result: Reply | undefined;
    try { result = await read(page, resultCap - hits.length); }
    catch { unreadable++; }
    if (!current()) return;
    if (result) {
      if ("pages" in result) {
        page += result.pages - 1;
        unreadable += result.unreadable;
      }
      total += result.total;
      hits.push(...result.matches);
    }
    const complete = page === count - 1;
    const now = performance.now();
    if (complete || !page || (!shown && hits.length) || now - last >= 90) {
      last = now;
      shown = hits.length;
      publish({ hits: hits.slice(), total, pages: page + 1, unreadable, searching: !complete });
    }
  }
}
