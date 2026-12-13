// Type 3 に文字を足す前は、コードの数でなく /Differences の名前から読み取れていた字。
import { describe, expect, it } from "vitest";
import { EditError, PdfDict, PdfDocument, PdfRef, PdfStream, extendFont, latin1, parseCMap, parseSfnt } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { randomBytesFrom, rng } from "./helpers/random";
import { empty, font, simple, square } from "./helpers/truetype";

const ref = new PdfRef(5, 0);
const sfnt = parseSfnt(font({ glyphs: [empty, simple([square(20, 0, 450, 680)])], advances: [500, 500] }));
const glyph = { format: "TrueType", sfnt, gid: 1 } as const;

function withAddedLetter(existing?: string, damaged = false) {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>");
  b.stream(4, "", enc("BT /F 20 Tf 10 50 Td (AB) Tj ET"));
  // 0〜199 はすべて /a。コード 65 も 'A' ではなく 'a'。両端は本文に現れないが字形を持つ。
  b.obj(5, `<< /Type /Font /Subtype /Type3 /FontMatrix [0.001 0 0 0.001 0 0] /FontBBox [0 -200 1000 800]
    /FirstChar 0 /LastChar 199 /Widths [${"500 ".repeat(200)}] /CharProcs << /a 6 0 R >>
    /Encoding << /Differences [0 ${"/a ".repeat(200)}] >> ${existing === undefined ? "" : "/ToUnicode 7 0 R"} >>`);
  b.stream(6, "", enc("500 0 20 0 450 680 d1 20 0 430 680 re f"));
  if (existing !== undefined) b.stream(7, damaged ? "/Filter /FlateDecode" : "", enc(`begincmap\n1 begincodespacerange <00> <FF> endcodespacerange\n${existing}\nendcmap\n% endcmap\n`));
  b.xrefTable(`<< /Size ${existing === undefined ? 7 : 8} /Root 1 0 R >>`);
  const doc = PdfDocument.load(b.bytes());
  const result = extendFont(doc, ref, [{ text: "Q", glyph }], new Set([65, 66]));
  for (const c of result.changes) doc.setObject(c.ref, c.after);
  const saved = PdfDocument.load(doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) }));
  const dict = saved.resolve(ref) as PdfDict;
  const bytes = saved.decodeStream(saved.resolve(dict.get("ToUnicode")) as PdfStream);
  const table = parseCMap(bytes).unicode;
  expect(table.get(result.codes.get("Q")![0]!)).toBe("Q");
  const body = latin1(bytes);
  expect(body.lastIndexOf("endbfchar")).toBeLessThan(body.indexOf("endcmap"));
  return { table, body };
}

describe("Type 3 text extraction", () => {
  it.each([undefined, ""])("keeps glyph-name readings when the original map has no entries (%s)", (existing) => {
    const { table, body } = withAddedLetter(existing);
    expect(table.size).toBe(201);
    for (let code = 0; code < 200; code++) expect(table.get(code)).toBe("a");
    expect([...body.matchAll(/(\d+) beginbfchar/g)].map((m) => Number(m[1]))).toEqual([100, 100, 1]);
  });

  it("refuses an unreadable map as an edit failure, not as a missing map", () => {
    expect(() => withAddedLetter("", true)).toThrow(EditError);
  });

  it("keeps a parent CMap instead of treating it as empty", () => {
    const { table, body } = withAddedLetter("/Adobe-Japan1-UCS2 usecmap");
    expect(body).toContain("/Adobe-Japan1-UCS2 usecmap");
    expect(table.size).toBe(1);
    expect(table.get(65)).toBeUndefined();
  });

  it("respects an explicit partial ToUnicode instead of inferring other entries", () => {
    const { table } = withAddedLetter("1 beginbfchar <41> <03A9> endbfchar");
    expect(table.size).toBe(2);
    expect(table.get(65)).toBe("Ω");
    expect(table.get(66)).toBeUndefined();
  });
});
