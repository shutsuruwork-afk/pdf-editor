import { expect, it, vi } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, findPaperPage, locatePaperMatch, type SearchMatch } from "@pdf-editor/core";
import { searchPages, type MatchesSoFar, resultCap } from "../src/desk/search-pages";
import { findChunk } from "../src/edit/find-pages";
import { makePdf } from "./helpers/app";

function sample(count: number, text = (p: number) => "FILE " + p) {
  const pages = Array.from({ length: count }, (_, i) => i + 4);
  return new DocumentEditor(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count " + count + " /Kids [" + pages.map(p => p + " 0 R").join(" ") + "] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ...pages.map(p => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R >> >> /Contents " + (p + count) + " 0 R >>"),
    ...pages.map((_, i) => ({ dict: "", stream: "BT /F 10 Tf 48 703 Td (" + text(i) + ") Tj 3 Tr 0 -16 Td (PRIVATE) Tj ET" })),
  ])));
}
const tick = () => 0;
const warm = (e: DocumentEditor) => {
  for (let p = 0; p < e.pageCount; p++) findChunk(e, p, "FILE", resultCap, tick);
};

it("does not pass the first page, a cold reading, the slice budget or the first visible hit", () => {
  const e = sample(100, p => p === 4 ? "FOUND" : "FILE");
  e.page(2); // Opened for display, not searched.
  expect(findChunk(e, 1, "x", resultCap, tick).pages).toBe(1);
  warm(e);
  expect(findChunk(e, 0, "x", resultCap, tick).pages).toBe(1);
  expect(findChunk(e, 2, "FOUND", resultCap, tick)).toMatchObject({ pages: 3, matches: [{ page: 4 }] });
  expect(findChunk(e, 2, "PRIVATE", resultCap, tick)).toEqual({ pages: 64, total: 0, matches: [], unreadable: 0 });
  let t = 0;
  expect(findChunk(e, 1, "x", resultCap, () => t++).pages).toBe(2);
});

it("returns the same overlapping matches, immutable positions, cap and uncapped count as separate reads", async () => {
  const e = sample(83, p => "A".repeat(12) + " " + p);
  warm(e);
  const expected: SearchMatch[] = [];
  let total = 0;
  for (let p = 0; p < e.pageCount; p++) {
    const one = findPaperPage(e, p, "AAA", resultCap - expected.length);
    expected.push(...one.matches);
    total += one.total;
  }
  const seen: MatchesSoFar[] = [];
  const calls: number[] = [];
  await searchPages(e.pageCount, async (p, limit) => {
    calls.push(p);
    return findChunk(e, p, "AAA", limit, tick);
  }, () => true, m => seen.push(m));
  expect(calls).toEqual([0, 1, 65]);
  expect(seen[0]).toMatchObject({ total: 10, pages: 1, searching: true });
  const all = seen.at(-1)!;
  expect(all).toEqual({ total, hits: expected, pages: 83, unreadable: 0, searching: false });
  expect(all.total).toBe(830);
  expect(all.hits).toHaveLength(600);
  const hit = all.hits[31]!;
  expect(locatePaperMatch(e, hit, "AAA", true).writable).toBe(true);
  (hit.box as unknown as number[])[0] = hit.box[0] + 100;
  expect(() => locatePaperMatch(e, hit, "AAA", true)).toThrow("stale");
  expect(findChunk(e, 1, "AAA", 50, tick).matches).toEqual(expected.slice(10,60));
});

it("performs the drawing check again on every page, counts a refusal once, then resumes", async () => {
  const e = sample(7);
  warm(e);
  const { dict, ref } = e.doc.getPages()[3]!;
  const invalid = new PdfDict(new Map(dict.map));
  invalid.map.set("UserUnit", 5000);
  e.doc.setObject(ref!, invalid);
  const calls: number[] = [];
  const shown: MatchesSoFar[] = [];
  await searchPages(e.pageCount, async (p, n) => {
    calls.push(p);
    return findChunk(e, p, "FILE", n, tick);
  }, () => true, m => shown.push(m));
  expect(calls).toEqual([0, 1, 4]);
  expect(shown.at(-1)).toMatchObject({ total: 6, unreadable: 1, pages: 7, searching: false });
  expect(shown.at(-1)!.hits.map(h => h.page)).toEqual([0, 1, 2, 4, 5, 6]);
  expect(() => findChunk(e, 3, "FILE", resultCap, tick)).toThrow("limit");
});

it("does not publish a batch after the query or the document has changed", async () => {
  const e = sample(8);
  warm(e);
  let current = true;
  const shown: MatchesSoFar[] = [];
  await searchPages(e.pageCount, async (p, n) => {
    const result = findChunk(e, p, "FILE", n, tick);
    if (result.pages > 1) current = false;
    return result;
  }, () => current, m => shown.push(m));
  expect(current).toBe(false);
  expect(shown).toHaveLength(1);
  expect(shown[0]).toMatchObject({ total: 1, pages: 1, searching: true });
});

it("never treats an edited page or its undo as an already searched reading", () => {
  const e = sample(5);
  warm(e);
  const a = { line: 0, index: 0 }, b = { line: 0, index: 4 };
  expect(e.page(2).edit(a, b, "NEXT").changed).toBe(true);
  e.page(2);
  expect(findChunk(e, 1, "NEXT", resultCap, tick).pages).toBe(1);
  expect(findChunk(e, 2, "NEXT", resultCap, tick).total).toBe(1);
  expect(e.undo()).toBe(true);
  e.page(2);
  expect(findChunk(e, 1, "NEXT", resultCap, tick).pages).toBe(1);
  expect(findChunk(e, 2, "NEXT", resultCap, tick).total).toBe(0);
});

it("does not make a previous search an authority to read later", () => {
  const e = sample(5);
  warm(e);
  const encrypted = vi.spyOn(e.doc, "isEncrypted", "get").mockReturnValue(true);
  try {
    // A loaded, unlocked session is not being simulated. No key means no extraction.
    expect(e.doc.security).toBeNull();
    expect(() => findChunk(e, 1, "FILE", resultCap, tick)).toThrow("permission");
  } finally {
    encrypted.mockRestore();
  }
});
