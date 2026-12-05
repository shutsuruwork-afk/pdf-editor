// 行・段落の推定（src/text/layout.ts）を、実在のPDFのコーパスで確かめる（scripts/corpus.sh で取得）。
// 1. すべてのファイルのすべてのページで、例外を出さず、どの字も2つの行に入らない。切れ目ごとの判断（breaks）は
//    段落と食い違わず（つないだ切れ目でつながる行が段落）、別の読み方（rebreakText）は、何も変えなければ同じ読み方、
//    切れ目を1つ変えれば段落が1つ増減し、戻せば元どおり。
// 2. 構造タグのあるファイルでは、構造の段落（test/helpers/structure.ts）と推定した段落を比べる。ページごとの、
//    構造の段落の（空白でない）字の集まりについて：推定した1つの段落の、構造の段落に入る字とちょうど同じ（exact）、
//    推定した2つ以上の段落に分かれた（split）、推定した段落がほかの構造の段落の字も含む（merged）を数え、
//    ファイルごとの数を test/corpus/layout.tsv の基準と比べる。変わったら（改善でも）基準を更新して差分をコミットする：
//      UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test layout-corpus
// 構造の段落は作った側の考えなので、正しくても合わないものがある（書式の項目ごとの段落、空行を挟んだ段落など）。
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, PdfError, TextExtractor, layoutText, loadPredefined, rebreakText, type TextLayout } from "../src";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { charKey, pageBounds, structParagraphs } from "./helpers/structure";

const baselinePath = fileURLToPath(new URL("./corpus/layout.tsv", import.meta.url));
const HEADER = "file\tpages\tparagraphs\texact\tsplit\tmerged";

/** 切れ目の判断と別の読み方の、食い違い（なければ空）。切れ目を1つずつ変えるのは、ページごとに FLIPS か所まで */
const FLIPS = 24;
function rereading(layout: TextLayout): string[] {
  const out: string[] = [];
  const para = new Map(layout.paragraphs.flatMap((p, i) => p.lines.map((l) => [l, i] as const)));
  const same = (a: TextLayout, b: TextLayout) =>
    a.lines.length === b.lines.length &&
    a.lines.every((l, i) => l === b.lines[i]) &&
    a.paragraphs.length === b.paragraphs.length &&
    a.paragraphs.every((p, i) => p.lines.length === b.paragraphs[i]!.lines.length) &&
    a.breaks.length === b.breaks.length &&
    a.breaks.every((x, i) => x.after === b.breaks[i]!.after && x.before === b.breaks[i]!.before && x.split === b.breaks[i]!.split);
  layout.breaks.forEach((b, k) => {
    const [a, c] = [layout.lines[b.after], layout.lines[b.before]];
    if (!a || !c || a === c) out.push(`break ${k} is not between two lines`);
    else if ((para.get(a) === para.get(c)) === b.split) out.push(`break ${k} disagrees with the paragraphs`);
  });
  if (out.length > 0) return out;
  if (!same(rebreakText(layout, new Map()), layout)) out.push("the same reading comes back different");
  const step = Math.max(1, Math.floor(layout.breaks.length / FLIPS));
  for (let k = 0; k < layout.breaks.length; k += step) {
    const b = layout.breaks[k]!;
    const other = rebreakText(layout, new Map([[k, !b.split]]));
    if (other.paragraphs.length !== layout.paragraphs.length + (b.split ? -1 : 1)) out.push(`changing break ${k} does not ${b.split ? "join two paragraphs" : "split a paragraph"}`);
    if (other.lines.length !== layout.lines.length || new Set(other.lines).size !== layout.lines.length) out.push(`changing break ${k} loses a line`);
    if (!same(rebreakText(other, new Map([[k, b.split]])), layout)) out.push(`changing break ${k} back does not give the reading back`);
  }
  return out;
}

describe("line and paragraph inference on the pdf.js corpus", () => {
  it("never fails, and matches the paragraphs of the structure tree as recorded", async () => {
    await loadPredefined("all");
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const failures: string[] = [];
    const rows: string[] = [];
    let total = 0;
    let exact = 0;
    for (const file of readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort()) {
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password: pw.get(file) ?? "" });
      } catch (err) {
        if (err instanceof PdfError) continue;
        throw err;
      }
      const paragraphs = structParagraphs(doc);
      const owner = new Map<string, number>();
      paragraphs.forEach((p, i) => {
        for (const k of p) owner.set(k, i);
      });
      const extractor = new TextExtractor(doc);
      const count = { paragraphs: 0, exact: 0, split: 0, merged: 0 };
      const pages = doc.getPages();
      pages.forEach((page, n) => {
        let text;
        try {
          text = extractor.page(page.dict);
        } catch (err) {
          if (err instanceof PdfError) return;
          throw err;
        }
        let layout;
        try {
          layout = layoutText(text.chars, { bounds: pageBounds(doc, page.dict), shapes: text.shapes });
        } catch (err) {
          failures.push(`${file} page ${n + 1}: ${(err as Error)?.stack ?? err}`);
          return;
        }
        const ours = new Map<number, number>();
        layout.paragraphs.forEach((p, i) => {
          for (const l of p.lines)
            for (const c of l.chars) {
              if (ours.has(c) || c < 0 || c >= text.chars.length) failures.push(`${file} page ${n + 1}: character ${c} in two lines or out of range`);
              ours.set(c, i);
            }
        });
        for (const problem of rereading(layout)) failures.push(`${file} page ${n + 1}: ${problem}`);
        if (owner.size === 0 || !page.ref) return;
        // 構造の段落 → その字、推定した段落 → そこに字のある構造の段落
        const truth = new Map<number, number[]>();
        const covers = new Map<number, Set<number>>();
        text.chars.forEach((c, i) => {
          if (/^\s+$/u.test(c.text)) return;
          const key = charKey(c, page.ref!);
          const p = key === null ? undefined : owner.get(key);
          if (p === undefined) return;
          (truth.get(p) ?? truth.set(p, []).get(p)!).push(i);
          const o = ours.get(i) ?? -1;
          (covers.get(o) ?? covers.set(o, new Set()).get(o)!).add(p);
        });
        for (const chars of truth.values()) {
          count.paragraphs++;
          const found = new Set(chars.map((c) => ours.get(c) ?? -1));
          const merged = [...found].some((o) => covers.get(o)!.size > 1);
          if (found.size > 1) count.split++;
          if (merged) count.merged++;
          if (found.size === 1 && !merged && !found.has(-1)) count.exact++;
        }
      });
      if (count.paragraphs > 0) {
        rows.push([file, pages.length, count.paragraphs, count.exact, count.split, count.merged].join("\t"));
        total += count.paragraphs;
        exact += count.exact;
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
    const text = `${[HEADER, ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(rows.length).toBeGreaterThan(40);
    expect(exact / total).toBeGreaterThan(0.7);
    expect(text).toBe(readFileSync(baselinePath, "utf8"));
  }, 1_800_000);
});
