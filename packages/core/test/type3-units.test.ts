// 字幅を手がかりに 1 em を見積もる書体。新しく足した字を次の推定の根拠にしない。
import { describe, expect, it } from "vitest";
import { FontLoader, PdfDict, PdfDocument, PdfRef, PdfStream, extendFont, parseSfnt } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { randomBytesFrom, rng } from "./helpers/random";
import { empty, font, simple, square } from "./helpers/truetype";

const ref = new PdfRef(5, 0);
const sfnt = parseSfnt(font({
  glyphs: [empty, simple([square(20, 0, 730, 680)]), simple([square(10, 0, 440, 620)])],
  advances: [500, 780, 470],
}));

function document(matrix: number, widths: readonly number[], names = "/a", procs = "/a 6 0 R") {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>");
  b.stream(4, "", enc("BT /F 1 Tf 10 50 Td (A) Tj ET"));
  b.obj(5, `<< /Type /Font /Subtype /Type3 /FontMatrix [1 0 0 ${matrix} 0 0] /FontBBox [0 0 0 0]
    /FirstChar 65 /LastChar ${64 + widths.length} /Widths [${widths.join(" ")}] /CharProcs << ${procs} >>
    /Encoding << /Differences [65 ${names}] >> >>`);
  b.stream(6, "", enc(`${widths[0]} 0 0 0 20 30 d1 0 0 20 30 re f`));
  b.xrefTable("<< /Size 7 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

function write(doc: PdfDocument, parts: string[]) {
  const used = new Set([65]);
  const codes = new Map<string, Uint8Array>();
  for (const part of parts) {
    const result = extendFont(doc, ref, [...part].map((text) => ({
      text, glyph: { format: "TrueType" as const, sfnt, gid: text === "Q" ? 1 : 2 },
    })), used);
    for (const change of result.changes) doc.setObject(change.ref, change.after);
    for (const [text, bytes] of result.codes) { codes.set(text, bytes); used.add(bytes[0]!); }
    doc = PdfDocument.load(doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) }));
  }
  const f = new FontLoader(doc).load(ref), p = f.type3!;
  const procs = doc.resolve((doc.resolve(ref) as PdfDict).get("CharProcs")) as PdfDict;
  expect(f.decode(Uint8Array.of(65))[0]!.unicode).toBe("a");
  expect(p.outline(65, true)).not.toBeNull();
  return {
    em: p.em,
    glyphs: [...codes].map(([text, bytes]) => {
      const [g] = f.decode(bytes);
      expect(g!.unicode).toBe(text);
      expect(p.outline(g!.code)).not.toBeNull();
      expect(p.outline(g!.code, true)).toBeNull();
      const proc = doc.resolve(procs.get(p.name(g!.code))) as PdfStream;
      return { width: g!.width, drawing: doc.decodeStream(proc) };
    }),
  };
}

describe("Type 3 glyph scale across saves", () => {
  it.each([
    { matrix: 0.004, widths: [900] },       // 普通でない行列。隣に新しい字幅を追加
    { matrix: -1, widths: [32, 25, 20] },   // 下向き。使っていない正の字幅を置き換える
    { matrix: 0.001, widths: [510, 500] },  // 行列から決まる通常の書体
  ])("uses the same widths and drawings in one paste or successive edits ($matrix)", ({ matrix, widths }) => {
    const original = document(matrix, widths);
    const em = new FontLoader(original).load(ref).type3!.em;
    const together = write(original, ["QZ𐐀"]);
    expect(together.em).toBe(em);
    expect(write(document(matrix, widths), ["Q", "Z", "𐐀"])).toEqual(together);
  });

  it("keeps a pre-existing procedure even when its name matches the intended one", () => {
    const doc = document(0.004, [900], "/a", "/a 6 0 R /uni0051.em1800 6 0 R");
    expect(write(doc, ["Q", "Z"])).toEqual(write(document(0.004, [900]), ["QZ"]));
  });

  it("ignores conflicting or implausible variant scales", () => {
    const a = document(1, [20, 20], "/uni0041.em36 /uni0042.em45", "/uni0041.em36 6 0 R /uni0042.em45 6 0 R");
    const b = document(1, [20], "/uni0041.em999999", "/uni0041.em999999 6 0 R");
    for (const doc of [a, b]) expect(new FontLoader(doc).load(ref).type3!.em).toBe(40);
  });
});
