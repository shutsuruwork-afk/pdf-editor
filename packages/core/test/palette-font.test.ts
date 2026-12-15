import { expect, it } from "vitest";
import { OutlineTable, caretPalette } from "../src";
import { open } from "./helpers/edit";
import { empty, font, simple, square } from "./helpers/truetype";

const embedded = (width: number) =>
  String.fromCharCode(...font({
    glyphs: [empty, simple([square(10, 0, width - 10, 700)])],
    advances: [500, width],
    cmap: [[3, 1, { 65: 1 }]],
    post: [".notdef", "A"],
  }));
const face = (width: number, descriptor: number) =>
  `<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Test /FirstChar 65 /LastChar 65 /Widths [${width}] /Encoding /WinAnsiEncoding /FontDescriptor ${descriptor} 0 R >>`;
const descriptor = (file: number) =>
  `<< /Type /FontDescriptor /FontName /ABCDEF+Test /Flags 32 /FontBBox [0 -200 700 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 ${file} 0 R >>`;

it("uses each embedded font's own width at the same size, matrix and font name in either visit order", () => {
  for (const first of [0, 1]) {
    const editor = open("BT /F1 10 Tf 50 700 Td (AAAA) Tj 0 -200 Td /F2 10 Tf (AAAA) Tj ET", {
      10: face(500, 12), 11: face(700, 13), 12: descriptor(14), 13: descriptor(15),
      14: ["", embedded(500)], 15: ["", embedded(700)],
    });
    const page = editor.page(0), table = new OutlineTable();
    const widths = [5, 7];
    for (const line of [first, 1 - first, first, 1 - first]) {
      const palette = caretPalette(page, line, 2, table, editor.encoders);
      expect(palette?.chars.find(([s]) => s === "A")?.[1].advance).toBe(widths[line]);
      expect(palette?.room?.limit).toBe(widths[line]! * 32);
    }
  }
});
