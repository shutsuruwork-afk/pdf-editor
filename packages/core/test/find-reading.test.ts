import { expect, it, vi } from "vitest";
import { PdfDict, findPaperPage, locatePaperMatch } from "../src";
import { edit, open } from "./helpers/edit";

const content = "BT /F2 12 Tf 30 705 Td (MARK HOME) Tj 3 Tr 0 -42 Td (PRIVATE) Tj ET";

it("different queries share only the current masked reading, never the selected region", () => {
  const e = open(content);
  const read = vi.spyOn(e.page(0), "fullText");
  const hit = findPaperPage(e, 0, "HOME", 10).matches[0]!;
  const x = hit.box[0];
  (hit.box as unknown as number[])[0] = x + 100;
  expect(findPaperPage(e, 0, "PRIVATE", 10)).toEqual({ total: 0, matches: [] });
  const next = findPaperPage(e, 0, "HOME", 10).matches[0]!;
  expect(next.box[0]).toBe(x);
  expect(next.right).not.toContain("PRIVATE");
  expect(read).toHaveBeenCalledOnce();
  expect(() => locatePaperMatch(e, hit, "HOME", true)).toThrow("stale");
  expect(locatePaperMatch(e, next, "HOME", true).writable).toBe(true);
  expect(read.mock.calls.length).toBeGreaterThan(1);
  expect(edit(e, "MARK HOME", "HOME", "HERE").changed).toBe(true);
  expect(findPaperPage(e, 0, "HERE", 10).total).toBe(1);
  expect(findPaperPage(e, 0, "HOME", 10).total).toBe(0);
  expect(() => locatePaperMatch(e, next, "HOME", true)).toThrow("stale");
  expect(e.undo()).toBe(true);
  expect(findPaperPage(e, 0, "HOME", 10).total).toBe(1);
  expect(e.redo()).toBe(true);
  expect(findPaperPage(e, 0, "HERE", 10).total).toBe(1);
});

it("holds the page list only at the same object bindings and checks drawing limits on every search", () => {
  const e = open(content);
  const doc = e.doc, original = doc.changeMark();
  const { dict, ref } = doc.getPages()[0]!;
  const walk = vi.spyOn(doc, "getPages");
  const search = () => findPaperPage(e, 0, "MARK", 1).total;
  expect(search()).toBe(1);
  expect(search()).toBe(1);
  expect(walk).toHaveBeenCalledOnce();
  const changeUnit = (unit: number) => {
    const copy = new PdfDict(new Map(dict.map));
    copy.map.set("UserUnit", unit);
    doc.setObject(ref!, copy);
  };
  changeUnit(2);
  expect(search()).toBe(1);
  expect(search()).toBe(1);
  expect(walk).toHaveBeenCalledTimes(2);
  changeUnit(1000);
  expect(search).toThrow("limit");
  expect(search).toThrow("limit");
  expect(walk).toHaveBeenCalledTimes(3);
  doc.restoreChanges(original);
  expect(search()).toBe(1);
  expect(walk).toHaveBeenCalledTimes(4);
  doc.recovered = true;
  expect(search).toThrow("damaged");
});
