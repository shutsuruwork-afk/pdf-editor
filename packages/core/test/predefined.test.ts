// 定義済みの CMap（表 116）と、文字集合の CID → Unicode（§9.10.2）。表の中身そのものの正しさは gate が確かめる
// （test/font-data.gate.test.ts で元データから作り直して同じ、test/cjk.external.gate.test.ts で pdf.js・poppler と同じ字）。
// ここでは読み込みの仕組みと、フォントでの使い方。
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  FontLoader, PdfDocument, PdfRef, collectionUnicode, isPredefinedCMap, loadPredefined, predefinedCMap, predefinedCMapCollection,
  predefinedResources, type PdfFont,
} from "../src";
import { PdfBuilder, enc } from "./helpers/build";

function docWith(objects: Record<number, string | [dict: string, data: string]>): PdfDocument {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Kids [] /Count 0 >>");
  for (const [n, o] of Object.entries(objects)) {
    if (typeof o === "string") b.obj(Number(n), o);
    else b.stream(Number(n), `${o[0]} /Filter /FlateDecode`, deflateSync(enc(o[1])));
  }
  b.xrefTable(`<< /Size ${Math.max(...Object.keys(objects).map(Number)) + 1} /Root 1 0 R >>`);
  return PdfDocument.load(b.bytes());
}

const japanese = (encoding: string, descendant = "/CIDFontType0 /BaseFont /KozMinPr6N-Regular") => ({
  10: `<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding ${encoding} /DescendantFonts [11 0 R] >>`,
  11: `<< /Type /Font /Subtype ${descendant} /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 12 0 R >>`,
  12: "<< /Type /FontDescriptor /FontName /KozMinPr6N-Regular /Flags 4 >>",
});
const load = (objects: Record<number, string | [string, string]>): PdfFont => new FontLoader(docWith(objects)).load(new PdfRef(10, 0));
const text = (f: PdfFont, s: string | Uint8Array) => f.decode(typeof s === "string" ? enc(s) : s).map((g) => g.unicode).join("");
const cids = (f: PdfFont, s: string) => f.decode(enc(s)).map((g) => g.cid);

describe("predefined CMaps and collections", () => {
  it("know the names of Table 116, and are read only once loaded", async () => {
    expect(isPredefinedCMap("UniJIS-UTF16-H")).toBe(true);
    expect(isPredefinedCMap("Identity-H")).toBe(false);
    expect(isPredefinedCMap("constructor")).toBe(false);
    expect(predefinedCMapCollection("GBK-EUC-H")).toBe("Adobe-GB1");
    expect(predefinedCMap("90ms-RKSJ-H")).toBeUndefined();
    expect(predefinedCMap("No-Such-CMap")).toBeNull();
    expect(collectionUnicode("Adobe-Japan1")).toBeUndefined();
    expect(collectionUnicode("Adobe-Identity")).toBeNull();

    const before = load(japanese("/90ms-RKSJ-H"));
    expect(before.problems).toEqual(["predefined CMap 90ms-RKSJ-H is not loaded; read as Identity", "CID → Unicode of Adobe-Japan1 is not loaded", "no /ToUnicode, and no Unicode for the CIDs of Adobe-Japan1"]);

    await loadPredefined({ cmaps: ["UniJIS-UTF16-V", "90ms-RKSJ-H", "No-Such-CMap"], collections: ["Adobe-Japan1", "Adobe-Nothing"] });
    // V は usecmap で H を使う：H も読み込まれる
    const h = predefinedCMap("UniJIS-UTF16-H")!;
    const v = predefinedCMap("UniJIS-UTF16-V")!;
    expect(h.vertical).toBe(false);
    expect(v.vertical).toBe(true);
    expect([h.cid(0x3042), v.cid(0x3042), h.cid(0x3001), v.cid(0x3001)]).toEqual([843, 843, 634, 7887]);
    expect(predefinedCMap("UniJIS-UTF16-H")).toBe(h);
    const ucs2 = collectionUnicode("Adobe-Japan1")!;
    expect([ucs2(843), ucs2(230), ucs2(0x46d), ucs2(0), ucs2(1e9)]).toEqual(["あ", "0︀", "逢\u{e0100}", "", ""]); // CID 0 は元データで U+FFFD（字がない）
  });

  it("split the codes of a font by the CMap's codespace and map its CIDs to Unicode", async () => {
    await loadPredefined({ cmaps: ["90ms-RKSJ-H", "UniJIS-UCS2-V"], collections: ["Adobe-Japan1"] });
    const sjis = load(japanese("/90ms-RKSJ-H"));
    expect(sjis.problems).toEqual([]);
    expect(sjis.decode(enc("A\x82\xa0")).map((g) => [g.code, g.length])).toEqual([[0x41, 1], [0x82a0, 2]]);
    expect(cids(sjis, "A\x82\xa0")).toEqual([264, 843]); // 1バイトの字は半角の CID（231 から）
    expect(text(sjis, "A\x82\xa0")).toBe("Aあ");
    const vertical = load(japanese("/UniJIS-UCS2-V"));
    expect(vertical.vertical).toBe(true);
    expect(cids(vertical, "\x30\x01\x30\x42")).toEqual([7887, 843]); // 縦書きの読点は縦書き用の字形の CID
    expect(text(vertical, "\x30\x01\x30\x42")).toBe("、あ"); // その Unicode は元の字（Adobe-Japan1-UCS2）
  });

  it("read the codes of a Unicode CMap as the text the writer wrote", async () => {
    await loadPredefined({ cmaps: ["UniJIS-UCS2-H", "UniJIS-UTF16-H"], collections: ["Adobe-Japan1"] });
    const ucs2 = load(japanese("/UniJIS-UCS2-H"));
    // U+0300 は U+0060 と同じ CID 65（CID から引くと "`"）。U+4E02 は Adobe-Japan1 にない（CID 0）
    expect(cids(ucs2, "\x03\x00\x00\x60\x4e\x02")).toEqual([65, 65, 0]);
    expect(text(ucs2, "\x03\x00\x00\x60\x4e\x02\x30\x42")).toBe("\u0300`\u4e02あ");
    // 制御文字・対にならないサロゲート・非文字は、CID から（0000〜001F は notdef の CID 1＝空白）
    expect(text(ucs2, "\x00\x09\xd8\x00\xff\xfe")).toBe(" " + "");
    const utf16 = load(japanese("/UniJIS-UTF16-H"));
    expect(utf16.decode(enc("\xd8\x40\xdc\x0b\x30\x42")).map((g) => [g.length, g.unicode])).toEqual([[4, "\u{2000b}"], [2, "あ"]]);
    // 私用領域のコードは CID の字（HKSCS の古い割り当て U+E687 → CID 14975 = U+2555B）、CID に字がなければコードの字
    await loadPredefined({ cmaps: ["UniCNS-UTF16-H"], collections: ["Adobe-CNS1"] });
    const cns = load({ ...japanese("/UniCNS-UTF16-H"), 11: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /PMingLiU /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 7 >> >>" });
    expect(cns.decode(enc("\xe6\x87\xf8\xff")).map((g) => [g.cid, g.unicode])).toEqual([[14975, "\u{2555b}"], [0, "\uf8ff"]]);
  });

  it("take the collection from a predefined CMap, an embedded CMap's parent, or /CIDSystemInfo", async () => {
    await loadPredefined("all");
    // CIDFont が文字集合を名乗らなくても、埋め込みの CMap の /UseCMap の先（定義済み）の文字集合で
    const noInfo = "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /FontDescriptor 12 0 R >>";
    const cmapText = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def 1 begincidchar <41> 843 endcidchar endcmap end end";
    const embedded = load({ ...japanese("13 0 R"), 11: noInfo, 13: ["/Type /CMap /CMapName /X /UseCMap /90ms-RKSJ-H", cmapText] });
    expect(embedded.problems).toEqual([]);
    expect(text(embedded, "A\x82\xa0")).toBe("ああ"); // A は埋め込みの CMap で CID 843、それ以外は 90ms-RKSJ-H
    expect(cids(embedded, "AB")).toEqual([843, 265]);
    // 埋め込みの CMap の /CIDSystemInfo の文字集合で
    const own = load({ ...japanese("13 0 R"), 11: noInfo, 13: ["/Type /CMap /CMapName /X /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >>", cmapText.replace("begincmap", "begincmap 1 begincodespacerange <00> <ff> endcodespacerange")] });
    expect(own.problems).toEqual([]);
    expect(text(own, "A")).toBe("あ");
    // どこにも文字集合がない
    expect(load({ ...japanese("13 0 R"), 11: noInfo, 13: ["/Type /CMap /CMapName /X", cmapText.replace("begincmap", "begincmap 1 begincodespacerange <00> <ff> endcodespacerange")] }).problems).toEqual(["no /ToUnicode, and no Unicode for the CIDs"]);
    // Identity-H でも、/CIDSystemInfo の文字集合で
    expect(text(load(japanese("/Identity-H")), "\x03\x4b")).toBe("あ");
    // 表のない文字集合
    const identity = load({ ...japanese("/Identity-H"), 11: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>" });
    expect(identity.problems).toEqual(["no /ToUnicode, and no Unicode for the CIDs of Adobe-Identity"]);
    expect(load(japanese("/No-Such-CMap")).problems).toContain("unknown CMap No-Such-CMap; read as Identity");
  });

  it("complete a /ToUnicode from the collection it uses with usecmap", async () => {
    await loadPredefined({ collections: ["Adobe-Korea1"] });
    const toUnicode = "/CIDInit /ProcSet findresource begin 12 dict begin begincmap /Adobe-Korea1-UCS2 usecmap /CMapName /U def 1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfchar <0001> <0041> endbfchar endcmap end end";
    const korean = (to: string) => load({
      10: "<< /Type /Font /Subtype /Type0 /BaseFont /K /Encoding /Identity-H /DescendantFonts [11 0 R] /ToUnicode 13 0 R >>",
      11: "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /K /CIDSystemInfo << /Registry (Unidocs) /Ordering (Korea1) /Supplement 2 >> >>",
      13: ["", to],
    });
    const f = korean(toUnicode);
    expect(f.problems).toEqual([]);
    expect(text(f, "\x00\x01\x0a\x4b\x0d\x18")).toBe("A인홍"); // 書いた対応、あとは Adobe-Korea1-UCS2（コード＝CID）
    expect(korean(toUnicode.replace("Adobe-Korea1-UCS2", "Other-UCS2")).problems).toContain("/ToUnicode uses Other-UCS2, which is not read");
  });

  it("list what a document needs", () => {
    const doc = docWith({
      ...japanese("/UniJIS-UTF16-V"),
      20: "<< /Type /Font /Subtype /Type0 /Encoding 21 0 R /DescendantFonts [22 0 R] >>",
      21: ["/Type /CMap /UseCMap /GBK-EUC-H", ""],
      22: "<< /Type /Font /Subtype /CIDFontType2 /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 0 >> >>",
      23: "<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 24 0 R >>",
      24: ["", "begincmap /Adobe-CNS1-UCS2 usecmap endcmap"],
    });
    expect(predefinedResources(doc)).toEqual({ cmaps: ["GBK-EUC-H", "UniJIS-UTF16-V"], collections: ["Adobe-CNS1", "Adobe-GB1", "Adobe-Japan1", "Adobe-Korea1"] });
  });
});
