// ページをまたぐ流れ（docs/decisions.md「ページをまたぐ流れの設計」）を、実在のPDF（pdf.js のコーパス）で確かめる：
// 各ファイルの最初のページで、段落の終わりに、その段落の最初の行の字を足していき、後ろに続くものが本文の下の端を
// 越えて、続きのページが足される所まで行く（横書きの段落を、ページの下に近いものから、3つまで試す）。足されたら：
//   1. 文書のページ：元のページのすぐ後ろに、続きのページ。元のページのオブジェクトは、前からのもの。ほかのページは、
//      元の順に、元のオブジェクト・元の内容のまま。
//   2. 保存した文書（rewrite）を、書いたバイト列から読み直す（編集器の帳簿は使わない）：編集器の見せる「縦に続く1枚」の
//      字・図形・画像は、どれも、編集器の言うページに、言う位置（縦に続く1枚の上の位置から、そのページのずれを引いた所）に、
//      同じ並びで描かれている。どの字も、1つのページにだけ載る。続きのページにだけ余分にあってよいのは、元のページの
//      ものと同じ所に同じ見た目である図形・画像（ページの地）。注釈も、言うページの、言う所に、1つずつ。
//   3. qpdf の判定が、元より悪くならない。
//   4. poppler の画（回していないページ）：
//      - 元のページ：変わったもの（編集の前後で、同じものが同じ所にない字・図形・画像・注釈）の範囲の外では、元の文書の
//        ページと、1画素も違わない。
//      - 続きのページ：載っているもの（地を除く）の範囲の外には、何も描かれていない（紙の色）。地があるページでは、元の
//        ページの、地のほかに何もない所と同じ画素。
//   5. 1字ずつ打っても同じ：最後に足した一続き（40 字まで）を取り消して、1字ずつ打ち直すと、字の位置も、載るページも、
//      図形と注釈の所も、同じ（字を描く順は問わない：reflow-corpus と同じ）。
//   6. 打って消す：足した字をすべて消して、段落の行が元の数に戻れば、ページの数も、ほかの字の位置も、元に戻る。
//   7. すべて取り消すと、元と同じバイト列に書き直せる。
// ファイルごとの結果（ページを足した段落・足せなかった理由・ページの数・続きのページへ行ったものの数・地の数・消して
// 戻ったか）を、基準（test/corpus/pages-0.tsv）に残す。画の結果は、同じ機械での比べ合わせ：合わなければ失敗で、基準には
// 入れない。結果が変わったら（よくなっても）、基準を更新して差分を見せる：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test pages-corpus
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DocumentEditor, EditError, PdfDict, PdfDocument, PdfError, clipped, inherited, elementText, lineText, loadPredefined, pageContent,
  type Box, type EditResult, type PageEditor, type PageImage, type PageShape, type PageText, type PdfObject, type Position, type TextChar,
} from "../src";
import { PDFJS_CORPUS } from "./helpers/corpus";
import { decorSame, decorState } from "./helpers/decor-corpus";
import { DPI, externalTools, type Image } from "./helpers/edit-corpus";
import { randomBytesFrom, rng } from "./helpers/random";

const HEADER = "file\tparagraph\tresult\tsheets\tsent\tground\terased";
const QUIET = { supplement: false } as const;
/** 試す段落の数・1度に足す行の数の限り・一続き（40 字まで）を足す回数の限り */
const PARAGRAPHS = 3;
const BULK_LINES = 70;
const CHUNKS = 10;
/**
 * 検査が空回りしていないことを見る下限：ページを足したファイルの数・画を比べたファイルの数・1字ずつ打って同じだった数・
 * 足した字を消して元に戻った数（2026-12-12 の結果は、623 ファイルのうち 300・296・300・299。2026-12-19 の main の上では
 * 282・279・278・277：1字ずつ打つと、行の書き換えと段落の組み直しが混ざって伸びた行がページの右へ出て断られる4件
 * （bug1978317・issue12706・issue7406・pattern_text_embedded_font。docs/backlog.md の B04 の残り）は、1字ずつも、
 * 戻すのも数えない）
 */
const ADDED_AT_LEAST = 270;
const DRAWN_AT_LEAST = 250;
const TYPED_AT_LEAST = 270;
const BACK_AT_LEAST = 270;

const strip = (s: string) => s.replace(/[\s­‐‑-]/gu, "");
const near = (a: number, b: number, tolerance = 1e-6) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * 字の描かれる範囲（sheets-corpus と同じ）：字の形は、字の枠からはみ出すので、枠より字の大きさ1つ分ずつ広く見る。
 * 埋め込まれていない書体は、表示する側が別の書体の字形で描く：2つ分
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
 * 注釈の描かれる範囲（sheets-corpus と同じ）：/Rect と、形を決める数を囲む矩形。外観のない注釈は、表示する側が形を作る：
 * 短い辺の 0.3 倍と 12 だけ広く見る。範囲の縁に引く枠の線（太さは /BS の /W、なければ /Border の3つ目。§12.5.2・§12.5.4）の
 * 太さも足す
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
  const style = dict ? doc.resolve(dict.get("BS")) : null;
  const border = dict ? doc.resolve(dict.get("Border")) : null;
  const width = style instanceof PdfDict && typeof doc.resolve(style.get("W")) === "number" ? doc.resolve(style.get("W")) : Array.isArray(border) && border.length >= 3 ? doc.resolve(border[2]) : 1;
  const grow = drawn ? 3 : 0.3 * Math.min(x1 - x0, y1 - y0) + 12 + (typeof width === "number" && Number.isFinite(width) ? Math.max(0, width) : 1);
  return [x0 - grow, y0 - grow, x1 + grow, y1 + grow];
}

/** 画素の覆い：範囲（ユーザー空間。null はページの全体）を、画素の外側へ丸めて塗る */
class Cover {
  readonly on: Uint8Array;
  constructor(
    readonly width: number,
    readonly height: number,
    private readonly bounds: readonly number[],
  ) {
    this.on = new Uint8Array(width * height);
  }
  add(box: Box | null, margin = 0): void {
    const scale = DPI / 72;
    const [x0, y0, x1, y1] = box ?? [-Infinity, -Infinity, Infinity, Infinity];
    const px0 = Math.max(0, Math.floor((x0 - this.bounds[0]!) * scale - margin) - 1);
    const px1 = Math.min(this.width - 1, Math.ceil((x1 - this.bounds[0]!) * scale + margin) + 1);
    const py0 = Math.max(0, Math.floor((this.bounds[3]! - y1) * scale - margin) - 1);
    const py1 = Math.min(this.height - 1, Math.ceil((this.bounds[3]! - y0) * scale + margin) + 1);
    for (let y = py0; y <= py1; y++) this.on.fill(1, y * this.width + px0, y * this.width + px1 + 1);
  }
}

/** 描いたものの見た目（位置を除く） */
const shapeLook = (x: PageShape) => JSON.stringify([x.fill, x.stroke, x.curves, x.lines.length, x.throughText, x.hidden, x.blended, x.mask !== null]);
const imageLook = (x: PageImage) => JSON.stringify([x.kind, x.alpha, x.throughText, x.hidden, x.mask !== null]);
const boxKey = (b: readonly number[] | null) => (b ? b.map((v) => Math.round(v * 1e4)).join(",") : "all");
const charKey = (c: TextChar) => `${c.glyph.code}/${c.glyph.length}/${c.font.name}/${c.matrix.map((v) => Math.round(v * 1e4)).join(",")}`;
/** 線の太さと、角の尖りの分（決まり 8 と同じ） */
const strokeMargin = (x: PageShape) => 3 + (5.5 * (x.stroke?.width ?? 0) * DPI) / 72;

/** ページに描いたもの（注釈の外観の中のものも） */
interface Drawn {
  readonly text: PageText;
  readonly annotations: readonly { readonly box: Box; readonly dict: PdfDict | null; readonly drawn: boolean }[];
}

/** 編集器のページから、描いたものを取る */
function drawnOf(doc: PdfDocument, page: PageEditor, index: number): Drawn {
  const listed = doc.resolve(doc.getPages()[index]!.dict.get("Annots"));
  const dictOf = (item: number) => {
    const d = Array.isArray(listed) ? doc.resolve(listed[item]) : null;
    return d instanceof PdfDict ? d : null;
  };
  return { text: page.text, annotations: page.annotations().map((a) => ({ box: a.box, dict: dictOf(a.item), drawn: a.drawn })) };
}

describe("the first page of each file of the pdf.js corpus, grown until a page is added after it", () => {
  const tools = externalTools("pages");

  it("continues the page on the added page, and comes back when what was typed is taken out", async () => {
    await loadPredefined("all");
    PDFJS_CORPUS.check();
    const baselinePath = PDFJS_CORPUS.baseline("pages", 0);
    const pw = PDFJS_CORPUS.passwords();
    const failures: string[] = [];
    const notes: string[] = [];
    const rows: string[] = [];
    const total = { files: 0, added: 0, read: 0, drawn: 0, ground: 0, typed: 0, back: 0 };
    for (const file of PDFJS_CORPUS.files(0, 1)) {
      const fail = (what: string) => failures.push(`${file}: ${what}`);
      const password = pw.get(file) ?? "";
      const fixed = () => ({ randomBytes: randomBytesFrom(rng(1)) });
      let doc: PdfDocument;
      let editor: DocumentEditor;
      let original: Uint8Array;
      let first: PageEditor;
      try {
        doc = PdfDocument.load(new Uint8Array(readFileSync(join(PDFJS_CORPUS.dir, file))), { password });
        if (!doc.mayModify) continue;
        editor = new DocumentEditor(doc);
        original = doc.rewrite(fixed());
        first = editor.page(0);
      } catch (err) {
        if (err instanceof PdfError) continue;
        throw err;
      }
      // 横書きで、行送りがページの下向きの段落（字のある、編集できる行だけのもの）。ページの下に近いものから
      const flat = (i: number) => {
        const l = first.lines[i]!;
        return Math.abs(l.direction[0] - 1) < 1e-6 && Math.abs(l.direction[1]) < 1e-6 && l.normal[1] < 0 && Math.abs(l.normal[0]) < 1e-6 && !l.locked && lineText(l).trim() !== "";
      };
      const candidates = first.paragraphs
        .map((lines, index) => ({ lines, index }))
        .filter((x) => x.lines.length > 0 && x.lines.every(flat))
        .sort((a, b) => first.lines[b.lines[b.lines.length - 1]!]!.baseline - first.lines[a.lines[a.lines.length - 1]!]!.baseline || a.index - b.index)
        .slice(0, PARAGRAPHS);
      if (candidates.length === 0) continue;
      total.files++;
      const row = (paragraph: string, result: string, sheets = "-", sent = "-", ground = "-", erased = "-") => rows.push([file, paragraph, result, sheets, sent, ground, erased].join("\t"));
      const paging = first.paging();
      const body = paging?.body([0, -1]) ?? null;
      if (!paging || !body) {
        row("-", "closed");
        continue;
      }
      const before = drawnOf(doc, first, 0);
      const beforeDecor = decorState(first);
      const pagesBefore = doc.getPages().map((p) => p.ref?.num ?? -1);
      const contentsBefore = doc.getPages().slice(1, 4).map((p) => Buffer.from(pageContent(doc, p.dict).data));
      /** 編集する。PdfError・EditError のほかの例外は失敗 */
      const run = (what: string, f: () => EditResult): EditResult | null => {
        try {
          return f();
        } catch (err) {
          if (!(err instanceof EditError)) fail(`${what}: ${(err as Error)?.stack ?? err}`);
          else if (err.message.includes("not written back as planned")) fail(`${what}: ${err.message}`);
          return null;
        }
      };
      const why = (r: EditResult | null) => (!r ? "error" : r.refused ? `refused:${r.refused}` : !r.changed ? (r.rejected.length > 0 ? "font" : "unchanged") : r.held ? `held:${r.held}` : "far");
      let done = false;
      const reasons: string[] = [];
      for (const { lines, index } of candidates) {
        const where = `paragraph ${index}`;
        const lastLine = first.lines[lines[lines.length - 1]!]!;
        const firstLine = first.lines[lines[0]!]!;
        const copy = firstLine.elements.map((e) => (e.kind === "cell" && !/^\p{M}+$/u.test(e.text) ? e.text : e.kind === "gap" ? " " : "")).join("").trim().slice(0, 40);
        if (strip(copy) === "") {
          reasons.push("blank");
          continue;
        }
        const whole = strip(lines.map((i) => lineText(first.lines[i]!)).join("\n"));
        // 本文の下の端までに要る行の数：ページでいちばん下の（本文の中の）行から、下の端まで
        let depth = -Infinity;
        for (const l of first.lines) if (l.normal[1] < 0 && l.locked !== "invisible" && l.baseline + l.descent <= body.bottom + 1e-3) depth = Math.max(depth, l.baseline + l.descent);
        const pitch = lines.length >= 2 ? Math.abs(lastLine.baseline - first.lines[lines[lines.length - 2]!]!.baseline) : 1.2 * lastLine.line.size;
        const need = Math.min(BULK_LINES, Math.ceil(Math.max(0, body.bottom - depth) / Math.max(1, pitch)) - 1);
        const perLine = Math.max(...lines.map((i) => lineText(first.lines[i]!).length), copy.length);
        let steps = 0;
        let pos: Position | null = { line: lines[lines.length - 1]!, index: lastLine.elements.length };
        let last: EditResult | null = null;
        let from: Position | null = null;
        let stopped = "far";
        const add = (text: string): boolean => {
          from = pos;
          const r = run(`${where}, adding ${text.length} characters at the end`, () => editor.page(0).edit(pos!, pos!, text, QUIET));
          if (r?.changed) steps++;
          if (!r || r.refused || !r.changed || !r.position || r.added === undefined) {
            stopped = r && r.changed && r.added === undefined ? "line" : why(r);
            return false;
          }
          [pos, last] = [r.position, r];
          return true;
        };
        // まとめて足す（下の端の手前まで）。それから、一続きずつ：ページが足されるまで
        let alive = need < 1 || add(` ${`${copy} `.repeat(Math.max(1, Math.ceil((need * perLine) / (copy.length + 1)))).trim()}`);
        let chunks = 0;
        while (alive && chunks < CHUNKS && (chunks === 0 || editor.sheetCount(0) < 2)) {
          alive = add(` ${copy}`);
          chunks++;
        }
        const undo = (count: number) => {
          for (let k = 0; k < count; k++) if (!editor.undo()) return void fail(`${where}: undo failed`);
        };
        if (!alive || editor.sheetCount(0) < 2 || !last || !from) {
          reasons.push(alive && last ? why(last) : stopped);
          undo(steps);
          continue;
        }
        done = true;
        total.added++;
        const count = editor.sheetCount(0);
        const after = editor.page(0);
        const at = after.paging();
        const tall = after.text;
        const sheetOf = { char: (i: number) => at?.char(i) ?? 0, shape: (i: number) => at?.shape(i) ?? 0, image: (i: number) => at?.image(i) ?? 0, annotation: (i: number) => at?.annotation(i) ?? 0 };
        const vectors = Array.from({ length: count }, (_, k) => after.sheetVector(k));

        // 1. 文書のページ
        const order = editor.documentPages();
        if (order.length !== pagesBefore.length + count - 1 || !order.slice(0, count).every((x, k) => x.page === 0 && x.sheet === k)) fail(`${where}: the pages of the document are not the page, the pages added after it, and the others`);
        const out = doc.rewrite(fixed());
        let again: PdfDocument;
        let reader: DocumentEditor;
        const sheets: Drawn[] = [];
        try {
          again = PdfDocument.load(out, { password });
          reader = new DocumentEditor(again);
          for (let k = 0; k < count; k++) sheets.push(drawnOf(again, reader.page(k), k));
        } catch (err) {
          fail(`${where}: the document cannot be read again after the page was added: ${(err as Error)?.stack ?? err}`);
          undo(steps);
          row(String(index), "added", String(count));
          break;
        }
        const pagesAgain = again.getPages();
        if (pagesAgain.length !== pagesBefore.length + count - 1) fail(`${where}: the saved document has ${pagesAgain.length} pages, ${pagesBefore.length + count - 1} are expected`);
        else {
          if (pagesAgain[0]!.ref?.num !== pagesBefore[0]) fail(`${where}: the page is not the object it was`);
          pagesBefore.slice(1).forEach((num, k) => {
            if (pagesAgain[k + count]!.ref?.num !== num) fail(`${where}: page ${k + 2} of the document is not where it was, after the added pages`);
          });
          contentsBefore.forEach((data, k) => {
            if (!Buffer.from(pageContent(again, pagesAgain[k + count]!.dict).data).equals(data)) fail(`${where}: the content of page ${k + 2} changed`);
          });
        }

        // 2. 読み直し：縦に続く1枚の、ページごとのものが、言う位置に、同じ並びで
        const sent = [0, 0, 0, 0];
        let ground = 0;
        const grounds = sheets.map(() => ({ shapes: new Set<number>(), images: new Set<number>() }));
        let readable = true;
        const unreadable = (what: string) => {
          readable = false;
          fail(`${where}: ${what}`);
        };
        for (let k = 0; k < count && readable; k++) {
          const v = vectors[k]!;
          const real = sheets[k]!.text;
          // 字
          const want = tall.chars.map((c, i) => [c, i] as const).filter(([c, i]) => !c.source.fromAnnotation && sheetOf.char(i) === k);
          const got = real.chars.filter((c) => !c.source.fromAnnotation);
          if (k > 0) sent[0]! += want.length;
          if (want.length !== got.length) unreadable(`page ${k} of the divided page holds ${got.length} characters, the editor tells ${want.length}`);
          else {
            const bad = want.findIndex(([c], j) => {
              const g = got[j]!;
              return g.glyph.code !== c.glyph.code || g.font.name !== c.font.name || g.text !== c.text || ![0, 1, 2, 3].every((q) => near(g.matrix[q]!, c.matrix[q]!, 1e-9)) || !near(g.matrix[4], c.matrix[4] - v[0]) || !near(g.matrix[5], c.matrix[5] - v[1]);
            });
            if (bad >= 0) unreadable(`page ${k} of the divided page: character ${bad} (${JSON.stringify(want[bad]![0].text)}) is at ${got[bad]!.matrix[4]}, ${got[bad]!.matrix[5]}, the editor tells ${want[bad]![0].matrix[4] - v[0]}, ${want[bad]![0].matrix[5] - v[1]}`);
          }
          // 図形・画像：続きのページには、元のページのものと同じ所に同じ見た目であるもの（地）が、余分にあってよい
          const moved = (b: Box | null): Box | null => (b ? [b[0] - v[0], b[1] - v[1], b[2] - v[0], b[3] - v[1]] : null);
          const sameBox = (a: Box | null, b: Box | null) => (a === null || b === null ? a === b : a.every((x, q) => near(x, b[q]!)));
          const match = <T extends { readonly fromAnnotation: boolean; readonly box: Box | null }>(kind: string, wantAll: readonly T[], on: (i: number) => number, gotAll: readonly T[], look: (x: T) => string, home: readonly T[], found: Set<number>): number => {
            const wanted = wantAll.filter((x, i) => !x.fromAnnotation && on(i) === k);
            const twins = new Set(home.filter((x) => !x.fromAnnotation).map((x) => `${look(x)}@${boxKey(x.box)}`));
            let j = 0;
            gotAll.forEach((g, gi) => {
              if (g.fromAnnotation || !readable) return;
              const w = wanted[j];
              if (w && look(w) === look(g) && sameBox(moved(w.box), g.box)) j++;
              else if (k > 0 && twins.has(`${look(g)}@${boxKey(g.box)}`)) found.add(gi);
              else unreadable(`page ${k} of the divided page draws a ${kind} at ${boxKey(g.box)} that the editor does not tell (the next it tells: ${w ? boxKey(moved(w.box)) : "none"})`);
            });
            if (readable && j !== wanted.length) unreadable(`page ${k} of the divided page lacks a ${kind} at ${boxKey(moved(wanted[j]!.box))}`);
            return wanted.length;
          };
          const shapes = match("shape", tall.shapes, sheetOf.shape, real.shapes, shapeLook, sheets[0]!.text.shapes, grounds[k]!.shapes);
          const images = readable ? match("image", tall.images, sheetOf.image, real.images, imageLook, sheets[0]!.text.images, grounds[k]!.images) : 0;
          // 注釈
          const placed = after.annotations().filter((_, i) => sheetOf.annotation(i) === k);
          if (readable && placed.length !== sheets[k]!.annotations.length) unreadable(`page ${k} of the divided page lists ${sheets[k]!.annotations.length} annotations, the editor tells ${placed.length}`);
          else if (readable) {
            const bad = placed.findIndex((a, j) => !sameBox(moved(a.box), sheets[k]!.annotations[j]!.box));
            if (bad >= 0) unreadable(`page ${k} of the divided page: an annotation is at ${boxKey(sheets[k]!.annotations[bad]!.box)}, the editor tells ${boxKey(moved(placed[bad]!.box))}`);
          }
          if (k > 0) {
            sent[1]! += shapes;
            sent[2]! += images;
            sent[3]! += placed.length;
            ground += grounds[k]!.shapes.size + grounds[k]!.images.size;
          }
        }
        if (readable) total.read++;
        if (ground > 0) total.ground++;

        // 3. qpdf
        const [originalPath, path] = [tools.write(original), tools.write(out)];
        if (tools.qpdf(path, password) > tools.qpdf(originalPath, password)) fail(`${where}: qpdf finds the document worse than the original`);

        // 4. poppler の画
        const rotate = doc.resolve(inherited(doc, doc.getPages()[0]!.dict, "Rotate"));
        const [x0, y0, x1, y1] = first.bounds;
        const o = readable && !(typeof rotate === "number" && rotate % 360 !== 0) ? tools.render(originalPath, password, 0) : null;
        if (o && Math.abs(o.width - ((x1 - x0) * DPI) / 72) <= 1 && Math.abs(o.height - ((y1 - y0) * DPI) / 72) <= 1) {
          const pictures: (Image | null)[] = sheets.map((_, k) => tools.render(path, password, k));
          if (pictures.some((r) => !r || r.width !== o.width || r.height !== o.height)) fail(`${where}: a page of the divided page is not rendered, or at another size`);
          else {
            /** 描いたものの範囲を覆う。skip は、入れないもの（地） */
            const coverOf = (x: Drawn, source: PdfDocument, chars: (c: TextChar, i: number) => boolean, shape: (s: PageShape, i: number) => boolean, image: (s: PageImage, i: number) => boolean, annotation: (i: number) => boolean) => {
              const cover = new Cover(o.width, o.height, first.bounds);
              x.text.chars.forEach((c, i) => {
                const box = chars(c, i) ? glyphBox(c) : null;
                if (box) cover.add(box);
              });
              x.text.shapes.forEach((s, i) => {
                if (shape(s, i)) cover.add(clipped(s.box, s.clip), strokeMargin(s));
              });
              x.text.images.forEach((s, i) => {
                if (image(s, i)) cover.add(s.box === null ? s.clip : clipped(s.box, s.clip), 3);
              });
              x.annotations.forEach((a, i) => {
                if (annotation(i)) cover.add(annotationBox(source, a.dict, a.box, a.drawn));
              });
              return cover;
            };
            // 元のページ：編集の前後で、同じものが同じ所にないものの範囲の外は、元のまま
            const keysOf = (x: Drawn) => ({
              chars: x.text.chars.map(charKey),
              shapes: x.text.shapes.map((s) => `${shapeLook(s)}@${boxKey(s.box)}@${boxKey(s.clip)}`),
              images: x.text.images.map((s) => `${imageLook(s)}@${boxKey(s.box)}@${boxKey(s.clip)}`),
              annotations: x.annotations.map((a) => boxKey(a.box)),
            });
            const tally = (keys: readonly string[]) => {
              const m = new Map<string, number>();
              for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
              return m;
            };
            /** keys のうち、other にない（数が足りない）もの */
            const lone = (keys: readonly string[], other: readonly string[]) => {
              const left = tally(other);
              return keys.map((k) => {
                const n = left.get(k) ?? 0;
                if (n > 0) left.set(k, n - 1);
                return n === 0;
              });
            };
            const [kb, ka] = [keysOf(before), keysOf(sheets[0]!)];
            const changed = (x: Drawn, mine: ReturnType<typeof keysOf>, theirs: ReturnType<typeof keysOf>, source: PdfDocument) => {
              const [c, s, i, a] = [lone(mine.chars, theirs.chars), lone(mine.shapes, theirs.shapes), lone(mine.images, theirs.images), lone(mine.annotations, theirs.annotations)];
              return coverOf(x, source, (_, j) => c[j]!, (_, j) => s[j]!, (_, j) => i[j]!, (j) => a[j]!);
            };
            const [gone, come] = [changed(before, kb, ka, doc), changed(sheets[0]!, ka, kb, again)];
            const home = pictures[0]!;
            let [differs, box] = [0, [Infinity, Infinity, -Infinity, -Infinity]];
            const mark = (p: number) => {
              differs++;
              const [px, py] = [p % o.width, Math.floor(p / o.width)];
              box = [Math.min(box[0]!, px), Math.min(box[1]!, py), Math.max(box[2]!, px), Math.max(box[3]!, py)];
            };
            const same = (a: Image, b: Image, i: number) => a.pixels[i] === b.pixels[i] && a.pixels[i + 1] === b.pixels[i + 1] && a.pixels[i + 2] === b.pixels[i + 2];
            for (let i = 0, p = 0; i < o.pixels.length; i += 3, p++) if (!gone.on[p] && !come.on[p] && !same(o, home, i)) mark(p);
            let stable = true;
            if (differs > 0) {
              const twice = tools.render(originalPath, password, 0);
              stable = twice !== null && twice.pixels.equals(o.pixels);
              if (stable) fail(`${where}: the page is drawn differently outside what changed: ${differs} pixels, within ${box.join(", ")}`);
            }
            // 続きのページ：載っているもの（地を除く）の範囲の外は、紙の色。地があれば、元のページの、地のほかに何もない所と同じ
            const plain = coverOf(sheets[0]!, again, () => true, () => true, () => true, () => true);
            for (let k = 1; k < count && stable; k++) {
              const g = grounds[k]!;
              const things = coverOf(sheets[k]!, again, () => true, (_, i) => !g.shapes.has(i), (_, i) => !g.images.has(i), () => true);
              const r = pictures[k]!;
              const grounded = g.shapes.size + g.images.size > 0;
              [differs, box] = [0, [Infinity, Infinity, -Infinity, -Infinity]];
              for (let i = 0, p = 0; i < r.pixels.length; i += 3, p++) {
                if (things.on[p]) continue;
                if (!grounded) {
                  if (r.pixels[i] !== 255 || r.pixels[i + 1] !== 255 || r.pixels[i + 2] !== 255) mark(p);
                } else if (!plain.on[p] && !same(r, home, i)) mark(p);
              }
              if (differs > 0) fail(`${where}: page ${k} of the divided page shows something where nothing stands on it: ${differs} pixels, within ${box.join(", ")}`);
            }
            if (stable) total.drawn++;
          }
        }

        // 5. 1字ずつ打っても同じ
        const ink = (text: PageText) => text.chars.map((c, i) => [c, i] as const).filter(([c]) => c.text === "" || c.text.trim() !== "");
        const [onceInk, onceSheets, onceDecor] = [ink(tall).map(([c]) => c), ink(tall).map(([, i]) => sheetOf.char(i)), decorState(after)];
        undo(1);
        steps--;
        let typing: Position | null = from;
        let typed = true;
        for (const ch of ` ${copy}`) {
          const r = run(`${where}, typing the last characters one by one`, () => editor.page(0).edit(typing!, typing!, ch, QUIET));
          if (r?.changed) steps++;
          if (!r || r.refused || r.rejected.length > 0 || !r.position) {
            typed = false;
            break;
          }
          typing = r.position;
        }
        if (!typed) notes.push(`${file}: ${where}: typing the last characters one by one stopped`);
        else {
          const now = editor.page(0);
          const paged = now.paging();
          const inked = ink(now.text);
          // 字は、同じコード・書体・位置で、同じページに載ること（描く順は問わない：reflow-corpus の決まり 5 と同じ。
          // 打った字を、どの命令に書くかは、手本の字の選び方で変わりうる）
          let differs: string | null = inked.length !== onceInk.length ? `${inked.length} characters, ${onceInk.length} at once` : now.sheetCount !== count ? `${now.sheetCount} pages, ${count} at once` : null;
          if (!differs) {
            const CELL = 0.01;
            const key = (c: TextChar, dx: number, dy: number) => `${c.glyph.code}/${c.glyph.length}/${c.font.name}/${Math.round(c.matrix[4] / CELL) + dx}/${Math.round(c.matrix[5] / CELL) + dy}`;
            const alike = (p: TextChar, q: TextChar) => p.matrix.every((v, q4) => near(v, q.matrix[q4]!, q4 < 4 ? 1e-6 : 1e-3));
            const buckets = new Map<string, { c: TextChar; sheet: number }[]>();
            onceInk.forEach((c, j) => {
              const k = key(c, 0, 0);
              (buckets.get(k) ?? buckets.set(k, []).get(k)!).push({ c, sheet: onceSheets[j]! });
            });
            for (const [c, i] of inked) {
              const sheet = paged?.char(i) ?? 0;
              let found: "same" | "sheet" | null = null;
              for (let dx = -1; dx <= 1 && found !== "same"; dx++) {
                for (let dy = -1; dy <= 1 && found !== "same"; dy++) {
                  const list = buckets.get(key(c, dx, dy));
                  if (!list) continue;
                  const at = list.findIndex((o) => alike(c, o.c) && o.sheet === sheet);
                  if (at >= 0) {
                    list.splice(at, 1);
                    found = "same";
                  } else if (list.some((o) => alike(c, o.c))) found = "sheet";
                }
              }
              if (found !== "same") {
                differs = found === "sheet" ? `character ${JSON.stringify(c.text)} at ${c.matrix[4]}, ${c.matrix[5]} stands on page ${sheet}, on another page at once` : `character ${JSON.stringify(c.text)} at ${c.matrix[4]}, ${c.matrix[5]} is not there at once`;
                break;
              }
            }
          }
          if (differs) fail(`${where}: typing the last characters one by one composes the pages differently from adding them at once: ${differs}`);
          else if (!decorSame(decorState(now), onceDecor)) fail(`${where}: typing the last characters one by one leaves the shapes and annotations elsewhere than adding them at once`);
          else total.typed++;
        }

        // 6. 打って消す：足した字をすべて消す
        let erased = "-";
        if (typed && typing) {
          const now = editor.page(0);
          const paragraph = now.paragraphs[now.paragraphOf((typing as Position).line)]!;
          let start: Position | null = null;
          let seen = 0;
          for (const li of paragraph) {
            const elements = now.lines[li]!.elements;
            for (let i = 0; i < elements.length && !start; i++) {
              const e = elements[i]!;
              seen += e.kind === "cell" ? strip(elementText(e)).length : 0;
              if (seen === whole.length) start = { line: li, index: i + 1 };
              else if (seen > whole.length) break;
            }
            if (start || seen > whole.length) break;
          }
          const back = start ? run(`${where}, taking out what was added`, () => editor.page(0).edit(start!, typing!, "", QUIET)) : null;
          if (back?.changed) {
            steps++;
            const then = editor.page(0);
            const caret = back.position ?? back.anchor ?? null;
            if (caret && then.paragraphs[then.paragraphOf(caret.line)]!.length === lines.length) {
              erased = "back";
              const [a, b] = [ink(then.text).map(([c]) => c), ink(first.text).map(([c]) => c)];
              if (then.sheetCount !== 1 || editor.documentPages().length !== pagesBefore.length) fail(`${where}: the paragraph has its lines again, but the page added after the page is still there`);
              else if (a.length !== b.length || a.some((c, j) => !c.matrix.every((v, q) => near(v, b[j]!.matrix[q]!, q < 4 ? 1e-6 : 1e-3)))) fail(`${where}: the paragraph has its lines again, but the characters of the page are not back in place`);
              else if (!decorSame(decorState(then), beforeDecor)) fail(`${where}: the paragraph has its lines again, but the shapes and annotations are not back in place`);
              else total.back++;
            } else erased = "lines";
          } else erased = back ? why(back) : start ? "error" : "skip:start";
        }

        // 7. すべて取り消す
        undo(steps);
        if (!Buffer.from(doc.rewrite(fixed())).equals(Buffer.from(original))) fail(`${where}: after undoing every edit, the document is not rewritten to the same bytes`);
        row(String(index), "added", String(count), sent.join("/"), String(ground), erased);
        break;
      }
      if (!done && rows[rows.length - 1]?.split("\t")[0] !== file) row("-", `none:${[...new Set(reasons)].sort().join(",")}`);
    }

    if (process.env.CORPUS_REPORT) {
      writeFileSync(`${process.env.CORPUS_REPORT}.pages`, `${failures.join("\n")}\n`);
      writeFileSync(`${process.env.CORPUS_REPORT}.pages-notes`, `${[...notes, `totals: ${JSON.stringify(total)}`].join("\n")}\n`);
      writeFileSync(`${process.env.CORPUS_REPORT}.pages-rows`, `${[HEADER, ...rows].join("\n")}\n`);
    }
    const text = `${[HEADER, ...rows].join("\n")}\n`;
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(`${failures.length} 件の失敗\n${failures.slice(0, 30).join("\n")}`).toBe("0 件の失敗\n");
    // 検査が空回りしていないこと
    expect(total.added).toBeGreaterThan(ADDED_AT_LEAST);
    expect(total.read).toBe(total.added);
    expect(total.drawn).toBeGreaterThan(DRAWN_AT_LEAST);
    expect(total.typed).toBeGreaterThan(TYPED_AT_LEAST);
    expect(total.back).toBeGreaterThan(BACK_AT_LEAST);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
