import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ByteWriter, writeObject, PdfDict, PdfDocument, PdfError, PdfName, PdfRef, PdfStream, PdfString, type PdfObject, deletePages, latin1, mergePdfs, reorderPages, rotatePages, splitPdf } from "../src";
import { PdfBuilder, enc } from "./helpers/build";

function sample(more = "", tail?: (b: PdfBuilder) => void): PdfDocument {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + more + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 3 /MediaBox [0 0 240 360] /Resources << >> >>")
    .obj(3, "<< /Type /Pages /Parent 2 0 R /Kids [5 0 R 6 0 R] /Count 2 /Rotate 90 /CropBox [5 5 230 350] >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /Contents 7 0 R /Rotate -90 >>")
    .obj(5, "<< /Type /Page /Parent 3 0 R /Contents 8 0 R >>")
    .obj(6, "<< /Type /Page /Parent 3 0 R /Contents 9 0 R >>")
    .stream(7, "", enc("0 0 5 5 re f % last"))
    .stream(8, "", enc("1 2 3 4 re f % first"))
    .stream(9, "", enc("6 7 8 9 re f % middle"))
    .obj(10, "(unreferenced)");
  tail?.(b);
  b.xrefTable("<< /Root 1 0 R /Size " + (Math.max(...b.offsets.keys()) + 1) + " >>");
  return PdfDocument.load(b.bytes());
}

function reopened(bytes: Uint8Array): PdfDocument {
  const doc = PdfDocument.load(bytes);
  expect(doc.recovered).toBe(false);
  expect(doc.trailer.get("Prev")).toBeUndefined();
  expect(latin1(bytes)).not.toContain("unreferenced");
  return doc;
}

function ink(doc: PdfDocument): string[] {
  return doc.getPages().map(p => latin1(doc.decodeStream(doc.resolve(p.dict.get("Contents")) as PdfStream)).split("% ")[1]!);
}

describe("rotatePages", () => {
  it("adds to inherited and negative rotations without changing contents or sibling pages", () => {
    const doc = sample();
    const out = reopened(rotatePages(doc, [0, 2], -450));
    expect(out.getPages().map(p => p.dict.get("Rotate"))).toEqual([0, undefined, 180]);
    expect(ink(out)).toEqual(["first", "middle", "last"]);
    expect(doc.hasChanges).toBe(false);
    expect(doc.getPages()[0]!.dict.get("Rotate")).toBeUndefined();
  });

  it("uses the current edits and rolls back even when a later page is invalid", () => {
    const doc = sample();
    const last = doc.getPages()[2]!;
    const bad = new PdfDict(new Map(last.dict.map));
    bad.map.set("Rotate", new PdfName("Landscape"));
    doc.setObject(last.ref!, bad);
    const before = doc.changeMark();
    expect(() => rotatePages(doc, [0, 2], 90)).toThrow(PdfError);
    expect(doc.changeMark()).toEqual(before);
    expect(reopened(rotatePages(doc, [1], 90)).getPages()[2]!.dict.get("Rotate")).toEqual(new PdfName("Landscape"));
  });

  it("rejects invalid angles and invalid or repeated page indices", () => {
    for (const angle of [89, Infinity, NaN]) expect(() => rotatePages(sample(), [0], angle)).toThrow(PdfError);
    for (const list of [[0, 0], [-1], [1.5], [3]]) expect(() => rotatePages(sample(), list, 90)).toThrow(PdfError);
  });

  it("does not silently invalidate signatures or ignore assembly restrictions", () => {
    const signed = sample("/AcroForm << /Fields [11 0 R] >>", b => b.obj(11, "<< /FT /Sig /V << /ByteRange [0 1 2 3] >> >>"));
    expect(() => rotatePages(signed, [0], 90)).toThrow(/signature/);
    expect(ink(reopened(rotatePages(signed, [0], 90, { allowInvalidatingSignatures: true })))).toHaveLength(3);
    const encrypted = (file: string) => PdfDocument.load(readFileSync(new URL("fixtures/" + file, import.meta.url)));
    for (const file of ["aes-256-no-modify.pdf", "rc4-40-no-modify.pdf"]) {
      expect(() => rotatePages(encrypted(file), [0], 90)).toThrow(/not permitted/);
    }
    expect(() => rotatePages(encrypted("aes-128-user.pdf"), [0], 90)).toThrow(/password/);
    expect(reopened(rotatePages(encrypted("aes-128.pdf"), [0], 90)).isEncrypted).toBe(true);
  });
});

describe("reorderPages", () => {
  it("moves inherited geometry, labels and targets with their pages", () => {
    const doc = sample("/PageLabels 11 0 R /OpenAction [5 0 R /Fit]", b => b
      .obj(11, "<< /Kids [12 0 R 13 0 R 11 0 R] >>")
      .obj(12, "<< /Nums [0 << /S /r /St 3 >>] >>")
      .obj(13, "<< /Nums [2 << /P (End) >>] >>"));
    const out = reopened(reorderPages(doc, [2, 1, 0]));
    expect(ink(out)).toEqual(["last", "middle", "first"]);
    const pages = out.getPages();
    expect(pages.map(p => p.dict.get("Rotate"))).toEqual([-90, 90, 90]);
    expect(pages.map(p => p.dict.get("CropBox"))).toEqual([undefined, [5, 5, 230, 350], [5, 5, 230, 350]]);
    for (const p of pages) {
      expect(p.dict.get("MediaBox")).toEqual([0, 0, 240, 360]);
      expect(p.dict.get("Resources")).toBeInstanceOf(PdfDict);
      expect(p.dict.get("Parent")).toEqual(out.catalog!.get("Pages"));
    }
    const labels = (out.resolve(out.catalog!.get("PageLabels")) as PdfDict).get("Nums") as (number | PdfDict)[];
    expect(labels.map(v => v instanceof PdfDict ? v.get("St") : v)).toEqual([0, undefined, 1, 4, 2, 3]);
    expect(out.catalog!.get("OpenAction")).toEqual([pages[2]!.ref, new PdfName("Fit")]);
    expect(ink(doc)).toEqual(["first", "middle", "last"]);
    expect(doc.hasChanges).toBe(false);
  });

  it("requires a permutation, not an implicit copy or deletion", () => {
    for (const order of [[1, 2], [], [1, 2, 0, 1], [0, 2, 2]]) {
      expect(() => reorderPages(sample(), order)).toThrow(PdfError);
    }
  });
});

const D = (doc: PdfDocument, item: PdfObject | undefined) => doc.resolve(item) as PdfDict;
const A = (doc: PdfDocument, item: PdfObject | undefined) => doc.resolve(item) as PdfObject[];

function linked(): PdfDocument {
  const doc = sample(
    "/OpenAction [6 0 R /Fit] /Outlines 30 0 R /AcroForm 25 0 R /StructTreeRoot 40 0 R " +
    "/Names << /Dests << /Kids [26 0 R] >> >> /Dests << /chapter [4 0 R /Fit] /deleted [6 0 R /Fit] >> " +
    "/Private [6 0 R 18 0 R 19 0 R 22 0 R 34 0 R 42 0 R]",
    b => b
      .obj(11, "<< /Subtype /Link /Dest (dead) /P 6 0 R /Rect [0 0 5 5] >>")
      .obj(12, "<< /Subtype /Link /A 13 0 R /Rect [10 0 15 5] >>")
      .obj(13, "<< /S /GoTo /D (live) /Next [<< /S /GoTo /D [6 0 R /Fit] >> 13 0 R << /S /URI /URI (https://example.org) >>] >>")
      .obj(14, "<< /Subtype /Link /Dest /chapter /Rect [20 0 25 5] >>")
      .obj(15, "<< /Subtype /Link /A << /S /GoToR /F (elsewhere.pdf) /D [1 /Fit] >> /Rect [30 0 35 5] >>")
      .obj(16, "<< /Subtype /Widget /Parent 20 0 R /P 5 0 R /Rect [0 0 20 20] >>")
      .obj(17, "<< /Subtype /Text /Popup 18 0 R /IRT 19 0 R /RT /R /Rect [0 0 20 20] >>")
      .obj(18, "<< /Subtype /Popup /Parent 17 0 R /P 6 0 R /Contents (secret-popup) >>")
      .obj(19, "<< /Subtype /Text /P 6 0 R /Contents (secret-text) /StructParent 2 >>")
      .obj(20, "<< /FT /Tx /T (shared) /V (retained-value) /Kids [16 0 R 21 0 R] >>")
      .obj(21, "<< /Subtype /Widget /P 6 0 R /Parent 20 0 R >>")
      .obj(22, "<< /Subtype /Widget /FT /Tx /T (secret-name) /V (secret-value) >>")
      .obj(23, "<< /FT /Tx /T (secret-branch) /Kids [24 0 R] >>")
      .obj(24, "<< /Subtype /Widget /P 6 0 R /Parent 23 0 R >>")
      .obj(25, "<< /Fields [20 0 R 22 0 R 23 0 R] /CO [20 0 R 22 0 R] /XFA (secret-xml) >>")
      .obj(26, "<< /Names [(dead) [6 0 R /Fit] (loop) (loop) (live) << /D [4 0 R /XYZ null 1 1] >>] >>")
      .obj(30, "<< /Type /Outlines /First 31 0 R /Last 35 0 R /Count 4 >>")
      .obj(31, "<< /Title (group) /Dest (dead) /First 32 0 R /Last 33 0 R /Count -2 /Next 34 0 R >>")
      .obj(32, "<< /Title (chapter) /Dest /chapter /Next 33 0 R >>")
      .obj(33, "<< /Title (secret-child) /Dest /deleted >>")
      .obj(34, "<< /Title (secret-section) /A << /S /GoTo /D (dead) >> /Next 35 0 R >>")
      .obj(35, "<< /Title (final) /A 13 0 R /Prev 34 0 R /Next 31 0 R >>")
      .obj(40, "<< /Type /StructTreeRoot /K [41 0 R 42 0 R] /ParentTree << /Nums [0 [41 0 R] 1 [42 0 R] 2 42 0 R] >> " +
        "/IDTree << /Names [(A) 41 0 R (B) 42 0 R] >> >>")
      .obj(41, "<< /Type /StructElem /S /P /P 40 0 R /Pg 5 0 R /K [0 << /Type /OBJR /Obj 19 0 R >>] /ID (A) >>")
      .obj(42, "<< /Type /StructElem /S /P /P 40 0 R /Pg 6 0 R /K 0 /Alt (secret-alt) /ID (B) >>"),
  );
  const [first, middle] = doc.getPages();
  const p = new PdfDict(new Map(first!.dict.map));
  p.map.set("Annots", [11, 12, 14, 15, 16, 17].map(i => new PdfRef(i, 0)));
  p.map.set("StructParents", 0);
  const aa = new PdfDict();
  aa.map.set("O", new PdfRef(13, 0));
  p.map.set("AA", aa);
  doc.setObject(first!.ref!, p);
  const m = new PdfDict(new Map(middle!.dict.map));
  m.map.set("Annots", [18, 19, 21, 22].map(i => new PdfRef(i, 0)));
  m.map.set("StructParents", 1);
  doc.setObject(middle!.ref!, m);
  return doc;
}

describe("deletePages", () => {
  it("removes every route to omitted pages, even through forms, tags and private references", () => {
    const input = linked();
    const before = input.changeMark();
    const bytes = deletePages(input, [1]);
    const doc = reopened(bytes);
    expect(ink(doc)).toEqual(["first", "last"]);
    expect(latin1(bytes)).not.toMatch(/secret-|middle/);
    expect(input.changeMark()).toEqual(before);
    expect(ink(input)).toEqual(["first", "middle", "last"]);
    const cat = doc.catalog!;
    expect(A(doc, cat.get("Private"))).toEqual([null, null, null, null, null, null]);
    const form = D(doc, cat.get("AcroForm"));
    expect(form.get("Fields")).toEqual([new PdfRef(20, 0)]);
    expect(form.get("CO")).toEqual(form.get("Fields"));
    expect(form.get("XFA")).toBeUndefined();
    const field = D(doc, A(doc, form.get("Fields"))[0]);
    expect(field.get("Kids")).toEqual([new PdfRef(16, 0)]);
    expect(latin1(bytes)).toContain("retained-value");
    const tree = D(doc, cat.get("StructTreeRoot"));
    expect(tree.get("K")).toEqual([new PdfRef(41, 0)]);
    expect(D(doc, A(doc, tree.get("K"))[0]).get("K")).toEqual([0]);
    expect(D(doc, tree.get("ParentTree")).get("Nums")).toEqual([0, [new PdfRef(41, 0)]]);
    expect(A(doc, D(doc, tree.get("IDTree")).get("Names"))).toHaveLength(2);
  });

  it("makes a dead link inert, keeping its border, the correct page and surviving actions", () => {
    const doc = reopened(deletePages(linked(), [1]));
    const [first, last] = doc.getPages();
    const annots = A(doc, first!.dict.get("Annots")).map(a => D(doc, a));
    expect(annots).toHaveLength(6);
    expect(annots[0]!.get("P")).toEqual(first!.ref);
    expect(annots[0]!.get("Dest")).toBeUndefined();
    expect(annots[0]!.get("Rect")).toEqual([0, 0, 5, 5]);
    const action = D(doc, annots[1]!.get("A"));
    expect(action.get("D")).toEqual([last!.ref, new PdfName("XYZ"), null, 1, 1]);
    expect(D(doc, action.get("Next")).get("S")).toEqual(new PdfName("URI"));
    expect(D(doc, first!.dict.get("AA")).get("O")).toEqual(annots[1]!.get("A"));
    expect(annots[2]!.get("Dest")).toEqual([last!.ref, new PdfName("Fit")]);
    expect(D(doc, annots[3]!.get("A")).get("D")).toEqual([1, new PdfName("Fit")]);
    for (const key of ["Popup", "IRT", "RT"]) expect(annots[5]!.get(key)).toBeUndefined();
    const cat = doc.catalog!;
    expect(cat.get("OpenAction")).toBeUndefined();
    expect(D(doc, cat.get("Dests")).get("deleted")).toBeUndefined();
    expect(A(doc, D(doc, D(doc, cat.get("Names")).get("Dests")).get("Names"))).toHaveLength(2);
  });

  it("repairs both directions of outline lists, their parent links and signed counts", () => {
    const doc = reopened(deletePages(linked(), [1]));
    const root = D(doc, doc.catalog!.get("Outlines"));
    const group = D(doc, root.get("First"));
    const last = D(doc, root.get("Last"));
    expect(root.get("Count")).toBe(2);
    expect(group.get("Count")).toBe(-1);
    expect(group.get("Dest")).toBeUndefined();
    expect(group.get("First")).toEqual(group.get("Last"));
    expect(D(doc, group.get("First")).get("Parent")).toEqual(root.get("First"));
    expect(group.get("Next")).toEqual(root.get("Last"));
    expect(last.get("Prev")).toEqual(root.get("First"));
    expect(last.get("Next")).toBeUndefined();
    expect(last.get("Parent")).toEqual(doc.catalog!.get("Outlines"));
  });

  it("rejects bad indices or deletion of every page, and rewrites even a no-op", () => {
    for (const bad of [[1, 1], [0, 2, 1], [3]]) expect(() => deletePages(sample(), bad)).toThrow(PdfError);
    expect(ink(reopened(deletePages(sample(), [])))).toEqual(["first", "middle", "last"]);
  });
});

describe("splitPdf", () => {
  it("returns independent files in caller order, even when ranges overlap", () => {
    const doc = linked();
    const before = doc.changeMark();
    const out = splitPdf(doc, [{ first: 1, last: 2 }, { first: 0, last: 1 }, { first: 2, last: 2 }]).map(reopened);
    expect(out.map(ink)).toEqual([["middle", "last"], ["first", "middle"], ["last"]]);
    const fieldKids = out.slice(0, 2).map(d => {
      const form = D(d, d.catalog!.get("AcroForm"));
      return D(d, A(d, form.get("Fields"))[0]).get("Kids");
    });
    expect(fieldKids).toEqual([[new PdfRef(21, 0)], [new PdfRef(16, 0), new PdfRef(21, 0)]]);
    expect(out[2]!.catalog!.get("AcroForm")).toBeUndefined();
    expect(out[2]!.catalog!.get("StructTreeRoot")).toBeUndefined();
    expect(doc.changeMark()).toEqual(before);
  });

  it("checks every range before starting to write", () => {
    const doc = sample();
    expect(() => splitPdf(doc, [])).toThrow(PdfError);
    for (const bad of [{ first: 1, last: 0 }, { first: -1, last: 1 }, { first: 0, last: 3 }, { first: 1.1, last: 2 }]) {
      expect(() => splitPdf(doc, [{ first: 0, last: 0 }, bad])).toThrow(PdfError);
    }
    expect(doc.hasChanges).toBe(false);
  });
});

describe("mergePdfs", () => {
  it("keeps identical object numbers, named destinations and fields independent even for repeated input", () => {
    const original = linked();
    const mark = original.changeMark();
    const doc = reopened(mergePdfs([original, sample(), original]));
    expect(original.changeMark()).toEqual(mark);
    expect(ink(doc)).toEqual(Array(3).fill(["first", "middle", "last"]).flat());
    const pages = doc.getPages();
    expect(new Set(pages.map(p => p.ref!.num)).size).toBe(9);
    for (const start of [0, 6]) {
      const annots = A(doc, pages[start]!.dict.get("Annots")).map(a => D(doc, a));
      expect(annots[0]!.get("P")).toEqual(pages[start]!.ref);
      expect(A(doc, annots[0]!.get("Dest"))[0]).toEqual(pages[start + 1]!.ref);
      expect(A(doc, D(doc, annots[1]!.get("A")).get("D"))[0]).toEqual(pages[start + 2]!.ref);
      expect(A(doc, annots[2]!.get("Dest"))[0]).toEqual(pages[start + 2]!.ref);
    }
    const catalog = doc.catalog!;
    const form = D(doc, catalog.get("AcroForm"));
    const fields = A(doc, form.get("Fields")).map(f => D(doc, f));
    expect(fields).toHaveLength(6);
    expect(fields[0]!.get("T")).not.toEqual(fields[3]!.get("T"));
    expect(A(doc, fields[3]!.get("Kids"))[0]).toEqual(A(doc, pages[6]!.dict.get("Annots"))[4]);
    expect(A(doc, fields[0]!.get("Kids"))[0]).not.toEqual(A(doc, fields[3]!.get("Kids"))[0]);
    const outline = D(doc, catalog.get("Outlines"));
    expect(outline.get("Count")).toBe(6);
    expect(A(doc, D(doc, D(doc, outline.get("Last")).get("A")).get("D"))[0]).toEqual(pages[8]!.ref);
    const tagTree = D(doc, catalog.get("StructTreeRoot"));
    const top = A(doc, tagTree.get("K")).map(k => D(doc, k));
    expect(top).toHaveLength(4);
    expect(top[2]!.get("P")).toEqual(catalog.get("StructTreeRoot"));
    expect(top[2]!.get("Pg")).toEqual(pages[6]!.ref);
    expect(top[0]!.get("ID")).not.toEqual(top[2]!.get("ID"));
    expect(pages[6]!.dict.get("StructParents")).toBe(3);
    expect(A(doc, D(doc, tagTree.get("ParentTree")).get("Nums"))).toHaveLength(12);
    expect(A(doc, D(doc, tagTree.get("IDTree")).get("Names"))).toHaveLength(8);
    expect(doc.changeMark().changes.size).toBe(0);
  });

  it("does not accidentally show hidden layers or substitute a different form font", () => {
    const make = (base: string, font: string) => sample(
      "/AcroForm << /Fields [11 0 R] /DA (/F1 12 Tf 0 g) /DR << /Font << /F1 12 0 R >> >> >> " +
      "/OCProperties << /OCGs [13 0 R] /D << /BaseState /" + base + " >> >>",
      b => b.obj(11, "<< /FT /Tx /T (entry) >>")
        .obj(12, "<< /Type /Font /Subtype /Type1 /BaseFont /" + font + " >>")
        .obj(13, "<< /Type /OCG /Name (optional) >>"));
    const doc = reopened(mergePdfs([make("ON", "Helvetica"), make("OFF", "Courier")]));
    const props = D(doc, doc.catalog!.get("OCProperties"));
    const layers = A(doc, props.get("OCGs"));
    expect(D(doc, props.get("D")).get("OFF")).toEqual([layers[1]]);
    const form = D(doc, doc.catalog!.get("AcroForm"));
    const field = D(doc, A(doc, form.get("Fields"))[1]);
    const fonts = D(doc, D(doc, form.get("DR")).get("Font"));
    expect(D(doc, fonts.get("F1")).get("BaseFont")).toEqual(new PdfName("Helvetica"));
    expect(D(doc, fonts.get("F1_2")).get("BaseFont")).toEqual(new PdfName("Courier"));
    expect(latin1((field.get("DA") as PdfString).bytes)).toContain("/F1_2 12 Tf");
  });

  it("imports non-zero generations and uses the newer catalog version", () => {
    const b = new PdfBuilder()
      .obj(1, "<< /Type /Catalog /Pages 2 0 R /Version /2.0 >>")
      .obj(2, "<< /Type /Pages /Count 1 /Kids [3 4 R] /MediaBox [0 0 20 40] /Resources << >> >>")
      .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>", 4)
      .stream(4, "", enc("1 2 3 4 re f % imported"));
    b.xrefTable("<< /Root 1 0 R /Size 5 >>", new Map([...b.offsets].map(([n, offset]) => [n, [offset, n === 3 ? 4 : 0, "n"]])));
    const doc = reopened(mergePdfs([sample(), PdfDocument.load(b.bytes())]));
    expect(ink(doc).at(-1)).toBe("imported");
    expect(doc.catalog!.get("Version")).toEqual(new PdfName("2.0"));
  });

  const encrypted = (file: string) => PdfDocument.load(readFileSync(new URL("fixtures/" + file + ".pdf", import.meta.url)));

  it("retains encryption on output and refuses to silently strip another document's protection", () => {
    for (const file of ["rc4-40", "rc4-128", "aes-128", "aes-128-cleartext-metadata", "aes-128-annotate-only",
      "aes-256-r5", "aes-256", "aes-256-objstm"]) {
      const secure = encrypted(file);
      const doc = reopened(mergePdfs([secure, sample()]));
      expect(doc.isEncrypted).toBe(true);
      const page = doc.getPages().at(-1)!;
      expect(latin1(doc.decodeStream(doc.resolve(page.dict.get("Contents")) as PdfStream))).toContain("% last");
      expect(() => mergePdfs([sample(), secure])).toThrow(/encrypted/);
      expect(secure.hasChanges).toBe(false);
    }
    expect(() => mergePdfs([])).toThrow(PdfError);
  });

  it("does not import pages that readers could show as blank with mixed crypt filters", () => {
    const serialize = (item: PdfObject) => {
      const writer = new ByteWriter();
      writeObject(writer, item);
      return latin1(writer.toBytes());
    };
    for (const file of ["aes-128", "aes-256"]) {
      const doc = encrypted(file);
      const e = new PdfDict(new Map(D(doc, doc.trailer.get("Encrypt")).map));
      const cf = new PdfDict(new Map(D(doc, e.get("CF")).map));
      cf.map.set("Other", cf.get("StdCF")!); // 同じ暗号方式でも、名前だけで判定するソフトがある。
      e.map.set("CF", cf);
      for (const [str, stm] of [["StdCF", "Other"], ["Other", "StdCF"], ["StdCF", "Identity"], ["Identity", "StdCF"]] as const) {
        e.map.set("StrF", new PdfName(str));
        e.map.set("StmF", new PdfName(stm));
        const b = new PdfBuilder()
          .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
          .obj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>")
          .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>")
          .obj(4, serialize(e));
        b.xrefTable("<< /Root 1 0 R /Size 5 /Encrypt 4 0 R /ID " + serialize(doc.trailer.get("ID")!) + " >>");
        const src = PdfDocument.load(b.bytes());
        const mark = src.changeMark();
        expect(() => mergePdfs([src, sample()])).toThrow(/crypt filter/);
        expect(src.changeMark()).toEqual(mark);
        expect(reopened(rotatePages(src, [0], 90)).isEncrypted).toBe(true);
      }
    }
  });
});

it("scope of the source color condition does not expand to the whole merged file", () => {
  const rgb = sample("/OutputIntents [<< /S /GTS_PDFA1 /OutputConditionIdentifier (sRGB) >>]");
  const cmyk = sample("/OutputIntents [<< /S /GTS_PDFX /OutputConditionIdentifier (Print) >>]");
  for (const docs of [[sample(), rgb], [rgb, sample()]]) {
    const out = reopened(mergePdfs(docs));
    expect(out.catalog!.get("OutputIntents")).toBeUndefined();
    const pages = out.getPages();
    for (let i = 0; i < pages.length; i++) {
      expect(!!pages[i]!.dict.get("OutputIntents")).toBe(docs[Math.floor(i / 3)] === rgb);
    }
  }
  for (const docs of [[cmyk, rgb], [rgb, cmyk]]) {
    const out = reopened(mergePdfs(docs));
    expect(D(out, A(out, out.catalog!.get("OutputIntents"))[0]).get("S")).toEqual(new PdfName("GTS_PDFX"));
    expect(out.getPages().every(p => p.dict.get("OutputIntents") !== undefined)).toBe(true);
  }
});

it("does not silently shorten a cyclic page tree or a page listed twice", () => {
  for (const child of ["2 0 R", "3 0 R"]) {
    const b = new PdfBuilder()
      .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
      .obj(2, "<< /Type /Pages /Count 2 /Kids [3 0 R " + child + "] >>")
      .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Resources << >> >>");
    b.xrefTable("<< /Root 1 0 R /Size 4 >>");
    const doc = PdfDocument.load(b.bytes());
    expect(() => mergePdfs([doc, sample()])).toThrow(/page tree/);
    expect(() => rotatePages(doc, [0], 90)).toThrow(/page tree/);
    expect(doc.hasChanges).toBe(false);
  }
});

it("keeps a link into the second copy after combining all five operations and removing the entire first copy", () => {
  const src = linked();
  const joined = reopened(mergePdfs([src, src]));
  const reversed = reopened(reorderPages(joined, [5, 4, 3, 2, 1, 0]));
  const rotated = reopened(rotatePages(reversed, [2, 5], 90));
  const [left, right] = splitPdf(rotated, [{ first: 0, last: 4 }, { first: 5, last: 5 }]);
  expect(ink(reopened(right!))).toEqual(["first"]);
  const doc = reopened(deletePages(reopened(left!), [1, 3, 4]));
  expect(ink(doc)).toEqual(["last", "first"]);
  const [last, first] = doc.getPages();
  expect(first!.dict.get("Rotate")).toBe(180);
  const links = A(doc, first!.dict.get("Annots")).map(a => D(doc, a));
  expect(links[0]!.get("Dest")).toBeUndefined();
  expect(A(doc, D(doc, links[1]!.get("A")).get("D"))[0]).toEqual(last!.ref);
  expect(A(doc, links[2]!.get("Dest"))[0]).toEqual(last!.ref);
  const form = D(doc, doc.catalog!.get("AcroForm"));
  const roots = A(doc, form.get("Fields"));
  expect(roots).toHaveLength(1);
  expect(links[4]!.get("Parent")).toEqual(roots[0]);
  expect(latin1((D(doc, roots[0]).get("T") as PdfString).bytes)).toBe("shared_2");
});

it("does not turn pre-existing missing references into references to the imported file", () => {
  const doc = sample("/Unknown 11 0 R /More [12 0 R 18 0 R]");
  const merged = reopened(mergePdfs([doc, sample()]));
  expect(merged.catalog!.get("Unknown")).toBeUndefined();
  expect(merged.catalog!.get("More")).toEqual([null, null]);
  expect(ink(merged)).toEqual(["first", "middle", "last", "first", "middle", "last"]);
});

it("does not emit unrepresentable object numbers when a damaged file mentions a giant object", () => {
  const doc = sample("", b => b.obj(2_147_483_647, "(unreachable)"));
  const mark = doc.changeMark();
  expect(() => mergePdfs([doc, sample()])).toThrow(/object number/);
  expect(doc.changeMark()).toEqual(mark);
});

it("never overwrites a sole page when the catalog points directly to its leaf", () => {
  const b = new PdfBuilder()
    .obj(1, "<< /Pages 3 0 R /OpenAction [3 0 R /Fit] >>")
    .obj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] /Resources << >> /MediaBox [0 0 200 200] >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>")
    .stream(4, "", enc("10 10 180 180 re S % original"));
  b.xrefTable("<< /Root 1 0 R /Size 5 >>");
  const src = PdfDocument.load(b.bytes());
  const source = src.changeMark();
  for (const [data, expected] of [
    [mergePdfs([src, sample()]), ["original", "first", "middle", "last"]],
    [reorderPages(src, [0]), ["original"]],
    [rotatePages(src, [0], 90), ["original"]],
    [splitPdf(src, [{ first: 0, last: 0 }])[0]!, ["original"]],
    [deletePages(src, []), ["original"]],
    [mergePdfs([src]), ["original"]],
  ] as const) {
    const result = reopened(data);
    const parent = result.catalog!.get("Pages");
    expect(ink(result)).toEqual(expected);
    expect(result.catalog!.get("Type")).toEqual(new PdfName("Catalog"));
    expect(D(result, parent).get("Type")).toEqual(new PdfName("Pages"));
    const page = result.getPages()[0]!;
    expect(parent).not.toEqual(page.ref);
    expect(page.dict.get("Parent")).toEqual(parent);
    expect(page.dict.get("MediaBox")).toEqual([0, 0, 200, 200]);
    expect(A(result, result.catalog!.get("OpenAction"))[0]).toEqual(page.ref);
  }
  expect(src.changeMark()).toEqual(source);
  expect(reopened(rotatePages(src, [0], 90)).getPages()[0]!.dict.get("Rotate")).toBe(90);
});

it("does not turn an unrelated dictionary in place of a page tree into a blank page", () => {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R /OpenAction 2 0 R >>")
    .obj(2, "<< /S /Named /N /NextPage >>");
  b.xrefTable("<< /Root 1 0 R /Size 3 >>");
  const src = PdfDocument.load(b.bytes());
  expect(() => mergePdfs([src, sample()])).toThrow(/page tree/);
  expect(() => rotatePages(src, [0], 90)).toThrow(/page tree/);
  expect(src.hasChanges).toBe(false);
});

it("does not mix the field tree with page nodes or point a field at a missing page", () => {
  const src = sample("/AcroForm << /Fields [2 0 R 5 0 R 11 0 R 12 0 R] >>", b => b
    .obj(11, "<< /FT /Tx /T (orphan) /P 100 0 R /V (keep) >>")
    .obj(12, "<< /FT /Tx /T (nonnumeric) /P 3 /V (keep) >>"));
  for (const output of [deletePages(src, [2]), mergePdfs([src, sample()])]) {
    const doc = reopened(output);
    expect(ink(doc).slice(0, 2)).toEqual(["first", "middle"]);
    expect(doc.getPages()[0]!.dict.get("Parent")).toEqual(doc.catalog!.get("Pages"));
    const form = D(doc, doc.catalog!.get("AcroForm"));
    const fields = A(doc, form.get("Fields"));
    expect(fields).toHaveLength(2);
    for (const raw of fields) {
      expect(D(doc, raw).get("P")).toBeUndefined();
      expect(latin1((D(doc, raw).get("V") as PdfString).bytes)).toBe("keep");
    }
  }
});

it("uses the editor's default paper for missing media and makes a bare child into a valid page list", () => {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Count 1 /Kids 3 0 R >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Resources << >> /Contents 4 0 R >>")
    .stream(4, "", enc("1 1 1 1 re f % first"));
  b.xrefTable("<< /Root 1 0 R /Size 5 >>");
  const src = PdfDocument.load(b.bytes());
  for (const output of [rotatePages(src, [0], 90), mergePdfs([src, sample()])]) {
    const doc = reopened(output);
    const page = doc.getPages()[0]!;
    expect(ink(doc)[0]).toBe("first");
    expect(page.dict.get("MediaBox")).toEqual([0, 0, 612, 792]);
    expect(A(doc, D(doc, doc.catalog!.get("Pages")).get("Kids"))[0]).toEqual(page.ref);
  }
});
