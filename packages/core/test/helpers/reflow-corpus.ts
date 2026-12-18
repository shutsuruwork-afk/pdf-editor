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
//    すべて元の順に、元のコード・書体のまま。位置は、元のままか、後ろへ送られたもの：送られた字は、行ごとに同じ
//    長さだけ、行送りの向きに動き、ほかは何も変わらない。送られた行は、編集した段落の始まりより下にあり、動く
//    向きはページの中で1つ。送る前に重なっていなかった行どうしは、送った後も重ならない。いちばん長く送った長さは、
//    編集の結果（sent）と同じ。図形・画像も同じ：数・見た目・形は変わらず、位置は、元のままか、行送りの向きに
//    動いたもの（見える範囲も同じだけ動く）。行の枠の中に収まるもの（下線・地の色）は、その行と同じだけ動く
//    （graphicMoves）。伸ばした図形（表の欄・段落を囲む枠）は、形だけが変わる：直線の辺の端は、元のままか、行送りの
//    向きに同じ長さだけ動いたもの。動いた端は、どれも動かない端より先にあり、動いた端と動かない端を結ぶ辺は、
//    行送りの向きに平行（縦の辺が長くなるだけ）。
// 4. 編集した段落を読み直した文字列は、空白とハイフンを除いて（行の切れ目の空白・行の終わりのハイフンは、組み直すと
//    現れたり消えたりする）、元の文字列に、入れた字を足し、消した字を引いたもの。字の順も同じ。段落として
//    組み直せず、行の中で伸び縮みさせた編集（基準の「組み直した数」に入らないもの）では、決まり 3 だけを見る。
// 5. 1字ずつ打っても、まとめて入れても、同じ組みになる（空白でない字の、コード・書体・位置が同じ）。
// 6. 打った字を1つずつ消すと、段落の文字列は元に戻る（組みが元の行に戻るかは、基準に残す：元の行が、こちらの
//    詰め方と違う折り方をしていれば、戻らない）。行を増やして後ろを送ってから、足した字を消して段落の行が元の数に
//    戻れば、後ろに続くもの（字・図形・画像）も、元の位置に戻る。
// 7. 取り消すと、編集する前と同じバイト列に書き直せる（rewrite）。
// 段落の終わりに、その段落の最初の行の字を入れて行を増やし（後ろに続くものが送られる）、最後の行を消して行を減らす
// （後ろが上がる）。どちらも、上の決まりで確かめる。
// さらに、語を入れた段落の1つと、行を増やして後ろを送った段落の1つを、独立した実装で確かめる（ページの回転がなく、
// 枠が合うものだけ）：
// 8. poppler の描画（72 dpi）は、段落の帯（編集の前後の行を囲む枠の周りに、行の高さの2倍）と、送った行の帯（送る
//    前後の行の枠の周りに、同じ余白）の外では1画素も変わらない。qpdf --check の判定が元より悪くならない。
// 9. 送った行は、送った先に、元と同じ画素で描かれる：送る長さがちょうど整数の画素になる解像度で描いて、いちばん
//    長く送った行の枠の中の画素を、送る前の同じ行の枠の中の画素と比べる（横書きで、行送りがページの下向きの
//    ときだけ）。ページの下の端を越えて、続きのページ（ページをまたぐ流れ）へ行った行は、編集の後の文書の、その
//    ページを描いて比べる（送る長さは、そのページの上で動いた長さ）。行は、ページの境で分かれない（決まり 3）。
// 10. 伸ばした欄・枠の跡：編集の結果が、伸ばしたかたまりの動いた跡に続く画の、元にする帯（MovedBlock.stretch.from。
//    画面の即時の映しが、これを頼りに描く）を返したら、その跡には、帯の画が続いている：決まり 9 と同じ解像度で
//    描いた編集の後の跡の画素は、どの行も、編集の前の画の、帯の中ほどを横切る1行と同じ（跡に来たもの＝送った字・
//    打った字・送った図形と画像・伸ばした図形の動いた部分・動いた注釈の所は除く）。ファイルで最初の1つ。ページの
//    字が、どれも字形の分かる書体（埋め込み）のときだけ：埋め込まれていない書体の字は、poppler が機械の書体で
//    描く（インクの範囲が、機械で変わる）。
// 11. 字に付いた飾り（src/edit/decor.ts）：編集した段落の行の字に付いていた図形（下線・地の色…）と注釈（リンク・蛍光ペン…）
//    が、編集で変わった（動いた・伸び縮みした・分かれた・なくなった）なら、編集の後のページで読み直しても、字に
//    付いていて、覆う字は、元と同じ字の列に、打った字の続きが1か所に入ったか、消した字の続きが1か所から抜けたもの
//    （なくなった飾りは、覆っていた字がすべて消えている）。付いているかは、ここで数え直す（test/helpers/decor-corpus.ts。
//    書き戻しの帳簿は使わない）。変わらなかった飾りが、字から外れた（字が動いたのに、元の所に残った）数は、基準に残す。
//    1字ずつ打っても、まとめて入れても、図形と注釈は同じ所（決まり 5）。打った字を消して、字が元の位置に戻れば、
//    図形と注釈も元の所（決まり 6）。
// 読み方が1つに決まらずに後ろを送らなかった編集（held: "held"）は、場所を記録（CORPUS_REPORT の reflow-notes）に残す。
// ファイルごとの結果（調べたページ数・2行以上の段落の数/段落の数・段落として組み直した数/変わった編集の数/試した数・
// 断った理由ごとの数・1字ずつ打った結果・消して戻った結果・描画・後ろを送った編集の数と送れなかった理由ごとの数・
// 送った行の描画・伸ばしたかたまりの跡の描画・字と一緒に動いた飾りの数/字から外れて残った飾りの数）を
// test/corpus/reflow-N.tsv の基準と比べる。
// 変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_CORPUS_BASELINE=1 GATE=1 pnpm --filter @pdf-editor/core test reflow-corpus
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DocumentEditor, EditError, PageEditor, PdfDict, PdfDocument, PdfError, clipped, inherited, lineText, loadPredefined, textSpacePath,
  type Box, type EditResult, type EditableLine, type LineCell, type MovedBlock, type PageImage, type PageShape, type PageText, type Position, type TextChar,
} from "../../src";
import { PDFJS_CORPUS, leastOf, type CorpusSet } from "./corpus";
import { barsOfShape, cornersOf, coverDiffers, coveredInk, decorSame, decorState, type Ink } from "./decor-corpus";
import { DPI, externalTools, hash, sameChar, type Image } from "./edit-corpus";
import { randomBytesFrom, rng } from "./random";

const HEADER = "file\tpages\tparagraphs\tedits\trefused\ttyped\terased\tdrawn\tflow\tshifted\ttrail\tdecor";
const QUIET = { supplement: false } as const;

type Element = EditableLine["elements"][number];
const isSpace = (e: Element) => e.kind === "gap" || (e.text !== "" && e.text.trim() === "");
/** 比べる文字列：空白とハイフン（行の切れ目で現れたり消えたりする）を除く */
const strip = (s: string) => s.replace(/[\s\u00ad\u2010\u2011-]/gu, "");
const textOf = (page: PageEditor, lines: readonly number[]) => lines.map((i) => lineText(page.lines[i]!)).join("\n");
const elementsText = (line: EditableLine, from: number, to: number) => lineText({ ...line, elements: line.elements.slice(from, to) });
/** 行の要素 from 〜 to − 1 のうち、字（空白でないもの）の数 */
const inkCount = (line: EditableLine, from: number, to: number) => line.elements.slice(from, to).filter((e) => !isSpace(e) && !(e.kind === "cell" && e.blank)).length;

/** 行（lines の番号）の字（ページの chars の添字） */
function charsOf(page: PageEditor, lines: readonly number[]): Set<number> {
  const out = new Set<number>();
  for (const i of lines) for (const e of page.lines[i]!.elements) if (e.kind === "cell") for (const c of e.chars) out.add(c);
  return out;
}

type Vec = readonly [number, number];
/** 編集が入れた文字列と、消した字（空白でないもの）の数：飾りの覆う字の変わり方を確かめるのに使う（決まり 11） */
interface EditText {
  readonly typed: string;
  readonly removed: number;
  /** 編集の結果が返した、字と一緒に動かせなかった飾りの数（外観を持つ注釈は、いちばん長い部分へだけ動く） */
  readonly left?: number;
}
const NO_TEXT: EditText = { typed: "", removed: 0 };
/** 字と一緒に動いた飾りの数と、字から外れて残った飾りの数 */
interface DecorCount {
  followed: number;
  stale: number;
}
/** 字に付く注釈の種類 */
const DECOR_ANNOTATIONS = new Set(["Link", "Highlight", "Underline", "StrikeOut", "Squiggly"]);
type Placed = ReturnType<PageEditor["annotations"]>[number];
/** 編集の前の注釈ごとの、後の注釈（同じ参照。参照のないものは、並びの順）。なくなっていれば null */
function pairAnnotations(was: readonly Placed[], now: readonly Placed[]): (Placed | null)[] {
  const byRef = new Map(now.flatMap((a) => (a.ref ? [[`${a.ref.num} ${a.ref.gen}`, a] as const] : [])));
  const loose = now.filter((a) => !a.ref);
  let k = 0;
  return was.map((a) => (a.ref ? (byRef.get(`${a.ref.num} ${a.ref.gen}`) ?? null) : (loose[k++] ?? null)));
}
/**
 * 注釈の描かれる範囲：外観のない注釈（リンクなど）は、表示する側が、範囲（/Rect）の縁に枠の線を引く（太さは /BS の /W、
 * なければ /Border の3つ目、なければ 1。§12.5.2・§12.5.4）。線は、範囲の外へ出る：太さだけ広く見る
 */
function annotationReach(doc: PdfDocument, a: Placed): Box {
  if (a.drawn) return a.box;
  const dict = a.ref ? doc.resolve(a.ref) : null;
  let width: unknown = 1;
  if (dict instanceof PdfDict) {
    const style = doc.resolve(dict.get("BS"));
    const border = doc.resolve(dict.get("Border"));
    if (style instanceof PdfDict && typeof doc.resolve(style.get("W")) === "number") width = doc.resolve(style.get("W"));
    else if (Array.isArray(border) && border.length >= 3) width = doc.resolve(border[2]);
  }
  const w = typeof width === "number" && Number.isFinite(width) ? Math.max(0, width) : 1;
  return [a.box[0] - w, a.box[1] - w, a.box[2] + w, a.box[3] + w];
}
/** 検査が空回りしていないことを見る下限（分割ごと）：後ろを送った編集の数・送った行の描画が元と同じだった文書の数 */
const SENT_AT_LEAST = 60;
const SHIFTED_AT_LEAST = 5;
/** 同じ下限：後ろを送ってから、足した字を消して、後ろが元の位置に戻ったことを確かめた編集の数 */
const RETURNED_AT_LEAST = 15;
/** 同じ下限：字に付いた飾り（下線・リンク…）が、編集のとおりに字に付いたままだった、と確かめた数（決まり 11） */
const FOLLOWED_AT_LEAST = 25;

/**
 * inside（編集した段落の字）のほかの字が、編集の後も、元の順に、元のコード・書体のまま残っているか（決まり 3）。
 * 位置は、元のままか、行ごとに同じ長さだけ行送りの向き n に動いたもの。合わなければ説明（problem）を返す。
 * shifts は、動いた行（page.lines の番号）→ 動いた長さ（n の向きが正）。sheetOf は、後の字（after.chars の番号）の載る
 * ページ（ページを分けてあるページ：位置は、縦に続く1枚の上のもの。なければ、どれも同じページ）
 *
 * 突き合わせは、描く順による：書き戻しは命令をその場で書き換えるので、段落の字が描かれていた所（描く順で、
 * 段落のほかの字の間）にだけ、新しい字が入る。段落のほかの字の続きは、後でも続いたまま並んでいる。
 * 位置から探すと、同じ字が同じ所に重ねて描かれた文書や、同じ行が行送りの間隔で並ぶ文書で、相手を取り違える。
 */
function outsideMoves(page: PageEditor, inside: ReadonlySet<number>, after: PageText, n: Vec, sheetOf: ((char: number) => number) | null = null): { problem: string | null; shifts: Map<number, number>; to: Int32Array } {
  const [B, A] = [page.text.chars, after.chars];
  const shifts = new Map<number, number>();
  /** 元の字ごとの、後の字（after.chars の番号。段落の字・突き合わせられなかった字は -1） */
  const to = new Int32Array(B.length).fill(-1);
  const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));
  const show = (c: TextChar) => `${JSON.stringify(c.text)} at ${c.matrix[4]}, ${c.matrix[5]}`;
  /**
   * 元の字 b が、後の字 a として描かれているなら、動いた長さ（動いていなければ 0）。違う字なら null。
   * 同じ字形・書体で、行列の向きと大きさも同じ。位置は、ちょうど同じか、行送りの向きにだけ違う
   */
  const moved = (b: TextChar, a: TextChar): number | null => {
    if (a.glyph.code !== b.glyph.code || a.glyph.length !== b.glyph.length || a.font.name !== b.font.name || a.text !== b.text) return null;
    if (![0, 1, 2, 3].every((j) => near(a.matrix[j]!, b.matrix[j]!, 1e-7))) return null;
    if (near(a.matrix[4], b.matrix[4], 1e-7) && near(a.matrix[5], b.matrix[5], 1e-7)) return 0;
    const [dx, dy] = [a.matrix[4] - b.matrix[4], a.matrix[5] - b.matrix[5]];
    const k = dx * n[0] + dy * n[1];
    return Math.abs(dx - k * n[0]) <= 2e-4 && Math.abs(dy - k * n[1]) <= 2e-4 && Math.abs(k) > 2e-4 ? k : null;
  };
  // 元の字を、段落のほかの字の続き（segments）に分ける。続きの間（と、trailing なら最後）に、段落の字がある
  const segments: number[][] = [[]];
  let gap = false;
  for (let i = 0; i < B.length; i++) {
    if (inside.has(i)) gap = true;
    else {
      if (gap) segments.push([]);
      gap = false;
      segments[segments.length - 1]!.push(i);
    }
  }
  const trailing = gap;
  const kept = segments.reduce((sum, s) => sum + s.length, 0);
  const fresh = A.length - kept; // 後の、段落の字の数
  if (fresh < 0) return { problem: `characters outside the paragraph are gone: ${kept} before, ${A.length} on the page after`, shifts, to };
  /** 続き s が、後の j 番目から並んでいれば、動いた字の数。並んでいなければ -1 */
  const lies = (s: readonly number[], j: number): number => {
    if (j + s.length > A.length) return -1;
    let count = 0;
    for (let t = 0; t < s.length; t++) {
      const k = moved(B[s[t]!]!, A[j + t]!);
      if (k === null) return -1;
      if (k !== 0) count++;
    }
    return count;
  };
  // 続きごとに、後での始まりを決める：前に入った段落の字の数（0 以上、合わせて fresh）を選ぶ。短い続きは
  // 何通りにも並びうるので、動いた字の少ない選び方から試し、先で合わなくなれば戻る
  const start = new Int32Array(segments.length).fill(-1);
  let budget = 200_000;
  let stuck = segments[0]!.length > 0 ? segments[0]![0]! : -1;
  const place = (t: number, j: number, used: number): boolean => {
    if (t === segments.length) return trailing ? used <= fresh : used === fresh;
    const s = segments[t]!;
    const last = t === segments.length - 1 && !trailing;
    const options: [number, number][] = [];
    for (let c = last ? fresh - used : 0; c <= fresh - used; c++) {
      if (--budget < 0) return false;
      const count = lies(s, j + c);
      if (count >= 0) options.push([count, c]);
    }
    options.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    for (const [, c] of options) {
      start[t] = j + c;
      if (place(t + 1, j + c + s.length, used + c)) return true;
      if (budget < 0) return false;
    }
    if (s.length > 0 && (stuck < 0 || s[0]! > stuck)) stuck = s[0]!;
    return false;
  };
  if (lies(segments[0]!, 0) < 0) {
    const first = segments[0]!.find((ci, t) => moved(B[ci]!, A[t]!) === null)!;
    return { problem: `a character outside the paragraph changed: ${show(B[first]!)}`, shifts, to };
  }
  start[0] = 0;
  if (!place(1, segments[0]!.length, 0)) {
    return { problem: budget < 0 ? "the characters outside the paragraph could not be followed" : `a character outside the paragraph changed, or is not drawn in its order: ${stuck >= 0 ? show(B[stuck]!) : "(none)"}`, shifts, to };
  }
  /** 段落のほかの字が動いた長さ（段落の字は NaN） */
  const by = new Float64Array(B.length).fill(NaN);
  segments.forEach((s, t) =>
    s.forEach((ci, u) => {
      to[ci] = start[t]! + u;
      by[ci] = moved(B[ci]!, A[to[ci]!]!)!;
    }),
  );
  // 行は、行ごとに同じ長さだけ動く
  const inLine = new Uint8Array(B.length);
  for (let li = 0; li < page.lines.length; li++) {
    const chars = page.lines[li]!.elements.flatMap((e) => (e.kind === "cell" ? e.chars : []));
    if (chars.length === 0 || chars.some((c) => inside.has(c))) continue;
    const k = by[chars[0]!]!;
    for (const c of chars) {
      inLine[c] = 1;
      if (k === 0 ? by[c] !== 0 : Math.abs(by[c]! - k) > 2e-4) return { problem: `a line outside the paragraph did not move as one: ${JSON.stringify(lineText(page.lines[li]!))} (${show(B[c]!)} by ${by[c]}, the line by ${k})`, shifts, to };
    }
    if (k !== 0) shifts.set(li, k);
  }
  // どの行にも入らない字（何も描かない字など）：元のままか、どれかの行と同じだけ動いた
  const lengths = [...new Set(shifts.values())];
  for (let ci = 0; ci < B.length; ci++) {
    if (inLine[ci] || inside.has(ci) || by[ci] === 0) continue;
    if (!lengths.some((l) => Math.abs(l - by[ci]!) <= 2e-4)) return { problem: `a character outside the paragraph and outside the lines moved on its own: ${show(B[ci]!)} by ${by[ci]}`, shifts, to };
  }
  const before = page.text;
  if (shifts.size === 0) return { problem: null, shifts, to };
  // 動く向きは1つ。動いた行は、編集した段落の始まりより下
  const signs = new Set([...shifts.values()].map((k) => Math.sign(k)));
  if (signs.size > 1) return { problem: "lines outside the paragraph moved in both directions", shifts, to };
  const along = (c: TextChar) => c.matrix[4] * n[0] + c.matrix[5] * n[1];
  let top = Infinity;
  for (const ci of inside) top = Math.min(top, along(before.chars[ci]!));
  const size = (li: number) => page.lines[li]!.line.size;
  for (const [li] of shifts) {
    const first = page.lines[li]!.elements.find((e) => e.kind === "cell") as LineCell;
    if (along(before.chars[first.chars[0]!]!) < top - 0.5 * size(li)) return { problem: `a line above the paragraph moved: ${JSON.stringify(lineText(page.lines[li]!))}`, shifts, to };
  }
  // 送る前に重なっていなかった行どうしは、送った後も重ならない（段落の行と同じ向きの行。向きは、最初に動いた行のもの）。
  // 比べるのは、編集の後、同じページに載る行どうし：縦に続く1枚の上では、続きのページへ行った行が、元のページの
  // 本文の下にあるもの（ページ番号・柱）と同じ所に来るが、載るページが違う
  const sheetAfter = (l: number): number | null => {
    if (!sheetOf) return 0;
    const first = page.lines[l]!.elements.find((e) => e.kind === "cell") as LineCell | undefined;
    const a = first ? to[first.chars[0]!]! : -1;
    return a >= 0 ? sheetOf(a) : null;
  };
  const d = page.lines[[...shifts.keys()][0]!]!.direction;
  const bands: ([number, number, number, number] | null)[] = page.lines.map((l) => {
    const cos = l.direction[0] * d[0] + l.direction[1] * d[1];
    const up = l.normal[0] * n[0] + l.normal[1] * n[1];
    if (Math.abs(cos) < 0.9999 || Math.abs(up) < 0.9999 || l.stops.length === 0 || l.elements.some((e) => e.kind === "cell" && e.chars.some((c) => inside.has(c)))) return null;
    const [s0, s1] = [l.stops[0]! * cos, l.stops[l.stops.length - 1]! * cos].sort((p, q) => p - q) as [number, number];
    const base = l.baseline * up;
    return up > 0 ? [s0, s1, base - l.ascent, base + l.descent] : [s0, s1, base - l.descent, base + l.ascent];
  });
  const meet = (p: readonly number[], q: readonly number[], dp: number, dq: number) => p[0]! < q[1]! - 1e-3 && p[1]! > q[0]! + 1e-3 && p[2]! + dp < q[3]! + dq - 1e-3 && p[3]! + dp > q[2]! + dq + 1e-3;
  for (const [li, k] of shifts) {
    const p = bands[li];
    if (!p) continue;
    for (let lj = 0; lj < bands.length; lj++) {
      const q = bands[lj];
      if (!q || lj === li) continue;
      const kj = shifts.get(lj) ?? 0;
      if (Math.abs(kj - k) <= 2e-4) continue;
      const [si, sj] = [sheetAfter(li), sheetAfter(lj)];
      if (si !== null && sj !== null && si !== sj) continue;
      if (!meet(p, q, 0, 0) && meet(p, q, k, kj)) return { problem: `a line that was sent on now runs into another: ${JSON.stringify(lineText(page.lines[li]!))} into ${JSON.stringify(lineText(page.lines[lj]!))}`, shifts, to };
    }
  }
  return { problem: null, shifts, to };
}

/**
 * 注釈（決まり 3）：動いた行の上にある注釈（中央が、その行の枠の中）は、その行と同じだけ動き、動かない行の上の
 * 注釈は、元のまま。動いた注釈は、動かない行（編集した段落の行も）に掛かっていない。行の上にない注釈（図や余白への書き込み）は、動かないか、どれかの行と同じだけ・編集が送ったと
 * 言う長さ（sent）だけ動く。own は、編集した段落の行（行として数えない）。合わなければ説明を返す。
 * 編集した段落の行の字に付いた注釈（リンク・蛍光ペン…）は、決まり 11 で見る：変わったなら、字に付いたまま（edit は、
 * 編集が入れた文字列と、消した字の数）
 */
function annotationsDiffer(page: PageEditor, after: PageEditor, shifts: ReadonlyMap<number, number>, own: ReadonlySet<number>, n: Vec, sent: number, edit: EditText): { problem: string | null; settled: Set<number> } & DecorCount {
  const [was, now] = [page.annotations(), after.annotations()];
  const pairs = pairAnnotations(was, now);
  /** 字と一緒に動いた・なくなった注釈（決まり 11 で見た。後ろへ送ったものとしては数えない） */
  const settled = new Set<number>();
  const count: DecorCount = { followed: 0, stale: 0 };
  const bad = (problem: string) => ({ problem, settled, ...count });
  if (pairs.filter((x) => x !== null).length !== now.length) return bad(`the page had ${was.length} annotations, and has ${now.length}, some of them new`);
  const lengths = [...new Set([...shifts.values(), sent])];
  const everyLine = after.lines.map((_, i) => i);
  const barsOf = (x: Placed) => (x.quads ? x.quads.map((q) => [...q]) : [cornersOf(x.box)]);
  for (let i = 0; i < was.length; i++) {
    const [a, to] = [was[i]!.box, pairs[i]!];
    const at = `the ${was[i]!.subtype} annotation at ${a.join(", ")}`;
    // 字に付いた注釈（決まり 11）
    const cover = was[i]!.ref && was[i]!.visible && DECOR_ANNOTATIONS.has(was[i]!.subtype ?? "") ? coveredInk(page, own, barsOf(was[i]!), 0, "annotation", true) : null;
    if (!to) {
      if (!cover) return bad(`${at} is gone`);
      const lost = coverDiffers(cover, [], "", edit.removed);
      if (lost) return bad(`${at} is gone, but it ${lost}`);
      count.followed++;
      settled.add(i);
      continue;
    }
    const b = to.box;
    if (cover) {
      // 字に付いた注釈は、字と同じ細かさで比べる（打って消した字の位置は、最後の桁が元と違いうる：注釈も、字に付いて動く）
      const flat = (x: Placed) => [...x.box, ...(x.quads ?? []).flat()];
      const [p, q] = [flat(was[i]!), flat(to)];
      const same = p.length === q.length && p.every((v, k) => Math.abs(v - q[k]!) <= 1e-6 * Math.max(1, Math.abs(v)));
      const next = coveredInk(after, everyLine, barsOf(to), 0, "annotation", false);
      // 外観を持つ注釈は、四角が1つ：字が2行に分かれたら、その一部（続いた字）だけを覆う（編集が、動かせなかった数を返す）
      const partly = was[i]!.drawn && (edit.left ?? 0) > 0;
      const differs = next ? coverDiffers(cover, next, edit.typed, edit.removed, partly) : "is not on characters after the edit";
      if (!same) {
        if (differs) return bad(`${at} was put at ${b.join(", ")}, where it ${differs}`);
        count.followed++;
        settled.add(i);
        continue;
      }
      if (differs) count.stale++;
      continue;
    }
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    if (Math.abs(b[2] - a[2] - dx) > 1e-6 || Math.abs(b[3] - a[3] - dy) > 1e-6) return bad(`${at} changed its size`);
    const k = dx * n[0] + dy * n[1];
    if (Math.abs(dx - k * n[0]) > 2e-4 || Math.abs(dy - k * n[1]) > 2e-4) return bad(`${at} moved off the direction the lines were sent`);
    // 動かない注釈は、元の数のまま（送って戻した注釈は、数を 10 億分の 1 の位に丸めてある：元の数の、その先の桁だけが違いうる）
    if (Math.abs(k) <= 2e-4 ? Math.abs(dx) > 1e-9 || Math.abs(dy) > 1e-9 : !lengths.some((l) => Math.abs(l - k) <= 2e-4)) return bad(`${at} moved by ${k}, and no line did`);
    const [cx, cy] = [(a[0] + a[2]) / 2, (a[1] + a[3]) / 2];
    for (let li = 0; li < page.lines.length; li++) {
      const l = page.lines[li]!;
      if (own.has(li) || l.stops.length === 0) continue;
      const [s, t] = [cx * l.direction[0] + cy * l.direction[1], cx * l.normal[0] + cy * l.normal[1]];
      if (s < Math.min(l.stops[0]!, l.stops[l.stops.length - 1]!) || s > Math.max(l.stops[0]!, l.stops[l.stops.length - 1]!) || t < l.baseline - l.ascent || t > l.baseline + l.descent) continue;
      const with_ = shifts.get(li) ?? 0;
      if (Math.abs(with_ - k) > 2e-4) return bad(`${at} moved by ${k}, the line under it by ${with_}: ${JSON.stringify(lineText(l))}`);
    }
    // 動いた注釈は、動かない行の上から外れない：範囲の中に中央のある行は、編集した段落の行も含めて、どれも注釈と
    // 同じだけ動く（段落の行から下の行にまたがる蛍光ペンを、下のものとして送ると、段落の行から外れる）。画面に
    // 出ない注釈は、範囲が下のものより大きいことがあるので、見ない
    if (Math.abs(k) <= 2e-4 || !was[i]!.visible) continue;
    for (let li = 0; li < page.lines.length; li++) {
      const l = page.lines[li]!;
      if (l.stops.length === 0) continue;
      const [x, y] = PageEditor.point(l, (l.stops[0]! + l.stops[l.stops.length - 1]!) / 2, l.baseline - (l.ascent - l.descent) / 2);
      if (x <= a[0] || x >= a[2] || y <= a[1] || y >= a[3]) continue;
      const with_ = own.has(li) ? 0 : (shifts.get(li) ?? 0);
      if (Math.abs(with_ - k) > 2e-4) return bad(`${at} moved by ${k} off a line it lies over, which moved by ${with_}: ${JSON.stringify(lineText(l))}`);
    }
  }
  return { problem: null, settled, ...count };
}

/** 注釈ごとの、行送りの向き n に動いた長さ（settled は、字と一緒に動いた・なくなった注釈：0） */
function annotationShifts(page: PageEditor, after: PageEditor, n: Vec, settled: ReadonlySet<number> = new Set()): number[] {
  const was = page.annotations();
  const pairs = pairAnnotations(was, after.annotations());
  return was.map((a, i) => (pairs[i] && !settled.has(i) ? (pairs[i]!.box[0] - a.box[0]) * n[0] + (pairs[i]!.box[1] - a.box[1]) * n[1] : 0));
}

/** 後ろへ送ったもの：行（page.lines の番号 → 行送りの向きに動いた長さ）と、図形・画像（text.shapes・images の順の、動いた長さ） */
interface Moves {
  readonly lines: Map<number, number>;
  readonly shapes: readonly number[];
  readonly images: readonly number[];
  /** 伸ばした図形（text.shapes の番号）→ 端の動いた長さと、動いた端のいちばん手前（行送りの向きの位置。編集の前） */
  readonly stretched: Map<number, { readonly k: number; readonly from: number }>;
  /**
   * 編集の後に載っているページ（0 は元のページ。ページを分けていなければ、どれも 0）：行（page.lines の番号。編集した
   * 段落の行は入らない）・図形・画像（text.shapes・images の順）
   */
  readonly sheets: { readonly lines: Map<number, number>; readonly shapes: number[]; readonly images: number[] };
}
const anyMoved = (m: Moves) => m.lines.size > 0 || m.shapes.some((k) => k !== 0) || m.images.some((k) => k !== 0) || m.stretched.size > 0;

/** 見える図形か（線か塗りがあり、字の形で切り抜かれていない） */
const inked = (x: PageShape) => !x.hidden && !x.throughText && ((x.fill !== null && x.fill.alpha > 0) || (x.stroke !== null && x.stroke.alpha > 0));

/**
 * 図形・画像（決まり 3）。書き戻しの帳簿とは別に、編集の前後のページを読んで、描いた順に突き合わせる：
 * - 数・見た目（色・太さ・不透明度）・形（辺の数と、辺どうしの位置）は変わらない。
 * - 位置は、元のままか、行送りの向き n にだけ動いたもの。動いたものは、見える範囲（切り抜きの中）も同じだけ動く
 *   （動かない切り抜きに、新しく切られない）。動く向きは1つで、行と同じ。
 * - 動いたものは、編集した段落の最後の行（読む順。lines の番号 bottom）のベースラインより下にある。
 * - 行の枠の中に収まるもの（下線・取り消し線・字の後ろの塗り・行の中の画像）は、その行と同じだけ動く。
 * - 伸ばした図形：直線の辺の端は、元のままか、n の向きに同じ長さだけ動いたもの。動いた端は、動かない端より先に
 *   あり（伸ばした後も）、動いた端と動かない端を結ぶ辺は n に平行。範囲の端も、元のままか、同じ長さだけ先。
 *   切り抜きは変わらない。動いた端は、編集した段落の最後の行より下。
 * 注釈の外観の中のものは、位置を注釈の決まりで見る（注釈を動かすと、外観を置く行列を計算し直すので、線の太さは
 * 終わりの桁が揺れる）。own は、編集した段落の行。合わなければ説明を返す。
 * 編集した段落の行の字に付いた図形（下線・地の色…）は、決まり 11 で見る：変わったなら、字に付いたまま（edit は、
 * 編集が入れた文字列と、消した字の数）。ページから外れた注釈の外観の図形・画像は、ない
 */
function graphicMoves(page: PageEditor, now: PageEditor, shifts: ReadonlyMap<number, number>, to: Int32Array, own: ReadonlySet<number>, bottom: number, n: Vec, edit: EditText): { problem: string | null } & Moves & DecorCount {
  const [before, after] = [page.text, now.text];
  const shapes = before.shapes.map(() => 0);
  const images = before.images.map(() => 0);
  const stretched = new Map<number, { k: number; from: number }>();
  const count: DecorCount = { followed: 0, stale: 0 };
  const paging = now.paging();
  const sheets = { lines: new Map<number, number>(), shapes: before.shapes.map(() => 0), images: before.images.map(() => 0) };
  const bad = (problem: string) => ({ problem, lines: new Map<number, number>(), shapes, images, stretched, sheets, ...count });
  // 行の載るページ：行の字は、どれも同じページ（ページの境で、行を分けない）
  for (let li = 0; li < page.lines.length; li++) {
    if (own.has(li)) continue;
    const on = new Set(page.lines[li]!.elements.flatMap((e) => (e.kind === "cell" ? e.chars : [])).flatMap((c) => (to[c]! >= 0 ? [paging?.char(to[c]!) ?? 0] : [])));
    if (on.size > 1) return bad(`a line outside the paragraph stands on more than one page: ${JSON.stringify(lineText(page.lines[li]!))}`);
    for (const k of on) sheets.lines.set(li, k);
  }
  const off = (a: number, b: number, tolerance: number) => Math.abs(a - b) > tolerance + 1e-9 * Math.max(Math.abs(a), Math.abs(b));
  const at = (kind: string, box: Box | null) => `the ${kind} at ${box ? box.map((v) => +v.toFixed(3)).join(", ") : "(the whole page)"}`;
  const look = (x: PageShape, outline = true) => JSON.stringify([x.fill, x.stroke && { ...x.stroke, width: 0 }, x.curves, outline ? x.lines.length : 0, x.throughText, x.hidden, x.widget, x.fromAnnotation]);
  const width = (x: PageShape) => x.stroke?.width ?? 0;
  // ページから外れた注釈の外観のものは、ない
  const listed = (x: PageEditor) => new Set(x.annotations().flatMap((a) => (a.ref ? [`${a.ref.num} ${a.ref.gen}`] : [])));
  const [had, has] = [listed(page), listed(now)];
  const dropped = (x: { readonly annotation: { readonly num: number; readonly gen: number } | null }) => x.annotation !== null && had.has(`${x.annotation.num} ${x.annotation.gen}`) && !has.has(`${x.annotation.num} ${x.annotation.gen}`);
  // 外観を作り直した注釈（外観のフォームが替わった。四角が2つ以上の蛍光ペン：#34）の図形は、前と後で突き合わせない。
  // 字に付いているかは、注釈の範囲（四角）で見る（決まり 11）
  const appearances = (x: PageEditor) => new Map<string, string | null>(x.text.executions.flatMap((e): [string, string | null][] => (e.annotation && e.caller === null ? [[`${e.annotation.num} ${e.annotation.gen}`, e.form ? `${e.form.num} ${e.form.gen}` : null]] : [])));
  const [drew, draws] = [appearances(page), appearances(now)];
  const repainted = (x: { readonly annotation: { readonly num: number; readonly gen: number } | null }) => {
    if (x.annotation === null) return false;
    const key = `${x.annotation.num} ${x.annotation.gen}`;
    return draws.has(key) && drew.has(key) && draws.get(key) !== drew.get(key);
  };
  // 注釈ごとの、範囲（/Rect）の変わり方：x・y の倍率と、ずれ（前の範囲の点 → 後の範囲の点）
  const fits = new Map<string, readonly [number, number, number, number]>();
  {
    const placed = new Map(now.annotations().flatMap((x) => (x.ref ? [[`${x.ref.num} ${x.ref.gen}`, x.box] as const] : [])));
    for (const x of page.annotations()) {
      const to = x.ref ? placed.get(`${x.ref.num} ${x.ref.gen}`) : undefined;
      if (!x.ref || !to || !(x.box[2] > x.box[0]) || !(x.box[3] > x.box[1])) continue;
      const [sx, sy] = [(to[2] - to[0]) / (x.box[2] - x.box[0]), (to[3] - to[1]) / (x.box[3] - x.box[1])];
      fits.set(`${x.ref.num} ${x.ref.gen}`, [sx, sy, to[0] - sx * x.box[0], to[1] - sy * x.box[1]]);
    }
  }
  // 字に付いた図形（決まり 11）：編集した段落の行の近くにある、線と塗りの図形のうち、字の並びに端のそろったもの
  const reach = [Infinity, Infinity, -Infinity, -Infinity];
  for (const li of own) {
    const l = page.lines[li]!;
    if (l.stops.length === 0) continue;
    const size = Math.max(l.line.size, l.ascent + l.descent);
    for (const s of [l.stops[0]! - size, l.stops[l.stops.length - 1]! + size]) {
      for (const t of [l.baseline - l.ascent - size, l.baseline + l.descent + size]) {
        const [x, y] = PageEditor.point(l, s, t);
        [reach[0], reach[1], reach[2], reach[3]] = [Math.min(reach[0]!, x), Math.min(reach[1]!, y), Math.max(reach[2]!, x), Math.max(reach[3]!, y)];
      }
    }
  }
  const everyLine = now.lines.map((_, i) => i);
  const half = (x: PageShape) => (x.stroke !== null && x.stroke.alpha > 0 ? x.stroke.width / 2 : 0);
  const coverBefore = (x: PageShape): Ink[] | null => {
    if (x.fromAnnotation || !inked(x) || x.box[0] < reach[0]! || x.box[1] < reach[1]! || x.box[2] > reach[2]! || x.box[3] > reach[3]!) return null;
    const bars = barsOfShape(x);
    return bars ? coveredInk(page, own, bars, half(x), "shape", true) : null;
  };
  /** 図形 b が、cover の字に、編集のとおりに付いているか。付いていなければ説明 */
  const follows = (cover: readonly Ink[], b: PageShape): string | null => {
    const bars = barsOfShape(b);
    const next = bars ? coveredInk(now, everyLine, bars, half(b), "shape", false) : null;
    return next ? coverDiffers(cover, next, edit.typed, edit.removed) : "is not on characters after the edit";
  };
  const unchanged = (a: PageShape, b: PageShape) => a.lines.length === b.lines.length && !a.box.some((v, k) => off(v, b.box[k]!, 2e-9)) && !a.lines.some((v, k) => off(v, b.lines[k]!, 2e-9));
  // 編集の前の図形ごとの、後の図形（描いた順。なくなっていれば -1）
  const pair: number[] = [];
  /** 字と一緒に動いた・なくなった飾り（決まり 11 で見た。後ろへ送ったものとしては数えない） */
  const settled = new Set<number>();
  let spare = before.shapes.filter((x) => !dropped(x) && !repainted(x)).length - after.shapes.filter((x) => !repainted(x)).length;
  if (spare < 0) return bad(`the page drew ${before.shapes.length} shapes, and draws ${after.shapes.length}`);
  for (let i = 0, j = 0; i < before.shapes.length; i++) {
    const a = before.shapes[i]!;
    while (after.shapes[j] && repainted(after.shapes[j]!)) j++;
    if (dropped(a) || repainted(a)) {
      pair.push(-1);
      continue;
    }
    const cover = coverBefore(a);
    const b = after.shapes[j];
    if (!cover) {
      pair.push(j++);
      continue;
    }
    const alike = b !== undefined && look(a, false) === look(b, false) && Math.abs(width(a) - width(b)) <= 1e-9 * Math.max(1, width(a));
    const same = alike && unchanged(a, b);
    const differs = alike ? follows(cover, b) : "is drawn differently";
    if (same) {
      if (differs) count.stale++;
      pair.push(j++);
      continue;
    }
    if (!differs) {
      count.followed++;
      settled.add(i);
      pair.push(j++);
      continue;
    }
    // なくなった：覆っていた字が、すべて消えている
    if (spare === 0) return bad(`${at("shape", a.box)} was redrawn at ${b ? b.box.map((v) => +v.toFixed(3)).join(", ") : "nowhere"}, where it ${differs}`);
    const lost = coverDiffers(cover, [], "", edit.removed);
    if (lost) return bad(`${at("shape", a.box)} is gone, but it ${lost}`);
    spare--;
    count.followed++;
    settled.add(i);
    pair.push(-1);
  }
  if (spare !== 0) return bad(`the page drew ${before.shapes.length} shapes, and draws ${after.shapes.length}`);
  pair.forEach((j, i) => (sheets.shapes[i] = j >= 0 ? (paging?.shape(j) ?? 0) : 0));
  const keptImages = before.images.map((_, i) => i).filter((i) => !dropped(before.images[i]!));
  if (after.images.length !== keptImages.length) return bad(`the page drew ${before.images.length} images, and draws ${after.images.length}`);
  /** 矩形 a が b になったときの、動いた長さ [dx, dy]。大きさが変わっていれば null */
  const delta = (a: Box, b: Box): Vec | null => (off(b[2] - a[2], b[0] - a[0], 2e-4) || off(b[3] - a[3], b[1] - a[1], 2e-4) ? null : [b[0] - a[0], b[1] - a[1]]);
  /**
   * 描く範囲 a・切り抜き ac が、b・bc になった。動いた長さ（動いていなければ 0）か、合わない説明
   */
  const move = (a: Box | null, ac: Box | null, b: Box | null, bc: Box | null): number | string => {
    if (a === null || b === null) {
      if (a !== b) return "is drawn over another range";
      // 切り抜きの中の全体を塗るもの（切り抜いていないシェーディング）：動かない
      return 0;
    }
    const d = delta(a, b);
    if (!d) return "changed its size";
    const k = d[0] * n[0] + d[1] * n[1];
    if (Math.abs(d[0] - k * n[0]) > 2e-4 || Math.abs(d[1] - k * n[1]) > 2e-4) return "moved off the direction the lines were sent";
    const [va, vb] = [clipped(a, ac), clipped(b, bc)];
    if (Math.abs(k) <= 2e-4) {
      // 動かないものは、元の数のまま（送って戻したものは、数を 10 億分の 1 の位に丸めてある）
      if (a.some((v, j) => off(v, b[j]!, 2e-9))) return "moved by less than can be seen";
      if ((va === null) !== (vb === null) || (va && vb && va.some((v, j) => off(v, vb[j]!, 2e-9)))) return "did not move, and is clipped differently";
      return 0;
    }
    if (va === null && vb === null) return k;
    if (va === null || vb === null) return "moved, and is clipped away differently";
    if (va.some((v, j) => off(v + d[j % 2]!, vb[j]!, 2e-4))) return "moved, and its clip did not let it through as before";
    return k;
  };
  /** 図形 a が b に伸びたか：端の動いた長さと、動いた端のいちばん手前。そう読めなければ、説明 */
  const stretchOf = (a: PageShape, b: PageShape): { k: number; from: number } | string => {
    if (a.lines.length === 0) return "changed its size";
    let [k, stayed, moved] = [0, -Infinity, Infinity];
    const far: boolean[] = [];
    for (let j = 0; j + 1 < a.lines.length; j += 2) {
      const [dx, dy] = [b.lines[j]! - a.lines[j]!, b.lines[j + 1]! - a.lines[j + 1]!];
      const d = dx * n[0] + dy * n[1];
      if (Math.abs(dx - d * n[0]) > 2e-4 || Math.abs(dy - d * n[1]) > 2e-4) return "changed its outline off the direction the lines were sent";
      const t = a.lines[j]! * n[0] + a.lines[j + 1]! * n[1];
      if (Math.abs(d) <= 2e-4) {
        if (off(a.lines[j]!, b.lines[j]!, 2e-9) || off(a.lines[j + 1]!, b.lines[j + 1]!, 2e-9)) return "has a corner that moved by less than can be seen";
        stayed = Math.max(stayed, t);
      } else {
        if (k !== 0 && Math.abs(d - k) > 2e-4) return "was stretched by two lengths";
        k = d;
        moved = Math.min(moved, t);
      }
      far.push(Math.abs(d) > 2e-4);
    }
    if (k === 0) return "changed its size";
    if (!(stayed < moved) || !(stayed < moved + k)) return "was stretched across its own corners";
    for (let j = 0; j + 3 < a.lines.length; j += 4) {
      if (far[j / 2] === far[j / 2 + 1]) continue;
      const [ex, ey] = [a.lines[j + 2]! - a.lines[j]!, a.lines[j + 3]! - a.lines[j + 1]!];
      if (Math.abs(ex * n[1] - ey * n[0]) > 2e-4 * Math.max(1, Math.hypot(ex, ey))) return "was stretched along an edge that does not run with the line feed";
    }
    for (let j = 0; j < 4; j++) {
      const d = b.box[j]! - a.box[j]!;
      if (Math.abs(d) > 2e-4 && Math.abs(d - k * n[j % 2]!) > 2e-4) return "was stretched, and its range changed otherwise";
    }
    if ((a.clip === null) !== (b.clip === null) || (a.clip && b.clip && a.clip.some((v, j) => off(v, b.clip![j]!, 2e-9)))) return "was stretched, and is clipped differently";
    return { k, from: moved };
  };
  for (let i = 0; i < before.shapes.length; i++) {
    if (pair[i]! < 0 || settled.has(i)) continue;
    const [a, b] = [before.shapes[i]!, after.shapes[pair[i]!]!];
    // 注釈の外観の図形は、注釈の範囲（/Rect）に合わせて描かれる（§12.5.5 の算法 8.1）：範囲が変われば、同じ割合で
    // 伸び縮みして、範囲の動いた所にある。線の太さは、面積の割合の平方根
    const fit = a.annotation ? fits.get(`${a.annotation.num} ${a.annotation.gen}`) : undefined;
    if (a.fromAnnotation && fit) {
      const scale = Math.sqrt(Math.abs(fit[0] * fit[1]));
      if (look(a) !== look(b) || Math.abs(width(a) * scale - width(b)) > 1e-6 * Math.max(1, width(a))) return bad(`${at("shape", a.box)} is drawn differently`);
      const reach = Math.max(1, ...a.lines.map(Math.abs), ...b.lines.map(Math.abs));
      for (let j = 0; j < a.lines.length; j++) if (off(a.lines[j]! * fit[j % 2]! + fit[2 + (j % 2)]!, b.lines[j]!, 2e-6 * reach)) return bad(`${at("shape", a.box)} is not drawn where the range of its annotation went`);
      continue;
    }
    if (look(a) !== look(b) || Math.abs(width(a) - width(b)) > 1e-9 * Math.max(1, width(a))) return bad(`${at("shape", a.box)} is drawn differently`);
    if (a.fromAnnotation) continue;
    const k = move(a.box, a.clip, b.box, b.clip);
    if (k === "changed its size") {
      const pulled = stretchOf(a, b);
      if (typeof pulled === "string") return bad(`${at("shape", a.box)} ${pulled}`);
      stretched.set(i, pulled);
      continue;
    }
    if (typeof k === "string") return bad(`${at("shape", a.box)} ${k}`);
    if (k !== 0) {
      const [dx, dy] = [b.box[0] - a.box[0], b.box[1] - a.box[1]];
      for (let j = 0; j < a.lines.length; j++) if (off(a.lines[j]! + (j % 2 === 0 ? dx : dy), b.lines[j]!, 2e-4)) return bad(`${at("shape", a.box)} moved, and changed its outline`);
    }
    shapes[i] = k;
  }
  const kindOf = (x: PageImage) => JSON.stringify([x.kind, x.alpha, x.throughText, x.hidden, x.widget, x.fromAnnotation]);
  for (const [j, i] of keptImages.entries()) {
    const [a, b] = [before.images[i]!, after.images[j]!];
    if (kindOf(a) !== kindOf(b)) return bad(`${at(a.kind, a.box)} is drawn differently`);
    sheets.images[i] = paging?.image(j) ?? 0;
    if (a.fromAnnotation) continue;
    const k = move(a.box, a.clip, b.box, b.clip);
    if (typeof k === "string") return bad(`${at(a.kind, a.box)} ${k}`);
    images[i] = k;
  }
  // 見えるもの（描く範囲の、切り抜きの中）
  const seen: { what: string; box: Box; k: number }[] = [];
  before.shapes.forEach((x, i) => {
    const box = x.fromAnnotation || !inked(x) || settled.has(i) ? null : clipped(x.box, x.clip);
    if (box) seen.push({ what: at("shape", x.box), box, k: shapes[i]! });
  });
  before.images.forEach((x, i) => {
    const box = x.fromAnnotation || x.hidden || x.throughText || x.alpha <= 0 || !x.box ? null : clipped(x.box, x.clip);
    if (box) seen.push({ what: at(x.kind, x.box), box, k: images[i]! });
  });
  // 動く向きは1つで、行と同じ
  const signs = new Set([...shifts.values(), ...shapes, ...images, ...[...stretched.values()].map((x) => x.k)].filter((k) => k !== 0).map((k) => Math.sign(k)));
  if (signs.size > 1) return bad("shapes or images moved against the lines");
  // 動いたものは、編集した段落の最後の行（のベースライン）より下
  let last = -Infinity;
  for (const e of page.lines[bottom]!.elements) if (e.kind === "cell") for (const ci of e.chars) last = Math.max(last, before.chars[ci]!.matrix[4] * n[0] + before.chars[ci]!.matrix[5] * n[1]);
  const corners = (b: Box) => [[b[0], b[1]], [b[0], b[3]], [b[2], b[1]], [b[2], b[3]]] as const;
  for (const g of seen) {
    if (g.k === 0) continue;
    const top = Math.min(...corners(g.box).map(([x, y]) => x * n[0] + y * n[1]));
    if (top < last - 1e-3) return bad(`${g.what} moved by ${g.k}, and reaches above the last line of the paragraph`);
  }
  for (const [i, x] of stretched) {
    if (x.from < last - 1e-3) return bad(`${at("shape", before.shapes[i]!.box)} was stretched by ${x.k} from above the last line of the paragraph`);
  }
  // 行の枠の中に収まるものは、その行と同じだけ動く
  for (let li = 0; li < page.lines.length; li++) {
    const l = page.lines[li]!;
    if (own.has(li) || l.stops.length === 0 || !l.elements.some((e) => e.kind === "cell" && e.text.trim() !== "")) continue;
    const size = Math.max(l.line.size, l.ascent + l.descent);
    const [s0, s1] = [Math.min(l.stops[0]!, l.stops[l.stops.length - 1]!) - 0.5 * size, Math.max(l.stops[0]!, l.stops[l.stops.length - 1]!) + 0.5 * size];
    const [t0, t1] = [l.baseline - l.ascent - 0.25 * size, l.baseline + l.descent + 0.25 * size];
    const with_ = shifts.get(li) ?? 0;
    for (const g of seen) {
      if (Math.abs(g.k - with_) <= 2e-4) continue;
      const within = corners(g.box).every(([x, y]) => {
        const [s, t] = [x * l.direction[0] + y * l.direction[1], x * l.normal[0] + y * l.normal[1]];
        return s >= s0 && s <= s1 && t >= t0 && t <= t1;
      });
      if (within) return bad(`${g.what} moved by ${g.k}, the line it lies in by ${with_}: ${JSON.stringify(lineText(l))}`);
    }
  }
  return { problem: null, lines: new Map(shifts), shapes, images, stretched, sheets, ...count };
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

/**
 * 段落（行の番号 lines）の、空白とハイフンを除いて n 字目のすぐ後ろの位置。字が足りなければ null
 */
function positionAfter(page: PageEditor, lines: readonly number[], n: number): Position | null {
  let count = 0;
  for (const li of lines) {
    const elements = page.lines[li]!.elements;
    for (let i = 0; i < elements.length; i++) {
      const e = elements[i]!;
      count += e.kind === "cell" ? strip(e.text).length : 0;
      if (count >= n) return count === n ? { line: li, index: i + 1 } : null;
    }
  }
  return null;
}

/** 2つの文字列の、最初に違う所の前後 */
function firstDifference(got: string, want: string): string {
  let i = 0;
  while (i < got.length && i < want.length && got[i] === want[i]) i++;
  return `at ${i}: ${JSON.stringify(got.slice(Math.max(0, i - 12), i + 12))} (${got.length}), expected ${JSON.stringify(want.slice(Math.max(0, i - 12), i + 12))} (${want.length})`;
}

export function reflowCorpusShard(shard: number, shards: number, set: CorpusSet = PDFJS_CORPUS): void {
  const baselinePath = set.baseline("reflow", shard);
  const pdfDir = set.dir;
  const { write, qpdf, render } = externalTools("reflow");

  describe(`editing paragraphs of ${set.title}, shard ${shard + 1}/${shards}`, () => {
    it("rewraps the paragraph that is edited, and changes nothing else", async () => {
      await loadPredefined("all");
      set.check();
      const pw = set.passwords();
      const files = set.files(shard, shards);
      expect(files.length).toBeGreaterThan(set.atLeast);

      const failures: string[] = [];
      /** 基準に数だけ残るもの（1字ずつ打った組みの違い・消しても戻らない組み）の詳しい記録（CORPUS_REPORT に書く） */
      const notes: string[] = [];
      const rows: string[] = [];
      const total = { composed: 0, typed: 0, back: 0, drawn: 0, sent: 0, shifted: 0, trails: 0, returned: 0, followed: 0, stale: 0 };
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
        const row = { pages: 0, multi: 0, paragraphs: 0, composed: 0, changed: 0, tried: 0, refused: new Map<string, number>(), typed: "-", erased: "-", drawn: "-", flow: new Map<string, number>(), shifted: "-", trail: "-", returned: 0, followed: 0, stale: 0 };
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
          // 後ろを送った編集と、送りきれなかった理由
          if (r.sent) row.flow.set("sent", (row.flow.get("sent") ?? 0) + 1);
          if (r.held) row.flow.set(r.held, (row.flow.get(r.held) ?? 0) + 1);
          // 読み方が1つに決まらずに止めた流れは、場所を記録に残す（止めた数が増えたときに、どこかを調べる）
          if (r.held === "held") notes.push(`${file}: ${where}: what follows was not sent (held)`);
          // 字と一緒に動かせずに残した飾り
          if (r.left) notes.push(`${file}: ${where}: ${r.left} decoration(s) left where they were`);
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
            const normal = line.normal;
            /** 決まり 3：段落のほかの字と、図形・画像・注釈。送られたもの（→ 送られた長さ）を返す */
            const outside = (what: string, r: EditResult | null, around: ReadonlySet<number> = inside, edit: EditText = NO_TEXT): Moves => {
              const now = editor.page(p);
              const nowPaging = now.paging();
              const { problem, shifts, to } = outsideMoves(page, around, now.text, normal, nowPaging && now.sheetCount > 1 ? (c) => nowPaging.char(c) : null);
              const ownLines = new Set(page.lines.map((_, i) => i).filter((i) => page.lines[i]!.elements.some((e) => e.kind === "cell" && e.chars.some((c) => around.has(c)))));
              const told: EditText = { ...edit, left: r?.left ?? 0 };
              const annotation = problem ? null : annotationsDiffer(page, now, shifts, ownLines, normal, r?.sent ?? 0, told);
              const graphics = graphicMoves(page, now, shifts, to, ownLines, lines[lines.length - 1]!, normal, told);
              if (problem) fail(`${where}, ${what}: ${problem}`);
              else if (annotation?.problem) fail(`${where}, ${what}: ${annotation.problem}`);
              else if (graphics.problem) fail(`${where}, ${what}: ${graphics.problem}`);
              else {
                // 字に付いた飾り（決まり 11）：字と一緒に動いた数と、字から外れて残った数
                row.followed += graphics.followed + (annotation?.followed ?? 0);
                row.stale += graphics.stale + (annotation?.stale ?? 0);
                if (graphics.stale + (annotation?.stale ?? 0) > 0) notes.push(`${file}: ${where}, ${what}: ${graphics.stale + (annotation?.stale ?? 0)} decoration(s) stayed while the characters under them changed`);
                if (r) {
                  // いちばん長く送った長さ（行・図形・画像・注釈）は、編集の結果と同じ
                  const longest = [...shifts.values(), ...graphics.shapes, ...graphics.images, ...[...graphics.stretched.values()].map((x) => x.k), ...annotationShifts(page, now, normal, annotation?.settled)].reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
                  if (Math.abs(longest - (r.sent ?? 0)) > 2e-4) fail(`${where}, ${what}: what follows was sent on by ${longest}, the edit tells ${r.sent ?? 0}`);
                }
              }
              return graphics;
            };
            /** 決まり 3・4：段落のほかの字と、段落の文字列 */
            const verify = (what: string, r: EditResult, want: string, around: ReadonlySet<number> = inside, edit: EditText = NO_TEXT): Moves => {
              const after = editor.page(p);
              const shifts = outside(what, r, around, edit);
              if (r.added === undefined && anyMoved(shifts)) fail(`${where}, ${what}: an edit within a line sent what follows on`);
              // 段落として組み直せず、行の中で伸び縮みさせた編集は、読み方を覚えない（行の編集の検査 edit-corpus が確かめる）
              if (r.added === undefined) return shifts;
              const caret = r.position ?? r.anchor ?? null;
              if (!caret) return fail(`${where}, ${what}: no caret after the edit`), shifts;
              const got = paragraphAt(after, caret);
              if (got !== want) fail(`${where}, ${what}: the paragraph reads differently ${firstDifference(got, want)}`);
              return shifts;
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
            let onceDecor: number[][] = [];
            if (inserted) {
              const shifts = verify(inserting, inserted, head + strip(text) + whole.slice(head.length), inside, { typed: text, removed: 0 });
              once = inkOf(editor.page(p).text);
              onceDecor = decorState(editor.page(p));
              // 独立した実装で確かめる（決まり 8）：ファイルで最初の、段落として組み直した1つ
              if (row.drawn === "-" && inserted.added !== undefined) {
                const after = editor.page(p);
                const now = inserted.position ? after.paragraphs[after.paragraphOf(inserted.position.line)]!.map((i) => after.lines[i]!) : [];
                row.drawn = drawn(p, page, [...lines.map((i) => page.lines[i]!), ...now], shifts, normal, `${where}, ${inserting}`);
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
                // 図形と注釈も、同じ所（決まり 5・11）
                if (!differs && !decorSame(decorState(editor.page(p)), onceDecor)) fail(`${where}: typing ${JSON.stringify(text)} character by character leaves the shapes and annotations elsewhere than inserting it at once`);
                if (!letters.every(() => step(`erasing ${JSON.stringify(text)} character by character`, (q) => editor.page(p).erase(q, -1, QUIET)))) row.erased = "skip:stopped";
                else {
                  const after = editor.page(p);
                  const shifts = outside(`typing and erasing ${JSON.stringify(text)}`, null);
                  // 行の数が元に戻れば、後ろも元の位置に戻る
                  if (anyMoved(shifts) && after.paragraphs[after.paragraphOf(pos!.line)]!.length === lines.length) fail(`${where}, typing and erasing ${JSON.stringify(text)}: the paragraph has its lines again, but what follows is not back in place`);
                  const got = paragraphAt(after, pos!);
                  if (got !== whole) fail(`${where}, typing and erasing ${JSON.stringify(text)}: the paragraph reads differently ${firstDifference(got, whole)}`);
                  const back = inkDiffers(inkOf(after.text), inkOf(page.text));
                  row.erased = back ? "differs" : "back";
                  if (back) notes.push(`${file}: ${where}, typing and erasing ${JSON.stringify(text)}: ${back}`);
                  else total.back++;
                  // 字が元の位置に戻れば、図形と注釈も元の所（決まり 6・11）
                  if (!back && !decorSame(decorState(after), decorState(page))) fail(`${where}, typing and erasing ${JSON.stringify(text)}: the characters are back in place, but the shapes and annotations are not`);
                }
              }
              undo(steps);
            }

            // 改行を入れる：段落が2つになる。キャレットは、後ろの段落の始まり
            const broken = apply(`${where}, breaking the paragraph`, () => editor.page(p).edit(at, at, "\n", QUIET));
            if (broken) {
              const after = editor.page(p);
              outside("breaking the paragraph", broken);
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
              const removedInk = inkCount(line, index, line.elements.length) + inkCount(next, 0, to.index);
              const deleting = `deleting to line ${below}, index ${to.index}`;
              const deleted = apply(`${where}, ${deleting}`, () => editor.page(p).edit(at, to, "", QUIET));
              if (deleted) {
                verify(deleting, deleted, head + whole.slice(head.length + removed.length), inside, { typed: "", removed: removedInk });
                undo(1);
              }
            }

            // 段落の終わりに、最初の行の字（40 字まで）を入れる：行が増えて、後ろに続くものが送られる
            const lastIndex = lines[lines.length - 1]!;
            const lastLine = page.lines[lastIndex]!;
            const firstLine = page.lines[lines[0]!]!;
            const copy = firstLine.elements.map((e) => (e.kind === "cell" && !/^\p{M}+$/u.test(e.text) ? e.text : e.kind === "gap" ? " " : "")).join("").trim().slice(0, 40);
            if (copy !== "") {
              const end: Position = { line: lastIndex, index: lastLine.elements.length };
              const growing = `adding ${JSON.stringify(copy)} at the end of the paragraph`;
              const grown = apply(`${where}, ${growing}`, () => editor.page(p).edit(end, end, ` ${copy}`, QUIET));
              if (grown) {
                const shifts = verify(growing, grown, whole + strip(copy), inside, { typed: copy, removed: 0 });
                // 独立した実装で確かめる（決まり 8・9）：ファイルで最初の、後ろを送った1つ。伸ばしたかたまりの跡
                // （決まり 10）は、跡に続く画の元の帯を返した、ファイルで最初の1つ
                const trails = (grown.moved ?? []).filter((m) => m.stretch?.longer && m.stretch.from);
                const [first, trailing] = [row.shifted === "-" && anyMoved(shifts), row.trail === "-" && trails.length > 0];
                if (first || trailing) {
                  const after = editor.page(p);
                  const now = grown.position ? after.paragraphs[after.paragraphOf(grown.position.line)]!.map((i) => after.lines[i]!) : [];
                  const same = first ? drawn(p, page, [...lines.map((i) => page.lines[i]!), ...now], shifts, normal, `${where}, ${growing}`) : "same";
                  const pixels = same === "same" ? shifted(p, page, lines, now, shifts, trailing ? trails : [], normal, `${where}, ${growing}`) : { shifted: same, trail: "-" };
                  if (first) {
                    row.shifted = pixels.shifted;
                    if (row.shifted === "same") total.shifted++;
                  }
                  if (trailing && pixels.trail !== "-") {
                    row.trail = pixels.trail;
                    if (row.trail === "same") total.trails++;
                  }
                }
                // 入れた字を消す（決まり 6）：段落の行が元の数に戻れば、後ろに続くものも、元の位置に戻る
                let steps = 1;
                if (grown.added !== undefined && grown.position && anyMoved(shifts)) {
                  const after = editor.page(p);
                  const from = positionAfter(after, after.paragraphs[after.paragraphOf(grown.position.line)]!, whole.length);
                  const back = from ? run(`${where}, ${growing} and deleting it`, () => editor.page(p).edit(from, grown.position!, "", QUIET)) : null;
                  if (back?.changed) {
                    steps++;
                    const again = editor.page(p);
                    const caret = back.position ?? back.anchor ?? null;
                    if (caret && again.paragraphs[again.paragraphOf(caret.line)]!.length === lines.length) {
                      row.returned++;
                      if (anyMoved(outside(`${growing} and deleting it`, null))) fail(`${where}, ${growing} and deleting it: the paragraph has its lines again, but what follows is not back in place`);
                    }
                  }
                }
                undo(steps);
              }
            }

            // 最後の行を消す（2行以上の段落）：行が減って、後ろに続くものが上がる
            if (lines.length >= 2) {
              const previous = lines[lines.length - 2]!;
              const from: Position = { line: previous, index: page.lines[previous]!.elements.length };
              const to: Position = { line: lastIndex, index: lastLine.elements.length };
              const shrinking = "deleting the last line";
              const shrunk = apply(`${where}, ${shrinking}`, () => editor.page(p).edit(from, to, "", QUIET));
              if (shrunk) {
                verify(shrinking, shrunk, strip(textOf(page, lines.slice(0, -1))), inside, { typed: "", removed: inkCount(lastLine, 0, lastLine.elements.length) });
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
        const flow = [...row.flow].sort(([a], [b]) => (a === "sent" ? -1 : b === "sent" ? 1 : a < b ? -1 : 1)).map(([why, n]) => `${why}:${n}`).join(",") || "-";
        total.sent += row.flow.get("sent") ?? 0;
        total.returned += row.returned;
        total.followed += row.followed;
        total.stale += row.stale;
        const decor = row.followed + row.stale > 0 ? `${row.followed}/${row.stale}` : "-";
        rows.push([file, row.pages, `${row.multi}/${row.paragraphs}`, `${row.composed}/${row.changed}/${row.tried}`, refused, row.typed, row.erased, row.drawn, flow, row.shifted, row.trail, decor].join("\t"));

        /**
         * 編集した今の文書のページ p を描いて、元の文書と比べる（決まり 8）。band は、編集の前後の段落の行。moves は、
         * 後ろへ送ったもの（行送りの向き n に送った長さ）。結果の欄の値を返す
         */
        function drawn(p: number, page: PageEditor, band: readonly EditableLine[], moves: Moves, n: Vec, what: string): string {
          const shifts = moves.lines;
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
          // 帯：行の枠（始まりから終わり、上端から下端）の周りに、行の高さの2倍。行をすべて囲む、画素の矩形。
          // 送った行は、送る前と後の枠を囲む矩形（同じ余白）
          const rectOf = (ls: readonly EditableLine[], moves: readonly number[]): Rect => {
            const xs: number[] = [];
            const ys: number[] = [];
            for (const l of ls) {
              if (l.stops.length === 0) continue;
              const size = Math.max(l.line.size, l.ascent + l.descent);
              const s0 = Math.min(l.stops[0]!, l.stops[l.stops.length - 1]!) - 2 * size;
              const s1 = Math.max(l.stops[0]!, l.stops[l.stops.length - 1]!) + 2 * size;
              for (const [s, t] of [[s0, l.baseline - l.ascent - 2 * size], [s0, l.baseline + l.descent + 2 * size], [s1, l.baseline - l.ascent - 2 * size], [s1, l.baseline + l.descent + 2 * size]] as const) {
                const c = PageEditor.point(l, s, t);
                for (const k of moves) {
                  xs.push((c[0] + k * n[0] - x0) * scale);
                  ys.push((y1 - c[1] - k * n[1]) * scale);
                }
              }
            }
            return [Math.max(0, Math.floor(Math.min(...xs)) - 2), Math.min(b.width, Math.ceil(Math.max(...xs)) + 2), Math.max(0, Math.floor(Math.min(...ys)) - 2), Math.min(b.height, Math.ceil(Math.max(...ys)) + 2)];
          };
          const rects = [rectOf(band, [0]), ...[...shifts].map(([li, k]) => rectOf([page.lines[li]!], [0, k]))];
          // 送った注釈（外観・枠の線）：送る前と後の範囲
          const now = editor.page(p).annotations();
          page.annotations().forEach((was, i) => {
            const to = now[i]?.box ?? was.box;
            if (to.every((v, k) => v === was.box[k])) return;
            const xs = [was.box[0], was.box[2], to[0], to[2]].map((x) => (x - x0) * scale);
            const ys = [was.box[1], was.box[3], to[1], to[3]].map((y) => (y1 - y) * scale);
            rects.push([Math.max(0, Math.floor(Math.min(...xs)) - 3), Math.min(b.width, Math.ceil(Math.max(...xs)) + 3), Math.max(0, Math.floor(Math.min(...ys)) - 3), Math.min(b.height, Math.ceil(Math.max(...ys)) + 3)]);
          });
          // 送った図形・画像：送る前と後の、描く範囲（線は、太さと、角の尖りの分を足す）
          const graphic = (box: Box | null, clip: Box | null, k: number, width: number) => {
            const seen = k === 0 || !box ? null : clipped(box, clip);
            if (!seen) return;
            const margin = 3 + 5.5 * width * scale;
            const xs = [seen[0], seen[2], seen[0] + k * n[0], seen[2] + k * n[0]].map((x) => (x - x0) * scale);
            const ys = [seen[1], seen[3], seen[1] + k * n[1], seen[3] + k * n[1]].map((y) => (y1 - y) * scale);
            rects.push([Math.max(0, Math.floor(Math.min(...xs) - margin)), Math.min(b.width, Math.ceil(Math.max(...xs) + margin)), Math.max(0, Math.floor(Math.min(...ys) - margin)), Math.min(b.height, Math.ceil(Math.max(...ys) + margin))]);
          };
          page.text.shapes.forEach((x, i) => graphic(x.box, x.clip, moves.shapes[i]!, x.stroke?.width ?? 0));
          page.text.images.forEach((x, i) => graphic(x.box, x.clip, moves.images[i]!, 0));
          // 伸ばした図形：動いた端のいちばん手前から先の部分（伸ばす前と後）。横書きで、行送りがページの下向きのとき
          for (const [i, { k, from }] of moves.stretched) {
            const x = page.text.shapes[i]!;
            const seen = clipped(x.box, x.clip);
            if (!seen || !(Math.abs(n[0]) < 1e-9 && n[1] < 0)) return "skip:direction";
            const margin = 3 + 5.5 * (x.stroke?.width ?? 0) * scale;
            const ys = [-from, seen[1], seen[1] - k, -from - k].map((y) => (y1 - y) * scale);
            rects.push([Math.max(0, Math.floor((seen[0] - x0) * scale - margin)), Math.min(b.width, Math.ceil((seen[2] - x0) * scale + margin)), Math.max(0, Math.floor(Math.min(...ys) - margin)), Math.min(b.height, Math.ceil(Math.max(...ys) + margin))]);
          }
          if (!outsideChanged(a, b, rects)) return "same";
          const again = render(originalPath, password, p);
          if (!again || !again.pixels.equals(a.pixels)) return "skip:unstable";
          fail(`${what}: rendering changed outside the paragraph${anyMoved(moves) ? " and what was sent on" : ""}`);
          return "changed";
        }

        /**
         * 後ろへ送ったものが、送った先に、元と同じ画素で描かれているか（決まり 9）。いちばん長く送ったものの載るページ
         * ごとに（元のページと、続きのページ）、そのページの上で動いた長さ（縦に続く1枚の上で送った長さから、ページの
         * ずれを引いたもの）がちょうど整数の画素になる解像度で、元の文書のページと、編集の後の文書のそのページを描く。
         * いちばん長く送った行の枠（行の始まりから終わり、上端から下端）と、同じだけ送った図形・画像の見える範囲の中の
         * 画素を、送る前の画の同じ枠の中の画素と比べる。枠が、一緒に動かないもの（編集の前は own の行と、送らなかった・
         * 別の長さだけ送った・別のページへ行った行・注釈・画像。後は、そのページに載っている、そういうものと now の行）
         * の枠と重なる画素の行は、比べない：隣のインクが入る。
         * trails は、伸ばしたかたまり（跡に続く画の、元の帯のあるもの）：その跡の画素を、編集の前の画の、帯の中ほどを
         * 横切る1行と比べる（決まり 10。跡は、元のページにある）。結果の欄の値を返す
         */
        function shifted(p: number, page: PageEditor, own: readonly number[], now: readonly EditableLine[], moves: Moves, trails: readonly MovedBlock[], n: Vec, what: string): { shifted: string; trail: string } {
          const skip = (why: string) => ({ shifted: why, trail: trails.length > 0 ? why : "-" });
          const shifts = moves.lines;
          // 横書きで、行送りがページの下向きのときだけ（画素の行が、行送りの向き）
          if (!(Math.abs(n[0]) < 1e-9 && n[1] < 0)) return skip("skip:direction");
          const longest = [...shifts.values(), ...moves.shapes, ...moves.images, ...[...moves.stretched.values()].map((x) => x.k)].reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
          if (Math.abs(longest) < 0.5) return skip("skip:short");
          const after = editor.page(p);
          const paging = after.paging();
          const [x0, , , y1] = page.bounds;
          const inside = new Set(own);
          /** いちばん長く送った長さか */
          const far = (k: number) => Math.abs(k - longest) <= 2e-4;
          /** 続きのページ s のずれ（行送りの向き）：そのページのものは、縦に続く1枚の上の位置から、これだけ手前に描かれる */
          const lead = (s: number) => {
            const v = after.sheetVector(s);
            return v[0] * n[0] + v[1] * n[1];
          };
          const sheetOfLine = (j: number) => moves.sheets.lines.get(j) ?? 0;
          // いちばん長く送ったものの載るページ（跡を見るなら、元のページも）
          const holding = new Set<number>(trails.length > 0 ? [0] : []);
          for (const [li, k] of shifts) if (far(k)) holding.add(sheetOfLine(li));
          moves.shapes.forEach((k, i) => far(k) && holding.add(moves.sheets.shapes[i]!));
          moves.images.forEach((k, i) => far(k) && holding.add(moves.sheets.images[i]!));
          const [originalPath, path] = [write(original), write(doc.rewrite(fixed()))];
          const order = editor.documentPages();
          let trail = "-";
          let [compared, short] = [0, 0];
          for (const s of [...holding].sort((a, b) => a - b)) {
            const stop = onSheet(s);
            if (stop?.startsWith("skip:")) return skip(stop);
            if (stop) return { shifted: stop, trail };
          }
          return { shifted: compared > 0 ? "same" : short > 0 ? "skip:short" : "skip:none", trail };

          /** ページ s に載った、いちばん長く送ったものを、送る前の画と比べる。そこで終えるなら、結果の欄の値を返す */
          function onSheet(s: number): string | null {
            // このページの上で動いた長さ。0 なら（続きのページの、元と同じ所に来た）、いつもの解像度で、同じ所を比べる
            const real = longest - lead(s);
            if (Math.abs(real) > 2e-4 && Math.abs(real) < 0.5) return short++, null;
            const rows = Math.abs(real) <= 2e-4 ? 0 : Math.round(Math.abs(real)) * Math.sign(real);
            const dpi = rows === 0 ? DPI : (72 * Math.abs(rows)) / Math.abs(real);
            const scale = dpi / 72;
            const at = order.findIndex((x) => x.page === p && x.sheet === s);
            const a = render(originalPath, password, p, undefined, dpi);
            const b = at < 0 ? null : render(path, password, at, undefined, dpi);
            if (!a || !b) return "skip:render";
            if (b.width !== a.width || b.height !== a.height) return fail(`${what}: the page size changed`), "skip:size";
            /** 行の枠の画素（左・右・上・下）。move は、行送りの向きに動いた長さ */
            const pixelsOf = (l: EditableLine, move: number): Rect | null => {
              if (l.stops.length === 0) return null;
              const [s0, s1, t0, t1] = [l.stops[0]!, l.stops[l.stops.length - 1]!, l.baseline - l.ascent, l.baseline + l.descent];
              const corners = [[s0, t0], [s0, t1], [s1, t0], [s1, t1]].map(([s, t]) => PageEditor.point(l, s!, t!));
              const xs = corners.map((c) => (c[0] + move * n[0] - x0) * scale);
              const ys = corners.map((c) => (y1 - c[1] - move * n[1]) * scale);
              return [Math.floor(Math.min(...xs)), Math.ceil(Math.max(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...ys))];
            };
            // 一緒に動かない行の枠：編集の前と、後（後は、このページに載っているもの。位置は、このページの上のもの）
            const [foreignBefore, foreignAfter]: [Rect[], Rect[]] = [[], []];
            page.lines.forEach((l, j) => {
              const k = shifts.get(j) ?? 0;
              const on = sheetOfLine(j);
              if (!inside.has(j) && far(k) && on === s) return;
              const r = pixelsOf(l, 0);
              if (r) foreignBefore.push(r);
              const moved = inside.has(j) || on !== s ? null : pixelsOf(l, k - lead(s));
              if (moved) foreignAfter.push(moved);
            });
            for (const l of now) {
              const j = after.lines.indexOf(l);
              const r = (j < 0 ? 0 : after.sheetOf(j)) === s ? pixelsOf(l, -lead(s)) : null;
              if (r) foreignAfter.push(r);
            }
            // 一緒に動かない注釈（外観と、表示する側が引く枠の線）
            const [annotationsBefore, annotationsAfter] = [page.annotations(), after.annotations()];
            const pairs = pairAnnotations(annotationsBefore, annotationsAfter);
            const boxPixels = (box: readonly number[]): Rect => [Math.floor((box[0]! - x0) * scale), Math.ceil((box[2]! - x0) * scale), Math.floor((y1 - box[3]!) * scale), Math.ceil((y1 - box[1]!) * scale)];
            const shiftBox = (box: Box, k: number): Box => [box[0] + k * n[0], box[1] + k * n[1], box[2] + k * n[0], box[3] + k * n[1]];
            annotationShifts(page, after, n).forEach((k, i) => {
              const to = pairs[i] ?? null;
              const on = to ? (paging?.annotation(annotationsAfter.indexOf(to)) ?? 0) : 0;
              if (far(k) && on === s) return;
              foreignBefore.push(boxPixels(annotationReach(doc, annotationsBefore[i]!)));
              if (to && on === s) foreignAfter.push(boxPixels(shiftBox(annotationReach(doc, to), -lead(s))));
            });
            // 地が一様でないもの（画像・シェーディング・模様で塗った図形）で、一緒に動かないもの：その上の行は、
            // 送った先で地が違う。送らなかったものは、元のページにある。ページの地なら、続きのページにも、同じ所に
            // ある：そこにあるものとして、その上の行を比べない
            const picture = (box: Box | null, k: number, on: number) => {
              if (!box || (far(k) && on === s)) return;
              foreignBefore.push(boxPixels(box));
              if (on === s) foreignAfter.push(boxPixels(shiftBox(box, k - lead(s))));
              else if (on === 0 && k === 0) foreignAfter.push(boxPixels(box));
            };
            page.text.images.forEach((x, i) => {
              if (!x.hidden && x.alpha > 0) picture(clipped(x.box ?? page.bounds, x.clip), moves.images[i]!, moves.sheets.images[i]!);
            });
            page.text.shapes.forEach((x, i) => {
              if (!x.hidden && ((x.fill !== null && x.fill.alpha > 0 && x.fill.color.space === "Pattern") || (x.stroke !== null && x.stroke.alpha > 0 && x.stroke.color.space === "Pattern"))) picture(clipped(x.box, x.clip), moves.shapes[i]!, moves.sheets.shapes[i]!);
            });
            const mixed = (list: readonly Rect[], px0: number, px1: number, y: number) => list.some((r) => r[0] < px1 + 1 && r[1] > px0 - 1 && y >= r[2] - 1 && y < r[3] + 1);
            if (s === 0 && trails.length > 0) trail = trailed(a, b);
            for (const [li, k] of shifts) {
              const l = page.lines[li]!;
              if (!far(k) || sheetOfLine(li) !== s || Math.abs(l.direction[1]) > 1e-9 || l.normal[0] * n[0] + l.normal[1] * n[1] < 0.9999) continue;
              const rect = pixelsOf(l, 0);
              if (!rect) continue;
              const [px0, px1, py0, py1] = [Math.max(0, rect[0]), Math.min(a.width, rect[1]), Math.max(0, rect[2]), Math.min(a.height, rect[3])];
              if (px1 <= px0 || py1 <= py0 || py0 + rows < 0 || py1 + rows > b.height) continue;
              for (let y = py0; y < py1; y++) {
                if (mixed(foreignBefore, px0, px1, y) || mixed(foreignAfter, px0, px1, y + rows)) continue;
                compared++;
                const from = a.pixels.subarray((y * a.width + px0) * 3, (y * a.width + px1) * 3);
                const to = b.pixels.subarray(((y + rows) * b.width + px0) * 3, ((y + rows) * b.width + px1) * 3);
                if (from.equals(to)) continue;
                fail(`${what}: a line that was sent on is not drawn as it was: ${JSON.stringify(lineText(l))} (row ${y - py0} of ${py1 - py0}, sent by ${k}${s > 0 ? `, on the page added after the page (${s})` : ""})`);
                return "differs";
              }
            }
            // 同じだけ送った図形・画像：見える範囲（線は、太さの半分を足す）の画素
            const graphic = (kind: string, box: Box | null, clip: Box | null, k: number, on: number, width: number): boolean => {
              const seen = !box || !far(k) || on !== s ? null : clipped(box, clip);
              if (!seen) return true;
              const rect = boxPixels([seen[0] - width / 2, seen[1] - width / 2, seen[2] + width / 2, seen[3] + width / 2]);
              const [px0, px1, py0, py1] = [Math.max(0, rect[0]), Math.min(a.width, rect[1]), Math.max(0, rect[2]), Math.min(a.height, rect[3])];
              if (px1 <= px0 || py1 <= py0 || py0 + rows < 0 || py1 + rows > b.height) return true;
              for (let y = py0; y < py1; y++) {
                if (mixed(foreignBefore, px0, px1, y) || mixed(foreignAfter, px0, px1, y + rows)) continue;
                compared++;
                const from = a.pixels.subarray((y * a.width + px0) * 3, (y * a.width + px1) * 3);
                const to = b.pixels.subarray(((y + rows) * b.width + px0) * 3, ((y + rows) * b.width + px1) * 3);
                if (from.equals(to)) continue;
                fail(`${what}: a ${kind} that was sent on is not drawn as it was: at ${seen.map((v) => +v.toFixed(3)).join(", ")} (row ${y - py0} of ${py1 - py0}, sent by ${k}${s > 0 ? `, on the page added after the page (${s})` : ""})`);
                return false;
              }
              return true;
            };
            for (let i = 0; i < page.text.shapes.length; i++) {
              const x = page.text.shapes[i]!;
              if (!x.fromAnnotation && inked(x) && !graphic("shape", x.box, x.clip, moves.shapes[i]!, moves.sheets.shapes[i]!, x.stroke?.width ?? 0)) return "differs";
            }
            for (let i = 0; i < page.text.images.length; i++) {
              const x = page.text.images[i]!;
              if (!x.fromAnnotation && !x.hidden && !x.throughText && x.alpha > 0 && !graphic(x.kind, x.box, x.clip, moves.images[i]!, moves.sheets.images[i]!, 0)) return "differs";
            }
            return null;

            /**
             * 伸ばしたかたまりの跡（決まり 10）：いちばん長く送ったかたまり（跡が、ちょうど整数の画素の行）の、元の上の端
             * から送った先の上の端までの画素（両端の1行は、縁のぼかしが掛かる：除く）を、帯ごとに、その幅（両端の1列を
             * 除く）で、編集の前の画の、帯の中ほどの1行と比べる。跡に来たものの所は、比べない
             */
            function trailed(a: Image, b: Image): string {
              if (page.text.chars.some((c) => !c.hidden && c.text.trim() !== "" && textSpacePath(c.font, c.glyph, "glyf") === null)) return "skip:font";
              const arrived: Rect[] = [];
              page.lines.forEach((l, j) => {
                const k = shifts.get(j) ?? 0;
                const r = inside.has(j) || k === 0 ? null : pixelsOf(l, k);
                if (r) arrived.push(r);
              });
              for (const l of now) {
                const r = pixelsOf(l, 0);
                if (r) arrived.push(r);
              }
              const grown = (box: Box, by: number): Box => [box[0] - by, box[1] - by, box[2] + by, box[3] + by];
              page.text.shapes.forEach((x, i) => {
                const half = (x.stroke?.width ?? 0) / 2;
                const st = moves.stretched.get(i);
                // 伸ばした図形の、動いた部分（動いた端のいちばん手前から先）の、送った先
                if (st) arrived.push(boxPixels(grown([x.box[0], x.box[1] - st.k, x.box[2], -st.from - st.k], half)));
                else if (moves.shapes[i]! !== 0 && inked(x)) arrived.push(boxPixels(shiftBox(grown(x.box, half), moves.shapes[i]!)));
              });
              page.text.images.forEach((x, i) => {
                if (moves.images[i]! !== 0 && !x.hidden) arrived.push(boxPixels(shiftBox(x.box ?? page.bounds, moves.images[i]!)));
              });
              const placed = after.annotations();
              annotationShifts(page, after, n).forEach((k, i) => {
                if (k !== 0 && placed[i]) arrived.push(boxPixels(placed[i]!.box));
              });
              const covered = (x: number, y: number) => arrived.some((r) => x >= r[0] - 1 && x < r[1] + 1 && y >= r[2] - 1 && y < r[3] + 1);
              let [compared, narrow, other] = [0, 0, 0];
              for (const m of trails) {
                if (Math.abs(m.by[0] * n[0] + m.by[1] * n[1] - longest) > 2e-4) {
                  other++;
                  continue;
                }
                const top = Math.min(...m.quad.map((q) => (y1 - q[1]) * scale));
                const [r0, r1] = [Math.max(0, Math.ceil(top) + 1), Math.min(b.height, Math.floor(top) + rows - 1)];
                for (const band of m.stretch!.from!) {
                  const xs = band.map((q) => (q[0] - x0) * scale);
                  const ys = band.map((q) => (y1 - q[1]) * scale);
                  const [c0, c1] = [Math.max(0, Math.ceil(Math.min(...xs)) + 1), Math.min(a.width, Math.floor(Math.max(...xs)) - 1)];
                  const [b0, b1] = [Math.min(...ys), Math.max(...ys)];
                  // 画面の映しと同じ：帯が画素 3 つより狭ければ、その1行は取れない
                  if (b1 - b0 < 3) {
                    narrow++;
                    continue;
                  }
                  const from = Math.floor((b0 + b1) / 2);
                  if (from < 0 || from >= a.height) continue;
                  for (let y = r0; y < r1; y++) {
                    for (let x = c0; x < c1; x++) {
                      if (covered(x, y)) continue;
                      compared++;
                      const [i, j] = [(from * a.width + x) * 3, (y * b.width + x) * 3];
                      if (a.pixels[i] === b.pixels[j] && a.pixels[i + 1] === b.pixels[j + 1] && a.pixels[i + 2] === b.pixels[j + 2]) continue;
                      fail(`${what}: where a stretched block was sent from, the page does not show the band it was told to: pixel ${x}, ${y} (row ${y - r0} of ${r1 - r0}; the band's row ${from}, of ${b0.toFixed(1)} to ${b1.toFixed(1)}; sent by ${longest})`);
                      return "differs";
                    }
                  }
                }
              }
              return compared > 0 ? "same" : narrow > 0 ? "skip:narrow" : other > 0 ? "skip:tier" : "skip:none";
            }
          }
        }
      }

      if (process.env.CORPUS_REPORT) {
        writeFileSync(`${process.env.CORPUS_REPORT}.reflow.${shard}`, `${failures.join("\n")}\n`);
        writeFileSync(`${process.env.CORPUS_REPORT}.reflow-notes.${shard}`, `${[...notes, `totals: ${JSON.stringify(total)}`].join("\n")}\n`);
        writeFileSync(`${process.env.CORPUS_REPORT}.reflow-rows.${shard}`, `${[HEADER, ...rows].join("\n")}\n`);
      }
      const text = `${[HEADER, ...rows].join("\n")}\n`;
      if (process.env.UPDATE_CORPUS_BASELINE === "1") writeFileSync(baselinePath, text);
      expect(`${failures.length} 件の失敗\n${failures.slice(0, 30).join("\n")}`).toBe("0 件の失敗\n");
      // 検査が空回りしていないこと
      expect(total.composed).toBeGreaterThan(leastOf(set, "reflow.composed", 300));
      expect(total.typed).toBeGreaterThan(leastOf(set, "reflow.typed", 50));
      expect(total.back).toBeGreaterThan(leastOf(set, "reflow.back", 20));
      expect(total.drawn).toBeGreaterThan(leastOf(set, "reflow.drawn", 50));
      expect(total.sent).toBeGreaterThan(leastOf(set, "reflow.sent", SENT_AT_LEAST));
      expect(total.shifted).toBeGreaterThan(leastOf(set, "reflow.shifted", SHIFTED_AT_LEAST));
      expect(total.returned).toBeGreaterThan(leastOf(set, "reflow.returned", RETURNED_AT_LEAST));
      expect(total.followed).toBeGreaterThan(leastOf(set, "reflow.followed", FOLLOWED_AT_LEAST));
      expect(text).toBe(existsSync(baselinePath) ? readFileSync(baselinePath, "utf8") : "");
    }, 1_800_000);
  });
}

/** 画素の矩形：[x0, x1) × [y0, y1) */
type Rect = readonly [x0: number, x1: number, y0: number, y1: number];

/** 2つの画（同じ大きさ）が、矩形のどれにも入らない画素で違うか */
function outsideChanged(a: Image, b: Image, rects: readonly Rect[]): boolean {
  const stride = b.width * 3;
  for (let y = 0; y < b.height; y++) {
    const ra = a.pixels.subarray(y * stride, (y + 1) * stride);
    const rb = b.pixels.subarray(y * stride, (y + 1) * stride);
    if (ra.equals(rb)) continue;
    // この行に掛かる矩形の、横の範囲（左から）。その外の画素が同じか
    const spans = rects.filter((r) => y >= r[2] && y < r[3]).map((r) => [r[0], r[1]] as const).sort((p, q) => p[0] - q[0]);
    let x = 0;
    for (const [from, to] of spans) {
      if (from > x && !ra.subarray(x * 3, from * 3).equals(rb.subarray(x * 3, from * 3))) return true;
      x = Math.max(x, to);
    }
    if (x < b.width && !ra.subarray(x * 3).equals(rb.subarray(x * 3))) return true;
  }
  return false;
}
