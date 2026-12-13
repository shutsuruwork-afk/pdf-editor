// 公開入口から保存した各 PDF を qpdf で点検し、描画を pdftoppm の RGB 全画素で独立に比べる。
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PdfDocument, deletePages, mergePdfs, reorderPages, rotatePages, splitPdf } from "../src";
import { PdfBuilder, enc } from "./helpers/build";

function specimen(): Uint8Array {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] >> >>")
    .obj(2, "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 216 144] /Resources << /Font << /F 7 0 R >> >> >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /Contents 6 0 R /Annots [8 0 R 10 0 R] >>")
    .stream(5, "", enc("0.24 0.41 0.8 rg 18 54 72 36 re f"))
    .stream(6, "", enc("BT /F 12.3 Tf 21 75 Td (Select me 9876) Tj ET"))
    .obj(7, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    .obj(8, "<< /Type /Annot /Subtype /Link /P 4 0 R /Rect [20 65 130 90] /Dest [3 0 R /Fit] >>")
    .stream(9, "/Type /XObject /Subtype /Form /BBox [0 0 24 12] /Resources << >>", enc("0.8 0.1 0.1 rg 0 0 24 12 re f"))
    .obj(10, "<< /Type /Annot /Subtype /Widget /FT /Tx /T (label) /V (example) /Rect [70 25 94 37] /P 4 0 R /AP << /N 9 0 R >> >>");
  b.xrefTable("<< /Root 1 0 R /Size 11 >>");
  return b.bytes();
}

function render(file: string, page: number): Buffer {
  return execFileSync("pdftoppm", ["-r", "72", "-f", String(page), "-singlefile", file]);
}

it("checks every page of all five operations without using the editor's renderer", () => {
  const dir = mkdtempSync(join(tmpdir(), "page-operations-"));
  function save(name: string, bytes: Uint8Array) {
    const file = join(dir, name + ".pdf");
    writeFileSync(file, bytes);
    execFileSync("qpdf", ["--check", file]); // 警告（終了コード3）も失敗。
    return file;
  }
  function check(name: string, bytes: Uint8Array, expected: Buffer[]) {
    const file = save(name, bytes);
    expect(Number(execFileSync("qpdf", ["--show-npages", file], { encoding: "utf8" }))).toBe(expected.length);
    expected.forEach((pixels, i) => expect(render(file, i + 1).equals(pixels), name + " page " + (i + 1)).toBe(true));
  }
  try {
    const bytes = specimen();
    const doc = PdfDocument.load(bytes);
    const input = save("input", bytes);
    const a = render(input, 1);
    const b = render(input, 2);
    expect(a.equals(b)).toBe(false);
    check("merge", mergePdfs([doc, doc]), [a, b, a, b]);
    check("delete", deletePages(doc, [0]), [b]);
    check("reorder", reorderPages(doc, [1, 0]), [b, a]);
    const [before, after] = splitPdf(doc, [{ first: 0, last: 0 }, { first: 1, last: 1 }]);
    check("first", before!, [a]);
    check("last", after!, [b]);

    // 整数画素に揃えた矩形は、描画後に右に回した画とも一致する。
    const data = a.subarray(Buffer.byteLength("P6\n216 144\n255\n"));
    expect(data.length).toBe(216 * 144 * 3);
    expect(data.some(c => c !== 255)).toBe(true);
    const turned = Buffer.alloc(data.length);
    for (let y = 0; y < 144; y++) for (let x = 0; x < 216; x++) {
      const start = (y * 216 + x) * 3;
      data.copy(turned, (x * 144 + 143 - y) * 3, start, start + 3);
    }
    const raster = Buffer.concat([Buffer.from("P6\n144 216\n255\n"), turned]);
    check("turnFirst", rotatePages(doc, [0], 90), [raster, b]);

    // 文字や画像の標本化は向きに依存する。別に qpdf で同じ角度の PDF を作って比較する。
    const reference = join(dir, "qpdf-rotated.pdf");
    execFileSync("qpdf", [input, "--rotate=+90:1-z", reference]);
    check("turnBoth", rotatePages(doc, [0, 1], 90), [render(reference, 1), render(reference, 2)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
