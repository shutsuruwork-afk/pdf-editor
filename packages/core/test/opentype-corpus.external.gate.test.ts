// CFF の輪郭の OpenType（OTTO）のプログラムへの書き足し（src/font/opentype-write.ts）を、実在のPDFのコーパスで確かめる。
// gate でだけ走る。fontTools（test/tools/opentype_check.py）で、こちらと別に読んで確かめる：
// 1. コーパス（pdf.js と対象の文書）にある OpenType のプログラムのすべてに、同梱の書体（Arimo）の Q と g を書き足し、
//    前からの字形（輪郭と送り幅）が変わらないこと、字形の数・寸法の表がそろうこと、書き足した字形の送り幅と範囲が
//    こちらの読みと同じこと、fontTools で書き直せること。
// 2. 対象の文書で、OpenType を埋め込んだ合成フォントの行に、書体にない英字を2つ打つ（似た書体から）。打てること、
//    読み直した字が合うこと、書き足したプログラムが 1 と同じ確かめを通ること。
// 結果を基準 test/corpus/opentype.tsv と比べる。変わったら、理由を確かめてから基準を更新する：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test opentype-corpus
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DocumentEditor,
  PdfDict,
  PdfDocument,
  PdfError,
  PdfName,
  PdfStream,
  SimilarFont,
  appendOpenTypeGlyphs,
  parseCff,
  parseSfnt,
  runType2,
  similarSignature,
  trueTypeGlyphOutline,
  type CffGlyphToAdd,
} from "../src";
import { documentsDir, fontsDir, passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";

const baselinePath = fileURLToPath(new URL("corpus/opentype.tsv", import.meta.url));
const tool = fileURLToPath(new URL("tools/opentype_check.py", import.meta.url));

interface Check {
  readonly before: string;
  readonly error?: string;
  readonly glyphs?: [number, number];
  readonly hmtx?: number;
  readonly cff?: number;
  readonly old?: boolean;
  readonly new?: [number, number[] | null][];
}

/** fontTools で、書き足す前と後のプログラムの組を確かめる */
function check(pairs: readonly (readonly [string, string])[]): Map<string, Check> {
  const r = spawnSync(process.env.PDF_EDITOR_PYTHON ?? "python3", [tool], { input: pairs.map((p) => p.join("\t")).join("\n"), maxBuffer: 1 << 28, timeout: 1_800_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`opentype_check.py failed: ${r.stderr.toString().slice(0, 2000)}`);
  return new Map(
    r.stdout
      .toString()
      .trim()
      .split("\n")
      .filter((l) => l)
      .map((l) => JSON.parse(l) as Check)
      .map((c) => [c.before, c] as const),
  );
}

/** 書き足した字形の、こちらの読み（送り幅と、輪郭の点の範囲。フォントの単位） */
function ours(data: Uint8Array, gids: readonly number[]): [number, number[] | null][] {
  const sfnt = parseSfnt(data);
  const cff = parseCff(sfnt.table("CFF ")!);
  return gids.map((gid) => {
    const scale = (cff.fontMatrices[cff.fdOf(gid)] ?? cff.fontMatrix)[0]! * sfnt.unitsPerEm;
    const p = cff.privates[cff.fdOf(gid)]!;
    const run = runType2(cff.charStrings[gid]!, { localSubrs: p.localSubrs, globalSubrs: cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX });
    const xs = run.path.flatMap((s) => (s.op === "curve" ? [s.x1, s.x2, s.x] : [s.x])).map((v) => v * scale);
    const ys = run.path.flatMap((s) => (s.op === "curve" ? [s.y1, s.y2, s.y] : [s.y])).map((v) => v * scale);
    return [sfnt.advance(gid)!, xs.length ? [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(Math.round) : null];
  });
}

/** fontTools の確かめの結果（"ok"、または合わない点） */
function verdict(c: Check | undefined, n: number, added: number, expected: [number, number[] | null][]): string {
  if (!c) return "fontTools: no result";
  if (c.error) return `fontTools: ${c.error}`;
  const problems: string[] = [];
  if (c.glyphs![0] !== n || c.glyphs![1] !== n + added || c.hmtx !== n + added || c.cff !== n + added) problems.push(`counts ${JSON.stringify([c.glyphs, c.hmtx, c.cff])}`);
  if (!c.old) problems.push("earlier glyphs changed");
  c.new!.forEach(([advance, bounds], i) => {
    const [a, b] = expected[i]!;
    // 範囲：fontTools は曲線の極値、こちらは制御点まで（制御点の外の膨らみの分だけ、こちらが広い）
    const inside = !bounds || !b || (b[0]! <= bounds[0]! + 1 && b[1]! <= bounds[1]! + 1 && b[2]! >= bounds[2]! - 1 && b[3]! >= bounds[3]! - 1);
    if (advance !== a || !inside) problems.push(`glyph ${n + i}: fontTools ${advance} ${JSON.stringify(bounds)}, ours ${a} ${JSON.stringify(b)}`);
  });
  return problems.length === 0 ? "ok" : problems.join("; ");
}

const files = () => [
  ...readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort().map((f) => ({ name: f, path: join(pdfDir, f) })),
  ...(existsSync(documentsDir) ? readdirSync(documentsDir).filter((f) => f.endsWith(".pdf")).sort().map((f) => ({ name: `doc:${f}`, path: join(documentsDir, f) })) : []),
];

const open = (path: string, password: string): PdfDocument | null => {
  try {
    return PdfDocument.load(new Uint8Array(readFileSync(path)), { password });
  } catch (e) {
    if (e instanceof PdfError) return null;
    throw e;
  }
};

describe("CFF OpenType programs in the corpus", () => {
  it("take new glyphs that fontTools reads as ours, leaving the earlier ones as they were", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const arimo = parseSfnt(new Uint8Array(readFileSync(join(fontsDir, "arimo", "Arimo[wght].ttf"))));
    const cmap = arimo.cmaps.find((c) => c.platform === 3 && c.encoding === 1)!;
    const shapes = ["Q", "g"].map((ch) => trueTypeGlyphOutline(arimo, cmap.glyph(ch.codePointAt(0)!)));
    const pw = passwords();
    const dir = mkdtempSync(join(tmpdir(), "opentype-"));
    const rows: string[] = [];
    try {
      const seen = new Set<string>();
      const pending: { row: string; before: string; after: string; n: number; expected: [number, number[] | null][] }[] = [];
      for (const file of files()) {
        const doc = open(file.path, pw.get(file.name) ?? "");
        if (!doc) continue;
        for (const [num, gen] of doc.reachableObjects()) {
          const d = doc.getObject(num, gen);
          if (!(d instanceof PdfDict) || !(doc.resolve(d.get("Type")) instanceof PdfName) || (doc.resolve(d.get("Type")) as PdfName).name !== "FontDescriptor") continue;
          for (const key of ["FontFile2", "FontFile3"]) {
            const s = doc.resolve(d.get(key));
            if (!(s instanceof PdfStream)) continue;
            let data: Uint8Array;
            try {
              data = doc.decodeStream(s);
            } catch (e) {
              if (e instanceof PdfError) continue;
              throw e;
            }
            if (String.fromCharCode(...data.subarray(0, 4)) !== "OTTO") continue;
            const hash = createHash("sha1").update(data).digest("hex");
            if (seen.has(hash)) continue;
            seen.add(hash);
            const fontName = doc.resolve(d.get("FontName"));
            const where = `${file.name}\t${num} ${gen}\t${fontName instanceof PdfName ? fontName.name : "?"}`;
            let n = 0;
            let keyed = "?";
            let glyphs: CffGlyphToAdd[];
            try {
              const sfnt = parseSfnt(data);
              const cff = parseCff(sfnt.table("CFF ")!);
              n = cff.charStrings.length;
              keyed = cff.ros ? "CID-keyed" : "name-keyed";
              const top = cff.cids ? Math.max(0, ...cff.cids) : 0;
              glyphs = shapes.map((outline, i) => (cff.ros ? { outline, cid: top + 1 + i } : { outline, name: `added.${i}` }));
            } catch (e) {
              if (!(e instanceof PdfError)) throw e;
              rows.push(`${where}\t${keyed}\tnot read: ${e.message}`);
              continue;
            }
            let after: Uint8Array;
            let gids: readonly number[];
            try {
              const r = appendOpenTypeGlyphs(data, glyphs);
              after = r.data;
              gids = r.gids;
            } catch (e) {
              if (!(e instanceof PdfError)) throw e;
              rows.push(`${where}\t${keyed}\trefused: ${e.message}`);
              continue;
            }
            const before = join(dir, `${hash}.otf`);
            const afterPath = join(dir, `${hash}.after.otf`);
            writeFileSync(before, data);
            writeFileSync(afterPath, after);
            pending.push({ row: `${where}\t${keyed}\t${n}→${n + glyphs.length}`, before, after: afterPath, n, expected: ours(after, gids) });
          }
        }
      }
      const checked = check(pending.map((p) => [p.before, p.after] as const));
      for (const p of pending) rows.push(`${p.row}\t${verdict(checked.get(p.before), p.n, 2, p.expected)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const text = `${["file\tdescriptor\tfont\tcff\tresult", ...rows.sort()].join("\n")}\n`;
    const baseline = baselinePath.replace(/\.tsv$/, "-programs.tsv");
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baseline, text);
    expect(rows.filter((r) => r.endsWith("\tok")).length).toBeGreaterThan(10);
    expect(text).toBe(existsSync(baseline) ? readFileSync(baseline, "utf8") : "");
  }, 3_600_000);

  it("in the target documents, take characters typed into the lines of their OpenType CID fonts", () => {
    if (!existsSync(documentsDir)) return;
    const similar = readdirSync(fontsDir)
      .sort()
      .flatMap((d) => readdirSync(join(fontsDir, d)).filter((f) => f.endsWith(".ttf")).sort().map((f) => ({ id: `${d}/${f}`, name: f.replace(/\.ttf$/, ""), data: new Uint8Array(readFileSync(join(fontsDir, d, f))) })));
    const index = similar.map((f) => similarSignature(new SimilarFont(f.id, f.name, parseSfnt(f.data))));
    const rows: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "opentype-edit-"));
    const pending: { row: string; before: string; after: string; n: number; expected: [number, number[] | null][] }[] = [];
    try {
      for (const f of readdirSync(documentsDir).filter((x) => x.endsWith(".pdf")).sort()) {
        const doc = open(join(documentsDir, f), "");
        if (!doc) continue;
        const editor = new DocumentEditor(doc);
        editor.setSimilarIndex(index);
        const page = editor.page(0);
        // 最初のページの、OpenType を埋め込んだ合成フォントで始まる、いちばん長い行
        const programOf = (font: (typeof page.text.chars)[number]["font"]) => (font.cff && !font.type1 && !font.trueType ? font.cff.cff : null);
        let best = -1;
        page.lines.forEach((l, i) => {
          const font = page.text.chars[l.line.chars[0] ?? -1]?.font;
          if (l.locked || !font || !programOf(font) || !font.name || l.line.chars.length < 10) return;
          const descriptorProgram = otto(doc, font.name);
          if (!descriptorProgram) return;
          if (best < 0 || l.line.chars.length > page.lines[best]!.line.chars.length) best = i;
        });
        if (best < 0) continue;
        const font = page.text.chars[page.lines[best]!.line.chars[0]!]!.font;
        const before = otto(doc, font.name)!;
        const encoder = editor.encoders.of(font);
        const typed = [..."QZXqzxjJKV"].filter((c) => encoder.encode(c) === null).slice(0, 2);
        const results: string[] = [];
        for (const ch of typed) {
          const at = editor.page(0).lines[best]!;
          const end = at.elements.length;
          let r = editor.page(0).replace(best, { from: end, to: end, text: ch }, { similar: true, anchor: "start" });
          for (let k = 0; k < 4 && !r.changed && (r.wantedSimilar?.length ?? 0) > 0; k++) {
            for (const w of r.wantedSimilar!) {
              const s = similar.find((x) => x.id === w.split("#")[0]);
              if (s) editor.addSimilarFont(s.id, s.name, s.data);
            }
            r = editor.page(0).replace(best, { from: end, to: end, text: ch }, { similar: true, anchor: "start" });
          }
          results.push(r.changed ? `${ch}:${r.similar?.[0]?.typeface ?? "same typeface"}` : `${ch}:refused`);
        }
        const reread = PdfDocument.load(doc.rewrite());
        const text = new DocumentEditor(reread).page(0).text.chars.map((c) => c.text).join("");
        const missing = typed.filter((c) => !text.includes(c));
        const after = otto(reread, font.name);
        const row = `doc:${f}\t${font.name}\t${results.join(" ")}\t${missing.length ? `not read back: ${missing.join("")}` : "read back"}`;
        if (!after || after.length === before.length) {
          rows.push(`${row}\tprogram unchanged`);
          continue;
        }
        const n = parseCff(parseSfnt(before).table("CFF ")!).charStrings.length;
        const total = parseCff(parseSfnt(after).table("CFF ")!).charStrings.length;
        const hash = createHash("sha1").update(before).digest("hex");
        writeFileSync(join(dir, `${hash}.otf`), before);
        writeFileSync(join(dir, `${hash}.after.otf`), after);
        pending.push({ row, before: join(dir, `${hash}.otf`), after: join(dir, `${hash}.after.otf`), n, expected: ours(after, Array.from({ length: total - n }, (_, i) => n + i)) });
      }
      const checked = check(pending.map((p) => [p.before, p.after] as const));
      for (const p of pending) rows.push(`${p.row}\t${verdict(checked.get(p.before), p.n, p.expected.length, p.expected)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const text = `${["file\tfont\ttyped\ttext\tprogram", ...rows.sort()].join("\n")}\n`;
    const baseline = baselinePath.replace(/\.tsv$/, "-documents.tsv");
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baseline, text);
    expect(rows.filter((r) => r.endsWith("\tok") && r.includes("\tread back\t")).length).toBeGreaterThan(5);
    expect(text).toBe(existsSync(baseline) ? readFileSync(baseline, "utf8") : "");
  }, 3_600_000);
});

/** 文書の、名前が name の合成フォントの、OpenType のプログラム（なければ null） */
function otto(doc: PdfDocument, name: string): Uint8Array | null {
  for (const [num, gen] of doc.reachableObjects()) {
    const d = doc.getObject(num, gen);
    if (!(d instanceof PdfDict)) continue;
    const t = doc.resolve(d.get("Type"));
    const fontName = doc.resolve(d.get("FontName"));
    if (!(t instanceof PdfName) || t.name !== "FontDescriptor" || !(fontName instanceof PdfName) || fontName.name !== name) continue;
    for (const key of ["FontFile2", "FontFile3"]) {
      const s = doc.resolve(d.get(key));
      if (!(s instanceof PdfStream)) continue;
      const data = doc.decodeStream(s);
      if (String.fromCharCode(...data.subarray(0, 4)) === "OTTO") return data;
    }
  }
  return null;
}
