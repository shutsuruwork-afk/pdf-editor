// TrueType の輪郭の読み取り（src/font/outline.ts の trueTypePath）を、fontTools（独立した実装）と突き合わせる。gate でだけ走る。
// コーパスのすべての TrueType のプログラム（FontFile2 と、glyf のある OpenType）のすべてのグリフで、輪郭（続く off-curve の
// 点の間の中点で分けた2次・線。合成グリフは部品を変換して重ねる。glyf の座標のまま。数は 1000 倍して偶数へ丸めた整数）が、
// fontTools の BasePen が分けたものと同じであること。描くときのずらし（左の余白に左端を合わせる）は、fontTools が合成グリフを
// ずらさない（FreeType・Acrobat はずらす）ので、ここでは比べず、poppler の描画で確かめる（truetype-shift）。食い違うプログラムは、理由を確かめてから基準 test/corpus/truetype-outlines.tsv に残す：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test truetype-outlines
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfError, PdfStream, glyfPresence, parseSfnt, trueTypeOutline, trueTypePath, trueTypeRawPath, type OutlineSegment, type Sfnt } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { fontToolsDump } from "./helpers/font-compare";
import { trueTypeLines } from "./helpers/outline-lines";

const baselinePath = fileURLToPath(new URL("corpus/truetype-outlines.tsv", import.meta.url));

const digest = (lines: string[]) => ({ count: lines.length, hash: createHash("sha1").update(lines.join("\n")).digest("hex") });

describe("TrueType outlines of the pdf.js corpus", () => {
  it("are read as fontTools reads them", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort();
    const dumped = fontToolsDump(files.map((f) => join(pdfDir, f)), (p) => pw.get(p.slice(pdfDir.length + 1)) ?? "", ["--tt-outlines"]);
    const rows: string[] = [];
    const mismatched: { file: string; ref: readonly number[]; lines: string[] }[] = [];
    let compared = 0;
    let glyphs = 0;
    for (const file of files) {
      const fonts = (dumped.get(join(pdfDir, file)) ?? []).filter((f) => f.ttOutlines);
      if (fonts.length === 0) continue;
      const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password: pw.get(file) ?? "" });
      for (const f of fonts) {
        let sfnt: Sfnt;
        try {
          sfnt = parseSfnt(doc.decodeStream(doc.getObject(f.ref[0], f.ref[1]) as PdfStream));
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          rows.push(`${file}\t${f.ref.join(" ")}\tnot read: ${e.message}`);
          continue;
        }
        const lines = trueTypeLines(sfnt);
        const ours = digest(lines);
        compared++;
        glyphs += lines.length;
        const theirs = f.ttOutlines!;
        if (ours.count !== theirs.count || ours.hash !== theirs.hash) mismatched.push({ file, ref: f.ref, lines });
      }
    }
    // 食い違うプログラムは、グリフごとに：どちらかが読めないグリフ（読み方の寛容さの違い）と、輪郭の違うグリフを分けて数える
    if (mismatched.length > 0) {
      const detail = fontToolsDump([...new Set(mismatched.map((m) => join(pdfDir, m.file)))], (p) => pw.get(p.slice(pdfDir.length + 1)) ?? "", ["--tt-outlines", "--detail"]);
      for (const m of mismatched) {
        const theirs = (detail.get(join(pdfDir, m.file)) ?? []).find((f) => f.ref[0] === m.ref[0] && f.ref[1] === m.ref[1])?.ttOutlines as unknown as string[] | undefined;
        let errors = 0;
        let differ = 0;
        m.lines.forEach((l, i) => {
          const t = theirs?.[i];
          if (t === l) return;
          if (t === undefined || l.endsWith(":error") || t.endsWith(":error")) errors++;
          else differ++;
        });
        rows.push(`${m.file}\t${m.ref.join(" ")}\t${differ} glyphs differ, ${errors} read by only one`);
      }
    }
    const text = `${["file\tprogram\tdifference", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(compared).toBeGreaterThan(300);
    expect(glyphs).toBeGreaterThan(20000);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 1_800_000);

  it("are drawn where poppler draws the glyph (the left side bearing shift)", () => {
    // 左の余白と左端の違うグリフを、フォントの字として poppler で描いたものと、trueTypePath の輪郭を塗ったものとで、
    // インクの左端が1画素（300 dpi、字の大きさ 300pt）以内で同じ。ずらさない輪郭なら、ずれの分だけ離れる
    const pw = passwords();
    const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-tt-"));
    const failures: string[] = [];
    let checked = 0;
    let composite = 0;
    const ink = (path: string): number => {
      const data = readFileSync(path);
      const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(data.subarray(0, 40).toString("latin1"))!;
      const w = Number(m[1]);
      const h = Number(m[2]);
      const at = m[0].length;
      for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) if (data[at + (y * w + x) * 3]! < 128) return x;
      return -1;
    };
    try {
      for (const file of readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort()) {
        let doc: PdfDocument;
        try {
          doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password: pw.get(file) ?? "" });
        } catch (e) {
          if (e instanceof PdfError) continue;
          throw e;
        }
        for (const [num, gen] of doc.reachableObjects()) {
          const d = doc.getObject(num, gen);
          const stream = d instanceof PdfDict ? doc.resolve(d.get("FontFile2")) : null;
          if (!(stream instanceof PdfStream)) continue;
          let data: Uint8Array;
          let sfnt: Sfnt;
          try {
            data = doc.decodeStream(stream);
            sfnt = parseSfnt(data);
          } catch (e) {
            if (e instanceof PdfError) continue;
            throw e;
          }
          // ずれるグリフ（合成グリフを先に）
          let chosen: { gid: number; path: OutlineSegment[]; dx: number } | null = null;
          const present = glyfPresence(sfnt);
          for (let gid = 1; gid < Math.min(sfnt.numGlyphs, 4000) && !(chosen && chosen.dx !== 0 && isComposite(sfnt, chosen.gid)); gid++) {
            if (present?.(gid) !== "present") continue;
            let path: OutlineSegment[];
            let raw: OutlineSegment[];
            try {
              path = trueTypePath(sfnt, gid);
              raw = trueTypeRawPath(sfnt, gid);
            } catch (e) {
              if (e instanceof PdfError) continue;
              throw e;
            }
            const dx = path.length > 0 && raw.length > 0 ? path[0]!.x - raw[0]!.x : 0;
            if (Math.abs(dx) * (300 / sfnt.unitsPerEm) * (300 / 72) < 3) continue;
            if (!chosen || (!isComposite(sfnt, chosen.gid) && isComposite(sfnt, gid))) chosen = { gid, path, dx };
          }
          if (!chosen) continue;
          const size = 300;
          const k = size / sfnt.unitsPerEm;
          const [ox, oy] = [60, 120];
          let ops = "";
          let [cx, cy] = [0, 0];
          const X = (x: number) => (ox + x * k).toFixed(4);
          const Y = (y: number) => (oy + y * k).toFixed(4);
          for (const g of chosen.path) {
            if (g.op === "move") ops += `${ops ? "h " : ""}${X(g.x)} ${Y(g.y)} m `;
            else if (g.op === "line") ops += `${X(g.x)} ${Y(g.y)} l `;
            else if (g.op === "quad") ops += `${X(cx + (2 / 3) * (g.x1 - cx))} ${Y(cy + (2 / 3) * (g.y1 - cy))} ${X(g.x + (2 / 3) * (g.x1 - g.x))} ${Y(g.y + (2 / 3) * (g.y1 - g.y))} ${X(g.x)} ${Y(g.y)} c `;
            else ops += `${X(g.x1)} ${Y(g.y1)} ${X(g.x2)} ${Y(g.y2)} ${X(g.x)} ${Y(g.y)} c `;
            [cx, cy] = [g.x, g.y];
          }
          const b = new PdfBuilder();
          b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
          b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
          b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 600] /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>");
          b.obj(4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 600] /Contents 6 0 R >>");
          b.stream(5, "", enc(`BT /F1 ${size} Tf ${ox} ${oy} Td <${chosen.gid.toString(16).padStart(4, "0")}> Tj ET`));
          b.stream(6, "", enc(`${ops}h f`));
          b.obj(7, "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [8 0 R] >>");
          b.obj(8, "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 9 0 R /DW 1000 /CIDToGIDMap /Identity >>");
          b.obj(9, "<< /Type /FontDescriptor /FontName /X /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 10 0 R >>");
          b.stream(10, `/Length1 ${data.length}`, data);
          b.xrefTable("<< /Size 11 /Root 1 0 R >>");
          const pdf = join(tmp, "shift.pdf");
          writeFileSync(pdf, b.bytes());
          for (const f of readdirSync(tmp)) if (f.endsWith(".ppm")) rmSync(join(tmp, f));
          spawnSync("pdftoppm", ["-r", "300", pdf, join(tmp, "p")], { timeout: 60_000 });
          const pages = readdirSync(tmp).filter((f) => f.endsWith(".ppm")).sort();
          if (pages.length !== 2) continue;
          const text = ink(join(tmp, pages[0]!));
          const ours = ink(join(tmp, pages[1]!));
          checked++;
          if (isComposite(sfnt, chosen.gid)) composite++;
          if (text < 0 || ours < 0 || Math.abs(text - ours) > 1) failures.push(`${file} ${num} glyph ${chosen.gid}: poppler draws at ${text}, the outline at ${ours} (shift ${chosen.dx})`);
        }
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    expect(`${failures.length} 件の失敗\n${failures.slice(0, 20).join("\n")}`).toBe("0 件の失敗\n");
    // コーパスで 38 のプログラム（うち合成グリフ 14）
    expect(checked).toBeGreaterThan(30);
    expect(composite).toBeGreaterThan(10);
  }, 1_800_000);
});

/** 合成グリフか（glyf の見出しの輪郭の数が負） */
function isComposite(sfnt: Sfnt, gid: number): boolean {
  try {
    return trueTypeOutline(sfnt, gid).kind === "composite";
  } catch (e) {
    if (e instanceof PdfError) return false;
    throw e;
  }
}
