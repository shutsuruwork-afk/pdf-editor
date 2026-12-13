import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { auditRemovedText, deflate, DocumentEditor, latin1, lineText, pageContent, PdfDict, PdfDocument, PdfName, PdfRef, PdfStream, PdfString, rewriteAfterRemoval, TextExtractor } from "../src";
import { enc, PdfBuilder } from "./helpers/build";
import { empty, font, simple as glyph, square } from "./helpers/truetype";

const deleted = [{ text: "Secret-Zephyr", page: 0 }];

function simple(info: string, extras = ""): PdfDocument {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + extras + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 216 144] /Resources << >> >>")
    .obj(4, "<< /Author (Keep) " + info + " >>");
  b.xrefTable("<< /Size 5 /Root 1 0 R /Info 4 0 R >>");
  return PdfDocument.load(b.bytes());
}

test("現行の文書情報の一致を消し、別の項目と編集中の文書を変えない", () => {
  const doc = simple("/Title (Secret-Zephyr)");
  const fixed = { randomBytes: (n: number) => new Uint8Array(n) };
  const before = doc.rewrite(fixed);
  const audit = auditRemovedText(doc, deleted);
  expect(audit.hidden).toEqual([{ area: "info", target: 0, object: 4 }]);
  expect(JSON.stringify(audit)).not.toContain("Secret-Zephyr");
  const out = rewriteAfterRemoval(doc, deleted);
  expect(out.status).toBe("text-checked");
  if (out.status !== "text-checked") return;
  expect(latin1(out.bytes)).not.toContain("Secret-Zephyr");
  expect(latin1(out.bytes)).toContain("Keep");
  expect(doc.rewrite(fixed)).toEqual(before);
});

test("前の版の削除は、現行に残る文字の検出とは別", () => {
  const doc = simple("/Title (Secret-Zephyr)");
  doc.setObject(new PdfRef(4, 0), new PdfDict());
  const incremental = doc.save();
  expect(latin1(incremental)).toContain("Secret-Zephyr");
  const out = rewriteAfterRemoval(PdfDocument.load(incremental), deleted);
  expect(out.removed).toHaveLength(0);
  expect(out.status).toBe("text-checked");
  if (out.status === "text-checked") expect(latin1(out.bytes)).not.toMatch(/Secret-Zephyr|\/Prev/);
});

test("部分一致は文脈を自動で消さず、明示したときだけ検討用のコピーが取れる", () => {
  const doc = simple("/Title (Not-Secret-Zephyr-Again)");
  const result = rewriteAfterRemoval(doc, deleted);
  expect(result.status).toBe("review");
  expect(result).not.toHaveProperty("bytes");
  expect(result).not.toHaveProperty("reviewCopy");
  const ambiguous = { includeReviewCopy: "false" as unknown as boolean };
  expect(rewriteAfterRemoval(doc, deleted, ambiguous)).not.toHaveProperty("reviewCopy");
  expect(result.audit.unverified).toContainEqual({ area: "info", target: 0, object: 4, reason: "partial" });
  const copy = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  if (copy.status !== "review") throw new Error();
  expect(latin1(copy.reviewCopy!)).toContain("Not-Secret-Zephyr-Again");
});

test("署名済みの文書は検査だけ。無効な要求も通さない", () => {
  const doc = simple("", "/AcroForm << /Fields [<< /FT /Sig /V << /Type /Sig /ByteRange [0 2 10 4] >> >>] >>");
  expect(auditRemovedText(doc, deleted).unverified).toContainEqual({ reason: "signature", area: "document" });
  expect(() => rewriteAfterRemoval(doc, deleted)).toThrow();
  expect(() => auditRemovedText(doc, [])).toThrow();
  expect(() => auditRemovedText(doc, [{ text: " ", page: 0 }])).toThrow();
  expect(() => auditRemovedText(doc, [{ text: "A", page: 1 }])).toThrow();
});

test("UTF-16BE・UTF-8 の BOM と欧文の PDFDocEncoding を読み分ける。壊れた符号列は残す", () => {
  for (const [hex, text] of [["feff79d85bc6", "秘密"], ["efbbbfe7a798e5af86", "秘密"], ["8093a0", "•ﬁ€"]] as const) {
    const out = rewriteAfterRemoval(simple("/Title <" + hex + ">"), [{ page: 0, text }]);
    expect(out.status).toBe("text-checked");
    expect(out.removed).toContainEqual({ area: "info", target: 0, object: 4 });
  }
  for (const hex of ["fffeD879C65B", "feff00", "e7a798e5af86"]) {
    const out = rewriteAfterRemoval(simple("/Title <" + hex + ">"), [{ page: 0, text: "秘密" }]);
    expect(out.status).toBe("review");
    expect(out.removed).toHaveLength(0);
  }
});

test("しおりは行き先を保ち、構造は代替文字だけ取り除き、注釈は Hidden と NoView を区別", () => {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /StructTreeRoot 6 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 216 144] /Annots [8 0 R 9 0 R] >>")
    .obj(4, "<< /Type /Outlines /First 5 0 R /Last 5 0 R /Count 1 >>")
    .obj(5, "<< /Title (Secret-Zephyr) /Parent 4 0 R /Dest [3 0 R /Fit] >>")
    .obj(6, "<< /Type /StructTreeRoot /K [7 0 R] >>")
    .obj(7, "<< /Type /StructElem /P 6 0 R /S /Span /ActualText (Secret-Zephyr) /Alt (Keep) >>")
    .obj(8, "<< /Type /Annot /Subtype /Text /Rect [1 1 10 10] /F 2 /Contents (Secret-Zephyr) /T (Author) >>")
    .obj(9, "<< /Type /Annot /Subtype /Text /Rect [1 1 10 10] /F 36 /Contents (Secret-Zephyr) >>");
  b.xrefTable("<< /Size 10 /Root 1 0 R >>");
  const out = rewriteAfterRemoval(PdfDocument.load(b.bytes()), deleted, { includeReviewCopy: true });
  expect(out.removed.map(m => m.area)).toEqual(["outline", "structure", "annotation"]);
  expect(out.audit.visible).toContainEqual({ area: "annotation", target: 0, page: 0, object: 9 });
  if (out.status !== "review") throw new Error();
  const saved = PdfDocument.load(out.reviewCopy!);
  const at = (id: number) => saved.getObject(id, 0) as PdfDict;
  expect(at(5).get("Dest")).toEqual([new PdfRef(3, 0), new PdfName("Fit")]);
  expect(at(5).get("Title")).toEqual(new PdfString(new Uint8Array(), false));
  expect(at(7).get("ActualText")).toBeUndefined();
  expect(at(7).get("Alt")).toBeDefined();
  expect(at(8).get("Contents")).toBeUndefined();
  expect(at(8).get("T")).toBeDefined();
  expect(at(9).get("Contents")).toBeDefined();
});

function picture(commands: string | string[], options: {
  catalog?: string;
  font?: string;
  page?: string;
  resources?: string;
  objects?: (b: PdfBuilder) => void;
} = {}): PdfDocument {
  const streams = typeof commands === "string" ? [commands] : commands;
  const contents = streams.map((_, i) => (5 + i) + " 0 R").join(" ");
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R " + (options.catalog ?? "") + " >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Resources << /Font << /F 4 0 R >> " +
      (options.resources ?? "") + " >> /Contents [" + contents + "] " + (options.page ?? "") + " >>")
    .obj(4, options.font ?? "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  streams.forEach((part, i) => b.stream(5 + i, "", enc(part)));
  options.objects?.(b);
  b.xrefTable("<< /Size " + (Math.max(...b.offsets.keys()) + 1) + " /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

function text(doc: PdfDocument) {
  return new TextExtractor(doc).page(doc.getPages()[0]!.dict).chars.map(c => c.text).join("");
}

test("同じ行の Tj・TJ とストリームをまたぐ OCR を消し、後ろの字の位置を保つ", () => {
  const doc = picture(["BT /F 12 Tf 10 70 Td (Left) Tj 3 Tr (Secret-) Tj", "[(Ze) 5 (phyr)] TJ 0 Tr (Right) Tj ET"]);
  const out = rewriteAfterRemoval(doc, deleted);
  expect(out, JSON.stringify(out.audit)).toMatchObject({ status: "text-checked" });
  if (out.status !== "text-checked") return;
  expect(text(doc)).toBe("LeftSecret-ZephyrRight");
  expect(text(PdfDocument.load(out.bytes))).toBe("LeftRight");
  expect(out.removed.map(x => x.area)).toEqual(["text"]);
});

test("透明な塗りを消しても、不透明の線で描く同じ語は残して知らせる", () => {
  const doc = picture("q /Invisible gs BT /F 12 Tf 10 70 Td (Secret-Zephyr) Tj 1 Tr (Secret-Zephyr) Tj ET Q", {
    resources: "/ExtGState << /Invisible << /ca 0 /CA 1 >> >>",
  });
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  expect(out.audit.visible).toContainEqual({ area: "text", page: 0, target: 0, object: 3 });
  if (out.status !== "review") throw new Error();
  expect(text(PdfDocument.load(out.reviewCopy!))).toBe("Secret-Zephyr");
  expect(out.removed.map(x => x.area)).toEqual(["text"]);
});

test("字で切り抜く Tr 7 と、長い別の語の一部分は不可視でも消さない", () => {
  for (const [op, problem] of [["7 Tr (Secret-Zephyr)", "clipping"], ["3 Tr (Secret-Zephyrabc)", "partial"]]) {
    const doc = picture("BT /F 12 Tf 10 70 Td " + op + " Tj ET 0 0 300 144 re f");
    const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
    expect(out.audit.unverified.map(i => i.reason)).toContain(problem);
    if (out.status !== "review") throw new Error();
    expect(text(PdfDocument.load(out.reviewCopy!))).toBe(text(doc));
    expect(out.removed).toHaveLength(0);
  }
});

test("同じフォームを不可視と可視の2通りで描くとき、共有する命令を変えない", () => {
  const doc = picture("BT 3 Tr ET /X Do BT 0 Tr ET /X Do", {
    resources: "/XObject << /X 6 0 R >>",
    objects: b => b.stream(6, "/Type /XObject /Subtype /Form /BBox [0 0 300 144] /Resources << /Font << /F 4 0 R >> >>",
      enc("BT /F 12 Tf 10 70 Td (Secret-Zephyr) Tj ET")),
  });
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  expect(out.audit.visible).toContainEqual({ area: "text", object: 6, page: 0, target: 0 });
  expect(out.audit.unverified.map(i => i.reason)).toContain("shared");
  expect(out.removed).toHaveLength(0);
  if (out.status === "review") expect(text(PdfDocument.load(out.reviewCopy!))).toBe("Secret-ZephyrSecret-Zephyr");
});

test("命令の中と、名前つきの属性。MCID と関係ない代替文は保つ", () => {
  const doc = picture("/Span << /ActualText (Secret-Zephyr) /MCID 12 /Alt (Keep) >> BDC " +
    "BT /F 12 Tf 10 70 Td (Other) Tj ET EMC /Span /Property DP", {
    resources: "/Properties << /Property 6 0 R >>",
    objects: b => b.obj(6, "<< /ActualText (Secret-Zephyr) /MCID 13 >>"),
  });
  const out = rewriteAfterRemoval(doc, deleted);
  if (out.status !== "text-checked") throw new Error(JSON.stringify(out.audit));
  const saved = PdfDocument.load(out.bytes);
  const data = latin1(pageContent(saved, saved.getPages()[0]!.dict).data);
  expect(data).not.toContain("Secret-Zephyr");
  expect(data).toContain("/MCID 12");
  expect(data).toContain("Keep");
  expect((saved.getObject(6, 0) as PdfDict).get("ActualText")).toBeUndefined();
  expect((saved.getObject(6, 0) as PdfDict).get("MCID")).toBe(13);
  expect(text(saved)).toBe("Other");
});

function withMetadata(value: string, flate = false, shared = false): PdfDocument {
  const bytes = new TextEncoder().encode(value);
  return picture("BT /F 12 Tf 10 70 Td (Other) Tj ET", {
    catalog: "/Metadata 6 0 R", page: shared ? "/Metadata 6 0 R" : "",
    objects: b => b.stream(6, "/Type /Metadata /Subtype /XML" + (flate ? " /Filter /FlateDecode" : ""),
      flate ? deflate(bytes) : bytes),
  });
}

function packet(body: string, attributes = ""): string {
  return '\ufeff<?xpacket begin="\ufeff"?>\n<x:xmpmeta xmlns:x="adobe:ns:meta/">' +
    '<r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
    '<r:Description r:about="" xmlns:d="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:p="http://ns.adobe.com/pdf/1.3/" ' + attributes + ">" +
    body + '</r:Description></r:RDF></x:xmpmeta>\n<?xpacket end="w"?>';
}

function readMetadata(bytes: Uint8Array, flate = false): string {
  const saved = PdfDocument.load(bytes);
  const stream = saved.getObject(6, 0) as PdfStream;
  expect(!!stream.dict.get("Filter")).toBe(flate);
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(saved.decodeStream(stream));
}

test("XMP：名前空間で判定。属性・語の実体参照・CDATA を扱い、他の語と書き手の表記をそのまま残す", () => {
  for (const flate of [true, false]) {
    const value = packet('<d:title><r:Alt><r:li xml:lang="x-default">Secret&#45;Zephyr</r:li>' +
      '<r:li xml:lang="ja-JP">残す &amp; そのまま</r:li></r:Alt></d:title>' +
      '<d:creator><r:Seq><r:li><![CDATA[Secret-Zephyr]]></r:li><r:li>Other</r:li></r:Seq></d:creator>',
      'p:Keywords="Secret-Zephyr"');
    const doc = withMetadata(value, flate);
    const out = rewriteAfterRemoval(doc, deleted);
    if (out.status !== "text-checked") throw new Error(JSON.stringify(out.audit));
    expect(out.removed).toContainEqual({ area: "metadata", target: 0, object: 6 });
    expect(readMetadata(out.bytes, flate)).toBe(value.replaceAll("Secret-Zephyr", "").replaceAll("Secret&#45;Zephyr", ""));
  }
});

test("XMP：意味の異なる同名要素、複数の値、コメント、共有先、壊れたXMLには手を付けない", () => {
  const invalid = [
    packet('<d:title xmlns:d="urn:other">Secret-Zephyr</d:title>'),
    packet("<d:title>Secret-<!-- break -->Zephyr</d:title>"),
    packet("<d:title>Secret-<item>Zephyr</item></d:title>"),
    packet("<d:subject>Secret-Zephyr, Other</d:subject>"),
    packet("<!--Secret-Zephyr-->"),
    packet("<d:title>Secret-Zephyr</d:title></broken>"),
    packet("<d:title>Secret-Zephyr</d:title>").replace('r:about=""', 'r:about="urn:unrelated"'),
    packet("").replace('r:about=""', 'xmlns:q="http://ns.adobe.com/pdf/1.3/" q:Keywords="Secret-Zephyr" r:about="urn:other"'),
    packet("<d:title>Secret-Zephyr</d:title>").replace("adobe:ns:meta/", "urn:unrelated"),
    packet("<d:title>Secret-Zephyr</d:title>").replace("<x:xmpmeta", '<?xml version="1.0"?><x:xmpmeta'),
    packet('<d:title xmlns:q="http://www.w3.org/XML/1998/namespace">Secret-Zephyr</d:title>'),
    packet('<d:title other="x" other="y">Secret-Zephyr</d:title>'),
    packet("<d:subject>&unknown;</d:subject>"),
    "<!DOCTYPE doc [<!ENTITY x 'Secret-Zephyr'>]><doc>&x;</doc>",
    '<?xml version="1.0" encoding="UTF-16"?>' + packet(""),
  ];
  for (const [i, source] of [...invalid, packet("<d:title>Secret-Zephyr</d:title>")].entries()) {
    const out = rewriteAfterRemoval(withMetadata(source, false, i === invalid.length), deleted, { includeReviewCopy: true });
    if (out.status !== "review") throw new Error("unexpectedly accepted XMP case " + i);
    expect(out.removed).toHaveLength(0);
    expect(out.audit.unverified.some(i => i.area === "metadata")).toBe(true);
    expect(readMetadata(out.reviewCopy!)).toBe(source);
  }
});

test("見えない単独のテキスト欄だけ空にする。欄名・読み取り専用の欄・表示する同文はそのまま", () => {
  const doc = picture("", {
    page: "/Annots [6 0 R 7 0 R 8 0 R]",
    catalog: "/AcroForm << /Fields [6 0 R 7 0 R 8 0 R] >>",
    objects: b => {
      for (const [i, flags] of ["/F 2", "/F 2 /Ff 1", "/F 4"].entries()) {
        b.obj(6 + i, "<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /FT /Tx /T (Name" +
          i + ") /V (Secret-Zephyr) /DV (Secret-Zephyr) " + flags + " >>");
      }
    },
  });
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  const saved = PdfDocument.load(out.reviewCopy!);
  const at = (id: number) => saved.getObject(id, 0) as PdfDict;
  for (const key of ["V", "DV"]) {
    expect(at(6).get(key)).toEqual(new PdfString(new Uint8Array(), false));
    expect(at(7).get(key)).toEqual(new PdfString(enc("Secret-Zephyr"), false));
    expect(at(8).get(key)).toEqual(new PdfString(enc("Secret-Zephyr"), false));
  }
  expect(at(6).get("T")).toEqual(new PdfString(enc("Name0"), false));
  expect(out.audit.visible.some(i => i.object === 8)).toBe(true);
  expect(out.audit.unverified.some(i => i.object === 7)).toBe(true);
});

test("編集したページの古い縮小画像だけ外し、画像の共有先には触れない", () => {
  for (const shared of [false, true]) {
    const doc = picture(shared ? "/Photo Do" : "", {
      page: "/Thumb 6 0 R",
      resources: shared ? "/XObject << /Photo 6 0 R >>" : "",
      objects: b => b.stream(6, "/Type /XObject /Subtype /Image /Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray", enc("x")),
    });
    const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
    expect(out.removed).toContainEqual({ area: "thumbnail", object: 3, page: 0 });
    expect(out.status).toBe(shared ? "review" : "text-checked");
    const saved = PdfDocument.load(out.status === "review" ? out.reviewCopy! : out.bytes);
    expect(saved.getPages()[0]!.dict.get("Thumb")).toBeUndefined();
    expect(saved.reachableObjects().has(6)).toBe(shared);
    expect(doc.getPages()[0]!.dict.get("Thumb")).toBeDefined();
  }
});

test("実際の行の編集から元の文を受け取り、保存後や失敗時にも取り消し・やり直しを壊さない", () => {
  const doc = picture("BT /F 12 Tf 10 110 Td (Before Secret-Zephyr After) Tj ET\n" +
    "BT /F 10 Tf 10 50 Td 3 Tr (Secret-Zephyr) Tj ET");
  const editor = new DocumentEditor(doc);
  const page = editor.page(0);
  const line = page.lines.findIndex(l => lineText(l) === "Before Secret-Zephyr After");
  expect(line).toBeGreaterThanOrEqual(0);
  const from = { line, index: 7 };
  const to = { line, index: 20 };
  const original = page.textBetween(from, to);
  expect(original).toBe("Secret-Zephyr");
  const edit = page.edit(from, to, "New");
  expect(edit.changed).toBe(true);
  expect(edit.rejected).toHaveLength(0);
  const revision = editor.revision;
  const mark = doc.changeMark();
  const removed = [{ text: original, page: 0 }];
  const out = rewriteAfterRemoval(doc, removed);
  if (out.status !== "text-checked") throw new Error(JSON.stringify(out.audit));
  expect(text(PdfDocument.load(out.bytes))).toBe("Before New After");
  expect(text(doc)).toBe("Before New AfterSecret-Zephyr");
  expect(doc.changeMark()).toEqual(mark);
  expect(() => rewriteAfterRemoval(doc, removed, { randomBytes: () => { throw new Error("failure"); } })).toThrow("failure");
  expect(doc.changeMark()).toEqual(mark);
  expect(editor.revision).toBe(revision);
  expect(editor.undo()).toBe(true);
  expect(text(doc)).toBe("Before Secret-Zephyr AfterSecret-Zephyr");
  expect(editor.redo()).toBe(true);
  expect(text(doc)).toBe("Before New AfterSecret-Zephyr");
});

test("今は隠れているだけのレイヤーや、使われない外観・画像・添付の中身は確認が必要", () => {
  const doc = picture("/OC /Layer BDC BT /F 12 Tf 10 70 Td (Secret-Zephyr) Tj ET EMC", {
    catalog: "/OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] >> >> /Names << /EmbeddedFiles " +
      "<< /Names [(other) << /Type /Filespec /F (other) /EF << /F 8 0 R >> >>] >> >>",
    resources: "/Properties << /Layer 6 0 R >> /XObject << /Unused 7 0 R >>",
    objects: b => b.obj(6, "<< /Type /OCG /Name (Layer) >>")
      .stream(7, "/Subtype /Form /BBox [0 0 10 10]", enc("BT (Secret-Zephyr) Tj ET"))
      .stream(8, "/Type /EmbeddedFile", enc("Secret-Zephyr")),
  });
  const out = rewriteAfterRemoval(doc, deleted);
  expect(out.status).toBe("review");
  expect(out.removed).toHaveLength(0);
  expect(out.audit.visible).toContainEqual({ area: "text", page: 0, object: 3, target: 0 });
  expect(out.audit.unverified.map(u => u.area)).toEqual(expect.arrayContaining(["text", "appearance", "attachment"]));
});

test("隠れた行でも語の端だけを消し、ストリーム内のコメントや字体の違う類似語は残して知らせる", () => {
  const doc = picture("% Secret-Zephyr\nBT /F 12 Tf 10 70 Td 3 Tr (First Secret-Zephyr Last) Tj ET");
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(text(PdfDocument.load(out.reviewCopy!))).toBe("First  Last");
  expect(out.audit.unverified.some(m => m.area === "other" && m.target === 0)).toBe(true);
  const variant = rewriteAfterRemoval(simple("/Title (Secret- Zephyr)"), deleted);
  expect(variant.audit.unverified.map(u => u.reason)).toContain("variant");
  expect(variant.removed).toHaveLength(0);
});

const fixture = (file: string) => new Uint8Array(readFileSync(new URL("fixtures/" + file + ".pdf", import.meta.url)));
test.each(["aes-256-no-modify", "aes-128-annotate-only", "rc4-40-no-modify"])("%s：編集の許可がないときに書き直さない", file => {
  const doc = PdfDocument.load(fixture(file));
  expect(doc.mayModify).toBe(false);
  expect(() => rewriteAfterRemoval(doc, deleted)).toThrow();
});
test.each(["rc4-40-user", "aes-128-user", "aes-256-user"])("%s：書き直した版の認証も必要。暗号化は保つ", file => {
  const password = file === "aes-256-user" ? "pässwörd" : "secret";
  expect(() => auditRemovedText(PdfDocument.load(fixture(file)), deleted)).toThrow();
  const doc = PdfDocument.load(fixture(file), { password });
  const info = doc.trailer.get("Info") as PdfRef;
  const dict = new PdfDict(new Map((doc.resolve(info) as PdfDict).map));
  dict.map.set("Title", new PdfString(enc("Secret-Zephyr"), false));
  doc.setObject(info, dict);
  expect(() => rewriteAfterRemoval(doc, deleted, { password: "wrong" })).toThrow();
  const out = rewriteAfterRemoval(doc, deleted, { password, includeReviewCopy: true });
  const bytes = out.status === "review" ? out.reviewCopy! : out.bytes;
  expect(PdfDocument.load(bytes).needsPassword).toBe(true);
  const next = PdfDocument.load(bytes, { password });
  expect(next.isEncrypted).toBe(true);
  expect(text(next)).toBe("Hello, encrypted world");
  expect((next.resolve(info) as PdfDict).get("Title")).toBeUndefined();
  expect((doc.resolve(info) as PdfDict).get("Title")).toBeDefined();
});

test("型の指定を省いた縮小画像も、編集したページのものだけを無効にする", () => {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 100 100] >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /Thumb 5 0 R >>")
    .obj(4, "<< /Type /Page /Parent 2 0 R /Thumb 6 0 R >>");
  for (const id of [5, 6]) b.stream(id, "/Width 1 /Height 1 /BitsPerComponent 8 /ColorSpace /DeviceGray", enc("p"));
  b.xrefTable("<< /Size 7 /Root 1 0 R >>");
  const doc = PdfDocument.load(b.bytes());
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(out.audit.unverified).toContainEqual({ area: "thumbnail", page: 1, object: 4, reason: "uninspected" });
  const saved = PdfDocument.load(out.reviewCopy!);
  expect(saved.reachableObjects().has(5)).toBe(false);
  expect(saved.getPages()[1]!.dict.get("Thumb")).toEqual(new PdfRef(6, 0));
  expect(saved.reachableObjects().has(6)).toBe(true);
});

test("木を読めるところまで読んだ結果を、全ページ確認済みと扱わない", () => {
  const b = new PdfBuilder()
    .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
    .obj(2, "<< /Type /Pages /Kids [3 0 R 2 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>");
  b.xrefTable("<< /Size 4 /Root 1 0 R >>");
  const doc = PdfDocument.load(b.bytes());
  expect(doc.getPages()).toHaveLength(1);
  expect(auditRemovedText(doc, deleted).unverified).toContainEqual({ area: "document", reason: "unreadable" });
  expect(() => rewriteAfterRemoval(doc, deleted)).toThrow();
});

test("命令の後に残る文字・未知の命令・余分な引数は、表示側が無視しても未確認", () => {
  for (const op of ["(Secret-Zephyr)", "(Secret-Zephyr) bogus", "(Hello) (Secret-Zephyr) Tj"]) {
    const doc = picture("BT /F 12 Tf (Visible) Tj ET " + op);
    const out = rewriteAfterRemoval(doc, deleted);
    expect(out.status).toBe("review");
    expect(out.audit.scope).toBe("specified-text");
    expect(out.audit.unverified.some(i => i.area === "text")).toBe(true);
    expect(out).not.toHaveProperty("bytes");
  }
});

test("独自の辞書や不明な符号化の疑いを報告するが、報告に元のキーや文字列を漏らさない", () => {
  const doc = simple("/Title (Secret-Zephyr)", "/Secret-Zephyr true /Private <fffed879c65b>");
  const out = rewriteAfterRemoval(doc, [...deleted, { text: "秘密", page: 0 }]);
  expect(out.status).toBe("review");
  expect(JSON.stringify(out)).not.toContain("Secret-Zephyr");
  expect(out.audit.unverified.map(x => x.target)).toEqual(expect.arrayContaining([0, 1]));
});

test("表示・印刷専用の書体では OCR 層の命令も書き直さない", () => {
  const os2 = new Array<number>(78).fill(0);
  os2[9] = 4;
  const program = font({ glyphs: [empty, glyph([square(0, 0, 500, 700)]), glyph([square(0, 0, 450, 700)])],
    advances: [500, 600, 600], cmap: [[3, 1, { 65: 1, 66: 2 }]], extra: { "OS/2": os2 } });
  const doc = picture("BT /F 12 Tf 3 Tr (ABBA) Tj ET", {
    font: "<< /Type /Font /Subtype /TrueType /BaseFont /Sample /FirstChar 65 /LastChar 66 " +
      "/Widths [600 600] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>",
    objects: b => b.obj(6, "<< /Type /FontDescriptor /FontName /Sample /Flags 32 /FontBBox [0 0 1000 1000] " +
        "/ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 7 0 R >>")
      .stream(7, "", program),
  });
  const out = rewriteAfterRemoval(doc, [{ text: "ABBA", page: 0 }]);
  expect(out.status).toBe("review");
  expect(out.removed).toHaveLength(0);
  expect(out.audit.unverified.map(i => i.reason)).toContain("permission");
});

test("同じ TJ でも数欄分離れている字の組は、1語として消さない", () => {
  const doc = picture("BT /F 12 Tf 10 70 Td 3 Tr [(Secret-) -5000 (Zephyr)] TJ ET");
  const out = rewriteAfterRemoval(doc, deleted);
  expect(out.status).toBe("review");
  expect(out.removed).toHaveLength(0);
  expect(out.audit.unverified).toContainEqual({ reason: "uncertain-text", area: "text", page: 0, target: 0 });
});

test("空白を TJ の送りで置いた見える文も利用者に知らせる", () => {
  const doc = picture("BT /F 12 Tf 10 70 Td [(Secret) -333 (Zephyr)] TJ ET");
  const out = rewriteAfterRemoval(doc, [{ page: 0, text: "Secret Zephyr" }], { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(out.audit.visible).toContainEqual({ area: "text", page: 0, object: 3, target: 0 });
  expect(out.removed).toHaveLength(0);
  expect(text(PdfDocument.load(out.reviewCopy!))).toBe("SecretZephyr");
});

test("Hidden でも /Hide で再表示される注釈は消さない。別の対象は変わらず処理する", () => {
  const doc = picture("", {
    catalog: "/OpenAction << /S /Hide /T [6 0 R] /H false >>",
    page: "/Annots [6 0 R 7 0 R]",
    objects: b => {
      for (const id of [6, 7]) {
        b.obj(id, "<< /Type /Annot /Subtype /Text /Rect [1 1 12 12] /F 2 /Contents (Secret-Zephyr) >>");
      }
    },
  });
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  expect(out.removed).toEqual([{ area: "annotation", page: 0, target: 0, object: 7 }]);
  if (out.status !== "review") throw new Error();
  expect(out.audit.visible).toContainEqual({ area: "annotation", page: 0, target: 0, object: 6 });
  const saved = PdfDocument.load(out.reviewCopy!);
  expect((saved.getObject(6, 0) as PdfDict).get("Contents")).toEqual(new PdfString(enc("Secret-Zephyr"), false));
  expect((saved.getObject(7, 0) as PdfDict).get("Contents")).toBeUndefined();
});

test("同名欄・表示を切り替える欄は別の欄から独立した非表示の値ではない", () => {
  for (const action of ["", "/OpenAction << /S /Hide /H false /T (Shared) >>", "/OpenAction << /S /JavaScript /JS (void 0) >>"]) {
    const doc = picture("", {
      catalog: action + " /AcroForm << /Fields [6 0 R 7 0 R] >>",
      page: "/Annots [6 0 R 7 0 R]",
      objects: b => b
        .obj(6, "<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /F 2 /FT /Tx /T (Shared) /V (Secret-Zephyr) >>")
        .obj(7, "<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /F 4 /FT /Tx /T " +
          (action ? "(Different)" : "(Shared)") + " /V (Retain) >>"),
    });
    const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
    if (out.status !== "review") throw new Error();
    expect(out.removed).toHaveLength(0);
    expect((action ? out.audit.visible : out.audit.unverified).some(v => v.area === "form" && v.object === 6)).toBe(true);
    const saved = PdfDocument.load(out.reviewCopy!);
    for (const [i, value] of ["Secret-Zephyr", "Retain"].entries()) {
      expect((saved.getObject(i + 6, 0) as PdfDict).get("V")).toEqual(new PdfString(enc(value), false));
    }
  }
});

test("表示できるボタンの名前・複数選択欄の配列も候補として伝え、選択を保持する", () => {
  const doc = picture("", {
    catalog: "/AcroForm << /Fields [6 0 R 7 0 R 8 0 R] >>",
    page: "/Annots [6 0 R 7 0 R 8 0 R]",
    objects: b => {
      for (const [i, attr] of ["/FT /Btn /V /On-Secret-Zephyr", "/FT /Ch /Ff 2097152 /V [(Keep) (Secret-Zephyr)]",
        "/FT /Btn /V /#E7#A7#98#E5#AF#86"].entries()) {
        b.obj(i + 6, "<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /T (F" + i + ") " + attr + " >>");
      }
    },
  });
  const out = rewriteAfterRemoval(doc, [...deleted, { page: 0, text: "秘密" }], { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(out.removed).toHaveLength(0);
  const saved = PdfDocument.load(out.reviewCopy!);
  for (const object of [6, 7, 8]) {
    expect(out.audit.visible).toContainEqual({ area: "form", page: 0, object, target: object === 8 ? 1 : 0 });
    expect((saved.getObject(object, 0) as PdfDict).get("V")).toEqual((doc.getObject(object, 0) as PdfDict).get("V"));
  }
});

test("BOM もゼロのバイトもない和文は、規格外の解釈で一致する疑いに留める", () => {
  for (const [hex, text] of [["79D85BC6", "秘密"], ["D879C65B", "秘密"], ["67286750", "木材"], ["28675067", "木材"]] as const) {
    const doc = simple("/Subject <" + hex + ">");
    const out = rewriteAfterRemoval(doc, [{ page: 0, text }], { includeReviewCopy: true });
    if (out.status !== "review") throw new Error();
    expect(out.removed).toHaveLength(0);
    expect(out.audit.unverified).toContainEqual({ area: "info", target: 0, object: 4, reason: "unknown-encoding" });
    expect(PdfDocument.load(out.reviewCopy!).getObject(4, 0)).toEqual(doc.getObject(4, 0));
  }
});

test("命令の中で BOM なしの和文を見つけても勝手に読んで消さない", () => {
  const doc = picture("/Span << /ActualText <79d85bc6> >> DP");
  const out = rewriteAfterRemoval(doc, [{ page: 0, text: "秘密" }], { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(out.removed).toHaveLength(0);
  expect(out.audit.unverified).toContainEqual({ area: "marked-content", page: 0, object: 3, target: 0, reason: "unknown-encoding" });
  expect(latin1(out.reviewCopy!)).toContain("79d85bc6");
});

test("資源の参照が1つでも、複数の命令が参照する属性は別々の文脈なので変更しない", () => {
  const doc = picture("/Span /Property DP /Caption /Property DP", {
    resources: "/Properties << /Property 6 0 R >>",
    objects: b => b.obj(6, "<< /ActualText (Secret-Zephyr) >>"),
  });
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(out.removed).toHaveLength(0);
  expect(out.audit.unverified.some(i => i.area === "marked-content" && i.target === 0)).toBe(true);
  expect(PdfDocument.load(out.reviewCopy!).getObject(6, 0)).toEqual(doc.getObject(6, 0));
});

test("1行に複数の一致。何度保存しても他の字を動かさず、開き直した後は既に消えている", () => {
  const doc = picture("BT /F 9 Tf 3 Tr 10 70 Td (Keep Secret-Zephyr X Secret-Zephyr Tail) Tj ET");
  const fixed = { randomBytes: (n: number) => new Uint8Array(n) };
  const original = doc.rewrite(fixed);
  const out = rewriteAfterRemoval(doc, deleted, fixed);
  if (out.status !== "text-checked") throw new Error();
  expect(out.removed).toHaveLength(1);
  const next = PdfDocument.load(out.bytes);
  expect(text(next)).toBe("Keep  X  Tail");
  expect(doc.rewrite(fixed)).toEqual(original);
  expect(rewriteAfterRemoval(doc, deleted, fixed)).toEqual(out);
  const again = rewriteAfterRemoval(next, deleted, fixed);
  expect(again.removed).toHaveLength(0);
  expect(again.status).toBe("text-checked");
});

test("根の /Count だけが合っても、下の枝で数が合わなければ拒否する", () => {
  for (const count of [1, 2]) {
    const b = new PdfBuilder()
      .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
      .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
      .obj(3, "<< /Type /Pages /Parent 2 0 R /Kids [4 0 R] /Count " + count + " >>")
      .obj(4, "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 100 100] >>");
    b.xrefTable("<< /Size 5 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    expect(doc.getPages()).toHaveLength(1);
    if (count === 1) expect(rewriteAfterRemoval(doc, deleted).status).toBe("text-checked");
    else expect(() => rewriteAfterRemoval(doc, deleted)).toThrow();
  }
});

test("同じページで一つの可視候補を見つけても、別の欄をまたいだ同文の疑いを落とさない", () => {
  const doc = picture("BT /F 12 Tf 10 70 Td (Secret-Zephyr) Tj 3 Tr [(Secret-) -2200 (Zephyr)] TJ ET");
  const out = rewriteAfterRemoval(doc, deleted, { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(out.removed).toHaveLength(0);
  expect(out.audit.visible.some(i => i.area === "text" && i.page === 0 && i.target === 0)).toBe(true);
  expect(out.audit.unverified).toContainEqual({ area: "text", page: 0, target: 0, reason: "uncertain-text" });
  expect(text(PdfDocument.load(out.reviewCopy!))).toBe("Secret-ZephyrSecret-Zephyr");
});

test("リンク先にパーセント表記の同文。開かずに警告し、飛び先もアドレスも変えない", () => {
  const doc = picture("", {
    page: "/Annots [6 0 R]",
    objects: b => b.obj(6, "<< /Type /Annot /Subtype /Link /Rect [1 1 12 12] /A 7 0 R >>")
      .obj(7, "<< /S /URI /URI (mailto:secret%40example.invalid?subject=Secret+Zephyr) >>"),
  });
  const out = rewriteAfterRemoval(doc, [{ page: 0, text: "secret@example.invalid" }, { page: 0, text: "Secret Zephyr" }],
    { includeReviewCopy: true });
  if (out.status !== "review") throw new Error();
  expect(out.removed).toHaveLength(0);
  for (const target of [0, 1]) expect(out.audit.unverified).toContainEqual({ area: "link", object: 7, reason: "unsupported", target });
  expect(JSON.stringify(out.audit)).not.toContain("example.invalid");
  const next = PdfDocument.load(out.reviewCopy!);
  for (const id of [6, 7]) expect(next.getObject(id, 0)).toEqual(doc.getObject(id, 0));
});

test("書式付きの注釈や欄ではタグ・文字参照で同文になりうる。原文だけで安全とはしない", () => {
  const doc = picture("", {
    catalog: "/AcroForm << /Fields [7 0 R] >>",
    page: "/Annots [6 0 R 7 0 R]",
    objects: b => b.obj(6, "<< /Type /Annot /Subtype /Text /Rect [1 1 10 10] /F 2 /RC (<p>Secret&#45;Zephyr</p>) >>")
      .obj(7, "<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /F 2 /FT /Tx /T (A) /RV (<p>Secret-<b>Zephyr</b></p>) >>"),
  });
  const out = rewriteAfterRemoval(doc, deleted);
  expect(out.status).toBe("review");
  expect(out).not.toHaveProperty("bytes");
  expect(out.removed).toHaveLength(0);
  expect(out.audit.unverified.map(i => i.area)).toEqual(expect.arrayContaining(["annotation", "form"]));
});
