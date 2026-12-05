import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfError, PdfName, PdfStream } from "../src";
import { PdfBuilder, basicObjects, concat, enc } from "./helpers/build";

const ROOT = "<< /Size 5 /Root 1 0 R >>";
const mediaWidth = (d: PdfDict) => (d.get("MediaBox") as number[])[2];

function classic(): Uint8Array {
  const b = basicObjects(new PdfBuilder());
  b.xrefTable(ROOT);
  return b.bytes();
}

describe("PdfDocument: xref table", () => {
  it("reads objects and pages", () => {
    const doc = PdfDocument.load(classic());
    expect(doc.recovered).toBe(false);
    expect(doc.version).toBe("1.7");
    const pages = doc.getPages();
    expect(pages.map((p) => mediaWidth(p.dict))).toEqual([612, 595]);
    expect(pages.map((p) => p.ref?.num)).toEqual([3, 4]);
  });

  it("treats missing objects, free entries and generation mismatches as null (§7.3.10)", () => {
    const doc = PdfDocument.load(classic());
    expect(doc.getObject(99, 0)).toBeNull();
    expect(doc.getObject(0, 65535)).toBeNull();
    expect(doc.getObject(3, 1)).toBeNull();
    expect(doc.getObject(3, 0)).toBeInstanceOf(PdfDict);
  });

  it("accepts a table whose first subsection wrongly starts at 1", () => {
    const bytes = classic();
    const text = String.fromCharCode(...bytes);
    const fixed = enc(text.replace("xref\n0 5\n", "xref\n1 5\n"));
    const doc = PdfDocument.load(fixed);
    expect(doc.recovered).toBe(false);
    expect(doc.getPages()).toHaveLength(2);
  });
});

describe("PdfDocument: xref streams and object streams", () => {
  function streamed(): Uint8Array {
    const b = new PdfBuilder("%PDF-1.5\n");
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
    b.objStm(5, [
      [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"],
      [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>"],
    ]);
    const rows = b.rows();
    rows.set(3, [2, 5, 0]);
    rows.set(4, [2, 5, 1]);
    rows.set(0, [0, 0, 65535]);
    b.xrefStream(6, "/Root 1 0 R", rows);
    return b.bytes();
  }

  it("reads a predicted, compressed xref stream and objects inside an object stream", () => {
    const doc = PdfDocument.load(streamed());
    expect(doc.recovered).toBe(false);
    expect(doc.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 595]);
    expect(doc.entries.get(3)).toEqual({ type: 2, stream: 5, index: 0 });
  });

  it("recovers objects inside object streams when the xref is lost", () => {
    const bytes = streamed();
    const text = String.fromCharCode(...bytes);
    const broken = enc(text.slice(0, text.lastIndexOf("startxref")));
    const doc = PdfDocument.load(broken);
    expect(doc.recovered).toBe(true);
    expect(doc.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 595]);
  });
});

describe("PdfDocument: incremental updates", () => {
  it("prefers the newest section and follows /Prev", () => {
    const b = basicObjects(new PdfBuilder());
    const first = b.xrefTable(ROOT);
    // 追記：4番を書き換え、3番を削除し、ページ木から外す
    const before = new Map(b.offsets);
    b.offsets.clear();
    b.obj(2, "<< /Type /Pages /Kids [4 0 R] /Count 1 >>");
    b.obj(4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Rotate 90 >>");
    const update = new Map<number, [number, number, "n" | "f"]>([
      [2, [b.offsets.get(2)!, 0, "n"]],
      [3, [0, 1, "f"]],
      [4, [b.offsets.get(4)!, 0, "n"]],
    ]);
    b.xrefTable(`<< /Size 5 /Root 1 0 R /Prev ${first} >>`, update);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(false);
    expect(doc.getPages().map((p) => mediaWidth(p.dict))).toEqual([100]);
    expect(doc.getObject(3, 0)).toBeNull();
    expect(before.size).toBe(4);
  });

  it("takes /Root from an older trailer when the newest one lacks it", () => {
    const b = basicObjects(new PdfBuilder());
    const first = b.xrefTable(ROOT);
    b.offsets.clear();
    b.obj(4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >>");
    b.xrefTable(`<< /Size 5 /Prev ${first} >>`, new Map([[4, [b.offsets.get(4)!, 0, "n"]]]));
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(false);
    expect(doc.getPages().map((p) => mediaWidth(p.dict))).toEqual([612, 1]);
  });

  it("stops on a /Prev loop", () => {
    const b = basicObjects(new PdfBuilder());
    const at = b.length;
    b.xrefTable(`<< /Size 5 /Root 1 0 R /Prev ${at} >>`);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.getPages()).toHaveLength(2);
  });

  it("reads hybrid files: table first, then /XRefStm (§7.5.8.4)", () => {
    const b = new PdfBuilder("%PDF-1.5\n");
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
    b.objStm(5, [
      [3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"],
      [4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>"],
    ]);
    const stmRows = new Map<number, [number, number, number]>([[3, [2, 5, 0]], [4, [2, 5, 1]]]);
    const stm = b.xrefStream(6, "", stmRows, { startxref: false });
    const table = new Map<number, [number, number, "n" | "f"]>([
      [0, [0, 65535, "f"]],
      [1, [b.offsets.get(1)!, 0, "n"]],
      [2, [b.offsets.get(2)!, 0, "n"]],
      [5, [b.offsets.get(5)!, 0, "n"]],
    ]);
    b.xrefTable(`<< /Size 7 /Root 1 0 R /XRefStm ${stm} >>`, table);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(false);
    expect(doc.getPages()).toHaveLength(2);
  });
});

describe("PdfDocument: damaged files", () => {
  it("handles offsets measured from %PDF- when there is junk before it", () => {
    const body = classic();
    const doc = PdfDocument.load(concat(["JUNK BEFORE HEADER\n", body]));
    expect(doc.headerOffset).toBe(19);
    expect(doc.recovered).toBe(false);
    expect(doc.getPages()).toHaveLength(2);
  });

  it("rebuilds the xref when offsets are wrong", () => {
    const b = basicObjects(new PdfBuilder());
    b.xrefTable(ROOT, new Map([
      [0, [0, 65535, "f"]], [1, [3, 0, "n"]], [2, [5, 0, "n"]], [3, [7, 0, "n"]], [4, [9, 0, "n"]],
    ]));
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(true);
    expect(doc.getPages()).toHaveLength(2);
  });

  it("rebuilds when startxref and the xref are missing, and finds the catalog without a trailer", () => {
    const b = basicObjects(new PdfBuilder());
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(true);
    expect(doc.getPages()).toHaveLength(2);
  });

  it("uses the later copy of an object when rebuilding", () => {
    const b = basicObjects(new PdfBuilder());
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >>");
    const doc = PdfDocument.load(b.bytes());
    expect(doc.getPages().map((p) => mediaWidth(p.dict))).toEqual([1, 595]);
  });

  it("does not loop forever on a cyclic page tree", () => {
    const b = new PdfBuilder()
      .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
      .obj(2, "<< /Type /Pages /Kids [3 0 R 2 0 R 1 0 R] /Count 1 >>")
      .obj(3, "<< /Type /Page /Parent 2 0 R >>");
    b.xrefTable("<< /Size 4 /Root 1 0 R >>");
    expect(PdfDocument.load(b.bytes()).getPages()).toHaveLength(1);
  });

  it("throws PdfError when there is nothing PDF-like", () => {
    expect(() => PdfDocument.load(enc("hello world"))).toThrow(PdfError);
  });
});

describe("PdfDocument: streams", () => {
  it("uses an indirect /Length", () => {
    const b = basicObjects(new PdfBuilder());
    b.stream(5, "", enc("BT ET endstream inside"), { length: "6 0 R" });
    b.obj(6, "22");
    b.xrefTable("<< /Size 7 /Root 1 0 R >>");
    const s = PdfDocument.load(b.bytes()).getObject(5, 0) as PdfStream;
    expect(String.fromCharCode(...s.raw)).toBe("BT ET endstream inside");
  });

  it("falls back to searching for endstream when /Length is wrong or self-referencing", () => {
    const b = basicObjects(new PdfBuilder());
    b.stream(5, "", enc("abcdef"), { length: "999" });
    b.stream(6, "", enc("xyz"), { length: "6 0 R" });
    b.xrefTable("<< /Size 7 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    expect(String.fromCharCode(...(doc.getObject(5, 0) as PdfStream).raw)).toBe("abcdef");
    expect(String.fromCharCode(...(doc.getObject(6, 0) as PdfStream).raw)).toBe("xyz");
  });

  it("refuses to decode streams when the /Encrypt dictionary is unusable", () => {
    const b = basicObjects(new PdfBuilder());
    b.stream(5, "/Filter /FlateDecode", new Uint8Array(4));
    b.obj(6, "<< /Filter /Standard /V 2 /R 3 >>");
    b.xrefTable("<< /Size 7 /Root 1 0 R /Encrypt 6 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    expect(doc.isEncrypted).toBe(true);
    expect(() => doc.decodeStream(doc.getObject(5, 0) as PdfStream)).toThrow(PdfError);
    expect((doc.resolve(doc.catalog?.get("Pages")) as PdfDict).get("Type")).toEqual(new PdfName("Pages"));
  });
});

// 実在のPDF（pdf.js のテスト用コーパス）で見つかった壊れ方
describe("PdfDocument: damage found in real files", () => {
  it("treats an in-use xref entry at offset 0 as a missing object, without rebuilding (like qpdf and pdf.js)", () => {
    const b = basicObjects(new PdfBuilder());
    const entries = new Map<number, [number, number, "n" | "f"]>([
      [0, [0, 65535, "f"]],
      ...[1, 2, 3, 4].map((n) => [n, [b.offsets.get(n)!, 0, "n"]] as [number, [number, number, "n"]]),
      [5, [0, 0, "n"]], // 実在しないオブジェクトを「使用中・位置0」と書く作成ソフトがある
    ]);
    b.xrefTable("<< /Size 6 /Root 1 0 R >>", entries);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.getObject(5, 0)).toBeNull();
    expect(doc.recovered).toBe(false);
    expect(doc.getPages()).toHaveLength(2);
  });

  it("rebuilds when an xref subsection claims impossible object numbers", () => {
    // 小節「2 3」が壊れて「4294967296 3」になった：カタログ（1番）は読めるが、ページ木が消える
    const b = basicObjects(new PdfBuilder());
    const at = b.length;
    const row = (n: number) => `${String(b.offsets.get(n)).padStart(10, "0")} 00000 n\r\n`;
    b.write(`xref\n0 2\n0000000000 65535 f\r\n${row(1)}4294967296 3\n${row(2)}${row(3)}${row(4)}`);
    b.write(`trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(true);
    expect(doc.getPages()).toHaveLength(2);
  });

  it("reads /Kids that points straight at a single page instead of an array", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids 3 0 R /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>");
    b.xrefTable("<< /Size 4 /Root 1 0 R >>");
    const pages = PdfDocument.load(b.bytes()).getPages();
    expect(pages.map((p) => p.ref?.num)).toEqual([3]);
  });

  it("rebuilds when an xref stream holds fewer entries than its /Index declares (like qpdf and pdf.js)", () => {
    // 壊れた ASCII85 などでデータが欠けた xref ストリーム：読めた分だけ使うと、ページ木（2番以降）が消える
    const b = basicObjects(new PdfBuilder("%PDF-1.5\n"));
    const at = b.length;
    const entry = (type: number, f2: number) => [type, (f2 >>> 8) & 0xff, f2 & 0xff, 0];
    const rows = [entry(0, 0), entry(1, b.offsets.get(1)!)].flat(); // 0〜5 番のうち、2つ分しかない
    b.stream(5, "/Type /XRef /Size 6 /Index [0 6] /W [1 2 1] /Root 1 0 R", Uint8Array.from(rows));
    b.write(`startxref\n${at}\n%%EOF\n`);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.recovered).toBe(true);
    expect(doc.getPages()).toHaveLength(2);
  });

  it("does not rebuild when an object stream exists but cannot be decoded", () => {
    const b = new PdfBuilder("%PDF-1.5\n");
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [] /Count 0 >>");
    b.stream(3, "/Type /ObjStm /N 1 /First 4 /Filter /DCTDecode", enc("4 0 << >>"));
    const rows = b.rows();
    rows.set(4, [2, 3, 0]);
    b.xrefStream(5, "/Root 1 0 R", rows);
    const doc = PdfDocument.load(b.bytes());
    expect(doc.getObject(4, 0)).toBeNull();
    expect(doc.recovered).toBe(false);
  });
});
