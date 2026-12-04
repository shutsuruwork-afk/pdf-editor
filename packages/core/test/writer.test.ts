import { describe, expect, it } from "vitest";
import {
  ByteWriter,
  Parser,
  PdfDict,
  PdfError,
  PdfName,
  PdfRef,
  PdfStream,
  PdfString,
  formatName,
  formatNumber,
  readXrefSection,
  writeIndirect,
  writeObject,
  writeXrefStream,
  writeXrefTable,
  type PdfObject,
  type XrefRow,
} from "../src";
import { enc } from "./helpers/build";

const text = (b: Uint8Array) => new TextDecoder("latin1").decode(b);

function serialize(o: PdfObject): Uint8Array {
  const w = new ByteWriter();
  writeObject(w, o);
  return w.toBytes();
}

const reparse = (o: PdfObject) => new Parser(serialize(o), 0).parseObject();

describe("formatNumber (§7.3.3: no exponent notation)", () => {
  it.each([
    [0, "0"],
    [-0, "0"],
    [42, "42"],
    [-17, "-17"],
    [3.25, "3.25"],
    [-0.002, "-0.002"],
    [1.5e-7, "0.00000015"],
    [1e21, "1000000000000000000000"],
    [-1.2345e22, "-12345000000000000000000"],
    [123456789012, "123456789012"],
  ])("%s → %s", (n, s) => {
    expect(formatNumber(n)).toBe(s);
    expect(Number(s)).toBe(n === 0 ? 0 : n);
  });

  it("rejects values PDF cannot represent", () => {
    expect(() => formatNumber(Number.NaN)).toThrow(PdfError);
    expect(() => formatNumber(Infinity)).toThrow(PdfError);
  });

  it("round-trips through the lexer for awkward magnitudes", () => {
    for (const n of [5e-324, 1.7976931348623157e308, 0.1 + 0.2, -1e-10, 2 ** 53 + 2]) {
      expect(reparse(n)).toBe(n);
    }
  });
});

describe("formatName (§7.3.5)", () => {
  it("escapes delimiters, whitespace, # and bytes outside 0x21–0x7E", () => {
    expect(formatName("Type")).toBe("/Type");
    expect(formatName("A B")).toBe("/A#20B");
    expect(formatName("a#b")).toBe("/a#23b");
    expect(formatName("()<>[]{}/%")).toBe("/#28#29#3c#3e#5b#5d#7b#7d#2f#25");
    expect(formatName("\xe9")).toBe("/#e9");
    expect(formatName("")).toBe("/");
  });

  it("writes names created in code with characters above U+00FF as UTF-8", () => {
    expect(formatName("日")).toBe("/#e6#97#a5");
  });

  it("round-trips every byte value", () => {
    for (let c = 0; c < 256; c++) {
      const name = `x${String.fromCharCode(c)}y`;
      expect((reparse(new PdfName(name)) as PdfName).name).toBe(name);
    }
  });
});

describe("strings (§7.3.4)", () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);

  it("literal strings keep every byte, including unbalanced parentheses, backslashes and line ends", () => {
    for (const bytes of [all, enc("a)b(c\\"), enc("\r\n\r\n"), enc("("), new Uint8Array(0)]) {
      const s = reparse(new PdfString(bytes, false)) as PdfString;
      expect(s.hex).toBe(false);
      expect([...s.bytes]).toEqual([...bytes]);
    }
  });

  it("hex strings stay hex", () => {
    expect(text(serialize(new PdfString(Uint8Array.of(0, 0xab, 0xff), true)))).toBe("<00abff>");
    const s = reparse(new PdfString(all, true)) as PdfString;
    expect(s.hex).toBe(true);
    expect([...s.bytes]).toEqual([...all]);
  });

  it("applies the string hook (used for encryption)", () => {
    const w = new ByteWriter();
    writeObject(w, [new PdfString(enc("ab"), false)], { string: (b) => b.map((x) => x + 1) });
    expect(text(w.toBytes())).toBe("[(bc)]");
  });
});

describe("containers", () => {
  it("writes the usual forms", () => {
    const dict = new PdfDict(
      new Map<string, PdfObject>([
        ["Type", new PdfName("Page")],
        ["Parent", new PdfRef(3, 0)],
        ["Box", [0, 0, 612.5, 792]],
        ["Flag", true],
        ["Nested", new PdfDict(new Map([["A", null]]))],
      ]),
    );
    expect(text(serialize(dict))).toBe("<< /Type /Page /Parent 3 0 R /Box [0 0 612.5 792] /Flag true /Nested << >> >>");
  });

  it("drops dictionary entries whose value is null (§7.3.7: same as absent)", () => {
    const d = reparse(new PdfDict(new Map([["A", null], ["B", 1]]))) as PdfDict;
    expect([...d.map.keys()]).toEqual(["B"]);
  });

  it("round-trips nested structures", () => {
    const o: PdfObject = [
      null,
      false,
      -1.5,
      new PdfName("N"),
      new PdfRef(12, 3),
      [[[]], new PdfDict()],
      new PdfDict(new Map<string, PdfObject>([["K", [new PdfString(enc("v"), false), new PdfRef(1, 0)]]])),
    ];
    expect(reparse(o)).toEqual(o);
  });

  it("keeps lines short (§7.5.1 recommends at most 255 bytes)", () => {
    const big = Array.from({ length: 2000 }, (_, i) => i * 1.25);
    const out = text(serialize(big));
    expect(Math.max(...out.split("\n").map((l) => l.length))).toBeLessThanOrEqual(255);
    expect(reparse(big)).toEqual(big);
  });

  it("counts the line from the last line end, so short objects after a newline stay on one line", () => {
    const w = new ByteWriter();
    writeObject(w, Array.from({ length: 300 }, (_, i) => i));
    w.text("\n");
    const before = w.toBytes().length;
    writeObject(w, new PdfDict(new Map([["A", 1], ["B", 2]])));
    expect(text(w.toBytes().subarray(before))).toBe("<< /A 1 /B 2 >>");
  });

  it("refuses objects it cannot write", () => {
    expect(() => serialize([new PdfStream(new PdfDict(), new Uint8Array(0), 0)])).toThrow(PdfError);
    const cyclic: PdfObject[] = [];
    cyclic.push(cyclic);
    expect(() => serialize(cyclic)).toThrow(PdfError);
  });
});

describe("indirect objects and streams (§7.3.8, §7.3.10)", () => {
  it("writes /Length as the real length, replacing an indirect /Length", () => {
    const s = new PdfStream(new PdfDict(new Map<string, PdfObject>([["Length", new PdfRef(9, 0)], ["X", 1]])), enc("abc"), 0);
    const w = new ByteWriter();
    writeIndirect(w, 5, 2, s);
    const out = w.toBytes();
    expect(text(out)).toBe("5 2 obj\n<< /Length 3 /X 1 >>\nstream\nabc\nendstream\nendobj\n");
    const obj = new Parser(out, 0).parseIndirectObject();
    expect(obj.num).toBe(5);
    expect(obj.gen).toBe(2);
    expect(text((obj.value as PdfStream).raw)).toBe("abc");
  });

  it("uses the stream hook for the data", () => {
    const w = new ByteWriter();
    writeIndirect(w, 1, 0, new PdfStream(new PdfDict(), enc("abc"), 0), { stream: () => enc("XY") });
    expect(text(w.toBytes())).toContain("<< /Length 2 >>\nstream\nXY\nendstream");
  });
});

describe("xref sections", () => {
  const rows = new Map<number, XrefRow>([
    [0, { type: 0, next: 0, gen: 65535 }],
    [1, { type: 1, offset: 15, gen: 0 }],
    [2, { type: 1, offset: 1234567, gen: 3 }],
    [7, { type: 0, next: 0, gen: 1 }],
  ]);

  it("writes a table with 20-byte entries that the reader reads back (§7.5.4)", () => {
    const w = new ByteWriter(100);
    const trailer = new PdfDict(new Map<string, PdfObject>([["Size", 8]]));
    const at = writeXrefTable(w, rows, trailer);
    expect(at).toBe(100);
    const out = text(w.toBytes());
    expect(out).toContain("0 3\n0000000000 65535 f\r\n0000000015 00000 n\r\n0001234567 00003 n\r\n7 1\n0000000000 00001 f\r\n");
    expect(out.endsWith("startxref\n100\n%%EOF\n")).toBe(true);
    const file = new Uint8Array(100 + w.toBytes().length);
    file.set(w.toBytes(), 100);
    const section = readXrefSection(file, 100);
    expect(section.kind).toBe("table");
    expect(section.entries.get(2)).toEqual({ type: 1, offset: 1234567, gen: 3 });
    expect(section.entries.get(7)).toEqual({ type: 0 });
    expect(section.trailer.get("Size")).toBe(8);
  });

  it("writes a stream that includes itself and objects in object streams (§7.5.8)", () => {
    const w = new ByteWriter(50);
    const all = new Map(rows);
    all.set(3, { type: 2, stream: 300, index: 4 });
    const at = writeXrefStream(w, 9, all, new PdfDict(new Map<string, PdfObject>([["Size", 10]])));
    const file = new Uint8Array(50 + w.toBytes().length);
    file.set(w.toBytes(), 50);
    const section = readXrefSection(file, at);
    expect(section.kind).toBe("stream");
    expect(section.entries.get(3)).toEqual({ type: 2, stream: 300, index: 4 });
    expect(section.entries.get(2)).toEqual({ type: 1, offset: 1234567, gen: 3 });
    expect(section.entries.get(9)).toEqual({ type: 1, offset: 50, gen: 0 });
    expect(section.trailer.get("W")).toEqual([1, 3, 2]);
    expect(section.trailer.get("Index")).toEqual([0, 4, 7, 1, 9, 1]);
  });

  it("refuses an object-stream entry in a table", () => {
    const w = new ByteWriter();
    expect(() => writeXrefTable(w, new Map([[1, { type: 2, stream: 5, index: 0 }]]), new PdfDict())).toThrow(PdfError);
  });
});
