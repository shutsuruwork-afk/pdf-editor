import { describe, expect, it, vi } from "vitest";
import { DocumentEditor, EditError, FontProgramCache, PdfDict, PdfDocument, PdfRef, PdfStream, forbiddingFont, lineText, programPermission } from "../src";
import { inspectFonts } from "../src/font/license";
import { build } from "./helpers/edit";
import { empty, font, simple, square } from "./helpers/truetype";

// どの文書も同じ番号、名前、文字。書体の利用条件だけを変える。
function sample(fsType: number) {
  const os = new Array<number>(78).fill(0);
  os.splice(8, 2, fsType >> 8, fsType & 255);
  const program = font({
    glyphs: [empty, simple([square(0, 0, 400, 620)]), simple([square(0, 0, 420, 630)])],
    advances: [500, 550, 550], cmap: [[3, 1, { 65: 1, 66: 2 }]], extra: { "OS/2": os },
  });
  const doc = PdfDocument.load(build("BT /F9 14 Tf 100 600 Td (ABBA) Tj ET", {
    16: "<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+Check /FirstChar 65 /LastChar 66 /Widths [550 550] /Encoding /WinAnsiEncoding /FontDescriptor 17 0 R >>",
    17: "<< /Type /FontDescriptor /FontName /ABCDEF+Check /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 18 0 R >>",
    18: ["", String.fromCharCode(...program)],
  }, "<< /Font << /F9 16 0 R >> >>"));
  const spy = vi.spyOn(doc, "decodeStream");
  const reads = () => spy.mock.calls.filter(([s]) => s === doc.getObject(18, 0)).length;
  return { doc, reads };
}
const descriptor = (key = "FontFile2") => new PdfDict(new Map([[key, new PdfRef(18, 0)]]));

describe("開いてすぐ使う書体の読み取り", () => {
  it("利用条件を検査した初版の実体だけ再利用。行の編集可否も再度開いたときの検査も省かない", () => {
    for (const mode of [8, 4, 2, 0x104, 0]) {
      const { doc, reads } = sample(mode);
      const locked = mode === 2 || mode === 4 || mode === 0x104;
      const editor = new DocumentEditor(doc);
      expect(reads()).toBe(1);
      expect(editor.license?.permission.fsType ?? null).toBe(locked ? mode : null);
      const page = editor.page(0);
      expect(reads()).toBe(1);
      expect(page.lines.map((l) => [lineText(l), l.locked])).toEqual([["ABBA", locked ? "license" : null]]);
      if (locked) expect(() => page.replace(0, { from: 0, to: 1, text: "B" })).toThrow(EditError);
      expect(forbiddingFont(doc)).toEqual(editor.license);
      expect(reads()).toBe(2);
    }
  });

  it("同じ番号でも別文書・置換後・修復したファイルは引き継がない", () => {
    for (const kind of ["other", "changed", "recovered"]) {
      const source = sample(8);
      const checked = inspectFonts(source.doc);
      const target = kind === "other" ? sample(2) : source;
      if (kind === "recovered") target.doc.recovered = true;
      const reader = new FontProgramCache(target.doc);
      reader.reuseInspection(checked.programs);
      if (kind === "changed") {
        const replacement = sample(4).doc.getObject(18, 0);
        if (!(replacement instanceof PdfStream)) throw new Error("no stream");
        target.doc.setObject(new PdfRef(18, 0), replacement);
      }
      const count = target.reads();
      const read = reader.load(descriptor(), []);
      expect(target.reads(), kind).toBe(count + 1);
      expect(read && programPermission(read)?.fsType, kind).toBe(kind === "other" ? 2 : kind === "changed" ? 4 : 8);
    }
  });

  it("同じ実体でも宣言の違いを無視しない。壊れた宣言の警告も元と一致", () => {
    const { doc, reads } = sample(4);
    const reader = new FontProgramCache(doc);
    reader.reuseInspection(inspectFonts(doc).programs);
    const actual: string[] = [], expected: string[] = [];
    reader.load(descriptor("FontFile"), actual);
    expect(reads()).toBe(2);
    new FontProgramCache(doc).load(descriptor("FontFile"), expected);
    expect(actual).toEqual(expected);
    expect(actual).toContain("FontFile holds a TrueType program");
  });

  it("弱い参照が回収されても元の読み方へ戻す", () => {
    const { doc, reads } = sample(4);
    const reader = new FontProgramCache(doc);
    reader.reuseInspection(inspectFonts(doc).programs);
    const ref = vi.spyOn(WeakRef.prototype, "deref").mockReturnValue(undefined);
    try {
      const read = reader.load(descriptor(), []);
      expect(read && programPermission(read)?.fsType).toBe(4);
      expect(reads()).toBe(2);
    } finally {
      ref.mockRestore();
    }
  });
});
