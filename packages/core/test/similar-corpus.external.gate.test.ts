// 似た書体で字を作る（src/font/similar.ts）を、実在のPDFのコーパスで確かめる。gate でだけ走る。
// 同梱の書体（scripts/fonts.mts）を候補にし、コーパスの埋め込みフォント（TrueType・CFF・Type 1。英字と数字が 12 字以上）の
// それぞれで、字を1つずつ（2字）隠して、残りの字を手本に似た書体から作り、本物の字形との形の違い（em あたりの
// 輪郭の平均のずれ）を測る。字ごとの結果（選んだ書体・違い・合わせたときの手本との違い）を基準
// test/corpus/similar.tsv と比べる。変わったら、理由を確かめてから基準を更新する：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test similar-corpus
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FontEncoders,
  FontLoader,
  PdfDict,
  PdfDocument,
  PdfError,
  PdfName,
  PdfRef,
  SimilarFont,
  cffGlyphOutline,
  cffPresence,
  familyOf,
  glyfPresence,
  glyphDifference,
  isSampleCharacter,
  matchSimilar,
  parseSfnt,
  rankSimilar,
  similarGlyph,
  similarSamples,
  similarSignature,
  trueTypeGlyphOutline,
  type1GlyphOutline,
  type GlyphOutline,
} from "../src";
import { fontsDir, passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";

const baselinePath = fileURLToPath(new URL("corpus/similar.tsv", import.meta.url));

/** 書体の英字・数字の字形（表示するソフトがそのコードで描くグリフ） */
function sampleGlyphs(font: ReturnType<FontLoader["load"]>, encoders: FontEncoders): Map<string, GlyphOutline> {
  const out = new Map<string, GlyphOutline>();
  for (const ch of encoders.of(font).characters()) {
    if (!isSampleCharacter(ch)) continue;
    const encoded = encoders.of(font).encode(ch);
    if (!encoded) continue;
    try {
      if (font.trueType) {
        const gid = font.trueType.glyph(encoded.glyph);
        if (gid > 0 && glyfPresence(font.trueType.sfnt)?.(gid) === "present") out.set(ch, trueTypeGlyphOutline(font.trueType.sfnt, gid));
      } else if (font.cff) {
        const gid = font.cff.glyph(encoded.glyph);
        if (gid > 0 && cffPresence(font.cff.cff)(gid) === "present") out.set(ch, cffGlyphOutline(font.cff.cff, gid));
      } else if (font.type1) {
        const name = font.type1.glyph(encoded.glyph);
        if (name !== null && name !== ".notdef" && font.type1.program.charStrings.has(name)) out.set(ch, type1GlyphOutline(font.type1.program, name));
      }
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
    }
  }
  return out;
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;

describe("similar typefaces for the fonts of the pdf.js corpus", () => {
  it("draw a hidden character close to the real one", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const fonts = readdirSync(fontsDir)
      .sort()
      .flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf")).sort().map((f) => new SimilarFont(`${d}/${f}`, f.replace(/\.ttf$/, ""), parseSfnt(new Uint8Array(readFileSync(join(fontsDir, d, f)))))));
    expect(fonts.length).toBeGreaterThan(20);
    const index = fonts.map(similarSignature);
    const byId = new Map(fonts.map((f) => [f.id, f]));
    const pw = passwords();
    const rows: string[] = [];
    const errors: number[] = [];
    for (const file of readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort()) {
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password: pw.get(file) ?? "" });
      } catch (e) {
        if (e instanceof PdfError) continue;
        throw e;
      }
      const loader = new FontLoader(doc);
      const encoders = new FontEncoders();
      const programs = new Set<unknown>();
      for (const [num, gen] of doc.reachableObjects()) {
        const d = doc.getObject(num, gen);
        if (!(d instanceof PdfDict)) continue;
        const type = doc.resolve(d.get("Type"));
        const subtype = doc.resolve(d.get("Subtype"));
        if (!(type instanceof PdfName) || type.name !== "Font" || (subtype instanceof PdfName && subtype.name.startsWith("CIDFontType"))) continue;
        let font;
        try {
          font = loader.load(new PdfRef(num, gen));
        } catch (e) {
          if (e instanceof PdfError) continue;
          throw e;
        }
        const program = font.trueType?.sfnt ?? font.cff?.cff ?? font.type1?.program;
        if (!program || programs.has(program)) continue;
        programs.add(program);
        // 区切りの極端に多い字形（画像をなぞった字など）は手本にも隠す字にもしない（similarSamples と同じ）
        const glyphs = new Map([...sampleGlyphs(font, encoders)].filter(([, g]) => g.path.length <= 400));
        if (glyphs.size < 12) continue;
        const chars = [...glyphs.keys()].sort();
        // 隠す字：字の並びの 1/3 と 2/3 のところ
        for (const hidden of [chars[Math.floor(chars.length / 3)]!, chars[Math.floor((chars.length * 2) / 3)]!]) {
          const samples = similarSamples(new Map([...glyphs].filter(([ch]) => ch !== hidden)), font.name)!;
          const match = matchSimilar(samples, rankSimilar(samples, index).map((id) => byId.get(id)!));
          const made = match ? similarGlyph(match, hidden) : null;
          if (!match || !made) {
            rows.push(`${file}\t${num} ${gen}\t${familyOf(font.name)}\t${hidden}\tnot made`);
            continue;
          }
          const error = glyphDifference(glyphs.get(hidden)!, made);
          errors.push(error);
          rows.push(`${file}\t${num} ${gen}\t${familyOf(font.name)}\t${hidden}\t${match.font.name}\t${(error * 1000).toFixed(1)}\t${(match.difference * 1000).toFixed(1)}`);
        }
      }
    }
    const text = `${["file\tfont\tname\thidden\ttypeface\tdifference\tfit", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(errors.length).toBeGreaterThan(400);
    // 本物との違いの中央値（em あたり）
    expect(median(errors)).toBeLessThan(0.012);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
