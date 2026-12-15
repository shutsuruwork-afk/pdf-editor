import { describe, expect, it } from "vitest";
import { PdfDocument, paperFrames } from "../src";
import { PdfBuilder } from "./helpers/build";

function document(leaves: string[], count = leaves.length) {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  const kids = leaves.map((_, i) => `${i + 3} 0 R`).join(" ");
  b.obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${count} /MediaBox [0 0 400 600] /Rotate 90 >>`);
  leaves.forEach((leaf, i) => b.obj(i + 3, `<< /Type /Page /Parent 2 0 R ${leaf} >>`));
  b.xrefTable(`<< /Size ${leaves.length + 3} /Root 1 0 R >>`);
  return PdfDocument.load(b.bytes());
}

describe("a paper's frame is shared, never its objects or content", () => {
  it("requires the same inheritance, dimensions, crop, unit and rotation, not just the aspect ratio", () => {
    const d = document(["", "/Rotate 0", "/UserUnit 2", "/CropBox [3 4 303 404]", "/MediaBox [0 0 200 300]",
      "/Rotate 0", "/CropBox [3 4 303 404]", "/CropBox [4 3 304 403]", "/Contents 99 0 R"]);
    const p = paperFrames(d);
    expect(p.map(s => s.frame)).toEqual([0, 1, 2, 3, 4, 1, 3, 7, 0]);
    expect(p.map(s => s.ref?.num)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
    // ISO 32000 §7.3.7: a null dictionary entry means absent in the rewritten bytes.
    expect(paperFrames(document(["", "/Rotate null"])).map(s => s.frame)).toEqual([0, 0]);
  });

  it("does not infer across ancestors, even when the leaf dictionaries look alike", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
      .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 4 /MediaBox [0 0 400 600] >>")
      .obj(3, "<< /Type /Pages /Parent 2 0 R /Count 2 /Kids [5 0 R 6 0 R] >>")
      .obj(4, "<< /Type /Pages /Parent 2 0 R /Count 2 /Kids [7 0 R 8 0 R] /Rotate 90 >>");
    for (const n of [5, 6, 7, 8]) b.obj(n, `<< /Type /Page /Parent ${n < 7 ? 3 : 4} 0 R >>`);
    b.xrefTable("<< /Size 9 /Root 1 0 R >>");
    expect(paperFrames(PdfDocument.load(b.bytes())).map(s => s.frame)).toEqual([0, 0, 2, 2]);
  });

  it("does not reuse the initial measurements when writing exposes a damaged xref", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
      .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 400 600] >>");
    for (const n of [3, 4]) b.obj(n, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>");
    b.stream(5, "", new Uint8Array());
    // 正しい位置が分からない中身。復旧で、同じ番号の後ろの紙を採ることになる。
    b.write("4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1000 600] /Contents 5 0 R >>\nendobj\n");
    b.offsets.set(5, 2);
    b.xrefTable("<< /Size 6 /Root 1 0 R >>");
    const d = PdfDocument.load(b.bytes());
    expect(paperFrames(d).map(s => s.frame)).toEqual([0, 0]);
    expect(d.recovered).toBe(false);
    const written = PdfDocument.load(d.rewrite());
    expect(d.recovered).toBe(true);
    expect(paperFrames(d).every(s => s.frame === undefined)).toBe(true);
    expect(written.getPages()[1]!.dict.get("MediaBox")).toEqual([0, 0, 1000, 600]);
  });

  it("leaves all papers for inspection on unknown input", () => {
    const recovered = document(["", ""]);
    recovered.recovered = true;
    for (const d of [recovered, document(["", ""], 1),
      ...["/Rotate /Bad", "/MediaBox [0 0 2]", "/CropBox 20 0 R", "/UserUnit /Bad", "/Kids []"]
        .map(s => document(["", "", s]))]) {
      const p = paperFrames(d);
      expect(p.length).toBeGreaterThan(1);
      expect(p.every(s => s.frame === undefined)).toBe(true);
    }
  });
});
