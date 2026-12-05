// Type 2 の charstring の実行（src/font/type2.ts）を、fontTools（独立した実装）と突き合わせる。gate でだけ走る。
// コーパスのすべての CFF のプログラム（FontFile3 の Type1C・CIDFontType0C と、OpenType の CFF 表）のすべてのグリフで、
// 輪郭（絶対座標の線・曲線。数は 1000 倍して丸めた整数）と送り幅が fontTools の T2CharString.draw と同じであること。
// どちらも読めないグリフは、どちらも "error"。サブルーチンを展開した charstring を実行し直しても同じ輪郭になること。
// さらに、字形の書き足し（src/font/cff-write.ts）：FontFile3 の CFF のそれぞれに、そのフォントのグリフ 1 の写しを
// 新しい名前（CID）で書き足すと、前からのグリフの輪郭・送り幅は1つも変わらず、足したグリフは写したグリフと同じで、
// fontTools もそう読む（書き足せないのは、グリフの数が上限のフォント・壊れた DICT のフォントだけ）。
// 食い違うプログラムは、理由を確かめてから基準 test/corpus/cff-outlines.tsv に残す：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test cff-outlines
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, PdfError, PdfStream, appendCffGlyphs, parseCff, parseSfnt, runType2, type Cff } from "../src";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { fontToolsDump, type DumpFont } from "./helpers/font-compare";

const baselinePath = fileURLToPath(new URL("corpus/cff-outlines.tsv", import.meta.url));

/** 1000 倍して、ちょうど半分なら偶数へ丸めた整数（Python の round と同じ。同じ double から同じ値になる） */
const num = (v: number) => {
  const s = v * 1000;
  const f = Math.floor(s);
  const d = s - f;
  const r = d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1;
  return String(r === 0 ? 0 : r);
};

/** fontTools と同じ形の行：gid:幅:輪郭 */
export function outlineLines(cff: Cff): string[] {
  const names = cff.glyphNames;
  return cff.charStrings.map((cs, gid) => {
    try {
      const p = cff.privates[cff.fdOf(gid)] ?? { localSubrs: [], defaultWidthX: 0, nominalWidthX: 0 };
      const g = runType2(cs, { localSubrs: p.localSubrs, globalSubrs: cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX });
      // 展開した charstring（サブルーチンなし・幅の数なし）を実行し直すと、同じ輪郭（字形を別のフォントに写すのに使う）
      const again = runType2(g.flat, { localSubrs: [], globalSubrs: [], nominalWidthX: 0, defaultWidthX: g.width });
      if (JSON.stringify(again.path) !== JSON.stringify(g.path) || again.width !== g.width) return `${gid}:flat differs`;
      const ops = g.path.map((s) => (s.op === "move" ? `M ${num(s.x)} ${num(s.y)}` : s.op === "line" ? `L ${num(s.x)} ${num(s.y)}` : `C ${[s.x1, s.y1, s.x2, s.y2, s.x, s.y].map(num).join(" ")}`));
      return `${gid}:${num(g.width)}:${ops.join(" ")}`;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      void names;
      return `${gid}:error`;
    }
  });
}

const digest = (lines: string[]) => ({ count: lines.length, hash: createHash("sha1").update(lines.join("\n")).digest("hex") });

describe("Type 2 charstrings of the pdf.js corpus", () => {
  it("draw the same outlines and widths as fontTools", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const pw = passwords();
    const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort();
    const paths = files.map((f) => join(pdfDir, f));
    const dumped = fontToolsDump(paths, (p) => pw.get(p.slice(pdfDir.length + 1)) ?? "", ["--outlines"]);
    const rows: string[] = [];
    let compared = 0;
    let glyphs = 0;
    for (const file of files) {
      const fonts = dumped.get(join(pdfDir, file));
      if (!fonts) continue;
      const cffs = fonts.filter((f: DumpFont) => (f.kind === "cff" && f.outlines) || f.cff?.outlines);
      if (cffs.length === 0) continue;
      let doc: PdfDocument;
      try {
        doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password: pw.get(file) ?? "" });
      } catch (e) {
        if (e instanceof PdfError) continue;
        throw e;
      }
      for (const f of cffs) {
        const theirs = (f.kind === "cff" ? f.outlines : f.cff!.outlines)!;
        let cff: Cff;
        try {
          const stream = doc.getObject(f.ref[0], f.ref[1]);
          if (!(stream instanceof PdfStream)) throw new PdfError("not a stream");
          const data = doc.decodeStream(stream);
          if (f.kind === "cff") cff = parseCff(data);
          else {
            const table = parseSfnt(data).table("CFF ");
            if (!table) throw new PdfError("no CFF table");
            cff = parseCff(table);
          }
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          rows.push(`${file}\t${f.ref.join(" ")}\tnot read: ${e.message}`);
          continue;
        }
        const lines = outlineLines(cff);
        const ours = digest(lines);
        compared++;
        glyphs += lines.length;
        if (ours.count !== theirs.count || ours.hash !== theirs.hash) rows.push(`${file}\t${f.ref.join(" ")}\t${ours.count} glyphs; differs from fontTools`);
      }
    }
    // 字形の書き足し
    const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-cff-"));
    const appended: { path: string; lines: string[] }[] = [];
    try {
      for (const file of files) {
        const fonts = dumped.get(join(pdfDir, file));
        const programs = (fonts ?? []).filter((f: DumpFont) => f.kind === "cff" && f.outlines);
        if (programs.length === 0) continue;
        const doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password: pw.get(file) ?? "" });
        for (const f of programs) {
          const data = doc.decodeStream(doc.getObject(f.ref[0], f.ref[1]) as PdfStream);
          const cff = parseCff(data);
          const before = outlineLines(cff);
          const gid = Math.min(cff.numGlyphs - 1, 1);
          const where = `${file}\t${f.ref.join(" ")}`;
          let out: Uint8Array;
          try {
            out = appendCffGlyphs(data, [cff.ros ? { source: cff, gid, cid: Math.max(...cff.cids!) + 1 } : { source: cff, gid, name: "zzAdded.x" }]).data;
          } catch (e) {
            if (!(e instanceof PdfError)) throw e;
            rows.push(`${where}\tnot extended: ${e.message}`);
            continue;
          }
          const lines = outlineLines(parseCff(out));
          const strip = (l: string) => l.slice(l.indexOf(":") + 1);
          if (lines.length !== before.length + 1 || lines.slice(0, before.length).some((l, i) => l !== before[i])) rows.push(`${where}\tthe old glyphs changed after adding one`);
          else if (strip(lines[before.length]!) !== strip(before[gid]!)) rows.push(`${where}\tthe added glyph differs from its source`);
          const path = join(tmp, `${appended.length}.cff`);
          writeFileSync(path, out);
          appended.push({ path, lines });
        }
      }
      const theirs = fontToolsDump(appended.map((a) => a.path), () => "", ["--outlines", "--raw"]);
      for (const a of appended) {
        const t = theirs.get(a.path)?.[0]?.outlines;
        const ours = digest(a.lines);
        if (!t || t.count !== ours.count || t.hash !== ours.hash) rows.push(`${a.path.slice(tmp.length + 1)}\tfontTools reads the extended program differently`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    expect(appended.length).toBeGreaterThan(200);
    const text = `${["file\tprogram\tdifference", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(compared).toBeGreaterThan(200);
    expect(glyphs).toBeGreaterThan(10000);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 1_800_000);
});
