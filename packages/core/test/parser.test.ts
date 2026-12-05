import { describe, expect, it } from "vitest";
import { MAX_DEPTH, Parser, PdfDict, PdfName, PdfRef, PdfStream, PdfString, PdfSyntaxError, parseObject, readPdfVersion, type PdfObject } from "../src";

const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const parse = (s: string) => parseObject(enc(s));
const text = (o: unknown) => String.fromCharCode(...(o as PdfString).bytes);

describe("parseObject", () => {
  it("parses a page-tree dictionary with references", () => {
    const o = parse("<< /Type /Pages /Kids [1 0 R 2 0 R] /Count 2 >>") as PdfDict;
    expect((o.get("Type") as PdfName).name).toBe("Pages");
    expect(o.get("Kids")).toEqual([new PdfRef(1, 0), new PdfRef(2, 0)]);
    expect(o.get("Count")).toBe(2);
  });

  it("keeps plain integer sequences as numbers", () => {
    expect(parse("[1 2 3 -4 .5 4.]")).toEqual([1, 2, 3, -4, 0.5, 4]);
  });

  it("reads numbers in exponent notation, which some writers produce (like pdf.js)", () => {
    expect(parse("[1e2 1.5E-3 -2e+1 .5e1]")).toEqual([100, 0.0015, -20, 5]);
    // e の後に数字がなければ、数は e の前で終わる（"12endobj" の e は endobj の始まり）
    expect(parse("[12 endobj")).toEqual([12]);
    const p = new Parser(enc("1e 2e- 3E+x"));
    expect([p.lexer.next(), p.lexer.next()]).toEqual([
      { type: "number", value: 1, integer: true },
      { type: "keyword", value: "e" },
    ]);
    expect([p.lexer.next(), p.lexer.next()]).toEqual([
      { type: "number", value: 2, integer: true },
      { type: "keyword", value: "e-" },
    ]);
    expect(p.lexer.next()).toEqual({ type: "number", value: 3, integer: true });
    // 指数表記の数は、参照の番号にはならない
    expect(parse("[1e0 0 R]")).toEqual([1, 0]);
  });

  it("parses booleans, null and comments", () => {
    expect(parse("[true % comment\n false null]")).toEqual([true, false, null]);
  });

  it("decodes literal string escapes", () => {
    expect(text(parse("(a\\(b\\)c\\\\ \\n\\101 (nested))"))).toBe("a(b)c\\ \nA (nested)");
    expect(text(parse("(line\\\ncontinued)"))).toBe("linecontinued");
    expect(text(parse("(cr\r\nlf)"))).toBe("cr\nlf");
  });

  it("decodes hex strings, padding odd digits", () => {
    const s = parse("<48 65 6C6C 6F7>") as PdfString;
    expect(s.hex).toBe(true);
    expect(text(s)).toBe("Hellop");
  });

  it("decodes #xx escapes in names", () => {
    expect((parse("/A#20B") as PdfName).name).toBe("A B");
  });

  it("drops null-valued dictionary keys", () => {
    const o = parse("<< /A null /B 1 >>") as PdfDict;
    expect(o.map.has("A")).toBe(false);
    expect(o.get("B")).toBe(1);
  });

  it("rejects excessive nesting instead of overflowing the stack", () => {
    const deep = "[".repeat(MAX_DEPTH + 10) + "]".repeat(MAX_DEPTH + 10);
    expect(() => parse(deep)).toThrow(/nesting too deep/);
  });
});

describe("readPdfVersion", () => {
  it("finds the header even after leading junk", () => {
    expect(readPdfVersion(enc("junk\n%PDF-1.7\n"))).toBe("1.7");
    expect(readPdfVersion(enc("not a pdf"))).toBeNull();
  });
});

describe("very long tokens", () => {
  it("does not overflow the call stack", () => {
    const digits = new Uint8Array(1_000_000).fill(0x31);
    expect(() => parseObject(digits)).not.toThrow(RangeError);
    const word = new Uint8Array(1_000_000).fill(0x61);
    expect(() => parseObject(word)).toThrow(/unexpected keyword/);
  });
});

// 実在のPDF（pdf.js のテスト用コーパス）で見つかった壊れ方。qpdf・pdf.js と同じく、読めるところは読む。
describe("damaged objects found in real files", () => {
  const indirect = (s: string) => new Parser(enc(s), 0).parseIndirectObject();

  it("reads an empty indirect object as null", () => {
    expect(indirect("1 0 obj % ---- Dummy ----\r\nendobj\r\n")).toEqual({ num: 1, gen: 0, value: null });
  });

  it("skips unknown keywords where a dictionary key is expected (a name with a space in it)", () => {
    const d = parse("<< /FontName /AASGAA+Arial,Unicode MS /ItalicAngle 0 >>") as PdfDict;
    expect((d.get("FontName") as PdfName).name).toBe("AASGAA+Arial,Unicode");
    expect(d.get("ItalicAngle")).toBe(0);
    expect(d.map.size).toBe(2);
  });

  it("drops an entry whose value is an unknown keyword", () => {
    const d = parse("<< /A junk /B 1 >>") as PdfDict;
    expect([...d.map.keys()]).toEqual(["B"]);
    expect(parse("[1 junk 2]")).toEqual([1, 2]);
  });

  it("skips stray delimiters that cannot start a value", () => {
    const d = parse("<< /Kids 3 0 R] /Count 1 { } >>") as PdfDict;
    expect(d.get("Kids")).toEqual(new PdfRef(3, 0));
    expect(d.get("Count")).toBe(1);
    expect(parse("[1 { 2 } 3]")).toEqual([1, 2, 3]);
  });

  it("treats >> inside an array as the end of an unterminated array", () => {
    const d = parse("<< /Kids [1 0 R >> ") as PdfDict;
    expect(d.get("Kids")).toEqual([new PdfRef(1, 0)]);
  });

  it("ends an unterminated dictionary at endobj or stream, leaving the keyword for the caller", () => {
    expect(indirect("4 0 obj << /Type /Page /Rotate 90 endobj")).toEqual({
      num: 4,
      gen: 0,
      value: new PdfDict(new Map<string, PdfObject>([["Type", new PdfName("Page")], ["Rotate", 90]])),
    });
    const s = indirect("5 0 obj << /Length 3 stream\nabc\nendstream endobj").value as PdfStream;
    expect(s).toBeInstanceOf(PdfStream);
    expect(String.fromCharCode(...s.raw)).toBe("abc");
  });

  it("drops a key that has no value at the end of a dictionary", () => {
    expect([...(parse("<< /A 1 /Resources >>") as PdfDict).map.keys()]).toEqual(["A"]);
  });

  it("still rejects a lone unknown keyword or a stray delimiter at the top level", () => {
    expect(() => parse("junk")).toThrow(PdfSyntaxError);
    expect(() => parse("]")).toThrow(PdfSyntaxError);
  });
});
