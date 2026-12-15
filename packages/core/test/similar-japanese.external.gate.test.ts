// 和文の書体の似た書体（src/font/similar.ts：かなを手本に、名前の系統の中で太さを合わせる。漢字は、書体にある手本の
// 漢字を手本に）を、対象の文書と pdf.js のコーパスの和文の書体で確かめる。gate でだけ走る。埋め込みの書体（TrueType・
// CFF。かなが 8 字以上）のそれぞれで、かな 2 字と漢字 3 字を隠して、残りの字を手本に（画面の手本と同じ字：かな・
// 文書での順の初めの漢字 16 字・手本の漢字）同梱の書体から作り、本物の字形との形の違い（em あたりの輪郭の平均の
// ずれ）を測る。名前が系統（明朝・ゴシック・丸ゴシック）を言う書体には、その系統の書体だけを選ぶこと、和文の書体は
// 傾けないことも確かめる。字ごとの結果を基準 test/corpus/similar-japanese.tsv と比べる：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test similar-japanese
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  FontEncoders,
  FontLoader,
  KANA_SAMPLE,
  PdfDict,
  PdfDocument,
  PdfError,
  PdfName,
  PdfRef,
  SimilarFont,
  cffGlyphOutline,
  cffPresence,
  decodeFontName,
  glyfPresence,
  glyphDifference,
  isIdeograph,
  isKanjiSample,
  japaneseStyle,
  loadPredefined,
  matchSimilar,
  parseSfnt,
  rankSimilar,
  similarGlyph,
  similarSamples,
  similarSignature,
  trueTypeGlyphOutline,
  type GlyphOutline,
  type PdfFont,
} from "../src";
import { DOCUMENTS_CORPUS, PDFJS_CORPUS, fontsDir, type CorpusSet } from "./helpers/corpus";

const baselinePath = fileURLToPath(new URL("corpus/similar-japanese.tsv", import.meta.url));
const KANA = new Set(KANA_SAMPLE);

/** 書体の字 want の字形（表示するソフトがそのコードで描くグリフ） */
function glyphsOf(font: PdfFont, encoders: FontEncoders, want: (ch: string) => boolean): Map<string, GlyphOutline> {
  const out = new Map<string, GlyphOutline>();
  for (const ch of encoders.of(font).characters()) {
    if (!want(ch)) continue;
    const encoded = encoders.of(font).encode(ch);
    if (!encoded) continue;
    try {
      if (font.trueType) {
        const gid = font.trueType.glyph(encoded.glyph);
        if (gid > 0 && glyfPresence(font.trueType.sfnt)?.(gid) === "present") out.set(ch, trueTypeGlyphOutline(font.trueType.sfnt, gid));
      } else if (font.cff) {
        const gid = font.cff.glyph(encoded.glyph);
        if (gid > 0 && cffPresence(font.cff.cff)(gid) === "present") out.set(ch, cffGlyphOutline(font.cff.cff, gid));
      }
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
    }
  }
  return out;
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
/** 同梱の書体の系統（家族の名前から） */
const styleOfTypeface = (font: SimilarFont) => japaneseStyle(font.name);

describe("similar typefaces for the Japanese fonts of the target documents and the pdf.js corpus", () => {
  it("draw a hidden kana or kanji close to the real one, in the style the font's name tells", async () => {
    await loadPredefined("all");
    const fonts = readdirSync(fontsDir)
      .sort()
      .flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf")).sort().map((f) => new SimilarFont(`${d}/${f}`, f.replace(/\.ttf$/, ""), parseSfnt(new Uint8Array(readFileSync(join(fontsDir, d, f)))))));
    const index = fonts.map(similarSignature);
    const byId = new Map(fonts.map((f) => [f.id, f]));
    const rows: string[] = [];
    const errors: Record<"kana" | "kanji", number[]> = { kana: [], kanji: [] };
    const problems: string[] = [];
    for (const set of [DOCUMENTS_CORPUS, PDFJS_CORPUS] as CorpusSet[]) {
      set.check();
      const pw = set.passwords();
      for (const file of set.files(0, 1)) {
        let doc: PdfDocument;
        try {
          doc = PdfDocument.load(new Uint8Array(readFileSync(join(set.dir, file))), { password: pw.get(file) ?? "" });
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
          let font: PdfFont;
          try {
            font = loader.load(new PdfRef(num, gen));
          } catch (e) {
            if (e instanceof PdfError) continue;
            throw e;
          }
          const program = font.trueType?.sfnt ?? font.cff?.cff;
          if (!program || programs.has(program)) continue;
          programs.add(program);
          // 区切りの極端に多い字形（画像をなぞった字など）は使わない（similarSamples と同じ）
          const kana = new Map([...glyphsOf(font, encoders, (ch) => KANA.has(ch))].filter(([, g]) => g.path.length <= 400));
          if (kana.size < 8) continue;
          const kanji = [...glyphsOf(font, encoders, isIdeograph)].filter(([, g]) => g.path.length <= 2000);
          const kanaChars = [...kana.keys()].sort();
          // 隠す字：かなの並びの 1/3 と 2/3、漢字の並び（文書での順）の 1/6・3/6・5/6 のところ
          const hidden = [kanaChars[Math.floor(kanaChars.length / 3)]!, kanaChars[Math.floor((kanaChars.length * 2) / 3)]!, ...new Set([1, 3, 5].filter(() => kanji.length > 0).map((k) => kanji[Math.floor((k * kanji.length) / 6)]![0]))];
          const name = decodeFontName(font.name);
          const style = japaneseStyle(font.name);
          const all = new Map([...kana, ...kanji]);
          for (const ch of hidden) {
            const kind = KANA.has(ch) ? "kana" : "kanji";
            // 手本：隠した字を除くかなと、全角の送り幅を測る漢字（16 字まで）。漢字を補うなら、手本の漢字も
            const others = kanji.filter(([c]) => c !== ch);
            const pool = new Map([...[...kana].filter(([c]) => c !== ch), ...others.slice(0, 16), ...(kind === "kanji" ? others.filter(([c]) => isKanjiSample(c)) : [])]);
            const samples = similarSamples(pool, font.name, kind === "kanji" ? "ideograph" : "kana")!;
            const match = matchSimilar(samples, rankSimilar(samples, index).map((id) => byId.get(id)!));
            const made = match ? similarGlyph(match, ch) : null;
            const where = `${file}\t${num} ${gen}\t${name}\t${ch}\t${kind}`;
            if (!match || !made) {
              rows.push(`${where}\tnot made`);
              continue;
            }
            if (style !== null && styleOfTypeface(match.font) !== style) problems.push(`${where}: a ${style} font, but ${match.font.name} was chosen`);
            if (match.shear !== 0) problems.push(`${where}: slanted by ${match.shear}`);
            const error = glyphDifference(all.get(ch)!, made);
            errors[kind].push(error);
            const weight = match.location?.wght !== undefined ? `@${Math.round(match.location.wght)}` : "";
            rows.push(`${where}\t${match.font.name}${weight}\t${(error * 1000).toFixed(1)}\t${(match.difference * 1000).toFixed(1)}`);
          }
        }
      }
    }
    const text = `${["file\tfont\tname\thidden\tkind\ttypeface\tdifference\tfit", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(problems).toEqual([]);
    expect(errors.kana.length).toBeGreaterThan(80);
    expect(errors.kanji.length).toBeGreaterThan(100);
    // 本物との違いの中央値（em あたり。漢字は書体ごとに骨組みが違うので、英字よりも大きい：docs/decisions.md 2026-12-08）
    expect(median(errors.kanji)).toBeLessThan(0.02);
    expect(median(errors.kana)).toBeLessThan(0.025);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
