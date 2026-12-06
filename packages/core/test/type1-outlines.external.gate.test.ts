// Type 1 の charstring の実行（src/font/type1-charstring.ts）を、fontTools（独立した実装。font_dump.py --outlines）と
// 突き合わせる。gate でだけ走る。コーパスのすべての Type 1 のプログラム（FontFile）のすべてのグリフで、輪郭（絶対座標の
// 線・曲線。数は 1000 倍して丸めた整数。seac の字は2字を重ねたもの）と送り幅が同じであること。どちらも読めないグリフは、
// どちらも "error"。食い違うプログラムは、理由を確かめてから基準 test/corpus/type1-outlines.tsv に残す：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test type1-outlines
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, PdfError, PdfStream, parseType1, type Type1Program } from "../src";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { fontToolsDump, type DumpFont } from "./helpers/font-compare";
import { type1Lines } from "./helpers/outline-lines";

const baselinePath = fileURLToPath(new URL("corpus/type1-outlines.tsv", import.meta.url));
const digest = (lines: string[]) => ({ count: lines.length, hash: createHash("sha1").update(lines.join("\n")).digest("hex") });

describe("Type 1 charstrings of the pdf.js corpus", () => {
  it("draw the same outlines and widths as fontTools", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort();
    const dumped = fontToolsDump(files.map((f) => join(pdfDir, f)), (p) => pw.get(p.slice(pdfDir.length + 1)) ?? "", ["--outlines"]);
    const rows: string[] = [];
    let compared = 0;
    let glyphs = 0;
    for (const file of files) {
      const fonts = (dumped.get(join(pdfDir, file)) ?? []).filter((f: DumpFont) => f.kind === "type1" && f.outlines);
      if (fonts.length === 0) continue;
      const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password: pw.get(file) ?? "" });
      for (const f of fonts) {
        let program: Type1Program;
        try {
          program = parseType1(doc.decodeStream(doc.getObject(f.ref[0], f.ref[1]) as PdfStream));
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          rows.push(`${file}\t${f.ref.join(" ")}\tnot read: ${e.message}`);
          continue;
        }
        const lines = type1Lines(program);
        compared++;
        glyphs += lines.length;
        const ours = digest(lines);
        if (ours.count !== f.outlines!.count || ours.hash !== f.outlines!.hash) rows.push(`${file}\t${f.ref.join(" ")}\t${ours.count} glyphs; differs from fontTools`);
      }
    }
    const text = `${["file\tprogram\tdifference", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(compared).toBeGreaterThan(60);
    expect(glyphs).toBeGreaterThan(5000);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 1_800_000);
});
