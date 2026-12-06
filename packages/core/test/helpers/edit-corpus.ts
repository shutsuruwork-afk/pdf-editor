// 実在のPDFのコーパス（pdf.js のテスト用PDF）で、その場での書き換え（src/edit/）を確かめる。gate でだけ走る。
// qpdf と poppler-utils（pdftoppm）が必要。
//
// 各ファイルの最初の3ページについて、決まった乱数で行を選び、消す・入れる・置き換えるを行う。次を守らなければ失敗：
// 1. PdfError のほかの例外を出さない。書き戻しの自己検証（「決めたとおりに書けていない」）に掛からない。
// 2. 編集のあと、ページを読み直すと（書き戻しの帳簿とは別に、字の列だけを比べて）：
//    - 編集した行のほかの字は、すべて元の順に、元のコード・書体・位置のまま。
//    - 編集した行の字は、消した字が減り、入れた字が増えただけ。
// 3. 取り消すと、編集する前と同じバイト列に書き直せる（rewrite）。
// さらに1ページを選び、独立した実装で確かめる（poppler の描画は 72 dpi。ページの回転がなく、枠が合うものだけ）：
// 4. ページの内容の、文字を描く命令をすべて書き直す（patchContent の verbatim: false。字はどれも元の位置）と：
//    - 読み直した字は、すべて元のコード・位置。
//    - poppler の描画が1画素も変わらない。
// 5. 行の字を1つ消す・行の終わりに1字入れると：
//    - poppler の描画は、その行の帯の外では1画素も変わらない。
//    - qpdf --check の判定が元より悪くならない。
//    - 入れた字に、poppler が何かを描く（描かなければ、字形のない字を「書ける」と判定している）。消した字は描かれて
//      いたのに、ページの中に入れた字が描かれないなら失敗。字の側の理由でないと確かめたものだけ NO_INK に残す。
//      これを確かめるのは、字形がファイルの中にある書体（埋め込みのプログラム・Type 3）だけ。埋め込まれていない書体の
//      字は、poppler がその機械に入っている代わりの書体で描くので、描かれるかどうかは機械によって変わる
//      （基準には external と残す。帯の外が変わらないこと・qpdf の判定は、どの書体でも確かめる）。
// ファイルごとの結果（調べたページ数・編集できる行の数/行の数・変わった編集の数/試した数・断った数・
// 書き直しの描画・消したときの描画・入れたときの描画）を test/corpus/edit-N.tsv の基準と比べる。
// 変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test edit-corpus
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  DocumentEditor, EditError, PageEditor, PdfDict, PdfDocument, PdfError, PdfName, PdfStream, deflate, inherited, loadPredefined, originalGlyphs,
  pageContent, parseContent, patchContent, type EditableLine, type LineCell, type PageText, type PdfFont, type PdfObject, type TextChar,
} from "../../src";
import { passwords, pdfDir, pdfjs, sources } from "./corpus";
import { randomBytesFrom, rng } from "./random";

const HEADER = "file\tpages\tlines\tedits\trefused\trewritten\tdeleted\tinserted";

/**
 * 入れた字（ページの中）に poppler が何も描かなかったが、字形がないのではないと確かめたファイルと、その理由。
 * 消した字も描かれない行（ほかのものに隠れた字・poppler が描かない字）は、ここに挙げなくても数えない。
 */
const NO_INK: Record<string, string> = {
  // 字はシェーディングのパターンで塗る。行の終わりの先は、パターンの範囲の外
  "ShowText-ShadingPattern.pdf": "outside the extent of the shading pattern that paints the text",
  "pattern_text_embedded_font.pdf": "outside the extent of the pattern that paints the text",
  "perf_shadings_axial_radial.pdf": "outside the extent of the shading pattern that paints the text",
  // /W の範囲が重なっている（32 [719] 0 180 719 …）。poppler は CID 33 以上の幅を既定の 1000 と読み、行が
  // ページの右端を越える（字形はフォントにある：fontTools で確かめた）
  "issue9915_reduced.pdf": "poppler reads overlapping /W ranges differently and advances the line off the page",
};
/** 字形がファイルの中にある書体か。そうでない書体の字は、poppler がその機械の代わりの書体で描く */
const inFile = (font: PdfFont) => font.embedded || font.kind === "Type3";
/** 描かれたか（drawn・nothing）を基準に残すのは、字形がファイルの中にあるときだけ。ほかは external */
const ink = (result: string, fonts: readonly PdfFont[]) => ((result === "drawn" || result === "nothing") && !fonts.every(inFile) ? "external" : result);
export const DPI = 72;
const RENDER_TIMEOUT = 20_000;
/** 時間切れのときに描き直す時間。これを超える描画は、ほかの理由（終わらない描画）として扱う */
const RENDER_TIMEOUT_LONG = 180_000;
const qpdfBadness = (status: number | null) => (status === 0 ? 0 : status === 3 ? 1 : 2);

export interface Image {
  width: number;
  height: number;
  /** RGB、行ごと */
  pixels: Buffer;
}

/** P6 の PPM を読む */
function parsePpm(data: Buffer): Image | null {
  let at = 0;
  const token = (): string => {
    while (at < data.length && (data[at] === 0x20 || data[at] === 0x0a || data[at] === 0x0d || data[at] === 0x09)) at++;
    const from = at;
    while (at < data.length && !(data[at] === 0x20 || data[at] === 0x0a || data[at] === 0x0d || data[at] === 0x09)) at++;
    return data.subarray(from, at).toString("latin1");
  };
  if (token() !== "P6") return null;
  const width = Number(token());
  const height = Number(token());
  if (token() !== "255") return null;
  at++;
  if (!(width > 0 && height > 0) || data.length - at < width * height * 3) return null;
  return { width, height, pixels: data.subarray(at, at + width * height * 3) };
}

export const hash = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

const isCell = (e: EditableLine["elements"][number] | undefined): e is LineCell => e?.kind === "cell";

/** 新しい字の手本のセル（src/edit/line.ts の決まりを、ここで独立に書いたもの） */
function modelOf(line: EditableLine, from: number, to: number): LineCell | null {
  const e = line.elements;
  for (let i = from; i < to; i++) if (isCell(e[i])) return e[i] as LineCell;
  for (let i = from - 1; i >= 0; i--) if (isCell(e[i])) return e[i] as LineCell;
  for (let i = to; i < e.length; i++) if (isCell(e[i])) return e[i] as LineCell;
  return null;
}

const close = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));

export function sameChar(a: TextChar, b: TextChar, tolerance: number): boolean {
  return (
    a.glyph.code === b.glyph.code &&
    a.glyph.length === b.glyph.length &&
    a.font.name === b.font.name &&
    a.text === b.text &&
    a.matrix.every((v, i) => close(v, b.matrix[i]!, tolerance))
  );
}

/**
 * 編集の前後のページの字を比べる（決まり 2）。line の字のほかは、元の順にすべて残り、残りの字（編集した行の字）は
 * expected（文字列 → 個数）のとおりであること。合わなければ説明を返す。
 */
function compareOutside(before: PageText, line: EditableLine, after: PageText, expected: Map<string, number>): string | null {
  const inLine = new Set<number>();
  for (const e of line.elements) if (e.kind === "cell") for (const i of e.chars) inLine.add(i);
  const outside = before.chars.filter((_, i) => !inLine.has(i));
  let j = 0;
  const rest = new Map<string, number>();
  for (const c of after.chars) {
    if (j < outside.length && sameChar(outside[j]!, c, 1e-7)) j++;
    else rest.set(c.text, (rest.get(c.text) ?? 0) + 1);
  }
  if (j < outside.length) {
    const c = outside[j]!;
    return `a character outside the line changed: ${JSON.stringify(c.text)} at ${c.matrix[4]}, ${c.matrix[5]} (${j} of ${outside.length} kept)`;
  }
  const show = (m: Map<string, number>) => JSON.stringify([...m].filter(([, n]) => n !== 0).sort());
  if (show(rest) !== show(expected)) return `the characters of the line are ${show(rest)}, expected ${show(expected)}`;
  return null;
}

/** 行のセルの字（重ね書きも数える）の、文字列 → 個数 */
function lineCounts(before: PageText, line: EditableLine): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of line.elements) {
    if (e.kind !== "cell") continue;
    for (const i of e.chars) {
      const t = before.chars[i]!.text;
      m.set(t, (m.get(t) ?? 0) + 1);
    }
  }
  return m;
}

/**
 * 独立した実装（qpdf・poppler）を呼ぶ道具。一時ファイルは、テストの終わりに消す。
 * write：バイト列をファイルに書く。qpdf：qpdf --check の判定の悪さ（0：よい、1：警告、2：誤り）。render：下の説明。
 */
export function externalTools(name: string): {
  write: (data: Uint8Array) => string;
  qpdf: (path: string, pw: string) => number;
  render: (path: string, pw: string, page: number, timeout?: number, dpi?: number) => Image | null;
} {
  const tmp = mkdtempSync(join(tmpdir(), `pdf-editor-${name}-`));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  let counter = 0;
  const write = (data: Uint8Array) => {
    const p = join(tmp, `${counter++}.pdf`);
    writeFileSync(p, data);
    return p;
  };
  const qpdf = (path: string, pw: string) => {
    const r = spawnSync("qpdf", ["--check", `--password=${pw}`, path], { timeout: 60_000 });
    if (r.error) throw r.error;
    return qpdfBadness(r.status);
  };
  /**
   * ページ（0 から）を描いた画素。描けなければ null。時間切れは結果を時間に左右させない（機械の速さで合否が揺れる）
   * ため、長い時間でもう一度描く。それでも時間切れなら null。dpi は解像度（既定は DPI）
   */
  const render = (path: string, pw: string, page: number, timeout = RENDER_TIMEOUT, dpi = DPI): Image | null => {
    const prefix = join(tmp, `r${counter++}`);
    const n = String(page + 1);
    const r = spawnSync("pdftoppm", ["-r", String(dpi), "-f", n, "-l", n, "-cropbox", "-singlefile", ...(pw ? ["-upw", pw] : []), path, prefix], { timeout });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") throw r.error;
    const file = `${prefix}.ppm`;
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" && timeout < RENDER_TIMEOUT_LONG) {
      rmSync(file, { force: true });
      return render(path, pw, page, RENDER_TIMEOUT_LONG, dpi);
    }
    if (r.status !== 0 || !existsSync(file)) {
      rmSync(file, { force: true });
      return null;
    }
    const image = parsePpm(readFileSync(file));
    rmSync(file);
    return image;
  };
  return { write, qpdf, render };
}

export function editCorpusShard(shard: number, shards: number): void {
  const baselinePath = fileURLToPath(new URL(`../corpus/edit-${shard}.tsv`, import.meta.url));
  const { write, qpdf, render } = externalTools("edit");

  describe(`editing lines of the pdf.js corpus, shard ${shard + 1}/${shards}`, () => {
    it("writes every edit back as planned, and changes nothing else", async () => {
      await loadPredefined("all");
      expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
      expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
      const pw = passwords();
      const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort().filter((_, i) => i % shards === shard);
      expect(files.length).toBeGreaterThan(200);

      const failures: string[] = [];
      /** 「入れた字に何も描かれなかった」ところの詳しい記録（CORPUS_REPORT に書く。原因を調べるため） */
      const notes: string[] = [];
      const rows: string[] = [];
      const total = { changed: 0, rewritten: 0, deleted: 0, inked: 0 };
      for (const file of files) {
        const fail = (what: string) => failures.push(`${file}: ${what}`);
        const password = pw.get(file) ?? "";
        let doc: PdfDocument;
        try {
          doc = PdfDocument.load(new Uint8Array(readFileSync(join(pdfDir, file))), { password });
        } catch (err) {
          if (err instanceof PdfError) continue;
          throw err;
        }
        const row = { pages: 0, unlocked: 0, lines: 0, changed: 0, tried: 0, refused: 0, rewritten: "-", deleted: "-", inserted: "-" };
        const random = rng(hash(file));
        const fixed = () => ({ randomBytes: randomBytesFrom(rng(1)) });
        let editor: DocumentEditor;
        let original: Uint8Array;
        try {
          editor = new DocumentEditor(doc);
          original = doc.rewrite(fixed());
        } catch (err) {
          if (!(err instanceof PdfError)) fail(`could not open for editing: ${(err as Error)?.stack ?? err}`);
          continue;
        }
        const pageOf = (p: number): PageEditor | null => {
          try {
            return editor.page(p);
          } catch (err) {
            if (!(err instanceof PdfError)) fail(`page ${p + 1}: ${(err as Error)?.stack ?? err}`);
            return null;
          }
        };
        /** 編集して確かめる。変わったら true（取り消しは呼ぶ側） */
        const attempt = (p: number, li: number, from: number, to: number, text: string, anchor?: "start"): ReturnType<PageEditor["replace"]> | null => {
          const page = editor.page(p);
          const line = page.lines[li]!;
          const where = `page ${p + 1}, line ${li} [${from}, ${to}) ← ${JSON.stringify(text)}`;
          row.tried++;
          try {
            const r = page.replace(li, { from, to, text }, anchor ? { anchor } : {});
            if (!r.changed) return r;
            row.changed++;
            const expected = lineCounts(page.text, line);
            for (let k = from; k < to; k++) {
              const e = line.elements[k]!;
              if (e.kind === "cell") for (const i of e.chars) expected.set(page.text.chars[i]!.text, expected.get(page.text.chars[i]!.text)! - 1);
            }
            const model = modelOf(line, from, to);
            if (text !== "" && model) expected.set(text, (expected.get(text) ?? 0) + model.chars.length);
            const problem = compareOutside(page.text, line, editor.page(p).text, expected);
            if (problem) fail(`${where}: ${problem}`);
            return r;
          } catch (err) {
            if (!(err instanceof EditError)) fail(`${where}: ${(err as Error)?.stack ?? err}`);
            else if (err.message.includes("not written back as planned")) fail(`${where}: ${err.message}`);
            else row.refused++;
            return null;
          }
        };

        const pages = Math.min(3, editor.pageCount);
        for (let p = 0; p < pages; p++) {
          const page = pageOf(p);
          if (!page) continue;
          row.pages++;
          row.lines += page.lines.length;
          row.unlocked += page.lines.filter((l) => !l.locked).length;
          for (let k = 0; k < Math.min(3, page.lines.length); k++) {
            const li = Math.floor(random() * page.lines.length);
            const line = page.lines[li]!;
            const n = line.elements.length;
            if (line.locked || n === 0) continue;
            const at = Math.floor(random() * n);
            // 入れる字：行にある、この位置の書体で書ける字（なければ、行の最初の字。断られるかもしれない）
            const pick = (from: number, to: number): string => {
              const model = modelOf(line, from, to);
              const fonts = model ? model.chars.map((i) => page.text.chars[i]!.font) : [];
              const usable = line.elements.filter((e): e is LineCell => e.kind === "cell" && e.text !== "" && fonts.every((f) => editor.encoders.of(f).encode(e.text) !== null));
              return (usable[Math.floor(random() * usable.length)] ?? line.elements.find(isCell))?.text ?? "";
            };
            for (const [from, to, text] of [
              [at, at + 1, ""],
              [at, at, pick(at, at)],
              [at, Math.min(n, at + 2), pick(at, Math.min(n, at + 2))],
            ] as const) {
              if ([...text].length > 1) continue; // 合字のセル（1つのグリフに複数の字）：1字ずつの入力では作れない
              const r = attempt(p, li, from, to, text);
              if (r?.changed && !editor.undo()) fail("undo failed");
            }
          }
        }
        if (row.changed > 0) {
          const back = doc.rewrite(fixed());
          if (!Buffer.from(back).equals(Buffer.from(original))) fail("after undoing every edit, the document is not rewritten to the same bytes");
        }
        total.changed += row.changed;

        // ---- 独立した実装で確かめる（決まり 4・5） ----
        external: {
          // ページの内容にある、見える字の行のあるページ
          let chosen: { p: number; li: number } | null = null;
          for (let p = 0; p < pages && !chosen; p++) {
            const page = pageOf(p);
            if (!page) continue;
            const candidates: number[] = [];
            page.lines.forEach((l, i) => {
              if (l.locked) return;
              const chars = l.elements.filter(isCell).flatMap((e) => e.chars.map((c) => page.text.chars[c]!));
              if (chars.length >= 2 && chars.every((c) => c.run.execution === 0) && chars.some((c) => c.renderMode !== 3 && c.renderMode !== 7 && c.text.trim() !== "")) candidates.push(i);
            });
            if (candidates.length > 0) chosen = { p, li: candidates[Math.floor(random() * candidates.length)]! };
          }
          if (!chosen) break external;
          const { p, li } = chosen;
          const page = editor.page(p);
          const entry = doc.getPages()[p]!;
          const rotate = doc.resolve(inherited(doc, entry.dict, "Rotate"));
          const skip = (why: string) => {
            row.rewritten = row.deleted = row.inserted = `skip:${why}`;
          };
          if (typeof rotate === "number" && rotate % 360 !== 0) {
            skip("rotated");
            break external;
          }
          const originalPath = write(original);
          const a = render(originalPath, password, p);
          if (!a) {
            skip("render");
            break external;
          }
          const [x0, y0, x1, y1] = page.bounds;
          const scale = DPI / 72;
          if (Math.abs(a.width - (x1 - x0) * scale) > 1 || Math.abs(a.height - (y1 - y0) * scale) > 1) {
            skip("box");
            break external;
          }
          const stable = () => {
            const again = render(originalPath, password, p);
            return !!again && again.pixels.equals(a.pixels);
          };
          const before = qpdf(originalPath, password);

          // 4. 文字を描く命令をすべて書き直す
          rewriteAll: {
            const ref = entry.ref;
            if (!ref) break rewriteAll;
            const content = pageContent(doc, entry.dict);
            if (content.parts.some((part) => part.error)) break rewriteAll;
            const runs = page.text.runs.filter((r) => r.execution === 0);
            let patched: Uint8Array;
            try {
              patched = patchContent(content.data, parseContent(content.data), runs, page.text.chars, new Map(runs.map((r) => [r, originalGlyphs(r, page.text.chars)])), { verbatim: false });
            } catch (err) {
              // 書き直せない命令がある（大きさ 0 の字など）
              if (err instanceof EditError) row.rewritten = "skip:refused";
              else fail(`page ${p + 1}: rewriting every text-showing operator: ${(err as Error)?.stack ?? err}`);
              break rewriteAll;
            }
            const beforePage = doc.getObject(ref.num, ref.gen) as PdfObject;
            const dict = new PdfDict(new Map(entry.dict.map));
            dict.map.set("Contents", doc.createObject(new PdfStream(new PdfDict(new Map([["Filter", new PdfName("FlateDecode")]])), deflate(patched), 0)));
            doc.setObject(ref, dict);
            try {
              const again = new DocumentEditor(doc).page(p).text;
              const differs = again.chars.length !== page.text.chars.length ? -2 : page.text.chars.findIndex((c, i) => !sameChar(c, again.chars[i]!, 1e-9));
              if (differs !== -1) fail(`page ${p + 1}: after rewriting every text-showing operator, character ${differs} reads differently`);
              const b = render(write(doc.rewrite(fixed())), password, p);
              if (!b) fail(`page ${p + 1}: poppler does not render the page after rewriting every text-showing operator`);
              else if (b.width === a.width && b.height === a.height && b.pixels.equals(a.pixels)) {
                row.rewritten = "same";
                total.rewritten++;
              } else if (stable()) fail(`page ${p + 1}: rendering changed after rewriting every text-showing operator`);
              else row.rewritten = "skip:unstable";
            } finally {
              doc.setObject(ref, beforePage);
            }
          }
          if (row.rewritten === "skip:unstable") {
            skip("unstable");
            break external;
          }

          // 5. 行の帯：行の枠（始まりから終わり・編集後のキャレットまで、上端から下端）の周りに、行の高さの2倍
          const line = page.lines[li]!;
          const cells = line.elements.filter(isCell);
          const size = Math.max(line.line.size, line.ascent + line.descent);
          const inBand = (b: Image, caret: readonly [number, number]): { outside: boolean; inside: boolean } => {
            const s = caret[0] * line.direction[0] + caret[1] * line.direction[1];
            const s0 = Math.min(line.stops[0]!, line.stops[line.stops.length - 1]!, s) - 2 * size;
            const s1 = Math.max(line.stops[0]!, line.stops[line.stops.length - 1]!, s) + 2 * size;
            const t0 = line.baseline - line.ascent - 2 * size;
            const t1 = line.baseline + line.descent + 2 * size;
            const corners = [[s0, t0], [s0, t1], [s1, t0], [s1, t1]].map(([cs, ct]) => PageEditor.point(line, cs!, ct!));
            const xs = corners.map((c) => (c[0] - x0) * scale);
            const ys = corners.map((c) => (y1 - c[1]) * scale);
            const px0 = Math.max(0, Math.floor(Math.min(...xs)) - 2);
            const px1 = Math.min(b.width, Math.ceil(Math.max(...xs)) + 2);
            const py0 = Math.max(0, Math.floor(Math.min(...ys)) - 2);
            const py1 = Math.min(b.height, Math.ceil(Math.max(...ys)) + 2);
            let outside = false;
            let inside = false;
            const stride = b.width * 3;
            for (let y = 0; y < b.height; y++) {
              const ra = a.pixels.subarray(y * stride, (y + 1) * stride);
              const rb = b.pixels.subarray(y * stride, (y + 1) * stride);
              if (ra.equals(rb)) continue;
              if (y < py0 || y >= py1) outside = true;
              else {
                if (px0 > 0 && !ra.subarray(0, px0 * 3).equals(rb.subarray(0, px0 * 3))) outside = true;
                if (px1 < b.width && !ra.subarray(px1 * 3).equals(rb.subarray(px1 * 3))) outside = true;
                if (px1 > px0 && !ra.subarray(px0 * 3, px1 * 3).equals(rb.subarray(px0 * 3, px1 * 3))) inside = true;
              }
            }
            return { outside, inside };
          };
          /** 編集して描き、帯の外が変わらないことを確かめる。結果の欄の値を返す */
          const check = (what: string, from: number, to: number, text: string): string => {
            const r = attempt(p, li, from, to, text, "start");
            if (!r) return "skip:refused";
            if (!r.changed) return "skip:rejected";
            try {
              const path = write(doc.rewrite(fixed()));
              if (qpdf(path, password) > before) fail(`page ${p + 1}, line ${li}: qpdf --check got worse after ${what}`);
              const b = render(path, password, p);
              if (!b) {
                fail(`page ${p + 1}, line ${li}: poppler does not render the page after ${what}`);
                return "skip:render";
              }
              if (b.width !== a.width || b.height !== a.height) {
                fail(`page ${p + 1}, line ${li}: the page size changed after ${what}`);
                return "skip:size";
              }
              const d = inBand(b, r.caret);
              if (d.outside) {
                if (!stable()) return "skip:unstable";
                fail(`page ${p + 1}, line ${li} (${JSON.stringify(cells.map((e) => e.text).join("").slice(0, 30))}): rendering changed outside the line after ${what}`);
              }
              return d.inside ? "drawn" : "nothing";
            } finally {
              if (!editor.undo()) fail("undo failed");
            }
          };
          // 消す：見える字（空白でない字）のうち、行の中ほどのもの
          const visible = line.elements.map((e, i) => (isCell(e) && e.text.trim() !== "" ? i : -1)).filter((i) => i >= 0);
          const victim = visible[visible.length >> 1];
          if (victim !== undefined) {
            const erased = (line.elements[victim] as LineCell).chars.map((c) => page.text.chars[c]!.font);
            row.deleted = ink(check("deleting a character", victim, victim + 1, ""), erased);
          }
          if (row.deleted === "drawn") total.deleted++;
          // 入れる：行の終わりに、終わりの字の書体で書ける字（空白でないもの。文書で使われていない字も選ぶ）
          const last = cells[cells.length - 1]!;
          const fonts = last.chars.map((c) => page.text.chars[c]!.font);
          const writable = editor.encoders
            .of(fonts[0]!)
            .characters()
            .filter((t) => [...t].length === 1 && t.trim() !== "" && !/[\p{C}\p{M}\p{Z}]/u.test(t) && fonts.every((f) => editor.encoders.of(f).encode(t) !== null))
            .sort();
          const glyph = writable[Math.floor(random() * writable.length)];
          if (glyph !== undefined) {
            const n = line.elements.length;
            row.inserted = ink(check(`inserting ${JSON.stringify(glyph)} (U+${glyph.codePointAt(0)!.toString(16)})`, n, n, glyph), fonts);
            if (row.inserted === "drawn") total.inked++;
            else if (row.inserted === "nothing") {
              row.inserted = `nothing:U+${glyph.codePointAt(0)!.toString(16)}`;
              const c = page.text.chars[last.chars[0]!]!;
              const end = PageEditor.point(line, line.stops[line.stops.length - 1]!, line.baseline);
              // 入れた字の枠（行の終わりから、字の大きさ1つ分）がページの中にあるか
              const far = PageEditor.point(line, line.stops[line.stops.length - 1]! + line.line.size, line.baseline - line.ascent);
              const inside = [end, far].every((q) => q[0] >= x0 && q[0] <= x1 && q[1] >= y0 && q[1] <= y1);
              if (row.deleted === "drawn" && inside && !(file in NO_INK)) {
                fail(`page ${p + 1}, line ${li}: poppler draws nothing for the inserted ${JSON.stringify(glyph)} (U+${glyph.codePointAt(0)!.toString(16)}), though it drew the character that was deleted`);
              }
              notes.push(
                `${file}: page ${p + 1}, line ${li} ${JSON.stringify(cells.map((e) => e.text).join("").slice(0, 30))} + ${JSON.stringify(glyph)}: deleted=${row.deleted} font=${c.font.name} ${c.font.kind}` +
                  ` embedded=${c.font.embedded} standard14=${c.font.standard14} mode=${c.renderMode} size=${line.line.size.toFixed(2)} end=${end.map((v) => v.toFixed(1))} bounds=${page.bounds.map((v) => v.toFixed(0))}`,
              );
            }
          }
        }
        rows.push([file, row.pages, `${row.unlocked}/${row.lines}`, `${row.changed}/${row.tried}`, row.refused, row.rewritten, row.deleted, row.inserted].join("\t"));
      }

      if (process.env.CORPUS_REPORT) {
        writeFileSync(`${process.env.CORPUS_REPORT}.edit.${shard}`, `${failures.join("\n")}\n`);
        writeFileSync(`${process.env.CORPUS_REPORT}.edit-notes.${shard}`, `${notes.join("\n")}\n`);
      }
      const text = `${[HEADER, ...rows].join("\n")}\n`;
      if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
      expect(`${failures.length} 件の失敗\n${failures.slice(0, 30).join("\n")}`).toBe("0 件の失敗\n");
      // 検査が空回りしていないこと
      expect(total.changed).toBeGreaterThan(1000);
      expect(total.rewritten).toBeGreaterThan(100);
      expect(total.deleted).toBeGreaterThan(100);
      expect(total.inked).toBeGreaterThan(100);
      expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
    }, 1_800_000);
  });
}
