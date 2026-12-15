import { expect, it, vi } from "vitest";
import { FontEncoder, FontLoader, PdfDocument, PdfRef } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { empty, font, simple, square } from "./helpers/truetype";

function composite(encoding: string, mapped: boolean) {
  const b = new PdfBuilder();
  const ttf = font({
    glyphs: [empty, simple([square(40, 0, 570, 700)]), simple([square(50, 0, 570, 660)]), empty],
    advances: [500, 660, 670, 250],
  });
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Count 0 /Kids [] >>");
  b.obj(3, `<< /Type /Font /Subtype /Type0 /BaseFont /Test /Encoding /${encoding} /DescendantFonts [4 0 R] /ToUnicode 7 0 R >>`);
  b.obj(4, "<< /Type /Font /Subtype /CIDFontType2 /FontDescriptor 5 0 R /DW 670 /W [1 [660 670 250] 65534 [660 670]] /CIDToGIDMap " + (mapped ? "8 0 R" : "/Identity") + " >>");
  b.obj(5, "<< /Type /FontDescriptor /Flags 32 /FontName /Test /FontFile2 6 0 R >>");
  b.stream(6, "/Length1 " + ttf.length, ttf);
  b.stream(7, "", enc("5 beginbfchar <0001> <0041> <0002> <0042> <0003> <0020> <FFFE> <0041> <FFFF> <56FD> endbfchar"));
  const map = new Uint8Array(0x20000);
  for (const [cid, gid] of [[1, 1], [2, 100], [3, 3], [65534, 1], [65535, 2]] as const) map[2 * cid + 1] = gid;
  b.stream(8, "", map);
  b.xrefTable("<< /Root 1 0 R /Size 9 >>");
  return new FontLoader(PdfDocument.load(b.bytes())).load(new PdfRef(3, 0));
}

it.each(["Identity-H", "Identity-V"])("uses the real glyph map of %s even at the last CID", (encoding) => {
  for (const mapped of [false, true]) {
    const f = composite(encoding, mapped);
    const { identityCandidates: skip, ...all } = f;
    expect(skip).toBeDefined();
    const reference = new FontEncoder(all);
    const actual = new FontEncoder(f);
    const spy = vi.spyOn(f, "decode");
    expect(actual.characters()).toEqual(reference.characters());
    expect(spy.mock.calls.length).toBeLessThan(6);
    for (const c of actual.characters()) expect(actual.encode(c)).toEqual(reference.encode(c));
    expect(actual.encode("A")?.glyph.code).toBe(1);
    expect(actual.encode(" ")?.glyph.code).toBe(3);
    expect(actual.encode("国")?.glyph.code).toBe(mapped ? 65535 : undefined);
    expect(actual.encode("B")?.glyph.code).toBe(mapped ? undefined : 2);
  }
});

it("does not prune the code space of a guessed Encoding", () => {
  expect(composite("NotAnEncoding", true).identityCandidates).toBeUndefined();
});
