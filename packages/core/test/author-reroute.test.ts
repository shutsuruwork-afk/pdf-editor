// 作成画面が断った作成PDF（書体の組が変わった・ほかのソフトで直された）も、通常の編集で開けて直せること。
// 画面（apps/web App.tsx）は、作成画面が断ったら、理由を知らせて通常の編集画面で開く。その前提を core で確かめる。
import { expect, it } from "vitest";
import { AuthorSession, DocumentEditor, PdfDict, PdfDocument, PdfRef, PdfStream, authorFonts, hasAuthorSource, type AuthorResult } from "../src";
import { deflate, inflate } from "../src/filters";
import { proofFace } from "./helpers/author";
import { edit, lines } from "./helpers/edit";

function ok<T>(r: AuthorResult<T>): T {
  if (!r.ok) throw Error(JSON.stringify(r.issue));
  return r.value;
}
const made = () => ok(AuthorSession.create({ blocks: [{ kind: "paragraph", id: "lead", text: "Hello World" }] }, { fonts: { body: proofFace() } })).save();

it("a face that changed (even its version) makes the studio refuse; the ordinary editor still opens and edits it", () => {
  const pdf = made();
  expect(ok(AuthorSession.open(pdf, { fonts: { body: proofFace() } })).model().blocks).toHaveLength(1);
  // 同じ字で、送り幅だけが違う書体（書体の版を上げたときに起こる）
  const refused = AuthorSession.open(pdf, { fonts: { body: proofFace(undefined, 480) } });
  expect(refused.ok).toBe(false);
  const doc = PdfDocument.load(pdf);
  expect(hasAuthorSource(doc)).toBe(true);
  const e = new DocumentEditor(doc);
  expect(lines(e)).toEqual(["Hello World"]);
  // 埋め込んだ部分の書体にある字で直す
  const r = edit(e, "Hello World", "World", "Hell");
  expect(r.refused).toBeUndefined();
  expect(lines(e)).toEqual(["Hello Hell"]);
  const saved = e.doc.rewrite();
  // 保存した後も、作成画面は（合わない原稿で上書きしないので）断り、通常の編集画面ではまた開ける
  expect(AuthorSession.open(saved, { fonts: { body: proofFace() } })).toMatchObject({ ok: false, issue: { code: "changed" } });
  expect(lines(new DocumentEditor(PdfDocument.load(saved)))).toEqual(["Hello Hell"]);
});

it("one set of bundled faces for every authoring tool", () => {
  expect(authorFonts.map(([role]) => role)).toEqual(["body", "bold", "serif"]);
  expect(new Set(authorFonts.map(([, path]) => path)).size).toBe(authorFonts.length);
});

it("a PDF written by a newer editor is refused as newer, so the screen opens it for reading only", () => {
  const doc = PdfDocument.load(made());
  const info = doc.resolve(doc.catalog!.get("PieceInfo")) as PdfDict;
  const app = doc.resolve(info.get("PDFEditor")) as PdfDict;
  const ref = app.get("Private") as PdfRef;
  const stream = doc.resolve(ref) as PdfStream;
  const source = JSON.parse(new TextDecoder().decode(inflate(stream.raw, 1 << 22)));
  // 新しい版では、項目が増えていることもある
  const newer = deflate(new TextEncoder().encode(JSON.stringify({ ...source, format: 2, sections: [] })));
  const map = new Map(stream.dict.map);
  map.delete("Length");
  doc.setObject(ref, new PdfStream(new PdfDict(map), newer, 0));
  const r = AuthorSession.open(doc.rewrite(), { fonts: { body: proofFace() } });
  expect(r).toMatchObject({ ok: false, issue: { code: "newer" } });
});
