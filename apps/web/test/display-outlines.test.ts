import { readFile } from "node:fs/promises";
import { expect, test, vi } from "vitest";
import { DocumentEditor, PdfDocument, caretPalette, pageView, textSpacePath } from "@pdf-editor/core";
import { DisplayOutlines } from "../src/edit/display-outlines";
import { standIn } from "../src/edit/predict";
import { makePdf } from "./helpers/app";

function sample(name: string, extra = "") {
  const doc = PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    { dict: "", stream: "BT /F 14 Tf 20 150 Td (Mixed text) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /" + name + " " + extra + " >>",
  ]));
  const editor = new DocumentEditor(doc);
  const page = editor.page(0);
  return { editor, page, font: page.text.runs[0]!.font };
}

const load = (name: string) => readFile(new URL("../node_modules/pdfjs-dist/standard_fonts/" + name, import.meta.url));

test("PDF.js standard faces supply temporary outlines without changing an editor font or granting new glyphs", async () => {
  const names = ["Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique",
    "Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique",
    "Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic"];
  for (const name of names) {
    const { editor, page, font } = sample(name);
    const table = new DisplayOutlines(load);
    const original = page.text.chars[0]!.glyph;
    expect(textSpacePath(font, original)).toBeNull();
    await table.prepare(font);
    const view = pageView(page, [0], table);
    expect(view.outlines.length, name).toBeGreaterThan(0);
    expect(textSpacePath(table.forDisplay(font), original)?.length, name).toBeGreaterThan(0);
    const palette = table.restrict(caretPalette(page, 0, 1, table, editor.encoders));
    expect(palette?.exactOnly).toBe(true);
    expect(palette?.inlineOnly).toBe(true);
    expect(standIn("空", palette!, [1,0])).toBeNull();
    expect(table.id(font, { ...original, code: 0x80 })).toBe(-1);
    expect(textSpacePath(font, original)).toBeNull();
    expect(page.text.runs[0]!.font).toBe(font);
    expect(editor.revision).toBe(0);
  }
});

test("custom encoding, symbolic/unknown font and unavailable local data fall back without changing anything", async () => {
  const fetch = vi.fn(async () => { throw Error("offline"); });
  const table = new DisplayOutlines(fetch);
  for (const [name, extra] of [["Helvetica", "/Encoding << /Differences [77 /A] >>"], ["Symbol"], ["OtherFont"]] as const) {
    const { editor, font } = sample(name, extra);
    await table.prepare(font);
    expect(table.forDisplay(font)).toBe(font);
  }
  expect(fetch).not.toHaveBeenCalled();
  const { editor, font } = sample("Helvetica", "/Encoding /WinAnsiEncoding");
  await table.prepare(font);
  expect(fetch).toHaveBeenCalledExactlyOnceWith("LiberationSans-Regular.ttf");
  expect(table.forDisplay(font)).toBe(font);
});

test("a curled quote is not replaced by a straight one from a different encoding", async () => {
  const table = new DisplayOutlines(load);
  const { font } = sample("Helvetica");
  await table.prepare(font);
  const { font: ansi } = sample("Helvetica", "/Encoding /WinAnsiEncoding");
  await table.prepare(ansi);
  for (const code of [39, 96]) {
    const byte = Uint8Array.of(code);
    expect(table.id(font, font.decode(byte)[0]!)).toBe(-1);
    expect(table.id(ansi, ansi.decode(byte)[0]!)).toBeGreaterThanOrEqual(0);
  }
});
