// 新しい字形を足しただけで、既存の文字のコピーや検索を壊していないか。画素の比較だけでは分からない。
// どれも /Encoding の名前がコードの値と一致しない Type 3 で、/ToUnicode は元々ない。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DocumentEditor, PdfDocument, PdfRef, extendFont, parseSfnt } from "../src";
import { fontsDir, pdfDir } from "./helpers/corpus";
import { randomBytesFrom, rng } from "./helpers/random";
import { pdfjsText, popplerText } from "./helpers/text-compare";

const donor = join(fontsDir, "arimo", "Arimo[wght].ttf");
const rewrite = (d: PdfDocument) => d.rewrite({ randomBytes: randomBytesFrom(rng(1)) });

it("preserves the old Type 3 text in pdf.js and poppler, including names aliased to several codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "type3-reading-"));
  try {
    const sfnt = parseSfnt(new Uint8Array(readFileSync(donor)));
    const cmap = sfnt.cmaps.find((c) => c.platform === 3 && c.encoding === 1)!;
    const cases = [
      ["issue20319_2.pdf", 4, "Q"], ["issue3188.pdf", 807, "ß"], ["type3_advance.pdf", 5, "Q"],
      ["type3_d0_alpha.pdf", 5, "Q"], ["type3_glyph_error.pdf", 4, "Q"],
    ] as const;
    const pairs = cases.map(([name, n, text]) => {
      const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, name))));
      const editor = new DocumentEditor(doc), ref = new PdfRef(n, 0);
      const used = new Set<number>();
      for (let p = 0; p < editor.pageCount; p++) {
        for (const c of editor.page(p).text.chars) if (editor.extractor.fonts.refOf(c.font)?.num === n) used.add(c.glyph.code);
      }
      const original = join(dir, name), result = join(dir, "added-" + name);
      writeFileSync(original, rewrite(doc));
      const gid = cmap.glyph(text.codePointAt(0)!);
      expect(gid).toBeGreaterThan(0);
      const written = extendFont(doc, ref, [{ text, glyph: { format: "TrueType", sfnt, gid } }], used);
      expect(written.codes.has(text), name).toBe(true);
      for (const c of written.changes) doc.setObject(c.ref, c.after);
      writeFileSync(result, rewrite(doc));
      return [original, result] as const;
    });
    const extracted = pdfjsText(pairs.flat(), () => "");
    const js = (file: string) => extracted.get(file)?.map((p) => p.items!.map((i) => i[0]).join(""));
    for (const [before, after] of pairs) {
      const fromJs = js(before), fromPoppler = popplerText(before, "");
      expect(fromJs?.join(""), before).toBeTruthy();
      expect(fromPoppler?.join(""), before).toBeTruthy();
      expect(js(after), before).toEqual(fromJs);
      expect(popplerText(after, ""), before).toEqual(fromPoppler);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);


// 実際の入力・保存された文書のコピー・取り消し・やり直し。図形や画面の見た目には表れない不具合。
it("keeps the title searchable after typing, saving, undoing and redoing a missing Type 3 letter", () => {
  const dir = mkdtempSync(join(tmpdir(), "type3-insert-"));
  try {
    const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, "issue3188.pdf"))));
    const editor = new DocumentEditor(doc), page = editor.page(0);
    editor.addSimilarFont("arimo", "Arimo", new Uint8Array(readFileSync(donor)));
    const clean = (s: string) => s.replace(/\s/gu, "");
    const save = (name: string) => {
      const file = join(dir, name + ".pdf");
      writeFileSync(file, rewrite(doc));
      return file;
    };
    const original = save("original");
    const line = page.lines.findIndex((l) => clean(l.line.chars.map((i) => page.text.chars[i]!.text).join("")) === "ThinkLikeA");
    expect(line).toBeGreaterThanOrEqual(0);
    const at = page.lines[line]!.elements.length;
    const result = page.replace(line, { from: at, to: at, text: "ß" }, { anchor: "start", similar: true });
    expect(result.supplied, editor.supplementProblem ?? "").toEqual(["ß"]);
    const edited = save("edited");
    expect(editor.undo()).toBe(true);
    const undone = save("undone");
    expect(editor.redo()).toBe(true);
    const redone = save("redone");
    const files = [original, edited, undone, redone];
    const pages = pdfjsText(files, () => "");
    for (const texts of [
      files.map((f) => clean(pages.get(f)![0]!.items!.map((item) => item[0]).join(""))),
      files.map((f) => clean(popplerText(f, "")![0]!)),
    ]) {
      const before = texts[0]!;
      expect(before).toContain("ThinkLikeAProgrammer");
      const after = before.replace("ThinkLikeAProgrammer", "ThinkLikeAßProgrammer");
      expect(texts).toEqual([before, after, before, after]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
