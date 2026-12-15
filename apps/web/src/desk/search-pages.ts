import type { PaperMatches, SearchMatch } from "@pdf-editor/core";

export const resultCap = 600;

export interface MatchesSoFar {
  hits: SearchMatch[];
  total: number;
  pages: number;
  unreadable: number;
  searching: boolean;
}

/** One request in flight. Each worker reply already yields to the browser.
 * Start with the first page immediately, publish the first hit wherever it is,
 * and never scan past a change in the requested document or query. */
export async function searchPages(
  count: number,
  read: (page: number, limit: number) => Promise<PaperMatches>,
  current: () => boolean,
  publish: (matches: MatchesSoFar) => void,
) {
  const hits: SearchMatch[] = [];
  let total = 0, unreadable = 0, last = performance.now(), shown = 0;
  for (let page = 0; page < count && current(); page++) {
    let result: PaperMatches | undefined;
    try { result = await read(page, resultCap - hits.length); }
    catch { unreadable++; }
    if (!current()) return;
    if (result) {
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
