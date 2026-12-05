// 行・段落の推定（src/text/layout.ts）を、「見ている人の読み取り」の正解と比べる（docs/layout.md）。
// 正解は test/corpus/reading/<ファイル名>-<ページ>.json：コーパスのページを描いた画を、読み手（画を読めるモデル2種）が
// 段落ごと・行ごとに書き起こし、それをページの字に結び付けて、読み手どうしでまとめたもの（作り方は test/reading/CLAUDE.md、
// 道具は test/reading-tool.test.ts・test/helpers/reading.ts）。字は抽出の添字で持ち、文章は持たない（コーパスは配れない）。
// ページごとに、正解の段落のうち：推定の1つの段落とちょうど同じ字（exact）、どちらとも言える切れ目でつながる正解の段落を
// まとめた推定と同じ（open。別の読み方として合っている）、推定の2つ以上の段落に分かれた（split）、推定の段落がほかの
// 正解の段落の字も含む（merged）を数え、行（読み手の行の分け方がそろった段落のもの）も同じに数えて、
// test/corpus/layout-reading.tsv の基準と比べる。変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test layout-reading
// ここでは読み手（モデル）を呼ばない。正解のファイルと、コーパスのページだけを使う。
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, TextExtractor, layoutText, loadPredefined } from "../src";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { breakScore, digestOf, indices, labelName, labelsDir, score, type PageLabels } from "./helpers/reading";
import { pageBounds } from "./helpers/structure";

const baselinePath = fileURLToPath(new URL("./corpus/layout-reading.tsv", import.meta.url));
const HEADER = "file\tpage\tread\tparagraphs\topen-breaks\texact\topen\tsplit\tmerged\tlines\tline-exact\tbreaks\twrong\tflagged\tflagged-wrong\treach\treach-all";

describe("line and paragraph inference against what a reader of the page sees", () => {
  it("matches the readers' paragraphs and lines as recorded", async () => {
    await loadPredefined("all");
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const rows: string[] = [];
    const total = { paragraphs: 0, right: 0 };
    for (const name of readdirSync(labelsDir).filter((f) => f.endsWith(".json")).sort()) {
      const labels = JSON.parse(readFileSync(join(labelsDir, name), "utf8")) as PageLabels;
      expect(labelName(labels.file, labels.page), name).toBe(name);
      const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, labels.file))), { password: pw.get(labels.file) ?? "" });
      const page = doc.getPages()[labels.page - 1]!;
      const { chars, shapes } = new TextExtractor(doc).page(page.dict);
      // 正解は字の添字で持つ：抽出する字の数・順・位置が変わったら使えない（読み直して作り直す）
      expect([chars.length, digestOf(chars)], `${name}: 抽出が変わった`).toEqual([labels.chars, labels.digest]);
      const seen = new Set<number>();
      for (const p of labels.paragraphs)
        for (const l of p.lines)
          for (const c of indices(l)) {
            expect(c >= 0 && c < chars.length && !seen.has(c), `${name}: character ${c} in two lines or out of range`).toBe(true);
            seen.add(c);
          }
      expect(seen.size, name).toBe(labels.covered[0]);
      for (const [a, b, votes] of labels.links) expect(a < b && b < labels.paragraphs.length && votes.length === labels.readers.length, `${name}: link ${a}-${b}`).toBe(true);
      const layout = layoutText(chars, { bounds: pageBounds(doc, page.dict), shapes });
      const s = score(layout, labels);
      const b = breakScore(layout, labels);
      rows.push(
        [labels.file, labels.page, `${labels.covered[0]}/${labels.covered[1]}`, s.paragraphs, labels.links.length, s.exact, s.open, s.split, s.merged, s.lines, s.lineExact, b.breaks, b.wrong, b.flagged, b.flaggedWrong, b.reach, b.reachAll].join("\t"),
      );
      total.paragraphs += s.paragraphs;
      total.right += s.exact + s.open;
    }
    const text = `${[HEADER, ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(rows.length).toBeGreaterThan(15);
    expect(total.right / total.paragraphs).toBeGreaterThan(0.5);
    expect(text).toBe(readFileSync(baselinePath, "utf8"));
  }, 600_000);
});
