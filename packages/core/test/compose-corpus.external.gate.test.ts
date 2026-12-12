// 部品からの字の組み立て（src/font/compose.ts）を、実在のPDFのコーパスで確かめる。gate でだけ走る。
// コーパス（pdf.js と対象の文書）の埋め込みフォント（TrueType・CFF・Type 1）のうち、アクセントの付いた字を書けるもの
// のそれぞれで、その字を1つずつ隠し、残りの字から組み立てて、本物の字形との形の違い（em あたりの輪郭の平均のずれ：
// glyphDifference）を測る。2通り：
// - 書体の字すべてから（同じ印のほかの字があれば、そこから印を取る）
// - アクセントの付いた字を使わずに（元の字と、´ のような印だけの字から。部分集合でよくある形）
// - 印を、似た書体（同梱の書体を、書体の英字・数字を手本に合わせたもの）から取って（書体に印がどこにもないとき）。
//   比べに、似た書体の字を丸ごと使ったときの違いも測る
// 字ごとの結果を基準 test/corpus/compose.tsv と比べる。変わったら、理由を確かめてから基準を更新する：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test compose-corpus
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
  cffGlyphOutline,
  cffPresence,
  composeAccented,
  familyOf,
  glyfPresence,
  glyphDifference,
  letterParts,
  trueTypeGlyphOutline,
  type1GlyphOutline,
  type GlyphOutline,
  type PdfFont,
  SimilarFont,
  accentsOf,
  isSampleCharacter,
  matchSimilar,
  parseSfnt,
  rankSimilar,
  similarGlyph,
  similarSamples,
  similarSignature,
} from "../src";
import { documentsDir, fontsDir, passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";

const baselinePath = fileURLToPath(new URL("corpus/compose.tsv", import.meta.url));

/** 書体が書ける字の字形（表示するソフトがそのコードで描くグリフ） */
function glyphsOf(font: PdfFont, encoders: FontEncoders): Map<string, GlyphOutline> {
  const out = new Map<string, GlyphOutline>();
  for (const ch of encoders.of(font).characters()) {
    if ([...ch].length !== 1) continue;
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

/** フォントの記述の値（1 em = 1000）と傾き */
function described(doc: PdfDocument, dict: PdfDict): { xHeight: number | null; capHeight: number | null; slant: number } {
  const kids = doc.resolve(dict.get("DescendantFonts"));
  const owner = Array.isArray(kids) ? doc.resolve(kids[0]) : dict;
  const descriptor = owner instanceof PdfDict ? doc.resolve(owner.get("FontDescriptor")) : null;
  const value = (key: string) => {
    const v = descriptor instanceof PdfDict ? doc.resolve(descriptor.get(key)) : null;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const angle = value("ItalicAngle") ?? 0;
  return { xHeight: value("XHeight"), capHeight: value("CapHeight"), slant: Math.abs(angle) < 45 ? Math.tan((-angle * Math.PI) / 180) : 0 };
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
const quantile = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * q))]!;

describe("accented letters built from their parts, for the fonts of the corpus", () => {
  it("come close to the real ones", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const files = [
      ...readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort().map((f) => ({ name: f, path: join(pdfDir, f) })),
      ...(existsSync(documentsDir) ? readdirSync(documentsDir).filter((f) => f.endsWith(".pdf")).sort().map((f) => ({ name: `doc:${f}`, path: join(documentsDir, f) })) : []),
    ];
    const fonts = readdirSync(fontsDir)
      .sort()
      .flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf")).sort().map((f) => new SimilarFont(`${d}/${f}`, f.replace(/\.ttf$/, ""), parseSfnt(new Uint8Array(readFileSync(join(fontsDir, d, f)))))));
    expect(fonts.length).toBeGreaterThan(20);
    const index = fonts.map(similarSignature);
    const byId = new Map(fonts.map((f) => [f.id, f]));
    const rows: string[] = [];
    const errors: { whole: number[]; accent: number[]; similar: number[]; letter: number[] } = { whole: [], accent: [], similar: [], letter: [] };
    let notBuilt = 0;
    for (const file of files) {
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(new Uint8Array(readFileSync(file.path)), { password: pw.get(file.name) ?? "" });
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
        const program = font.trueType?.sfnt ?? font.cff?.cff ?? font.type1?.program;
        if (!program || programs.has(program)) continue;
        programs.add(program);
        // 区切りの極端に多い字形（画像をなぞった字など）は使わない
        const glyphs = new Map([...glyphsOf(font, encoders)].filter(([, g]) => g.path.length <= 400));
        const hidden = [...glyphs.keys()].filter((ch) => letterParts(ch) !== null).sort();
        if (hidden.length === 0) continue;
        const metrics = described(doc, d);
        // 似た書体：手本は英字・数字（アクセントの付いた字は手本にしない）
        const samples = similarSamples(new Map([...glyphs].filter(([c]) => isSampleCharacter(c))), font.name);
        const match = samples ? matchSimilar(samples, rankSimilar(samples, index).map((id) => byId.get(id)!)) : null;
        for (const ch of hidden) {
          const real = glyphs.get(ch)!;
          const build = (use: (c: string) => boolean) => {
            try {
              return composeAccented(ch, { glyph: (c) => (c !== ch && use(c) ? (glyphs.get(c) ?? null) : null), ...metrics });
            } catch (e) {
              if (e instanceof PdfError) return null;
              throw e;
            }
          };
          const accents = accentsOf(ch);
          const fromSimilar = (c: string) => (match && (accents.includes(c) || "xzvwyuHIETLFNKMZ".includes(c)) ? similarGlyph(match, c) : null);
          const made = {
            whole: build(() => true),
            accent: build((c) => letterParts(c) === null),
            similar: match
              ? (() => {
                  try {
                    // 書体の、アクセントの付いていない字と、似た書体の印（と、書体になければ高さを測る字）
                    const own = (c: string) => (c !== ch && letterParts(c) === null && !accents.includes(c) ? (glyphs.get(c) ?? null) : null);
                    return composeAccented(ch, { glyph: (c) => own(c) ?? fromSimilar(c), ...metrics });
                  } catch (e) {
                    if (e instanceof PdfError) return null;
                    throw e;
                  }
                })()
              : null,
            letter: match ? similarGlyph(match, ch) : null,
          };
          const cells = (["whole", "accent", "similar", "letter"] as const).map((k) => {
            const g = made[k];
            if (!g) return "-";
            const error = glyphDifference(real, g);
            errors[k].push(error);
            return (error * 1000).toFixed(1);
          });
          if (!made.whole && !made.accent) notBuilt++;
          rows.push(`${file.name}\t${num} ${gen}\t${familyOf(font.name)}\t${ch}\t${cells.join("\t")}`);
        }
      }
    }
    const text = `${["file\tfont\tname\tletter\twhole\taccent\tsimilar accent\tsimilar letter", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    console.log(
      `組み立てた字：字すべてから ${errors.whole.length}（中央値 ${(median(errors.whole) * 1000).toFixed(1)}・90% ${(quantile(errors.whole, 0.9) * 1000).toFixed(1)} /1000 em）、` +
        `印だけの字から ${errors.accent.length}（中央値 ${(median(errors.accent) * 1000).toFixed(1)}・90% ${(quantile(errors.accent, 0.9) * 1000).toFixed(1)}）、組み立てられない ${notBuilt}、` +
        `似た書体の印で ${errors.similar.length}（中央値 ${(median(errors.similar) * 1000).toFixed(1)}・90% ${(quantile(errors.similar, 0.9) * 1000).toFixed(1)}）、` +
        `似た書体の字を丸ごと ${errors.letter.length}（中央値 ${(median(errors.letter) * 1000).toFixed(1)}・90% ${(quantile(errors.letter, 0.9) * 1000).toFixed(1)}）`,
    );
    expect(errors.whole.length).toBeGreaterThan(200);
    // 本物との違いの中央値（em あたり）
    expect(median(errors.whole)).toBeLessThan(0.005);
    expect(median(errors.accent)).toBeLessThan(0.01);
    // 似た書体の印を付けた字は、似た書体の字を丸ごと使うより本物に近い
    expect(median(errors.similar)).toBeLessThan(median(errors.letter) / 2);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
