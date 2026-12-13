// 実際の補完元の選び方も含めて比較する。同じ文字が読めるだけでは字幅や輪郭のずれは分からない。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DocumentEditor, FontEncoder, FontLoader, PdfDocument, PdfRef } from "../src";
import { fontsDir, pdfDir } from "./helpers/corpus";
import { randomBytesFrom, rng } from "./helpers/random";

const donor = new Uint8Array(readFileSync(join(fontsDir, "arimo", "Arimo[wght].ttf")));
const save = (doc: PdfDocument) => doc.rewrite({ randomBytes: randomBytesFrom(rng(1)) });

it.each([
  ["issue6605.pdf", 1249, "QZ"],             // 字幅と形が変わっていた
  ["issue19954_reduced.pdf", 5, "QZ"],      // 字幅は同じでも、形が変わっていた
  ["bug1513120_reduced.pdf", 126, "Qß"],    // 既に正の幅を持つコードが空き
] as const)("matches the same typeface across saves: %s, font %i, %s", (file, n, text) => {
  const ref = new PdfRef(n, 0);
  function supply(parts: string[]) {
    let doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))));
    const sources = [];
    for (const part of parts) {
      const original = save(doc), editor = new DocumentEditor(doc);
      editor.addSimilarFont("arimo", "Arimo", donor);
      const font = editor.extractor.fonts.load(ref);
      const result = editor.supplement(new Map([[font, [...part]]]), { similar: true });
      expect(result?.supplied, editor.supplementProblem ?? "").toEqual([...part]);
      sources.push(...result!.similar);
      const written = save(doc);
      expect(editor.undo() && Buffer.from(save(doc)).equals(original)).toBe(true);
      expect(editor.redo() && Buffer.from(save(doc)).equals(written)).toBe(true);
      doc = PdfDocument.load(written);
    }
    const f = new FontLoader(doc).load(ref), enc = new FontEncoder(f);
    const glyphs = [...text].map((ch) => {
      const glyph = enc.encode(ch)!.glyph, outline = f.type3!.outline(glyph.code);
      expect(outline).not.toBeNull();
      return { text: glyph.unicode, width: glyph.width, outline };
    });
    return { glyphs, sources };
  }
  expect(supply([...text])).toEqual(supply([text]));
}, 60_000);
