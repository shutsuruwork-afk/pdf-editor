// ページの流れの帳簿（docs/decisions.md「ページの流れの帳簿」）を、実在のPDF（pdf.js のコーパス）で確かめる：同じページの
// 2つの段落 A・B を、行が増えるまで伸ばす。ページの配置（すべての字・図形・画像・注釈の場所。A・B の行も含む）が、
//   order  ：A → B の順でも、B → A の順でも同じ
//   minusA ：A → B の後、A に足した字を消すと、B だけを伸ばしたページと同じ
//   minusB ：B → A の後、B に足した字を消すと、A だけを伸ばしたページと同じ
//   back   ：残りも消すと、元のページと同じ
// になるかを、ファイルごとに基準（test/corpus/ledger-0.tsv）に残す。描画は見ない（どの機械でも同じ結果）。場所は、
// 数で比べる（SAME まで。丸めた文字列で比べると、丸めの境目の字が「違う」ことになる）。
//
// 送る場所の足りないページでは、先に伸ばした段落が場所を取り、後の段落を伸ばす編集は断られる（order は refused。
// docs/decisions.md「収まらない編集は断る」）：断った編集は、ページを変えない（変えたら失敗）。そのときは、
// 先に足した字を消すと、元のページに戻るか（back）だけを見る（minusA・minusB は "-"）。1つだけでも伸ばせない
// （断られる）段落のある組は、ページが変わらないことだけを確かめて、数える（終わりの行の full）。differs は、分かっている限り
// （docs/decisions.md：送られた段落が切り抜きの窓で組み直せなくなる・ほかの段落を間で直すと、消した段落が元の命令で
// なく組み直した行になる）。結果が変わったら（よくなっても）、基準を更新して差分を見せる：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test ledger-corpus
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DocumentEditor, EditError, PdfDocument, PdfError, lineText, loadPredefined, type EditResult, type PageEditor } from "../src";
import { offsetOf, positionAt } from "../src/edit/paragraph";
import { PDFJS_CORPUS } from "./helpers/corpus";

const QUIET = { supplement: false } as const;
const HEADER = "file\tpage\tA\tB\tsent\torder\tminusA\tminusB\tback";
/** 見るページの数（ファイルの初めから）。ページごとに、隣り合う段落の2組と、最初と最後の段落の組 */
const PAGES = 4;
const strip = (s: string) => s.replace(/[\s­‐‑-]/gu, "");
const whole = (page: PageEditor, lines: readonly number[]) => strip(lines.map((i) => lineText(page.lines[i]!)).join("\n"));

/** 場所が同じと見る限り（pt）。送る長さは、行送り（数 pt）の単位 */
const SAME = 0.05;
interface Placed {
  readonly name: string;
  readonly at: readonly number[];
}

/** 配置：ページのすべての字（空白のほか）・図形・画像・注釈の場所 */
function arrangement(page: PageEditor): Placed[] {
  const out: Placed[] = [];
  page.text.chars.forEach((c) => {
    if (c.text.trim() !== "") out.push({ name: `c ${c.text}`, at: [c.matrix[4], c.matrix[5]] });
  });
  page.text.shapes.forEach((s) => out.push({ name: "s", at: s.box }));
  page.text.images.forEach((s) => out.push({ name: "i", at: s.box ?? [] }));
  page.annotations().forEach((a) => out.push({ name: "a", at: a.box }));
  return out;
}

/** 2つの配置が同じか：同じ名前のものが、1つずつ、SAME までの場所に対になる */
function same(a: readonly Placed[], b: readonly Placed[]): boolean {
  if (a.length !== b.length) return false;
  const cell = (x: Placed, dx: number, dy: number) => `${x.name}\u0000${x.at.length}\u0000${Math.floor(x.at[0] ?? 0) + dx}\u0000${Math.floor(x.at[1] ?? 0) + dy}`;
  const grid = new Map<string, Placed[]>();
  for (const x of b) {
    const key = cell(x, 0, 0);
    const list = grid.get(key);
    if (list) list.push(x);
    else grid.set(key, [x]);
  }
  for (const x of a) {
    let found = false;
    for (let dx = -1; dx <= 1 && !found; dx++) {
      for (let dy = -1; dy <= 1 && !found; dy++) {
        const list = grid.get(cell(x, dx, dy));
        const k = list ? list.findIndex((y) => y.at.every((v, i) => Math.abs(v - x.at[i]!) <= SAME)) : -1;
        if (k < 0) continue;
        list!.splice(k, 1);
        found = true;
      }
    }
    if (!found) return false;
  }
  return true;
}

describe("editing two paragraphs of a page of the pdf.js corpus", () => {
  it("comes to the same page whichever paragraph was edited first", async () => {
    await loadPredefined("all");
    PDFJS_CORPUS.check();
    const baselinePath = PDFJS_CORPUS.baseline("ledger", 0);
    const pw = PDFJS_CORPUS.passwords();
    const files = PDFJS_CORPUS.files(0, 1);
    const failures: string[] = [];
    const rows: string[] = [];
    const total = { pairs: 0, full: 0, sent: 0, refused: 0, order: 0, minusA: 0, minusB: 0, back: 0 };
    for (const file of files) {
      let bytes: Uint8Array;
      const open = () => new DocumentEditor(PdfDocument.load(bytes, { password: pw.get(file) ?? "" }));
      let editor: DocumentEditor;
      try {
        bytes = new Uint8Array(readFileSync(join(PDFJS_CORPUS.dir, file)));
        editor = open();
      } catch (err) {
        if (err instanceof PdfError) continue;
        throw err;
      }
      for (let p = 0; p < Math.min(PAGES, editor.pageCount); p++) {
        let first: PageEditor;
        try {
          first = editor.page(p);
        } catch (err) {
          if (err instanceof PdfError) continue;
          throw err;
        }
        // 2行より長い、編集できる段落：隣り合う2組と、最初と最後
        const multi = first.paragraphs.map((lines, k) => ({ k, lines })).filter((x) => x.lines.length >= 2 && x.lines.every((i) => !first.lines[i]!.locked));
        const texts = multi.map((x) => whole(first, x.lines));
        const all = first.paragraphs.map((lines) => whole(first, lines));
        const pairs: [number, number][] = [];
        for (let i = 0; i + 1 < multi.length && pairs.length < 2; i++) pairs.push([i, i + 1]);
        if (multi.length > 2) pairs.push([0, multi.length - 1]);
        for (const [ia, ib] of pairs) {
          const [ta, tb] = [texts[ia]!, texts[ib]!];
          // 文で見分けられる段落だけ（同じ文・ほかの段落の文の始まりになる文の段落は、除く）
          if (ta === "" || tb === "" || all.filter((t) => t.startsWith(ta)).length !== 1 || all.filter((t) => t.startsWith(tb)).length !== 1) continue;
          // 足す字：段落の最初の行の写し（その書体で書ける字）。読んだ字と書く字が同じもの（合字などは、除く）
          const copyOf = (x: { lines: readonly number[] }) => first.lines[x.lines[0]!]!.elements.map((e) => (e.kind === "cell" && !/^\p{M}+$/u.test(e.text) ? e.text : e.kind === "gap" ? " " : "")).join("").trim().slice(0, 40);
          const [ca, cb] = [copyOf(multi[ia]!), copyOf(multi[ib]!)];
          if (ca === "" || cb === "" || ca.normalize("NFKC") !== ca || cb.normalize("NFKC") !== cb) continue;
          const where = `${file} page ${p + 1} paragraphs ${multi[ia]!.k}, ${multi[ib]!.k}`;
          const run = (ed: DocumentEditor, f: (page: PageEditor) => EditResult | null): EditResult | null => {
            try {
              return f(ed.page(p));
            } catch (err) {
              if (err instanceof EditError || err instanceof PdfError) return null;
              failures.push(`${where}: ${(err as Error)?.stack ?? err}`);
              return null;
            }
          };
          const find = (page: PageEditor, target: string) => page.paragraphs.find((lines) => whole(page, lines) === target) ?? null;
          /** 段落の文の長さ（ページの文の中で。行の切れ目も数える） */
          const span = (page: PageEditor, lines: readonly number[]) => {
            const starts = page.fullText().starts;
            const last = lines[lines.length - 1]!;
            return offsetOf(page, starts, { line: last, index: page.lines[last]!.elements.length }) - offsetOf(page, starts, { line: lines[0]!, index: 0 });
          };
          /** 足した字の数（段落の文の伸び。ほかの段落の読み方が変わっても、変わらない）：編集器と段落ごと */
          const typed = new Map<string, number>();
          const grow = (ed: DocumentEditor, name: string, target: string, copy: string) =>
            run(ed, (page) => {
              const lines = find(page, target);
              if (!lines) return null;
              const last = lines[lines.length - 1]!;
              const end = { line: last, index: page.lines[last]!.elements.length };
              const before = span(page, lines);
              const r = page.edit(end, end, ` ${copy}`, QUIET);
              const after = ed.page(p);
              const grown = find(after, target + strip(copy));
              if (grown) typed.set(`${name} ${target}`, span(after, grown) - before);
              return r;
            });
          /** 足した字だけを消す：段落の終わりから、足した字の数だけ手前まで */
          const shrink = (ed: DocumentEditor, name: string, target: string, copy: string) =>
            run(ed, (page) => {
              const lines = find(page, target + strip(copy));
              const n = typed.get(`${name} ${target}`);
              if (!lines || n === undefined) return null;
              const last = lines[lines.length - 1]!;
              const to = { line: last, index: page.lines[last]!.elements.length };
              const starts = page.fullText().starts;
              const from = positionAt(page, starts, offsetOf(page, starts, to) - n);
              return from ? page.edit(from, to, "", QUIET) : null;
            });
          const at = (ed: DocumentEditor) => arrangement(ed.page(p));
          const s0 = at(editor);
          // A だけ・B だけ：どちらも、行が増えること
          const [ea, eb] = [open(), open()];
          const ra1 = grow(ea, "a", ta, ca);
          const rb1 = grow(eb, "b", tb, cb);
          // 1つだけでも場所がなくて断られる段落（full に数える）：ページは変わらない。組にはしない
          if (ra1?.refused === "room" || rb1?.refused === "room") {
            if (ra1?.refused === "room" && !same(at(ea), s0)) failures.push(`${where}: the refused edit of A alone changed the page`);
            if (rb1?.refused === "room" && !same(at(eb), s0)) failures.push(`${where}: the refused edit of B alone changed the page`);
            total.full++;
            continue;
          }
          if (!ra1 || !rb1 || !((ra1.added ?? 0) > 0) || !((rb1.added ?? 0) > 0)) continue;
          const [sA, sB] = [at(ea), at(eb)];
          // A → B と、B → A。後の編集が、場所がなくて断られたら（refused "room"）、ページは変わらない
          const rb2 = grow(ea, "a", tb, cb);
          const ra2 = rb2 && grow(eb, "b", ta, ca);
          if (!rb2 || !ra2) continue;
          const [noB, noA] = [rb2.refused === "room", ra2.refused === "room"];
          if (noB && !same(at(ea), sA)) failures.push(`${where}: the refused edit of B changed the page`);
          if (noA && !same(at(eb), sB)) failures.push(`${where}: the refused edit of A changed the page`);
          const order = noA || noB ? null : same(at(ea), at(eb));
          const sent = [ra1, rb1, rb2, ra2].some((r) => (r.sent ?? 0) !== 0 || r.scattered === true);
          // 足した字を消す（後の編集が断られていれば、先に足した字だけ）
          const minusA = noB ? undefined : shrink(ea, "a", ta, ca) ? same(at(ea), sB) : null;
          const backA = minusA !== null && shrink(ea, "a", noB ? ta : tb, noB ? ca : cb) ? same(at(ea), s0) : null;
          const minusB = noA ? undefined : shrink(eb, "b", tb, cb) ? same(at(eb), sA) : null;
          const backB = minusB !== null && shrink(eb, "b", noA ? tb : ta, noA ? cb : ca) ? same(at(eb), s0) : null;
          const word = (v: boolean | null | undefined) => (v === undefined ? "-" : v === null ? "refused" : v ? "ok" : "differs");
          total.pairs++;
          if (sent) total.sent++;
          if (noA || noB) total.refused++;
          if (order) total.order++;
          if (minusA) total.minusA++;
          if (minusB) total.minusB++;
          if (backA && backB) total.back++;
          rows.push([file, p + 1, multi[ia]!.k, multi[ib]!.k, sent ? "sent" : "-", order === null ? "refused" : order ? "same" : "differs", word(minusA), word(minusB), backA === null || backB === null ? "refused" : backA && backB ? "ok" : "differs"].join("\t"));
        }
      }
    }
    const text = `${[HEADER, ...rows, `# ${JSON.stringify(total)}`].join("\n")}\n`;
    if (process.env.CORPUS_REPORT) writeFileSync(`${process.env.CORPUS_REPORT}.ledger`, `${failures.join("\n")}\n${text}`);
    if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
    expect(failures).toEqual([]);
    expect(total.pairs).toBeGreaterThan(40);
    expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
  }, 3_600_000);
});
