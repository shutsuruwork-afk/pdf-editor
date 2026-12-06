// 実在のPDFのコーパス（pdf.js のテスト用PDF）で、段落の編集と組み直し（src/edit/paragraph.ts・PageEditor の
// edit / erase）を確かめる。gate でだけ走る。qpdf と poppler-utils（pdftoppm）が必要。
//
// 各ファイルの最初の2ページについて、決まった乱数で段落を選び（2行以上の段落があれば、その中から）、行の中の
// 語の終わりで、次を行う。どれも、行ったら取り消す：
//   何も入れない／その行にある語を2つ入れる／改行を入れる／次の行の途中まで消す／段落の始まりで前へ消す（前の段落とつなぐ）
// 次を守らなければ失敗：
// 1. PdfError・EditError のほかの例外を出さない。書き戻しの自己検証（「決めたとおりに書けていない」）に掛からない。
// 2. 何も入れない編集は、文書を変えない。
// 3. 編集のあと、ページを読み直すと（書き戻しの帳簿とは別に、字の列だけを比べて）、編集した段落のほかの字は、
//    すべて元の順に、元のコード・書体・位置のまま。
// 4. 編集した段落を読み直した文字列は、空白とハイフンを除いて（行の切れ目の空白・行の終わりのハイフンは、組み直すと
//    現れたり消えたりする）、元の文字列に、入れた字を足し、消した字を引いたもの。字の順も同じ。段落として
//    組み直せず、行の中で伸び縮みさせた編集（基準の「組み直した数」に入らないもの）では、決まり 3 だけを見る。
// 5. 1字ずつ打っても、まとめて入れても、同じ組みになる（空白でない字の、コード・書体・位置が同じ）。
// 6. 打った字を1つずつ消すと、段落の文字列は元に戻る（組みが元の行に戻るかは、基準に残す：元の行が、こちらの
//    詰め方と違う折り方をしていれば、戻らない）。
// 7. 取り消すと、編集する前と同じバイト列に書き直せる（rewrite）。
// さらに、語を入れた段落の1つを、独立した実装で確かめる（ページの回転がなく、枠が合うものだけ）：
// 8. poppler の描画（72 dpi）は、段落の帯（編集の前後の行を囲む枠の周りに、行の高さの2倍）の外では1画素も変わらない。
//    qpdf --check の判定が元より悪くならない。
// ファイルごとの結果（調べたページ数・2行以上の段落の数/段落の数・段落として組み直した数/変わった編集の数/試した数・
// 断った理由ごとの数・1字ずつ打った結果・消して戻った結果・描画）を test/corpus/reflow-N.tsv の基準と比べる。
// 変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test reflow-corpus
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DocumentEditor, EditError, PageEditor, PdfDocument, PdfError, inherited, lineText, loadPredefined,
  type EditResult, type EditableLine, type LineCell, type PageText, type Position, type TextChar,
} from "../../src";
import { passwords, pdfDir, pdfjs, sources } from "./corpus";
import { DPI, externalTools, hash, sameChar, type Image } from "./edit-corpus";
import { randomBytesFrom, rng } from "./random";

const HEADER = "file\tpages\tparagraphs\tedits\trefused\ttyped\terased\tdrawn";
const QUIET = { supplement: false } as const;

type Element = EditableLine["elements"][number];
const isSpace = (e: Element) => e.kind === "gap" || (e.text !== "" && e.text.trim() === "");
/** 比べる文字列：空白とハイフン（行の切れ目で現れたり消えたりする）を除く */
const strip = (s: string) => s.replace(/[\s\u00ad\u2010\u2011-]/gu, "");
const textOf = (page: PageEditor, lines: readonly number[]) => lines.map((i) => lineText(page.lines[i]!)).join("\n");
const elementsText = (line: EditableLine, from: number, to: number) => lineText({ ...line, elements: line.elements.slice(from, to) });

/** 行（lines の番号）の字（ページの chars の添字） */
function charsOf(page: PageEditor, lines: readonly number[]): Set<number> {
  const out = new Set<number>();
  for (const i of lines) for (const e of page.lines[i]!.elements) if (e.kind === "cell") for (const c of e.chars) out.add(c);
  return out;
}

/** inside のほかの字が、編集の後も、元の順に、元のコード・書体・位置のまま残っているか。合わなければ説明を返す */
function compareOutside(before: PageText, inside: ReadonlySet<number>, after: PageText): string | null {
  const outside = before.chars.filter((_, i) => !inside.has(i));
  let j = 0;
  for (const c of after.chars) if (j < outside.length && sameChar(outside[j]!, c, 1e-7)) j++;
  if (j === outside.length) return null;
  const c = outside[j]!;
  return `a character outside the paragraph changed: ${JSON.stringify(c.text)} at ${c.matrix[4]}, ${c.matrix[5]} (${j} of ${outside.length} kept)`;
}

/** 空白でない字 */
const inkOf = (text: PageText) => text.chars.filter((c) => c.text === "" || c.text.trim() !== "");

/** 2つのページの空白でない字が、同じコード・書体・位置か（描く順は問わない）。違えば説明を返す */
function inkDiffers(a: readonly TextChar[], b: readonly TextChar[]): string | null {
  if (a.length !== b.length) return `${a.length} characters, ${b.length} characters`;
  const CELL = 0.01;
  const key = (c: TextChar, dx: number, dy: number) => `${c.glyph.code}/${c.font.name}/${Math.round(c.matrix[4] / CELL) + dx}/${Math.round(c.matrix[5] / CELL) + dy}`;
  const same = (p: TextChar, q: TextChar) => p.matrix.every((v, i) => Math.abs(v - q.matrix[i]!) <= (i < 4 ? 1e-6 * Math.max(1, Math.abs(v)) : 1e-3));
  const buckets = new Map<string, TextChar[]>();
  for (const c of b) {
    const k = key(c, 0, 0);
    const list = buckets.get(k);
    if (list) list.push(c);
    else buckets.set(k, [c]);
  }
  for (const c of a) {
    let found = false;
    for (let dx = -1; dx <= 1 && !found; dx++) {
      for (let dy = -1; dy <= 1 && !found; dy++) {
        const list = buckets.get(key(c, dx, dy));
        const at = list ? list.findIndex((o) => same(c, o)) : -1;
        if (at < 0) continue;
        list!.splice(at, 1);
        found = true;
      }
    }
    if (!found) return `${JSON.stringify(c.text)} at ${c.matrix[4].toFixed(3)}, ${c.matrix[5].toFixed(3)} has no counterpart`;
  }
  return null;
}

/** 入れる所（語の終わり）と、入れる文字列（その行にある語を2つ。空白のない行では、続く字を4つまで） */
function pickInsertion(line: EditableLine, random: () => number): { index: number; text: string } {
  const e = line.elements;
  const words: [number, number][] = [];
  for (let i = 0; i < e.length; ) {
    if (isSpace(e[i]!)) {
      i++;
      continue;
    }
    let j = i;
    while (j < e.length && !isSpace(e[j]!)) j++;
    words.push([i, j]);
    i = j;
  }
  if (words.length === 0) return { index: 0, text: "" };
  // 結合する字（前の字に重ねる印。送りがない）は入れない：同じ印のすぐ隣に入れると、同じ場所に同じ字が重なり、
  // 重ね書き（見える字は1つ）として読まれるので、入れた字として確かめられない
  const cells = (from: number, to: number) => e.slice(from, to).map((x) => (x as LineCell).text).filter((t) => !/^\p{M}+$/u.test(t)).join("");
  const pick = () => words[Math.floor(random() * words.length)]!;
  if (words.length >= 2) {
    const [a, b, c] = [pick(), pick(), pick()];
    const [first, second] = [cells(b[0], Math.min(b[1], b[0] + 8)), cells(c[0], Math.min(c[1], c[0] + 8))];
    return { index: a[1], text: first === "" || second === "" ? "" : ` ${first} ${second}` };
  }
  const [from, to] = words[0]!;
  if (to - from < 2) return { index: to, text: cells(from, to) };
  const start = from + Math.floor(random() * (to - from));
  return { index: from + 1 + Math.floor(random() * (to - from - 1)), text: cells(start, Math.min(to, start + 4)) };
}

/** 2つの文字列の、最初に違う所の前後 */
function firstDifference(got: string, want: string): string {
  let i = 0;
  while (i < got.length && i < want.length && got[i] === want[i]) i++;
  return `at ${i}: ${JSON.stringify(got.slice(Math.max(0, i - 12), i + 12))} (${got.length}), expected ${JSON.stringify(want.slice(Math.max(0, i - 12), i + 12))} (${want.length})`;
}

export function reflowCorpusShard(shard: number, shards: number): void {
  const baselinePath = fileURLToPath(new URL(`../corpus/reflow-${shard}.tsv`, import.meta.url));
  const { write, qpdf, render } = externalTools("reflow");

  describe(`editing paragraphs of the pdf.js corpus, shard ${shard + 1}/${shards}`, () => {
    it("rewraps the paragraph that is edited, and changes nothing else", async () => {
      await loadPredefined("all");
      expect(existsSync(join(pdfjs, ".commit")), "コーパスがない：bash scripts/corpus.sh").toBe(true);
      expect(readFileSync(join(pdfjs, ".commit"), "utf8").split(" ")[0]!.trim()).toBe(sources.pdfjs.commit);
      const pw = passwords();
      const files = readdirSync(pdfDir).filter((f) => f.endsWith(".pdf")).sort().filter((_, i) => i % shards === shard);
      expect(files.length).toBeGreaterThan(200);

      const failures: string[] = [];
      /** 基準に数だけ残るもの（1字ずつ打った組みの違い・消しても戻らない組み）の詳しい記録（CORPUS_REPORT に書く） */
      const notes: string[] = [];
      const rows: string[] = [];
      const total = { composed: 0, typed: 0, back: 0, drawn: 0 };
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
        const row = { pages: 0, multi: 0, paragraphs: 0, composed: 0, changed: 0, tried: 0, refused: new Map<string, number>(), typed: "-", erased: "-", drawn: "-" };
        const refuse = (why: string) => row.refused.set(why, (row.refused.get(why) ?? 0) + 1);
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
        /** 取り消す */
        const undo = (steps: number) => {
          for (let k = 0; k < steps; k++) if (!editor.undo()) return void fail("undo failed");
        };
        /** 編集する。例外は、決まり 1 のとおりに扱う（断られたら null） */
        const run = (where: string, f: () => EditResult): EditResult | null => {
          try {
            return f();
          } catch (err) {
            if (!(err instanceof EditError)) fail(`${where}: ${(err as Error)?.stack ?? err}`);
            else if (err.message.includes("not written back as planned")) fail(`${where}: ${err.message}`);
            else refuse("error");
            return null;
          }
        };
        /** 編集して、変わったら結果を返す（取り消しは呼ぶ側）。変わらなければ、理由を数えて null */
        const apply = (where: string, f: () => EditResult): EditResult | null => {
          row.tried++;
          const r = run(where, f);
          if (!r) return null;
          if (r.refused) return refuse(r.refused), null;
          if (!r.changed) return refuse(r.rejected.length > 0 ? "font" : "unchanged"), null;
          row.changed++;
          if (r.added !== undefined) row.composed++;
          return r;
        };
        /** キャレットのある段落を読み直した文字列（空白とハイフンを除く） */
        const paragraphAt = (page: PageEditor, at: Position) => strip(textOf(page, page.paragraphs[page.paragraphOf(at.line)]!));

        const pages = Math.min(2, editor.pageCount);
        for (let p = 0; p < pages; p++) {
          const first = pageOf(p);
          if (!first) continue;
          row.pages++;
          row.paragraphs += first.paragraphs.length;
          row.multi += first.paragraphs.filter((ls) => ls.length >= 2).length;
          const usable = first.paragraphs.map((_, i) => i).filter((i) => first.paragraphs[i]!.every((l) => !first.lines[l]!.locked && first.lines[l]!.elements.length > 0));
          const multi = usable.filter((i) => first.paragraphs[i]!.length >= 2);
          const pool = multi.length > 0 ? multi : usable;
          for (let k = 0; k < 2 && pool.length > 0; k++) {
            const pa = pool.splice(Math.floor(random() * pool.length), 1)[0]!;
            const page = editor.page(p);
            const lines = page.paragraphs[pa]!;
            const nth = lines.length >= 2 ? Math.floor(random() * (lines.length - 1)) : 0;
            const li = lines[nth]!;
            const line = page.lines[li]!;
            const { index, text } = pickInsertion(line, random);
            if (text === "") continue;
            const at: Position = { line: li, index };
            const where = `page ${p + 1}, paragraph ${pa}, line ${li}, index ${index}`;
            const inside = charsOf(page, lines);
            const whole = strip(textOf(page, lines));
            const head = strip(`${textOf(page, lines.slice(0, nth))}${elementsText(line, 0, index)}`);
            /** 決まり 3・4：段落のほかの字と、段落の文字列 */
            const verify = (what: string, r: EditResult, want: string, around: ReadonlySet<number> = inside) => {
              const after = editor.page(p);
              const moved = compareOutside(page.text, around, after.text);
              if (moved) fail(`${where}, ${what}: ${moved}`);
              // 段落として組み直せず、行の中で伸び縮みさせた編集は、読み方を覚えない（行の編集の検査 edit-corpus が確かめる）
              if (r.added === undefined) return;
              const caret = r.position ?? r.anchor ?? null;
              if (!caret) return void fail(`${where}, ${what}: no caret after the edit`);
              const got = paragraphAt(after, caret);
              if (got !== want) fail(`${where}, ${what}: the paragraph reads differently ${firstDifference(got, want)}`);
            };

            // 何も入れない（決まり 2）
            const nothing = run(`${where}, inserting nothing`, () => page.edit(at, at, "", QUIET));
            if (nothing?.changed) {
              fail(`${where}: an edit that inserts nothing changed the document`);
              undo(1);
            }

            // 語を入れる
            const inserting = `inserting ${JSON.stringify(text)}`;
            const inserted = apply(`${where}, ${inserting}`, () => editor.page(p).edit(at, at, text, QUIET));
            let once: TextChar[] | null = null;
            if (inserted) {
              verify(inserting, inserted, head + strip(text) + whole.slice(head.length));
              once = inkOf(editor.page(p).text);
              // 独立した実装で確かめる（決まり 8）：ファイルで最初の、段落として組み直した1つ
              if (row.drawn === "-" && inserted.added !== undefined) {
                const after = editor.page(p);
                const now = inserted.position ? after.paragraphs[after.paragraphOf(inserted.position.line)]!.map((i) => after.lines[i]!) : [];
                row.drawn = drawn(p, page, [...lines.map((i) => page.lines[i]!), ...now], `${where}, ${inserting}`);
                if (row.drawn === "same") total.drawn++;
              }
              undo(1);
            }

            // 1字ずつ打つ（決まり 5）・1つずつ消す（決まり 6）：ファイルで最初の、段落として組み直した1つ
            if (once && inserted?.added !== undefined && row.typed === "-") {
              let pos: Position | null = at;
              let steps = 0;
              const step = (what: string, f: (pos: Position) => EditResult): boolean => {
                const r = run(`${where}, ${what}`, () => f(pos!));
                if (r?.changed) steps++;
                if (!r || r.refused || r.rejected.length > 0 || !r.position) return false;
                pos = r.position;
                return true;
              };
              const letters = [...text];
              if (!letters.every((ch) => step(`typing ${JSON.stringify(text)} character by character`, (q) => editor.page(p).edit(q, q, ch, QUIET)))) row.typed = "skip:stopped";
              else {
                const differs = inkDiffers(inkOf(editor.page(p).text), once);
                row.typed = differs ? "differs" : "same";
                if (differs) fail(`${where}: typing ${JSON.stringify(text)} character by character composes the paragraph differently from inserting it at once: ${differs}`);
                else total.typed++;
                if (!letters.every(() => step(`erasing ${JSON.stringify(text)} character by character`, (q) => editor.page(p).erase(q, -1, QUIET)))) row.erased = "skip:stopped";
                else {
                  const after = editor.page(p);
                  const moved = compareOutside(page.text, inside, after.text);
                  if (moved) fail(`${where}, typing and erasing ${JSON.stringify(text)}: ${moved}`);
                  const got = paragraphAt(after, pos!);
                  if (got !== whole) fail(`${where}, typing and erasing ${JSON.stringify(text)}: the paragraph reads differently ${firstDifference(got, whole)}`);
                  const back = inkDiffers(inkOf(after.text), inkOf(page.text));
                  row.erased = back ? "differs" : "back";
                  if (back) notes.push(`${file}: ${where}, typing and erasing ${JSON.stringify(text)}: ${back}`);
                  else total.back++;
                }
              }
              undo(steps);
            }

            // 改行を入れる：段落が2つになる。キャレットは、後ろの段落の始まり
            const broken = apply(`${where}, breaking the paragraph`, () => editor.page(p).edit(at, at, "\n", QUIET));
            if (broken) {
              const after = editor.page(p);
              const moved = compareOutside(page.text, inside, after.text);
              if (moved) fail(`${where}, breaking the paragraph: ${moved}`);
              if (broken.position) {
                const second = after.paragraphs[after.paragraphOf(broken.position.line)]!;
                if (second[0] !== broken.position.line || broken.position.index !== 0) fail(`${where}, breaking the paragraph: the caret is not at the start of a paragraph`);
                const got = (second[0]! > 0 ? paragraphAt(after, { line: second[0]! - 1, index: 0 }) : "") + strip(textOf(after, second));
                if (got !== whole) fail(`${where}, breaking the paragraph: the two paragraphs read differently ${firstDifference(got, whole)}`);
              } else if (broken.anchor) {
                // 段落の終わりで改行した：後ろは空の段落（文書には書けない）
                const got = paragraphAt(after, broken.anchor);
                if (got !== whole) fail(`${where}, breaking the paragraph at its end: the paragraph reads differently ${firstDifference(got, whole)}`);
              } else fail(`${where}, breaking the paragraph: no caret after the edit`);
              undo(1);
            }

            // 次の行の途中まで消す
            const below = lines[nth + 1];
            if (below !== undefined) {
              const next = page.lines[below]!;
              const to: Position = { line: below, index: pickInsertion(next, random).index };
              const removed = strip(`${elementsText(line, index, line.elements.length)}${elementsText(next, 0, to.index)}`);
              const deleting = `deleting to line ${below}, index ${to.index}`;
              const deleted = apply(`${where}, ${deleting}`, () => editor.page(p).edit(at, to, "", QUIET));
              if (deleted) {
                verify(deleting, deleted, head + whole.slice(head.length + removed.length));
                undo(1);
              }
            }

            // 段落の始まりで前へ消す：前の段落（読む順）とつながる
            if (lines[0]! > 0) {
              const previous = page.paragraphs[page.paragraphOf(lines[0]! - 1)]!;
              const joined = apply(`${where}, joining with the paragraph before`, () => editor.page(p).erase({ line: lines[0]!, index: 0 }, -1, QUIET));
              if (joined) {
                verify("joining with the paragraph before", joined, strip(textOf(page, previous)) + whole, charsOf(page, [...previous, ...lines]));
                undo(1);
              }
            }
          }
        }
        if (row.changed > 0 || row.typed !== "-") {
          const back = doc.rewrite(fixed());
          if (!Buffer.from(back).equals(Buffer.from(original))) fail("after undoing every edit, the document is not rewritten to the same bytes");
        }
        total.composed += row.composed;
        const refused = [...row.refused].sort(([a], [b]) => (a < b ? -1 : 1)).map(([why, n]) => `${why}:${n}`).join(",") || "-";
        rows.push([file, row.pages, `${row.multi}/${row.paragraphs}`, `${row.composed}/${row.changed}/${row.tried}`, refused, row.typed, row.erased, row.drawn].join("\t"));

        /**
         * 編集した今の文書のページ p を描いて、元の文書と比べる（決まり 8）。band は、編集の前後の段落の行。
         * 結果の欄の値を返す
         */
        function drawn(p: number, page: PageEditor, band: readonly EditableLine[], what: string): string {
          const visible = band.flatMap((l) => l.elements).some((e) => e.kind === "cell" && e.text.trim() !== "");
          if (!visible) return "skip:blank";
          const rotate = doc.resolve(inherited(doc, doc.getPages()[p]!.dict, "Rotate"));
          if (typeof rotate === "number" && rotate % 360 !== 0) return "skip:rotated";
          const originalPath = write(original);
          const a = render(originalPath, password, p);
          if (!a) return "skip:render";
          const [x0, y0, x1, y1] = page.bounds;
          const scale = DPI / 72;
          if (Math.abs(a.width - (x1 - x0) * scale) > 1 || Math.abs(a.height - (y1 - y0) * scale) > 1) return "skip:box";
          const path = write(doc.rewrite(fixed()));
          if (qpdf(path, password) > qpdf(originalPath, password)) fail(`${what}: qpdf --check got worse`);
          const b = render(path, password, p);
          if (!b) return fail(`${what}: poppler does not render the page after the edit`), "skip:render";
          if (b.width !== a.width || b.height !== a.height) return fail(`${what}: the page size changed`), "skip:size";
          // 帯：行の枠（始まりから終わり、上端から下端）の周りに、行の高さの2倍。行をすべて囲む、画素の矩形
          const xs: number[] = [];
          const ys: number[] = [];
          for (const l of band) {
            if (l.stops.length === 0) continue;
            const size = Math.max(l.line.size, l.ascent + l.descent);
            const s0 = Math.min(l.stops[0]!, l.stops[l.stops.length - 1]!) - 2 * size;
            const s1 = Math.max(l.stops[0]!, l.stops[l.stops.length - 1]!) + 2 * size;
            for (const [s, t] of [[s0, l.baseline - l.ascent - 2 * size], [s0, l.baseline + l.descent + 2 * size], [s1, l.baseline - l.ascent - 2 * size], [s1, l.baseline + l.descent + 2 * size]] as const) {
              const c = PageEditor.point(l, s, t);
              xs.push((c[0] - x0) * scale);
              ys.push((y1 - c[1]) * scale);
            }
          }
          const px0 = Math.max(0, Math.floor(Math.min(...xs)) - 2);
          const px1 = Math.min(b.width, Math.ceil(Math.max(...xs)) + 2);
          const py0 = Math.max(0, Math.floor(Math.min(...ys)) - 2);
          const py1 = Math.min(b.height, Math.ceil(Math.max(...ys)) + 2);
          if (!outsideChanged(a, b, px0, px1, py0, py1)) return "same";
          const again = render(originalPath, password, p);
          if (!again || !again.pixels.equals(a.pixels)) return "skip:unstable";
          fail(`${what}: rendering changed outside the paragraph`);
          return "changed";
        }
      }

      if (process.env.CORPUS_REPORT) {
        writeFileSync(`${process.env.CORPUS_REPORT}.reflow.${shard}`, `${failures.join("\n")}\n`);
        writeFileSync(`${process.env.CORPUS_REPORT}.reflow-notes.${shard}`, `${notes.join("\n")}\n`);
      }
      const text = `${[HEADER, ...rows].join("\n")}\n`;
      if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
      expect(`${failures.length} 件の失敗\n${failures.slice(0, 30).join("\n")}`).toBe("0 件の失敗\n");
      // 検査が空回りしていないこと
      expect(total.composed).toBeGreaterThan(300);
      expect(total.typed).toBeGreaterThan(50);
      expect(total.back).toBeGreaterThan(20);
      expect(total.drawn).toBeGreaterThan(50);
      expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
    }, 1_800_000);
  });
}

/** 2つの画（同じ大きさ）が、矩形 [px0, px1) × [py0, py1) の外で違うか */
function outsideChanged(a: Image, b: Image, px0: number, px1: number, py0: number, py1: number): boolean {
  const stride = b.width * 3;
  for (let y = 0; y < b.height; y++) {
    const ra = a.pixels.subarray(y * stride, (y + 1) * stride);
    const rb = b.pixels.subarray(y * stride, (y + 1) * stride);
    if (ra.equals(rb)) continue;
    if (y < py0 || y >= py1) return true;
    if (px0 > 0 && !ra.subarray(0, px0 * 3).equals(rb.subarray(0, px0 * 3))) return true;
    if (px1 < b.width && !ra.subarray(px1 * 3).equals(rb.subarray(px1 * 3))) return true;
  }
  return false;
}
