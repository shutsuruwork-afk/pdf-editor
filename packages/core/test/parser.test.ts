import { describe, expect, it } from "vitest";
import { MAX_DEPTH, PdfDict, PdfName, PdfRef, PdfString, parseObject, readPdfVersion } from "../src";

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
