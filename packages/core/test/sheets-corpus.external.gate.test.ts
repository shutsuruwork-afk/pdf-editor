// ページごとの写し（src/edit/sheets.ts。docs/decisions.md「ページをまたぐ流れの設計」）を、実在のPDF（pdf.js のコーパス）で
// 確かめる：各ファイルの最初のページを、まん中の行の上で2つに分け（切れ目より上のもの・切れ目をまたぐものは1枚目、
// 下のものは2枚目）、それぞれの写しを作って、書き出して読み直す。
//   1. 読み直した字・図形・画像は、載せたものが、原本と同じ並び・同じ位置（1ビットも違わない）。ほかのものはない。
//      どの字も、どちらか一方にだけ載る。
//   2. qpdf の判定が、元より悪くならない。
//   3. poppler の画（回していないページ）：もう片方の写しに何も描かれていない画素では、この写しが、元のページと同じ
//      画素（残したものは、元と同じに描かれ、消したものは、何も残さない）。「何も描かれていない」は、どちらにも何も
//      載せない写しの画と同じこと。もう片方のものの範囲の中だけは、画素だけでは決まらないので、描く順で分ける：
//        - もう片方のものが、この写しのものより後に描かれる（上に重なる）かもしれない画素は、見ない（紙の色の字が、
//          この写しの面の上にある、など：元のページでは、この写しのものが隠れている）。
//        - もう片方のものが、すべて前に描かれる（下にある）画素は、元との違いが NEAR 階調まで（紙の色の面が下に
//          あるかないかで、poppler の字の縁の混ぜ方が 1 階調変わる）。
//      両方に何かが描かれている画素（重なり）は、見ない。
//   4. 比べ方そのものの確かめ：写しの画を、わざと間違ったもの（何も描かれていない画・何も消えていない元の画）に
//      替えると、合わないと分かること（そうなる写しの割合に、下の限りを置く）。
// ファイルごとの結果（載せた数・写しを作れなかった理由）を基準（test/corpus/sheets-0.tsv）に残す。画の結果は、同じ機械
// での比べ合わせ：合わなければ失敗で、基準には入れない。結果が変わったら（よくなっても）、基準を更新して差分を見せる：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test sheets-corpus
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DocumentEditor, EditError, PdfDict, PdfDocument, PdfError, deriveSheet, inherited, loadPredefined, verifySheet, type Box, type PageText, type PdfObject, type SheetKeep, type TextChar } from "../src";
import { PDFJS_CORPUS } from "./helpers/corpus";
import { DPI, externalTools, type Image } from "./helpers/edit-corpus";

const HEADER = "file\tglyphs\tshapes\timages\tannotations\tresult";
/**
 * 画が合わないと分かっているファイルと、その理由（写しの側の理由でないと確かめたものだけ）
 */
const DIFFERS: Record<string, string> = {};

/** 下に紙の色の面があるかないかで変わる、縁の画素の階調の違いの限り */
const NEAR = 2;

/** 描いたもの：囲む矩形（null はページの全体）・描く順（字 i は i + 0.5、図形・画像は、それより前に描かれた字の数）・どちらの写しか */
interface Thing {
  readonly box: Box | null;
  readonly order: number;
  readonly upper: boolean;
}

/**
 * 字の描かれる範囲。字の形は、字の枠（送り幅 × 書体の上下）からはみ出す（飾りの大きい書体・斜体）ので、枠より字の
 * 大きさ1つ分ずつ広く見る。埋め込まれていない書体は、表示する側が別の書体の字形で描く（幅も違う）：2つ分
 */
function glyphBox(c: TextChar): Box | null {
  const m = c.matrix;
  if (!m.every(Number.isFinite)) return null;
  const w = Math.max(0, c.glyph.width * (c.font.fontMatrix[0] ?? 0.001));
  const g = c.font.embedded || c.font.kind === "Type3" ? 1 : 2;
  const [x0, x1, y0, y1] = c.font.vertical ? [-w / 2 - g, w / 2 + g, Math.min(0, (c.glyph.vertical?.w1 ?? -1000) / 1000) - g, g] : [-g, w + g, c.font.descent - g, c.font.ascent + g];
  const xs = [x0, x1].flatMap((x) => [y0, y1].map((y) => x * m[0] + y * m[2] + m[4]));
  const ys = [x0, x1].flatMap((x) => [y0, y1].map((y) => x * m[1] + y * m[3] + m[5]));
  return [Math.min(...xs) - 1.5, Math.min(...ys) - 1.5, Math.max(...xs) + 1.5, Math.max(...ys) + 1.5];
}

/**
 * 注釈の描かれる範囲：/Rect と、形を決める数（/QuadPoints・/L・/Vertices・/InkList・/CL。/Rect の外にあるファイルも
 * ある）を囲む矩形。外観のない注釈は、表示する側が形を作る（蛍光ペンの丸い端・線の端の矢印は、範囲の外へ出る）：
 * 短い辺の 0.3 倍と 12 だけ広く見る
 */
function annotationBox(doc: PdfDocument, dict: PdfDict | null, box: Box, drawn: boolean): Box {
  let [x0, y0, x1, y1] = box;
  const walk = (o: unknown, depth: number): number[] => {
    const v = doc.resolve(o as PdfObject);
    if (typeof v === "number") return Number.isFinite(v) ? [v] : [];
    return Array.isArray(v) && depth < 3 ? v.flatMap((x) => walk(x, depth + 1)) : [];
  };
  for (const k of ["QuadPoints", "L", "Vertices", "InkList", "CL"]) {
    const n = dict ? walk(dict.get(k), 0) : [];
    for (let i = 0; i + 1 < n.length; i += 2) [x0, y0, x1, y1] = [Math.min(x0, n[i]!), Math.min(y0, n[i + 1]!), Math.max(x1, n[i]!), Math.max(y1, n[i + 1]!)];
  }
  const grow = drawn ? 3 : 0.3 * Math.min(x1 - x0, y1 - y0) + 12;
  return [x0 - grow, y0 - grow, x1 + grow, y1 + grow];
}

/** 画素ごとの、かかっているものの描く順：いちばん前（なければ ∞）と、いちばん後（なければ −∞） */
function cover(things: readonly Thing[], bounds: Box, width: number, height: number): { low: Float64Array; top: Float64Array } {
  const low = new Float64Array(width * height).fill(Infinity);
  const top = new Float64Array(width * height).fill(-Infinity);
  const scale = DPI / 72;
  for (const t of things) {
    const [x0, y0, x1, y1] = t.box ?? [-Infinity, -Infinity, Infinity, Infinity];
    const px0 = Math.max(0, Math.floor((x0 - bounds[0]) * scale) - 1);
    const px1 = Math.min(width - 1, Math.ceil((x1 - bounds[0]) * scale) + 1);
    const py0 = Math.max(0, Math.floor((bounds[3] - y1) * scale) - 1);
    const py1 = Math.min(height - 1, Math.ceil((bounds[3] - y0) * scale) + 1);
    for (let y = py0; y <= py1; y++) {
      for (let i = y * width + px0; i <= y * width + px1; i++) {
        if (t.order < low[i]!) low[i] = t.order;
        if (t.order > top[i]!) top[i] = t.order;
      }
    }
  }
  return { low, top };
}

/**
 * 写し x の画が合わない画素の数（mine・theirs は、x と、もう片方 y に載せたものの重なり）：
 *   - x のものが何もかかっていない画素に、何かが描かれている（blank と違う）：消したものが残っている。
 *   - y に何も描かれていない（blank と同じ）画素で、x が元 o と違う（上の説明の、描く順での分け方で）。
 */
function strays(o: Image, x: Image, y: Image, blank: Image, mine: ReturnType<typeof cover>, theirs: ReturnType<typeof cover>): { left: number; differs: number; at: number[] } {
  const out = { left: 0, differs: 0, at: [Infinity, Infinity, -Infinity, -Infinity] };
  const found = (p: number, left: boolean) => {
    if (left) out.left++;
    else out.differs++;
    const [px, py] = [p % o.width, Math.floor(p / o.width)];
    out.at = [Math.min(out.at[0]!, px), Math.min(out.at[1]!, py), Math.max(out.at[2]!, px), Math.max(out.at[3]!, py)];
  };
  for (let i = 0, p = 0; i < o.pixels.length; i += 3, p++) {
    if (mine.low[p] === Infinity && (x.pixels[i] !== blank.pixels[i] || x.pixels[i + 1] !== blank.pixels[i + 1] || x.pixels[i + 2] !== blank.pixels[i + 2])) {
      found(p, true);
      continue;
    }
    if (y.pixels[i] !== blank.pixels[i] || y.pixels[i + 1] !== blank.pixels[i + 1] || y.pixels[i + 2] !== blank.pixels[i + 2]) continue;
    const d = Math.max(Math.abs(x.pixels[i]! - o.pixels[i]!), Math.abs(x.pixels[i + 1]! - o.pixels[i + 1]!), Math.abs(x.pixels[i + 2]! - o.pixels[i + 2]!));
    if (d === 0) continue;
    if (theirs.top[p] === -Infinity) found(p, false);
    else if (theirs.top[p]! >= mine.low[p]!) continue;
    else if (d > NEAR) found(p, false);
  }
  return out;
}

describe("the first page of each file of the pdf.js corpus, split into two sheets", () => {
  const tools = externalTools("sheets");

  it("holds on each sheet what belongs to it, where it was and drawn as it was", async () => {
    await loadPredefined("all");
    PDFJS_CORPUS.check();
    const baselinePath = PDFJS_CORPUS.baseline("sheets", 0);
    const pw = PDFJS_CORPUS.passwords();
    const failures: string[] = [];
    const rows: string[] = [];
    const total = { files: 0, split: 0, cannot: 0, drawn: 0, overlapped: 0, inked: 0, caught: 0, erased: 0, noticed: 0 };
    for (const file of PDFJS_CORPUS.files(0, 1)) {
      const password = pw.get(file) ?? "";
      let bytes: Uint8Array;
      let text: PageText;
      let rotated = false;
      const open = () => PdfDocument.load(bytes, { password });
      let lines: DocumentEditor["page"] extends (i: number) => infer P ? P : never;
      try {
        bytes = new Uint8Array(readFileSync(join(PDFJS_CORPUS.dir, file)));
        const doc = open();
        if (!doc.mayModify) continue;
        lines = new DocumentEditor(doc).page(0);
        text = lines.text;
        const rotate = doc.resolve(inherited(doc, doc.getPages()[0]!.dict, "Rotate"));
        rotated = typeof rotate === "number" && rotate % 360 !== 0;
      } catch (err) {
        if (err instanceof PdfError) continue;
        throw err;
      }
      // 切れ目：横書きの行の、まん中の行の上の端（y）。行が4つより少ないページは、見ない
      const flat = lines.lines.filter((l) => Math.abs(l.direction[0] - 1) < 1e-6 && Math.abs(l.direction[1]) < 1e-6 && l.normal[1] < 0);
      if (flat.length < 4 || !text.complete) continue;
      total.files++;
      const sorted = [...flat].sort((a, b) => a.baseline - b.baseline);
      const mid = sorted[Math.floor(sorted.length / 2)]!;
      const cut = -(mid.baseline - mid.ascent) + 0.01;
      const lower = new Set<number>();
      for (const l of flat) if (-l.baseline < cut) for (const e of l.elements) if (e.kind === "cell") for (const c of e.chars) lower.add(c);
      const lined = new Set(lines.lines.flatMap((l) => l.line.chars));
      const annotations = lines.annotations();
      /** 1枚目（上）に載るか：切れ目より上のもの・切れ目をまたぐもの。行に入っていない字は、原点で */
      const upper: SheetKeep = {
        char: (i) => (lined.has(i) ? !lower.has(i) : text.chars[i]!.matrix[5] >= cut),
        shape: (i) => text.shapes[i]!.box[3] >= cut,
        image: (i) => (text.images[i]!.box?.[3] ?? Infinity) >= cut,
        annotation: (i) => annotations[i]!.box[3] >= cut,
        others: true,
      };
      const keeps: SheetKeep[] = [upper, { char: (i) => !upper.char(i), shape: (i) => !upper.shape(i), image: (i) => !upper.image(i), annotation: (i) => !upper.annotation(i), others: false }];
      const counts = [
        text.chars.filter((c, i) => !c.source.fromAnnotation && upper.char(i)).length,
        text.chars.filter((c, i) => !c.source.fromAnnotation && !upper.char(i)).length,
        text.shapes.filter((s, i) => !s.fromAnnotation && upper.shape(i)).length,
        text.shapes.filter((s, i) => !s.fromAnnotation && !upper.shape(i)).length,
        text.images.filter((s, i) => !s.fromAnnotation && upper.image(i)).length,
        text.images.filter((s, i) => !s.fromAnnotation && !upper.image(i)).length,
        annotations.filter((_, i) => upper.annotation(i)).length,
        annotations.filter((_, i) => !upper.annotation(i)).length,
      ];
      const row = (result: string) => rows.push([file, `${counts[0]}+${counts[1]}`, `${counts[2]}+${counts[3]}`, `${counts[4]}+${counts[5]}`, `${counts[6]}+${counts[7]}`, result].join("\t"));
      const paths: string[] = [];
      let reason: string | null = null;
      let read = 0;
      for (const [k, keep] of keeps.entries()) {
        try {
          const doc = open();
          const entry = doc.getPages()[0]!;
          if (!entry.ref) throw new EditError("the page is not an indirect object");
          const made = deriveSheet(doc, entry.dict, text, annotations, keep);
          doc.setObject(entry.ref, made);
          const out = doc.rewrite();
          const again = new DocumentEditor(PdfDocument.load(out, { password })).page(0).text;
          const problem = verifySheet(text, again, annotations, keep);
          if (problem) failures.push(`${file} sheet ${k}: ${problem}`);
          read += again.chars.length;
          paths.push(tools.write(out));
        } catch (err) {
          if (!(err instanceof EditError)) {
            failures.push(`${file} sheet ${k}: ${(err as Error)?.stack ?? err}`);
            reason = "error";
            break;
          }
          // 写しを作れない理由は、種類で残す（文は、数が入るので、初めの語まで）
          reason = err.message.replace(/[:(].*$/s, "").trim();
          break;
        }
      }
      if (reason !== null) {
        total.cannot++;
        row(`cannot: ${reason}`);
        continue;
      }
      total.split++;
      if (read !== text.chars.length) failures.push(`${file}: the sheets hold ${read} glyphs, the page ${text.chars.length}`);
      // 独立した実装：qpdf の判定と、poppler の画
      const original = tools.write(bytes);
      const worst = tools.qpdf(original, password);
      for (const [k, p] of paths.entries()) if (tools.qpdf(p, password) > worst) failures.push(`${file} sheet ${k}: qpdf finds it worse than the original`);
      const [o, a, b] = [tools.render(original, password, 0), tools.render(paths[0]!, password, 0), tools.render(paths[1]!, password, 0)];
      if (!o || !a || !b) {
        // 元のページを描けないファイルは、画を比べない。写しだけが描けないのは、失敗
        if (o) failures.push(`${file}: a sheet cannot be rendered`);
        row("split");
        continue;
      }
      if (a.width !== o.width || a.height !== o.height || b.width !== o.width || b.height !== o.height) {
        failures.push(`${file}: a sheet is rendered at another size`);
        row("split");
        continue;
      }
      // 画素とページの座標を結べるページだけ、画を比べる：回していない・画の大きさがページの範囲と合う
      const [x0, y0, x1, y1] = lines.bounds;
      if (rotated || Math.abs(o.width - ((x1 - x0) * DPI) / 72) > 1 || Math.abs(o.height - ((y1 - y0) * DPI) / 72) > 1) {
        row("split");
        continue;
      }
      // 何も描かれていない画素：どちらにも何も載せない写し（原本から、すべてを消したもの）の画
      const none: SheetKeep = { char: () => false, shape: () => false, image: () => false, annotation: () => false, others: false };
      let blank: Image | null = null;
      try {
        const doc = open();
        const entry = doc.getPages()[0]!;
        doc.setObject(entry.ref!, deriveSheet(doc, entry.dict, text, annotations, none));
        blank = tools.render(tools.write(doc.rewrite()), password, 0);
      } catch (err) {
        if (!(err instanceof EditError)) throw err;
      }
      if (!blank || blank.width !== o.width || blank.height !== o.height) {
        failures.push(`${file}: the page with everything erased cannot be rendered`);
        row("split");
        continue;
      }
      // 描いたものの範囲と順。注釈の外観の中のものは、注釈と同じ写し。注釈そのもの（外観のないものは、表示する側が
      // 描く）は、ページのどれよりも後
      const refKey = (r: { num: number; gen: number } | null) => (r ? `${r.num} ${r.gen}` : "");
      const annotated = new Map(annotations.map((n, i) => [refKey(n.ref), i]));
      const withAnnotation = (s: { readonly annotation: { num: number; gen: number } | null }) => {
        const index = s.annotation ? annotated.get(refKey(s.annotation)) : undefined;
        return index === undefined ? upper.others : upper.annotation(index);
      };
      const source = open();
      const listed = source.resolve(source.getPages()[0]!.dict.get("Annots"));
      const annotationDict = (n: { readonly item: number }) => {
        const d = Array.isArray(listed) ? source.resolve(listed[n.item]) : null;
        return d instanceof PdfDict ? d : null;
      };
      const things: Thing[] = [
        ...text.chars.map((c, i) => ({ box: glyphBox(c), order: i + 0.5, upper: c.source.fromAnnotation ? withAnnotation(c.source) : upper.char(i) })),
        ...text.shapes.map((s, i) => {
          const grow = (s.stroke ? Math.max(s.stroke.width, 1) * 6 : 0) + 1.5;
          return { box: [s.box[0] - grow, s.box[1] - grow, s.box[2] + grow, s.box[3] + grow] as const, order: s.before, upper: s.fromAnnotation ? withAnnotation(s) : upper.shape(i) };
        }),
        ...text.images.map((s, i) => ({ box: s.box && ([s.box[0] - 1.5, s.box[1] - 1.5, s.box[2] + 1.5, s.box[3] + 1.5] as const), order: s.before, upper: s.fromAnnotation ? withAnnotation(s) : upper.image(i) })),
        ...annotations.map((n, i) => ({ box: annotationBox(source, annotationDict(n), n.box, n.drawn), order: text.chars.length + 1, upper: upper.annotation(i) })),
      ];
      const covers = [cover(things.filter((t) => t.upper), lines.bounds, o.width, o.height), cover(things.filter((t) => !t.upper), lines.bounds, o.width, o.height)];
      const found = [strays(o, a, b, blank, covers[0]!, covers[1]!), strays(o, b, a, blank, covers[1]!, covers[0]!)];
      const stray = found.reduce((n, f) => n + f.left + f.differs, 0);
      // 同じファイルを描き直すと画が変わるページ（描画が安定しない）は、比べない
      if (stray > 0) {
        const again = tools.render(original, password, 0);
        if (!again || !again.pixels.equals(o.pixels)) {
          row("split");
          continue;
        }
      }
      total.drawn++;
      // すべてを消したページには、何も描かれない（紙の白だけ）
      if (blank.pixels.some((v) => v !== 255) && !(file in DIFFERS)) failures.push(`${file}: something is drawn on the page with everything erased`);
      // 比べ方の確かめ（画を1枚、わざと間違ったものに替えて、見つけられるか）：
      //   - 写しが、載せたものを描いていなかったら（何も描かれていない画だったら）
      //   - 写しから、何も消えていなかったら（元のページの画のままだったら）
      for (const [k, x] of [a, b].entries()) {
        const y = k === 0 ? b : a;
        if (!x.pixels.equals(blank.pixels)) {
          total.inked++;
          if (strays(o, blank, y, blank, covers[k]!, covers[1 - k]!).differs > 0) total.caught++;
        }
        if (!y.pixels.equals(blank.pixels)) {
          total.erased++;
          if (strays(o, o, y, blank, covers[k]!, covers[1 - k]!).left > 0) total.noticed++;
        }
      }
      let both = 0;
      for (let i = 0; i < o.pixels.length; i += 3) {
        const drawn = (x: Image) => x.pixels[i] !== blank!.pixels[i] || x.pixels[i + 1] !== blank!.pixels[i + 1] || x.pixels[i + 2] !== blank!.pixels[i + 2];
        if (drawn(a) && drawn(b)) both++;
      }
      if (both > 0) total.overlapped++;
      if (stray > 0 && !(file in DIFFERS)) {
        const told = found.map((f, k) => (f.left + f.differs > 0 ? `sheet ${k}: ${f.left} left outside what it holds, ${f.differs} unlike the page, within pixels ${f.at.join(" ")}` : "")).filter(Boolean);
        failures.push(`${file}: the sheets are not drawn as the page (${told.join("; ")}; ${both} pixels drawn on both)`);
      }
      if (stray === 0 && file in DIFFERS) failures.push(`${file}: the sheets are drawn as the page now; take it out of DIFFERS`);
      row("split");
    }
    const report = `${[HEADER, ...rows, `# ${JSON.stringify({ files: total.files, split: total.split, cannot: total.cannot })}`].join("\n")}\n`;
    if (process.env.CORPUS_REPORT) writeFileSync(`${process.env.CORPUS_REPORT}.sheets`, `${failures.join("\n")}\n${JSON.stringify(total)}\n${report}`);
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, report);
    expect(failures).toEqual([]);
    expect(total.split).toBeGreaterThan(200);
    expect(total.drawn).toBeGreaterThan(200);
    // 画の比べ方が、間違った写しを見つけられること（見ない画素を増やして、合わせ込まない）
    expect(total.caught).toBeGreaterThanOrEqual(0.95 * total.inked);
    expect(total.noticed).toBeGreaterThanOrEqual(0.9 * total.erased);
    expect(report).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
