import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, PdfName, PdfRef, findPaperPage, locatePaperMatch } from "../src";
import { enc, PdfBuilder } from "./helpers/build";

const ref = (n: number) => new PdfRef(n, 0);
const view = (doc: PdfDocument, n: number) => doc.getPageDictionary(n)?.get("Tag");
const copy = (doc: PdfDocument, n: number) => new PdfDict(new Map((doc.getObject(n, 0) as PdfDict).map));
const fixture = (name: string) => new Uint8Array(readFileSync(new URL("./fixtures/" + name, import.meta.url)));

function sheet() {
  return new PdfBuilder().obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids 7 0 R /Count 3 /MediaBox [0 0 360 480] /Resources 5 0 R >>")
    .obj(3, "<< /Type /Page /Tag 3 /Parent 2 0 R /Contents 6 0 R >>")
    .obj(4, "<< /Type /Page /Tag 4 /Parent 2 0 R /Contents 10 0 R >>")
    .obj(5, "<< /Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Courier >> >> >>")
    .stream(6, "", enc("BT /F 14 Tf 36 420 Td (CYCLE marker) Tj 3 Tr 0 -36 Td (PRIVATE hidden) Tj ET"))
    .obj(7, "[3 0 R 4 0 R 11 0 R]")
    .obj(8, "<< /Type /Catalog /Pages 9 0 R >>")
    .obj(9, "<< /Type /Pages /Kids [4 0 R] /Count 1 /MediaBox [0 0 360 480] >>")
    .stream(10, "", enc("BT /F 14 Tf 36 420 Td (SECOND marker) Tj ET"));
}

function paper() {
  const b = sheet();
  b.xrefTable("<< /Root 1 0 R /Size 11 >>");
  return PdfDocument.load(b.bytes());
}

it("finds the current indirect Kids after replacement, allocation and restoration", () => {
  const doc = paper(), before = doc.changeMark();
  const walk = vi.spyOn(doc, "getPages");
  expect([view(doc, 0), view(doc, 1), view(doc, 2)]).toEqual([3, 4, undefined]);
  expect(walk).toHaveBeenCalledTimes(1);
  doc.setObject(ref(7), [ref(4), ref(11), ref(3)]);
  expect([view(doc, 0), view(doc, 1), view(doc, 2)]).toEqual([4, 3, undefined]);
  const newPage = copy(doc, 3);
  newPage.map.set("Tag", 11);
  expect(doc.createObject(newPage)).toEqual(ref(11));
  expect([view(doc, 0), view(doc, 1), view(doc, 2)]).toEqual([4, 11, 3]);
  const after = doc.changeMark();
  doc.setObject(ref(1), copy(doc, 8));
  expect([view(doc, 0), view(doc, 1)]).toEqual([4, undefined]);
  doc.restoreChanges(before);
  expect([view(doc, 0), view(doc, 1), view(doc, 2)]).toEqual([3, 4, undefined]);
  doc.restoreChanges(after);
  expect([view(doc, 0), view(doc, 1), view(doc, 2)]).toEqual([4, 11, 3]);

  // getPages still returns its own list and records; consumers cannot corrupt
  // the saved ordering by modifying those wrappers (PDF object values are read-only).
  const list = doc.getPages();
  list[0]!.dict = newPage;
  list.reverse();
  expect([view(doc, 0), view(doc, 1), view(doc, 2)]).toEqual([4, 11, 3]);
});

it("does not retain an ordering read mid-restore", () => {
  const doc = paper();
  const changes = new Map([[7, { gen: 0, value: [ref(4), ref(3)] }]]);
  expect(view(doc, 0)).toBe(3);
  Object.defineProperty(changes, Symbol.iterator, { value: function* () {
    expect(view(doc, 0)).toBe(3);
    yield* changes.entries();
  }});
  doc.restoreChanges({ changes, next: 11 });
  expect(view(doc, 0)).toBe(4);
});

it("rechecks a reused search reading and its chosen range against the current drawing", () => {
  const doc = paper(), editor = new DocumentEditor(doc), before = doc.changeMark();
  const first = () => findPaperPage(editor, 0, "CYCLE", 10);
  const hit = first().matches[0]!;
  expect(locatePaperMatch(editor, hit, "CYCLE", true).writable).toBe(true);
  expect(findPaperPage(editor, 0, "PRIVATE", 10)).toEqual({total:0,matches:[]});
  expect(findPaperPage(editor, 1, "SECOND", 10).total).toBe(1);
  const page = copy(doc, 3);
  page.map.set("UserUnit", 1000);
  doc.setObject(ref(3), page);
  expect(first).toThrow("limit");
  expect(() => locatePaperMatch(editor, hit, "CYCLE", false)).toThrow("limit");
  doc.restoreChanges(before);
  expect(first()).toEqual({total:1,matches:[hit]});
  const resources = copy(doc, 5);
  resources.map.set("Shading", new PdfDict(new Map([["Mesh", new PdfDict(new Map([["ShadingType", 4]]))]])));
  doc.setObject(ref(5), resources);
  expect(first).toThrow("damaged");
  expect(editor.revision).toBe(0);
  doc.restoreChanges(before);
  expect(first().matches[0]).toEqual(hit);
  const mark = vi.spyOn(doc, "changeMark");
  doc.setObject(ref(8), copy(doc, 8));
  for(const q of ["CYCLE","marker","PRIVATE","never"])for(const n of [0,1])findPaperPage(editor,n,q,10);
  expect(mark).not.toHaveBeenCalled();
});

it("never reuses page dictionaries read before changing the security context", () => {
  const doc = PdfDocument.load(fixture("aes-128-user.pdf"));
  const locked = doc.getPageDictionary(0);
  expect(locked).toBeDefined();
  expect(doc.unlock("secret")).toBe(true);
  const readable = doc.getPageDictionary(0);
  expect(readable).toBe(doc.getPages()[0]!.dict);
  expect(readable).not.toBe(locked);
  expect(doc.unlock("wrong")).toBe(false);
  expect(doc.getPageDictionary(0)).not.toBe(readable);
  expect(doc.needsPassword).toBe(true);
});

it("discards the old ordering when discovering a broken xref", () => {
  const b = sheet().obj(11, "<< /Type /Page /Tag 11 /Parent 2 0 R >>").obj(12, "42");
  const rows = new Map([...b.offsets].map(([id, off]) => [id, [off, 0, "n"] as [number, number, "n" | "f"]]));
  rows.set(0, [0, 65535, "f"]);
  rows.set(12, [b.offsets.get(12)! + 2, 0, "n"]);
  b.xrefTable("<< /Root 1 0 R /Size 13 >>", rows);
  const doc = PdfDocument.load(b.bytes()), editor = new DocumentEditor(doc);
  const first = () => findPaperPage(editor, 0, "CYCLE", 10);
  expect(first().total).toBe(1);
  const prior = doc.getPageDictionary(0);
  expect(doc.recovered).toBe(false);
  expect(doc.getObject(12, 0)).toBe(42);
  expect(doc.recovered).toBe(true);
  const walk = vi.spyOn(doc, "getPages");
  expect(doc.getPageDictionary(0)).not.toBe(prior);
  expect(first).toThrow("damaged");
  expect(doc.getPageDictionary(2)?.get("Type")).toEqual(new PdfName("Page"));
  expect(walk).toHaveBeenCalledOnce();
});
