// 画像の透明な所（/SMask・/Mask で抜いてある所）は、何もない所：判子の画像の余白が行の先にあっても、字を打てる。
// 描いてある所・読めないマスクの画像には、今までどおり重ねない
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, TextExtractor } from "../src";
import { drawsNothing } from "../src/text/cutout";
import { build, lineOf, open, type Objects } from "./helpers/edit";

// 1行の文。右に、100×100 の画像（x 150〜250、y 660〜760）。行は、画像の範囲の下のほうの帯を通る
const CONTENT = "BT /F2 10 Tf 100 700 Td (see here) Tj ET q 100 0 0 100 150 660 cm /I Do Q";
const RESOURCES = "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /I 20 0 R >> >>";
const IMAGE = "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8";
const MASK = "/Type /XObject /Subtype /Image /ColorSpace /DeviceGray";
const typed = (objects: Objects, content = CONTENT) => {
  const editor = open(content, { 20: [IMAGE, "x"], ...objects }, RESOURCES);
  const page = editor.page(0);
  const line = lineOf(page, "see here");
  const at = { line, index: 8 };
  return page.edit(at, at, " and");
};
const soft = (mask: [string, string]): Objects => ({ 20: [`${IMAGE} /SMask 21 0 R`, "x"], 21: mask });
// 上の段・下の段の2画素。行の帯（y 697〜710）は、画像の高さの 0.37〜0.5：下の段に入る
const rows = (top: number, bottom: number): [string, string] => [`${MASK} /Width 1 /Height 4 /BitsPerComponent 8`, String.fromCharCode(top, bottom, bottom, bottom)];

describe("the transparent part of an image", () => {
  it("leaves room for typing", () => {
    expect(typed(soft(rows(0, 0)))).toMatchObject({ changed: true });
    // マスクのない画像・描いてある所には重ねない
    expect(typed({})).toMatchObject({ changed: false, refused: "room", overlap: true });
    expect(typed(soft(rows(0, 255)))).toMatchObject({ changed: false, refused: "room", overlap: true });
  });

  it("is read from a stencil mask, and follows Decode", () => {
    const stencil = (byte: number, extra = ""): Objects => ({ 20: [`${IMAGE} /Mask 21 0 R`, "x"], 21: [`/Type /XObject /Subtype /Image /ImageMask true /Width 8 /Height 1 /BitsPerComponent 1${extra}`, String.fromCharCode(byte)] });
    expect(typed(stencil(0x7f))).toMatchObject({ changed: false }); // 左の端だけ描く
    expect(typed(stencil(0x3f + 0xc0))).toMatchObject({ changed: true }); // 1 は描かない
    expect(typed(stencil(0x00))).toMatchObject({ changed: false });
    expect(typed(stencil(0x00, " /Decode [1 0]"))).toMatchObject({ changed: true });
  });

  it("is not assumed where the mask cannot be read", () => {
    expect(typed(soft([`${MASK} /Width 1 /Height 4 /BitsPerComponent 8 /Filter /DCTDecode`, "\0\0\0\0"]))).toMatchObject({ changed: false });
    // データが足りない・大きさがおかしい
    expect(typed(soft([`${MASK} /Width 9 /Height 9 /BitsPerComponent 8`, "\0"]))).toMatchObject({ changed: false });
    expect(typed(soft([`${MASK} /Width 1000000 /Height 1000000 /BitsPerComponent 8`, "\0"]))).toMatchObject({ changed: false });
  });

  it("is found where the image lies, turned or upside down", () => {
    // 左下の4分の1だけを描く 2×2 のマスク（1段目が画像の上）
    const quarter: Objects = { 20: [`${IMAGE} /SMask 21 0 R`, "x"], 21: [`${MASK} /Width 64 /Height 64 /BitsPerComponent 8`, Array.from({ length: 64 * 64 }, (_, i) => (i >= 64 * 32 && i % 64 < 32 ? "\x7f" : "\0")).join("")] };
    // 描く4分の1の場所（左・下・右・上）
    for (const [cm, [left, low]] of [
      ["100 0 0 100 150 660", [150, 660]], ["-100 0 0 100 250 660", [200, 660]], ["100 0 0 -100 150 760", [150, 710]],
      ["0 100 -100 0 250 660", [200, 660]], ["0 -100 100 0 150 760", [150, 710]],
    ] as const) {
      const doc = PdfDocument.load(build(`q ${cm} cm /I Do Q`, quarter, RESOURCES));
      const image = new TextExtractor(doc).page(doc.getPages()[0]!.dict as PdfDict).images[0]!;
      const blank = [[150, 660], [200, 660], [150, 710], [200, 710]].filter(([x, y]) => drawsNothing(doc, image.cutout, image.box!, [x! + 5, y! + 5, x! + 45, y! + 45]));
      expect(blank, cm).toEqual([[150, 660], [200, 660], [150, 710], [200, 710]].filter(([x, y]) => x !== left || y !== low));
    }
  });
});
