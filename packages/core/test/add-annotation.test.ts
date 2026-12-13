import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  addToPage, pageContent, PdfDict, PdfDocument, PdfName, PdfRef, PdfStream, PdfString, rewriteWithAdditions,
  type AddedAnnotation, type AddedStroke,
} from "../src";
import { enc, PdfBuilder } from "./helpers/build";

const annotations: AddedAnnotation[] = [
  { kind: "note", x: 40, y: 30, contents: "確認願い ☑", author: "Aさん" },
  { kind: "highlight", rect: [60, 70, 100, 80], opacity: 0.4 },
  { kind: "square", rect: [15, 85, 120, 115], color: [0, 0, 1] },
  { kind: "line", from: [40, 30], to: [45, 65], width: 2.5 },
  { kind: "ink", paths: [[[60, 80], [90, 75]], [[70, 74], [100, 69]]], width: 3 },
];
const ink: AddedStroke = { kind: "stroke", paths: [[[10, 10], [50, 100]]], width: 2 };
const fixture = (name: string) => PdfDocument.load(new Uint8Array(readFileSync(new URL("fixtures/" + name, import.meta.url))));

function sample(rotate = 0) {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Rotate " + rotate + " /MediaBox [0 0 422 611] >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Annots 6 0 R >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /Annots 6 0 R >>")
    .stream(5, "", enc("10 10 5 5 re f"))
    .obj(6, "[7 0 R]")
    .obj(7, "<< /Type /Annot /Subtype /Text /Rect [1 2 3 4] /Contents (first) >>");
  b.xrefTable("<< /Root 1 0 R /Size 8 >>");
  return PdfDocument.load(b.bytes());
}

describe("annotation additions", () => {
  it("keeps shared arrays unchanged and writes normal appearances without altering page content", () => {
    const doc = sample();
    const written = rewriteWithAdditions(doc, [{ page: 0, items: annotations }]);
    if (!written.ok) throw Error(written.message);
    const again = PdfDocument.load(written.bytes);
    const page = again.getPages()[0]!;
    expect(pageContent(again, page.dict).data).toEqual(enc("10 10 5 5 re f"));
    expect(page.dict.get("Resources")).toBeUndefined();
    const list = again.resolve(page.dict.get("Annots")) as PdfRef[];
    expect(list).toHaveLength(6);
    expect(list[0]).toEqual(new PdfRef(7, 0));
    expect(again.resolve(again.getPages()[1]!.dict.get("Annots"))).toEqual([list[0]]);
    const added = list.slice(1).map(r => again.resolve(r) as PdfDict);
    const names = ["Text", "Highlight", "Square", "Line", "Ink"];
    for (const [i, a] of added.entries()) {
      expect(a.get("Type")).toEqual(new PdfName("Annot"));
      expect(a.get("Subtype")).toEqual(new PdfName(names[i]!));
      expect(a.get("P")).toEqual(page.ref);
      expect(a.get("F")).toBe(4);
      expect(a.get("Rect")).toEqual(written.areas[i]!.bounds);
      const normal = again.resolve((a.get("AP") as PdfDict).get("N")) as PdfStream;
      expect(normal.dict.get("Subtype")).toEqual(new PdfName("Form"));
      expect(normal.dict.get("BBox")).toEqual(a.get("Rect"));
      expect(again.decodeStream(normal).length).toBeGreaterThan(10);
    }
    const decode = (key: string) => new TextDecoder("utf-16be").decode((added[0]!.get(key) as PdfString).bytes);
    expect(decode("Contents")).toBe("確認願い ☑");
    expect(decode("T")).toBe("Aさん");
    expect(added[1]!.get("QuadPoints")).toEqual([60, 80, 100, 80, 60, 70, 100, 70]);
    expect(added[1]!.get("CA")).toBe(0.4);
    expect(added[3]!.get("L")).toEqual([40, 30, 45, 65]);
    expect(added[4]!.get("InkList")).toEqual([[60, 80, 90, 75], [70, 74, 100, 69]]);
  });

  it.each([90, 180, 270, -90])("keeps a note anchored under inherited Rotate %i", rotate => {
    const doc = sample(rotate);
    expect(addToPage(doc, 0, [annotations[0]!]).ok).toBe(true);
    const refs = doc.resolve(doc.getPages()[0]!.dict.get("Annots")) as PdfRef[];
    const d = doc.resolve(refs.at(-1)) as PdfDict;
    expect(d.get("Subtype")).toEqual(new PdfName("Stamp"));
    expect(d.get("Rect")).toEqual([40, 30, 60, 50]);
    expect(new TextDecoder("utf-16be").decode((d.get("Contents") as PdfString).bytes)).toBe("確認願い ☑");
  });

  it("does not use annotation permission for a content change (or vice versa)", () => {
    const doc = fixture("aes-128-annotate-only.pdf");
    expect(doc.mayModify).toBe(false);
    const r = rewriteWithAdditions(doc, [{ page: 0, items: annotations }]);
    if (!r.ok) throw Error(r.message);
    expect(PdfDocument.load(r.bytes).isEncrypted).toBe(true);
    expect(addToPage(doc, 0, [...annotations, ink])).toMatchObject({ ok: false, reason: "permission" });
    expect(doc.hasChanges).toBe(false);
    const none = fixture("aes-256-no-modify.pdf");
    expect(addToPage(none, 0, annotations)).toMatchObject({ ok: false, reason: "permission" });
    expect(none.hasChanges).toBe(false);
  });

  it("refuses malformed or invisible marks as one transaction", () => {
    const doc = sample();
    const invalid: AddedAnnotation[] = [
      { kind: "square", rect: [0, 10, 15, 20], width: 12 },
      { kind: "note", x: 100, y: 100, contents: " " },
      { kind: "highlight", rect: [20, 20, 60, 30], opacity: 0 },
      { kind: "line", from: [60, 20], to: [60, 20] },
      { kind: "ink", paths: [] },
    ];
    for (const last of invalid) {
      expect(addToPage(doc, 0, [ink, ...annotations, last])).toMatchObject({ ok: false, reason: "input" });
      expect(doc.hasChanges).toBe(false);
    }
  });
});
