// 形式をまたいだ字形の書き足し（src/font/outline.ts・truetype-write.ts・cff-write.ts・type1-write.ts）を、コーパスの実在のフォントで
// 確かめる。gate でだけ走る。fontTools（PDF_EDITOR_PYTHON）と poppler-utils（pdftoppm）が要る。
//
// コーパスの TrueType のプログラム（FontFile2）それぞれに CFF のプログラム（FontFile3 の Type1C・CIDFontType0C）の
// グリフ（曲線の多いもの）を、CFF と Type 1（FontFile）のプログラムそれぞれに TrueType のグリフ（左の余白と左端の違う
// 合成グリフを先に）を書き足して：
// 1. 前からのグリフは1つも変わらない（こちらの読み取り）。
// 2. fontTools が新しいプログラムを読めて、すべてのグリフの輪郭がこちらの読み取りと同じ（元のプログラムを fontTools が
//    読めない・読み方が違うときは、そう分けて残す）。
// 3. 足したグリフの形は写した字形と許容の内（TrueType：近似の 1/2000 em と座標の丸め。CFF・Type 1：座標の丸め）、
//    送り幅は丸めの内。
// 4. poppler が新しいプログラムで描く字（大きく）のインクは、写した字形を塗ったものと、上下左右の端が1画素以内で同じ
//    （Type 1 の傾いた・横に縮めた FontMatrix は、ほかの字と同じに新しい字にもかかる：塗る見本にも同じ傾き・倍率を）。
// 書き足せない・食い違うものは、理由を確かめてから基準 test/corpus/cross-format.tsv に残す：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test cross-format
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PdfDict,
  PdfDocument,
  PdfError,
  PdfName,
  PdfStream,
  QUADRATIC_TOLERANCE,
  appendCffGlyphs,
  appendTrueTypeGlyphs,
  cffGlyphOutline,
  cffPresence,
  glyfPresence,
  outlineDistance,
  parseCff,
  parseSfnt,
  trueTypeGlyphOutline,
  trueTypeOutline,
  trueTypeRawPath,
  appendType1Glyphs,
  parseType1,
  type1GlyphOutline,
  type Type1Program,
  type Cff,
  type GlyphOutline,
  type Sfnt,
} from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { passwords, pdfDir, pdfjs, sources } from "./helpers/corpus";
import { fontToolsDump } from "./helpers/font-compare";
import { outlineLines, trueTypeLines, type1Lines } from "./helpers/outline-lines";

const baselinePath = fileURLToPath(new URL("corpus/cross-format.tsv", import.meta.url));
const digest = (lines: string[]) => ({ count: lines.length, hash: createHash("sha1").update(lines.join("\n")).digest("hex") });

interface Program {
  readonly where: string;
  readonly data: Uint8Array;
  /** Type 1：ストリームの /Length1・/Length2 */
  readonly lengths?: { readonly length1?: number; readonly length2?: number };
}

/** コーパスのフォントのプログラム（同じバイト列は1つ） */
function programs(): { trueType: Program[]; cff: Program[]; type1: Program[] } {
  const pw = passwords();
  const seen = new Set<string>();
  const trueType: Program[] = [];
  const cff: Program[] = [];
  const type1: Program[] = [];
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
      if (!(d instanceof PdfDict)) continue;
      const ff1 = doc.resolve(d.get("FontFile"));
      if (ff1 instanceof PdfStream) {
        try {
          const data = doc.decodeStream(ff1);
          const key = createHash("sha1").update(data).digest("hex");
          const n = (k: string) => {
            const v = doc.resolve(ff1.dict.get(k));
            return typeof v === "number" ? v : undefined;
          };
          if (!seen.has(key)) type1.push({ where: `${file}\t${num} ${gen}`, data, lengths: { length1: n("Length1"), length2: n("Length2") } });
          seen.add(key);
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
        }
        continue;
      }
      const ff2 = doc.resolve(d.get("FontFile2"));
      const ff3 = doc.resolve(d.get("FontFile3"));
      const stream = ff2 instanceof PdfStream ? ff2 : ff3 instanceof PdfStream ? ff3 : null;
      if (!stream) continue;
      const subtype = stream === ff3 ? doc.resolve(stream.dict.get("Subtype")) : null;
      if (stream === ff3 && !(subtype instanceof PdfName && (subtype.name === "Type1C" || subtype.name === "CIDFontType0C"))) continue;
      let data: Uint8Array;
      try {
        data = doc.decodeStream(stream);
      } catch (e) {
        if (e instanceof PdfError) continue;
        throw e;
      }
      const key = createHash("sha1").update(data).digest("hex");
      if (seen.has(key)) continue;
      seen.add(key);
      (stream === ff2 ? trueType : cff).push({ where: `${file}\t${num} ${gen}`, data });
    }
  }
  return { trueType, cff, type1 };
}

/** CFF の写すグリフ：はじめの 200 のうち、曲線の最も多いもの */
function cffSource(cff: Cff): { gid: number; glyph: GlyphOutline } | null {
  let best: { gid: number; glyph: GlyphOutline; curves: number } | null = null;
  const present = cffPresence(cff);
  for (let gid = 1; gid < Math.min(cff.numGlyphs, 200); gid++) {
    if (present(gid) !== "present") continue;
    let glyph: GlyphOutline;
    try {
      glyph = cffGlyphOutline(cff, gid);
    } catch (e) {
      if (e instanceof PdfError) continue;
      throw e;
    }
    const curves = glyph.path.filter((s) => s.op === "curve").length;
    if (!best || curves > best.curves) best = { gid, glyph, curves };
  }
  return best && best.curves > 0 ? best : null;
}

/** TrueType の写すグリフ：はじめの 400 のうち、左の余白と左端の違う合成グリフ、違う単純グリフ、2次の曲線の最も多いものの順 */
function trueTypeSource(sfnt: Sfnt): { gid: number; glyph: GlyphOutline } | null {
  let best: { gid: number; glyph: GlyphOutline; rank: number } | null = null;
  const present = glyfPresence(sfnt);
  for (let gid = 1; gid < Math.min(sfnt.numGlyphs, 400); gid++) {
    if (present?.(gid) !== "present") continue;
    let glyph: GlyphOutline;
    let composite: boolean;
    let shifted: boolean;
    try {
      glyph = trueTypeGlyphOutline(sfnt, gid);
      const o = trueTypeOutline(sfnt, gid);
      composite = o.kind === "composite";
      const [drawn, raw] = [glyph.path[0], trueTypeRawPath(sfnt, gid)[0]];
      shifted = !!drawn && !!raw && drawn.x !== raw.x;
    } catch (e) {
      if (e instanceof PdfError) continue;
      throw e;
    }
    const quads = glyph.path.filter((s) => s.op === "quad").length;
    if (quads === 0) continue;
    const rank = (composite && shifted ? 2_000_000 : shifted ? 1_000_000 : 0) + quads;
    if (!best || rank > best.rank) best = { gid, glyph, rank };
  }
  return best;
}

/** P6 の画像のインクの範囲（暗い画素の上下左右の端）。インクがなければ null */
function inkBox(path: string): [number, number, number, number] | null {
  const data = readFileSync(path);
  const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(data.subarray(0, 40).toString("latin1"))!;
  const [w, h, at] = [Number(m[1]), Number(m[2]), m[0].length];
  let box: [number, number, number, number] | null = null;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[at + (y * w + x) * 3]! >= 128) continue;
      box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
    }
  }
  return box;
}

/** 字形を塗る内容（size の大きさで、原点 (ox, oy)） */
function fill(glyph: GlyphOutline, size: number, ox: number, oy: number): string {
  const k = size / glyph.em;
  const X = (x: number) => (ox + x * k).toFixed(4);
  const Y = (y: number) => (oy + y * k).toFixed(4);
  let ops = "";
  let [cx, cy] = [0, 0];
  for (const g of glyph.path) {
    if (g.op === "move") ops += `${ops ? "h " : ""}${X(g.x)} ${Y(g.y)} m `;
    else if (g.op === "line") ops += `${X(g.x)} ${Y(g.y)} l `;
    else if (g.op === "quad") ops += `${X(cx + (2 / 3) * (g.x1 - cx))} ${Y(cy + (2 / 3) * (g.y1 - cy))} ${X(g.x + (2 / 3) * (g.x1 - g.x))} ${Y(g.y + (2 / 3) * (g.y1 - g.y))} ${X(g.x)} ${Y(g.y)} c `;
    else ops += `${X(g.x1)} ${Y(g.y1)} ${X(g.x2)} ${Y(g.y2)} ${X(g.x)} ${Y(g.y)} c `;
    [cx, cy] = [g.x, g.y];
  }
  return `${ops}h f`;
}

describe("glyphs copied between TrueType and CFF programs of the pdf.js corpus", () => {
  it("keep the old glyphs, are read by fontTools, keep their shape and are drawn where their outline is", () => {
    expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
    expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
    const { trueType, cff, type1 } = programs();
    const rows: string[] = [];
    const tmp = mkdtempSync(join(tmpdir(), "pdf-editor-cross-"));
    const written: { path: string; original: string; where: string; format: "TrueType" | "CFF" | "Type1"; lines: string[]; old: string[] }[] = [];
    let drawn = 0;
    try {
      const size = 200;
      const draw = (where: string, glyph: GlyphOutline, font: (pdf: PdfBuilder) => string, text: string) => {
        // 字形の範囲（em）から、ページの大きさと原点
        const xs = glyph.path.flatMap((s) => (s.op === "curve" ? [s.x1, s.x2, s.x] : s.op === "quad" ? [s.x1, s.x] : [s.x])).map((v) => v / glyph.em);
        const ys = glyph.path.flatMap((s) => (s.op === "curve" ? [s.y1, s.y2, s.y] : s.op === "quad" ? [s.y1, s.y] : [s.y])).map((v) => v / glyph.em);
        const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
        // 原点とページの大きさは 12pt の倍数（150 dpi で 25 画素）：poppler は字の原点を画素に合わせるので、原点が画素の
        // 途中にあると、塗った輪郭と半画素までずれる
        const grid = (v: number) => Math.ceil(v / 12) * 12;
        const [w, h] = [grid((x1 - x0) * size + 112), grid((y1 - y0) * size + 112)];
        if (!(w < 2000 && h < 2000)) return;
        const [ox, oy] = [grid(50 - x0 * size), grid(50 - y0 * size)];
        const b = new PdfBuilder();
        b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
        b.obj(2, "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>");
        const box = `[0 0 ${w.toFixed(2)} ${h.toFixed(2)}]`;
        b.obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Contents 5 0 R /Resources << /Font << /F1 7 0 R >> >> >>`);
        b.obj(4, `<< /Type /Page /Parent 2 0 R /MediaBox ${box} /Contents 6 0 R >>`);
        b.stream(5, "", enc(`BT /F1 ${size} Tf ${ox.toFixed(4)} ${oy.toFixed(4)} Td ${text} Tj ET`));
        b.stream(6, "", enc(fill(glyph, size, ox, oy)));
        const trailer = font(b);
        b.xrefTable(trailer);
        const pdf = join(tmp, "draw.pdf");
        writeFileSync(pdf, b.bytes());
        for (const f of readdirSync(tmp)) if (f.endsWith(".ppm")) rmSync(join(tmp, f));
        spawnSync("pdftoppm", ["-r", "150", pdf, join(tmp, "p")], { timeout: 120_000 });
        const pages = readdirSync(tmp).filter((f) => f.endsWith(".ppm")).sort();
        if (pages.length !== 2) {
          rows.push(`${where}\tpoppler did not draw it`);
          return;
        }
        const a = inkBox(join(tmp, pages[0]!));
        const c = inkBox(join(tmp, pages[1]!));
        drawn++;
        if (!a || !c || a.some((v, i) => Math.abs(v - c[i]!) > 1)) rows.push(`${where}\tdrawn at ${JSON.stringify(a)}, its outline at ${JSON.stringify(c)}`);
      };

      // CFF の字形を TrueType のプログラムに
      trueType.forEach((target, i) => {
        const from = cff.length ? parseCffSafe(cff[i % cff.length]!.data) : null;
        const source = from ? cffSource(from) : null;
        if (!source) return;
        const where = `${target.where}\tCFF → TrueType`;
        let before: Sfnt;
        let out: Uint8Array;
        let gid: number;
        try {
          before = parseSfnt(target.data);
          const r = appendTrueTypeGlyphs(target.data, [{ outline: source.glyph }]);
          [out, gid] = [r.data, r.gids[0]!];
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          rows.push(`${where}\tnot extended: ${e.message}`);
          return;
        }
        const after = parseSfnt(out);
        const old = trueTypeLines(before);
        const lines = trueTypeLines(after);
        if (lines.length !== old.length + 1 || lines.slice(0, old.length).some((l, k) => l !== old[k])) rows.push(`${where}\tthe old glyphs changed`);
        const back = trueTypeGlyphOutline(after, gid);
        const bound = QUADRATIC_TOLERANCE + Math.SQRT1_2 / after.unitsPerEm;
        const d = outlineDistance(source.glyph, back, 0.01);
        if (!(d <= bound * (1 + 1e-9))) rows.push(`${where}\tthe shape moved by ${d} em`);
        if (Math.abs(back.advance / back.em - source.glyph.advance / source.glyph.em) > 0.5 / back.em + 1e-9) rows.push(`${where}\tthe advance moved`);
        const path = join(tmp, `${written.length}.ttf`);
        const original = join(tmp, `${written.length}-original.ttf`);
        writeFileSync(path, out);
        writeFileSync(original, target.data);
        written.push({ path, original, where, format: "TrueType", lines, old });
        draw(where, source.glyph, (b) => {
          b.obj(7, "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [8 0 R] >>");
          b.obj(8, "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 9 0 R /DW 1000 /CIDToGIDMap /Identity >>");
          b.obj(9, "<< /Type /FontDescriptor /FontName /X /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile2 10 0 R >>");
          b.stream(10, `/Length1 ${out.length}`, out);
          return "<< /Size 11 /Root 1 0 R >>";
        }, `<${gid.toString(16).padStart(4, "0")}>`);
      });

      // TrueType の字形を CFF のプログラムに
      cff.forEach((target, i) => {
        let from: Sfnt | null = null;
        try {
          from = trueType.length ? parseSfnt(trueType[i % trueType.length]!.data) : null;
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
        }
        const source = from ? trueTypeSource(from) : null;
        const before = parseCffSafe(target.data);
        if (!source || !before) return;
        const where = `${target.where}\tTrueType → CFF`;
        const cid = before.ros ? Math.max(...before.cids!) + 1 : undefined;
        let out: Uint8Array;
        let gid: number;
        try {
          const r = appendCffGlyphs(target.data, [cid === undefined ? { outline: source.glyph, name: "zzCross" } : { outline: source.glyph, cid }]);
          [out, gid] = [r.data, r.gids[0]!];
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          rows.push(`${where}\tnot extended: ${e.message}`);
          return;
        }
        const after = parseCff(out);
        const old = outlineLines(before);
        const lines = outlineLines(after);
        if (lines.length !== old.length + 1 || lines.slice(0, old.length).some((l, k) => l !== old[k])) rows.push(`${where}\tthe old glyphs changed`);
        const back = cffGlyphOutline(after, gid);
        const d = outlineDistance(source.glyph, back, 0.01);
        if (!(d <= (Math.SQRT1_2 / back.em) * (1 + 1e-9))) rows.push(`${where}\tthe shape moved by ${d} em`);
        if (Math.abs(back.advance / back.em - source.glyph.advance / source.glyph.em) > 0.5 / back.em + 1e-9) rows.push(`${where}\tthe advance moved`);
        const path = join(tmp, `${written.length}.cff`);
        const original = join(tmp, `${written.length}-original.cff`);
        writeFileSync(path, out);
        writeFileSync(original, target.data);
        written.push({ path, original, where, format: "CFF", lines, old });
        const width = Math.round(back.advance * (1000 / back.em));
        draw(where, source.glyph, (b) => {
          if (cid === undefined) {
            b.obj(7, `<< /Type /Font /Subtype /Type1 /BaseFont /X /FirstChar 65 /LastChar 65 /Widths [${width}] /Encoding << /Differences [65 /zzCross] >> /FontDescriptor 9 0 R >>`);
          } else {
            b.obj(7, "<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [8 0 R] >>");
            b.obj(8, `<< /Type /Font /Subtype /CIDFontType0 /BaseFont /X /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 9 0 R /DW ${width} >>`);
          }
          b.obj(9, "<< /Type /FontDescriptor /FontName /X /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile3 10 0 R >>");
          b.stream(10, `/Subtype /${cid === undefined ? "Type1C" : "CIDFontType0C"}`, out);
          return "<< /Size 11 /Root 1 0 R >>";
        }, cid === undefined ? "(A)" : `<${cid.toString(16).padStart(4, "0")}>`);
      });

      // TrueType の字形を Type 1 のプログラムに
      type1.forEach((target, i) => {
        let from: Sfnt | null = null;
        try {
          from = trueType.length ? parseSfnt(trueType[(i * 7) % trueType.length]!.data) : null;
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
        }
        const source = from ? trueTypeSource(from) : null;
        let before: Type1Program;
        try {
          before = parseType1(target.data);
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          return;
        }
        if (!source || before.charStrings.size === 0) return;
        const where = `${target.where}\tTrueType → Type 1`;
        let r: ReturnType<typeof appendType1Glyphs>;
        try {
          r = appendType1Glyphs(target.data, [{ name: "zzCross", outline: source.glyph }], target.lengths);
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          rows.push(`${where}\tnot extended: ${e.message}`);
          return;
        }
        const after = parseType1(r.data);
        const old = type1Lines(before);
        const lines = type1Lines(after);
        // 前からの字形：charstring のバイト列も輪郭も同じ。足した字の行はグリフ名の順のどこかに入る
        if ([...before.charStrings].some(([name, cs]) => after.charStrings.get(name)?.join() !== cs.join()) || lines.filter((l) => !l.startsWith("zzCross:")).join("\n") !== old.join("\n")) rows.push(`${where}\tthe old glyphs changed`);
        const back = type1GlyphOutline(after, "zzCross");
        const d = outlineDistance(source.glyph, back, 0.01);
        if (!(d <= (Math.SQRT1_2 / back.em) * (1 + 1e-9))) rows.push(`${where}\tthe shape moved by ${d} em`);
        if (Math.abs(back.advance / back.em - source.glyph.advance / source.glyph.em) > 0.5 / back.em + 1e-9) rows.push(`${where}\tthe advance moved`);
        const path = join(tmp, `${written.length}.pfa`);
        const original = join(tmp, `${written.length}-original.pfa`);
        writeFileSync(path, r.data);
        writeFileSync(original, target.data);
        written.push({ path, original, where, format: "Type1", lines, old });
        // 字形は設計の単位で書き、傾き・横の倍率は FontMatrix がかける：見本の輪郭にも同じ変換を（縦の倍率で割って）
        const [a, , c, dd, e, f] = after.fontMatrix ?? [0.001, 0, 0, 0.001, 0, 0];
        const em = source.glyph.em;
        const at = (x: number, y: number) => ({ x: (a! / dd!) * x + (c! / dd!) * y + e! * em, y: y + f! * em });
        const seen = {
          ...source.glyph,
          path: source.glyph.path.map((s) => {
            const p = at(s.x, s.y);
            if (s.op === "curve") return { ...s, ...p, x1: at(s.x1, s.y1).x, y1: at(s.x1, s.y1).y, x2: at(s.x2, s.y2).x, y2: at(s.x2, s.y2).y };
            if (s.op === "quad") return { ...s, ...p, x1: at(s.x1, s.y1).x, y1: at(s.x1, s.y1).y };
            return { ...s, ...p };
          }),
        };
        const width = Math.round(back.advance * a! * 1000);
        draw(where, seen, (b) => {
          b.obj(7, `<< /Type /Font /Subtype /Type1 /BaseFont /X /FirstChar 65 /LastChar 65 /Widths [${width}] /Encoding << /Differences [65 /zzCross] >> /FontDescriptor 9 0 R >>`);
          b.obj(9, "<< /Type /FontDescriptor /FontName /X /Flags 32 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /FontFile 10 0 R >>");
          b.stream(10, `/Length1 ${r.length1} /Length2 ${r.length2} /Length3 ${r.length3}`, r.data);
          return "<< /Size 11 /Root 1 0 R >>";
        }, "(A)");
      });

      // fontTools の読み取り：足したあとのプログラムと、元のプログラム（元から読み方の違うものを分ける）
      const theirs = fontToolsDump(written.flatMap((w) => [w.path, w.original]), () => "", ["--raw", "--outlines", "--tt-outlines"]);
      const agrees = (path: string, format: "TrueType" | "CFF" | "Type1", lines: string[]) => {
        const font = theirs.get(path)?.[0];
        const t = format === "TrueType" ? font?.ttOutlines : font?.outlines;
        const ours = digest(lines);
        return !!t && t.count === ours.count && t.hash === ours.hash;
      };
      const readable = (path: string, format: "TrueType" | "CFF" | "Type1") => {
        const font = theirs.get(path)?.[0];
        return !!(format === "TrueType" ? font?.ttOutlines : font?.outlines);
      };
      for (const w of written) {
        if (agrees(w.path, w.format, w.lines)) continue;
        const why = agrees(w.original, w.format, w.old) ? "fontTools reads the extended program differently" : readable(w.original, w.format) ? "fontTools reads the original program differently too" : "fontTools cannot read the original program either";
        rows.push(`${w.where}\t${why}`);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    const text = `${["file\tprogram\tdirection\tdifference", ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(written.length).toBeGreaterThan(400);
    expect(drawn).toBeGreaterThan(400);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});

function parseCffSafe(data: Uint8Array): Cff | null {
  try {
    return parseCff(data);
  } catch (e) {
    if (e instanceof PdfError) return null;
    throw e;
  }
}
