// コンテンツストリームの解析（§7.8.2・§8.9.7）。各命令は元のバイト範囲を持ち、書き出して読み直すと同じになる。
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfName, PdfString, pageContent, parseContent, writeContent, type ContentOp } from "../src";
import { PdfBuilder, concat, enc } from "./helpers/build";
import { opKey, writtenKey } from "./helpers/content";

const parse = (s: string | Uint8Array) => parseContent(typeof s === "string" ? enc(s) : s);
const keys = (s: string | Uint8Array) => parse(s).map(opKey);
const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);

/** 範囲が重ならず順に並び、範囲だけを読み直すと同じ命令になり、書き出して読み直しても同じになること */
function expectConsistent(data: Uint8Array, ops: ContentOp[] = parseContent(data)) {
  let last = 0;
  for (const op of ops) {
    expect(op.start).toBeGreaterThanOrEqual(last);
    expect(op.end).toBeGreaterThan(op.start);
    last = op.end;
    const again = parseContent(data.subarray(op.start, op.end));
    expect(again.map(opKey)).toEqual([opKey(op)]);
  }
  expect(parseContent(writeContent(ops)).map(writtenKey)).toEqual(ops.map(writtenKey));
  return ops;
}

describe("parseContent", () => {
  it("reads operands and operators with their byte ranges", () => {
    const src = "q 1 0 0 1 10 20 cm\nBT /F1 12 Tf (a\\)b) Tj [(x) -20 <4142>] TJ ET % comment\n0 0 m 1.5 -.5 l S";
    const ops = expectConsistent(enc(src));
    expect(ops.map((o) => o.operator)).toEqual(["q", "cm", "BT", "Tf", "Tj", "TJ", "ET", "m", "l", "S"]);
    expect(ops[1]!.operands).toEqual([1, 0, 0, 1, 10, 20]);
    expect(src.slice(ops[1]!.start, ops[1]!.end)).toBe("1 0 0 1 10 20 cm");
    expect(src.slice(ops[5]!.start, ops[5]!.end)).toBe("[(x) -20 <4142>] TJ");
    expect(ops[4]!.operands[0]).toEqual(new PdfString(enc("a)b"), false));
    expect(ops[5]!.operands[0]).toEqual([new PdfString(enc("x"), false), -20, new PdfString(enc("AB"), true)]);
    expect(ops[8]!.operands).toEqual([1.5, -0.5]);
  });

  it("reads dictionaries, booleans and null as operands", () => {
    const ops = expectConsistent(enc("/P <</MCID 3 /Alt (x) /On true /Off null>> BDC EMC /Tag /Props BDC"));
    expect(ops.map((o) => o.operator)).toEqual(["BDC", "EMC", "BDC"]);
    const d = ops[0]!.operands[1] as PdfDict;
    expect([...d.map.keys()]).toEqual(["MCID", "Alt", "On"]); // null の項目はないのと同じ
    expect(d.get("On")).toBe(true);
  });

  it("does not read references: content streams have none", () => {
    expect(keys("1 0 R 2 0 obj")).toEqual(['1 0 "R"', '2 0 "obj"']);
  });

  it("tolerates broken input", () => {
    // 演算子のない被演算子は捨てる。場違いな ] >> ) は読み飛ばす。
    expect(keys("1 2 ] >> ) 3 m 4 5")).toEqual(['1 2 3 "m"']);
    // 配列・辞書の中の演算子は読み飛ばし、閉じる記号まで読む（pdf.js・poppler と同じ。operator-in-TJ-array.pdf）
    expect(keys("[(a) 0.0 Tc -250 (b)] TJ Q")).toEqual(['[(61 0 -250 (62] "TJ"', ' "Q"']);
    expect(keys("<< /A 1 /B BDC /C 2 >> gs")).toEqual(['<<"A":1 "C":2>> "gs"']);
    expect(keys("<< 1 2 /A /B >> gs")).toEqual(['<<"A":/"B">> "gs"']);
    // 閉じ忘れの配列は、終わりまでを飲み込む（被演算子だけで演算子がないので、命令にならない）
    expect(keys("q [(a) (b) Tj Q")).toEqual([' "q"']);
    expect(keys("(unterminated Tj")).toEqual([]);
    expect(keys("")).toEqual([]);
    // 深い入れ子でも落ちない
    expect(() => parse("[".repeat(100_000) + " Tj")).not.toThrow();
    expect(parse("[".repeat(100_000) + " Tj")).toEqual([]);
    expect(parse("]".repeat(100_000) + " Tj").map((o) => o.operator)).toEqual(["Tj"]);
  });

  it("keeps unknown operators, which the caller decides how to treat", () => {
    expect(keys("1 2 foo BX 3 bar EX")).toEqual(['1 2 "foo"', ' "BX"', '3 "bar"', ' "EX"']);
  });
});

describe("inline images (§8.9.7)", () => {
  const image = (op: ContentOp) => ({ dict: op.operands[0] as PdfDict, data: text(op.data!) });

  it("reads the dictionary and the data up to EI", () => {
    const src = concat(["q BI /W 2 /H 2 /BPC 8 /CS /G ID ", Uint8Array.of(1, 2, 3, 4), "\nEI Q"]);
    const ops = expectConsistent(src);
    expect(ops.map((o) => o.operator)).toEqual(["q", "BI", "Q"]);
    expect(ops[1]!.data).toEqual(Uint8Array.of(1, 2, 3, 4));
    expect((ops[1]!.operands[0] as PdfDict).get("CS")).toEqual(new PdfName("G"));
    expect(text(src.subarray(ops[1]!.start, ops[1]!.end)).startsWith("BI")).toBe(true);
    expect(text(src.subarray(ops[1]!.start, ops[1]!.end)).endsWith("EI")).toBe(true);
  });

  it("uses the size of unfiltered data, even when the data contains EI or ends in white space", () => {
    const data = enc("ab EI cd \n"); // 10 バイト：途中に EI、終わりが空白
    const src = concat(["BI /W 10 /H 1 /BPC 8 /CS /G ID ", data, "EI 0 g"]);
    const ops = expectConsistent(src);
    expect(ops.map((o) => o.operator)).toEqual(["BI", "g"]);
    expect(image(ops[0]!).data).toBe("ab EI cd \n");
    // 1ビット・RGB・CMYK・索引・マスクの大きさ
    for (const [dict, n] of [
      ["/W 9 /H 2 /IM true", 4],
      ["/W 3 /H 1 /BPC 8 /CS /RGB", 9],
      ["/W 1 /H 2 /BPC 8 /CS /DeviceCMYK", 8],
      ["/W 5 /H 1 /BPC 4 /CS [/I /RGB 1 <000000ffffff>]", 3],
    ] as const) {
      const bytes = enc("EI ".repeat(n).slice(0, n));
      const op = parse(concat([`BI ${dict} ID `, bytes, "\nEI Q"]))[0]!;
      expect(op.data, dict).toEqual(bytes);
    }
  });

  it("uses /L (PDF 2.0) when given", () => {
    const data = concat([enc("x EI y"), Uint8Array.of(0xff, 0)]);
    const ops = expectConsistent(concat(["BI /W 1 /H 1 /F /DCT /L 8 ID ", data, " EI Q"]));
    expect(ops.map((o) => o.operator)).toEqual(["BI", "Q"]);
    expect(ops[0]!.data).toEqual(data);
  });

  it("finds the end of ASCII-encoded data by its end marker", () => {
    const hexOps = expectConsistent(enc("BI /W 1 /H 1 /F /AHx ID 0a 1b> EI Q"));
    expect(image(hexOps[0]!).data).toBe("0a 1b>");
    // ASCII85 の文字には E と I がある
    const a85 = expectConsistent(enc("BI /W 1 /H 1 /F [/A85 /Fl] ID 9EI q~> EI Q"));
    expect(image(a85[0]!).data).toBe("9EI q~>");
    expect(a85.map((o) => o.operator)).toEqual(["BI", "Q"]);
  });

  it("finds the EI that is followed by content, when the length is unknown", () => {
    // 圧縮されたデータの中に、空白に挟まれた EI がある：続きが命令の列でないので、終わりではない
    const binary = concat([Uint8Array.of(0x78, 0x9c, 0x20), "EI", Uint8Array.of(0x20, 0xff, 0x00, 0x41, 0x0a)]);
    const ops = expectConsistent(concat(["BI /W 4 /H 4 /BPC 8 /CS /G /F /Fl ID ", binary, "EI\nBT /F1 1 Tf (x) Tj ET"]));
    expect(ops.map((o) => o.operator)).toEqual(["BI", "BT", "Tf", "Tj", "ET"]);
    expect(ops[0]!.data).toEqual(binary.subarray(0, binary.length - 1));
    // 続きの命令が、別のインライン画像でもよい
    const two = parse(concat(["BI /F /Fl ID ", binary, "EI BI /F /Fl ID ", Uint8Array.of(0xff, 0xfe), " EI"]));
    expect(two.map((o) => o.operator)).toEqual(["BI", "BI"]);
    expect(two[1]!.data).toEqual(Uint8Array.of(0xff, 0xfe));
  });

  it("accepts EI without white space before it, and data without EI", () => {
    const ops = parse(concat(["BI /F /DCT ID ", Uint8Array.of(0xff, 0xd9), "EI Q"]));
    expect(ops.map((o) => o.operator)).toEqual(["BI", "Q"]);
    expect(ops[0]!.data).toEqual(Uint8Array.of(0xff, 0xd9));
    const unterminated = concat(["q BI /F /DCT ID ", Uint8Array.of(1, 2, 3)]);
    const open = parse(unterminated);
    expect(open.map((o) => o.operator)).toEqual(["q", "BI"]);
    expect(open[1]!.data).toEqual(Uint8Array.of(1, 2, 3));
    expect(open[1]!.end).toBe(unterminated.length);
  });

  it("writes the data length /L (PDF 2.0) when the dictionary does not determine it", () => {
    const image = (dict: string, data: Uint8Array): ContentOp => ({
      operator: "BI",
      operands: [parse(`<< ${dict} >> x`)[0]!.operands[0]!],
      start: 0,
      end: 0,
      data,
    });
    for (const [dict, data] of [
      ["/W 4 /H 1 /F /Fl", enc("a EI b")], // 長さが分からず、途中に EI がある
      ["/W 4 /H 1 /BPC 8 /CS /G", enc("abc")], // 辞書の大きさより短い
      ["/W 1 /H 1 /BPC 8 /CS /G", new Uint8Array(0)],
      ["/W 2 /H 1 /F /Fl", new Uint8Array(0)],
    ] as const) {
      const op = image(dict, data);
      const back = parseContent(writeContent([op, { operator: "Q", operands: [], start: 0, end: 0 }]));
      expect(back.map((o) => o.operator), dict).toEqual(["BI", "Q"]);
      expect(back[0]!.data, dict).toEqual(data);
    }
    // 辞書から長さが決まるなら、辞書はそのまま
    const plain = writeContent([image("/W 2 /H 1 /BPC 8 /CS /G", enc("ab"))]);
    expect(text(plain)).not.toContain("/L");
    const right = writeContent([image("/W 4 /H 1 /F /AHx /Length 3", enc("ab>"))]);
    expect(text(right)).toContain("/Length 3 ID");
  });

  it("replaces a wrong /Length with the real length", () => {
    // issue14256.pdf: /Length が実際のデータより短い。読むときは /Length の位置に EI がないので終わりの印で決め、
    // 書くときは合わない /Length を落として /L を書く（/L と /Length は同じキー。両方あると読み手で食い違う）
    const ops = expectConsistent(enc("BI /W 4 /H 1 /F /AHx /Length 2 ID 0a0b0c> EI Q"));
    expect(ops[0]!.data).toEqual(enc("0a0b0c>"));
    const written = text(writeContent(ops));
    expect(written).toContain("/L 7 ID");
    expect(written).not.toContain("/Length");
  });

  it("does not swallow the following content when ID is missing", () => {
    expect(keys("BI /W 1 /H 1 Q 0 g")).toEqual(['<<"W":1 "H":1>> "BI"', ' "Q"', '0 "g"']);
    expect(parse("q BI /W 1")[1]!.data).toBeUndefined();
    expectConsistent(enc("BI /W 1 /H 1 Q 0 g"));
  });
});

describe("pageContent", () => {
  it("joins the streams of /Contents with a newline and records where each one is", () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Contents [4 0 R 6 0 R 5 0 R] >>");
    b.stream(4, "/Filter /FlateDecode", deflateSync(enc("q 1 0 0 1 0 0 cm")));
    b.stream(5, "", enc("Q"));
    b.stream(6, "/Filter /NoSuchFilter", enc("garbage"));
    b.xrefTable("<< /Size 7 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    const c = pageContent(doc, doc.getPages()[0]!.dict);
    expect(text(c.data)).toBe("q 1 0 0 1 0 0 cm\n\nQ");
    expect(c.parts.map((p) => [p.ref?.num, p.start, p.end])).toEqual([
      [4, 0, 16],
      [6, 17, 17],
      [5, 18, 19],
    ]);
    expect(c.parts[1]!.error).toMatch(/NoSuchFilter/);
    expect(parseContent(c.data).map((o) => o.operator)).toEqual(["q", "cm", "Q"]);
  });

  it("gives empty content for a page without /Contents", () => {
    const b = new PdfBuilder()
      .obj(1, "<< /Type /Catalog /Pages 2 0 R >>")
      .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
      .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>");
    b.xrefTable("<< /Size 4 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    expect(pageContent(doc, doc.getPages()[0]!.dict)).toEqual({ data: new Uint8Array(0), parts: [] });
  });
});
