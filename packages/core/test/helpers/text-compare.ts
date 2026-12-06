// 文字の抽出を、独立した実装（pdf.js の getTextContent・poppler の pdftotext）と突き合わせる。
// 比べるのは、空白と制御文字を除き NFKC で正規化した、コンテンツストリームの順の文字の並び
// （空白を足す・行を組む判断は実装ごとに違うので比べない）。pdf.js とは、並びが同じページで、
// 各まとまりの最初の文字の位置も比べる。
// こちらで Unicode の分からない文字は、どの実装とも比べようがない（pdf.js などはコードをそのまま文字にする）。
// そこは 0〜2 字の何にでも合うものとして比べ、合えば「分からない字のほかは同じ」と数える。
// どちらの実装も、ページの外に置かれた字を捨てる（pdf.js は表示範囲＝CropBox と MediaBox の重なり、poppler は MediaBox）。
// こちらはすべての字を返すので、比べる前にそれぞれの決まりで外の字を除く。
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inherited, type PageText, type PdfDict, type PdfDocument, type TextChar } from "../../src";

/** pdf.js のまとまり：[文字列, a, b, c, d, e, f, 幅, 行末, 方向] */
export type PdfjsItem = [string, number, number, number, number, number, number, number, boolean, string];
export type PdfjsPage = { items?: PdfjsItem[]; error?: string };

export function pdfjsText(paths: string[], pw: (path: string) => string): Map<string, PdfjsPage[] | null> {
  const tool = fileURLToPath(new URL("../tools/pdfjs_text.mjs", import.meta.url));
  const input = paths.map((p) => `${p}\t${pw(p)}\n`).join("");
  const r = spawnSync(process.execPath, [tool], { input, maxBuffer: 1 << 30, timeout: 1_200_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`pdfjs_text.mjs failed: ${r.stderr.toString().slice(0, 2000)}`);
  const out = new Map<string, PdfjsPage[] | null>();
  for (const line of r.stdout.toString().trim().split("\n")) {
    if (!line) continue;
    const j = JSON.parse(line) as { file: string; pages?: PdfjsPage[]; error?: string };
    out.set(j.file, j.pages ?? null);
  }
  return out;
}

/** pdftotext -raw（コンテンツの順）。ページごとの文字列。開けなければ null。 */
export function popplerText(path: string, password: string): string[] | null {
  const args = ["-raw", "-enc", "UTF-8", ...(password ? ["-upw", password] : []), path, "-"];
  const r = spawnSync("pdftotext", args, { maxBuffer: 1 << 28, timeout: 120_000 });
  // 比べられないほど大きい：出力が限りを超えるか、その前に時間が切れる。どちらが先かは機械の速さで決まるので、
  // 同じに扱う（合否を時間に左右させない）。ふだん比べているファイルで起きれば、基準との違いとして現れる
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOBUFS" || code === "ETIMEDOUT") return null;
  if (r.error) throw r.error;
  if (r.status !== 0) return null;
  const pages = r.stdout.toString("utf8").split("\f");
  pages.pop(); // 最後のページの後ろにも \f がある
  return pages;
}

const MARK = /^\p{M}$/u;
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/u;
const INVISIBLE = /[\s\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202f\u2060\ufeff]/u;

/**
 * 比べるための文字の並び。owner は、その文字がどのまとまり（文字・項目）から来たか。
 * 結合文字（分音記号など）は除く：poppler は分音記号を、位置から前後どちらの字に付けるかを決め直すため。
 */
export function normalized(parts: readonly string[]): { text: string; owners: number[] } {
  let text = "";
  const owners: number[] = [];
  parts.forEach((p, owner) => {
    for (const ch of p.normalize("NFKC")) {
      if (INVISIBLE.test(ch) || MARK.test(ch)) continue;
      text += ch;
      for (let i = 0; i < ch.length; i++) owners.push(owner);
    }
  });
  return { text, owners };
}

export interface PageComparison {
  /** 文字の並びが同じ */
  same: boolean;
  /** こちらで Unicode の分からない字のほかは同じ（same のときは false） */
  unknown: boolean;
  /** 並びが同じとき、最初の文字の位置が合わない pdf.js のまとまりの数 */
  misplaced: number;
  /** 食い違いの説明（並びが違えば最初の違いの前後、位置が違えばその場所） */
  detail?: string;
}

export type Box = readonly [number, number, number, number];

/** ページの MediaBox と、pdf.js の表示範囲（CropBox と MediaBox の重なり。空なら MediaBox） */
export function pageBoxes(doc: PdfDocument, page: PdfDict): { media: Box; view: Box } {
  const box = (key: string): Box | null => {
    const v = doc.resolve(inherited(doc, page, key));
    if (!Array.isArray(v) || v.length < 4) return null;
    const n = v.slice(0, 4).map((x) => doc.resolve(x));
    if (!n.every((x) => typeof x === "number")) return null;
    const [a, b, c, d] = n as number[];
    return [Math.min(a!, c!), Math.min(b!, d!), Math.max(a!, c!), Math.max(b!, d!)];
  };
  // 大きさのない MediaBox は、どちらの実装もレターの大きさとして扱う
  const declared = box("MediaBox");
  const media: Box = declared && declared[2] > declared[0] && declared[3] > declared[1] ? declared : [0, 0, 612, 792];
  const crop = box("CropBox");
  if (!crop) return { media, view: media };
  const view: Box = [Math.max(crop[0], media[0]), Math.max(crop[1], media[1]), Math.min(crop[2], media[2]), Math.min(crop[3], media[3])];
  return { media, view: view[2] - view[0] > 0 && view[3] - view[1] > 0 ? view : media };
}

/** pdf.js の決まり：字の原点と、文字空間での送り（FontMatrix × 大きさ）で、表示範囲の外なら捨てる */
export function insidePdfjsView(c: TextChar, v: Box): boolean {
  const x = c.matrix[4];
  const y = c.matrix[5];
  if (c.font.vertical) {
    const h = ((c.glyph.vertical?.w1 ?? -1000) / 1000) * c.fontSize;
    return !(x < v[0] || x > v[2] || y + h < v[1] || y > v[3]);
  }
  const w = c.glyph.width * c.font.fontMatrix[0]! * c.fontSize;
  return !(x + w < v[0] || x > v[2] || y < v[1] || y > v[3]);
}

/** poppler の決まり（TextPage::addChar）：ページの座標（MediaBox の左上が原点）で、原点と送りがページの外なら捨てる */
export function insidePopplerPage(c: TextChar, m: Box): boolean {
  const x1 = c.matrix[4] - m[0];
  const y1 = m[3] - c.matrix[5];
  const w1 = c.advance[0];
  const h1 = -c.advance[1];
  return !(x1 + w1 < 0 || x1 > m[2] - m[0] || y1 + h1 < 0 || y1 > m[3] - m[1]);
}

export function compareWithPdfjs(ours: PageText, items: readonly PdfjsItem[]): PageComparison {
  const a = normalized(ours.chars.map((c) => c.text));
  // 右から左の文字のまとまりを、pdf.js は論理の順に並べ替える。描かれた順（こちら）に戻して比べる
  const b = normalized(items.map((it) => (it[9] === "rtl" ? [...it[0]].reverse().join("") : it[0])));
  if (a.text !== b.text) {
    const d = unknownOrDifferent(ours, a.text, b.text);
    return { same: !d.unknown && d.detail === undefined, misplaced: 0, ...d };
  }
  let misplaced = 0;
  let detail: string | undefined;
  const firstIndex = new Map<number, number>();
  b.owners.forEach((owner, k) => {
    if (!firstIndex.has(owner)) firstIndex.set(owner, k);
  });
  for (const [owner, k] of firstIndex) {
    const item = items[owner]!;
    // まとまりが空白や結合文字など、比べない字で始まるなら、その位置はその字のもの：比べない
    const first = [...item[0]][0];
    if (first === undefined || normalized([first]).text === "") continue;
    const c = ours.chars[a.owners[k]!]!;
    if (c.font.vertical) continue; // pdf.js は縦書きの位置を別に組み直す
    // 同じ文字から始まるまとまりでなければ（合字の途中など）比べない
    if (a.owners[k - 1] === a.owners[k]) continue;
    const size = Math.hypot(c.matrix[2], c.matrix[3]) || 1;
    const tolerance = Math.max(0.01, size * 0.01);
    if (Math.abs(c.matrix[4] - item[5]) > tolerance || Math.abs(c.matrix[5] - item[6]) > tolerance) {
      misplaced++;
      detail ??= `"${item[0].slice(0, 20)}" at (${item[5]}, ${item[6]}), ours (${c.matrix[4].toFixed(3)}, ${c.matrix[5].toFixed(3)})`;
    }
  }
  return { same: true, unknown: false, misplaced, ...(detail ? { detail } : {}) };
}

export function compareWithPoppler(ours: PageText, page: string): PageComparison {
  const a = normalized(ours.chars.map((c) => c.text));
  const b = normalized([page]);
  if (a.text === b.text) return { same: true, unknown: false, misplaced: 0 };
  const d = unknownOrDifferent(ours, a.text, b.text);
  return { same: !d.unknown && d.detail === undefined, misplaced: 0, ...d };
}

/**
 * 分からない字を 0〜2 字の何にでも合うものとして、並びが合うか。合わなければ最初の違い。
 * 右から左の文字を含むページは、並べ方が実装ごとに違う（poppler は描かれた順を組み直す）ので、字の数え上げで比べる。
 */
function unknownOrDifferent(ours: PageText, a: string, b: string): { unknown: boolean; detail?: string } {
  if (RTL.test(a) || RTL.test(b)) {
    const sorted = (t: string) => [...t].sort().join("");
    if (sorted(a) === sorted(b)) return { unknown: false };
  }
  const parts: string[] = [];
  let run = 0;
  let segment: string[] = [];
  const flush = () => {
    const text = normalized(segment).text;
    if (text) {
      if (run > 0) parts.push(`[^]{0,${run * 2}}`);
      parts.push(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      run = 0;
    }
    segment = [];
  };
  let unknowns = 0;
  for (const c of ours.chars) {
    if (c.text === "") {
      flush();
      run++;
      unknowns++;
    } else segment.push(c.text);
  }
  flush();
  if (run > 0) parts.push(`[^]{0,${run * 2}}`);
  if (unknowns > 0 && new RegExp(`^${parts.join("")}$`, "u").test(b)) return { unknown: true };
  return { unknown: false, detail: firstDifference(a, b) };
}

function firstDifference(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const from = Math.max(0, i - 15);
  return `at ${i} of ${a.length}/${b.length}: ours ${JSON.stringify(a.slice(from, i + 25))} theirs ${JSON.stringify(b.slice(from, i + 25))}`;
}
