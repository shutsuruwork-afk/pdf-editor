// 架空の本文、同じ文の不可視層と文書情報。別のページと無関係の項目は必ず保つ。
import { PdfBuilder, enc } from "../../../../packages/core/test/helpers/build";
import { latin1, PdfDict, PdfDocument, PdfString, TextExtractor } from "@pdf-editor/core";

export function book(options: { title?: string; second?: string; signed?: boolean; image?: boolean; word?: string; ghost?: string; body?: string; extra?: number } = {}) {
  const word = options.word ?? "Orchid";
  const start = options.image ? 10 : 9;
  const pages = Array.from({ length: options.extra ?? 0 }, (_, i) => start + i);
  const page = (n: number) => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents " + n + " 0 R " +
    "/Resources << /Font << /F 7 0 R >> " + (options.image && n === 5 ? "/XObject << /I 9 0 R >> " : "") + ">> >>";
  const pdf = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + (options.signed ? "/AcroForm << /Fields [<< /FT /Sig /V << /Type /Sig /ByteRange [0 4 8 20] >> >>] >>" : "") + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R " + pages.map(n => n + " 0 R").join(" ") + "] /Count " + (2 + pages.length) + " >>")
    .obj(3, page(5))
    .obj(4, page(6))
    .stream(5, "", enc("BT /F 14 Tf 20 150 Td (" + word + ") Tj ET BT /F 14 Tf 20 100 Td (" + (options.body ?? "Keep") + ") Tj ET " +
      "BT /F 14 Tf 3 Tr 20 40 Td (" + (options.ghost ?? word) + ") Tj ET" + (options.image ? " q 5 0 0 5 20 5 cm /I Do Q" : "")))
    .stream(6, "", enc("BT /F 14 Tf 20 150 Td (" + (options.second ?? "Public") + ") Tj ET"))
    .obj(7, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    .obj(8, "<< /Title (" + (options.title ?? word) + ") /Author (Keep) /Subject (Public) >>");
  if (options.image) pdf.stream(9, "/Type /XObject /Subtype /Image /BitsPerComponent 8 /ColorSpace /DeviceGray /Width 1 /Height 1", new Uint8Array([77]));
  for (const n of pages) pdf.obj(n, page(6));
  pdf.xrefTable("<< /Size " + (start + pages.length) + " /Root 1 0 R /Info 8 0 R >>");
  return Buffer.from(pdf.bytes());
}

export function readBook(bytes: Uint8Array) {
  const doc = PdfDocument.load(bytes);
  const info = doc.resolve(doc.trailer.get("Info"));
  if (!(info instanceof PdfDict) || doc.recovered || doc.trailer.get("Prev")) throw new Error("unexpected output");
  const field = (key: string) => {
    const v = doc.resolve(info.get(key));
    return v instanceof PdfString ? latin1(v.bytes) : null;
  };
  const extractor = new TextExtractor(doc);
  const pages = doc.getPages().map(({ dict }) => {
    const { chars, images } = extractor.page(dict);
    const read = (hidden: boolean) => chars.filter(c => (c.renderMode === 3) === hidden).map(c => c.text).join("");
    return { visible: read(false), invisible: read(true), images: images.length };
  });
  return { title: field("Title"), author: field("Author"), subject: field("Subject"), pages };
}
