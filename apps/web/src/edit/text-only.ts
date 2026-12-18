// 行の即時表示のためだけの印。白い地に見えても、そこに白い図や切り抜きがあれば
// 入れた字が欠けうる。画素の比較だけで判断せず、core の読んだページの条件も絞る。
import { glyphBox, type Box, type PageEditor, type TextChar } from "@pdf-editor/core";
import { exactColor } from "./color";
import { lineQuad } from "./lines";
import type { ViewData } from "./protocol";

// すべての字形の枠を読むので、小さなページだけを対象にする。大きな表や長文の編集を待たせない。
const SHORT_RUNS = 16;
const SHORT_CHARS = 256;

export function textOnly(page: PageEditor): boolean {
  const { text } = page;
  return text.complete && !text.problems.length && !text.shapes.length && !text.images.length && !text.clips.length &&
    text.runs.length === page.lines.length && text.runs.length <= SHORT_RUNS && text.chars.length <= SHORT_CHARS &&
    !page.annotations().length && text.executions.length === 1 && !text.executions[0]!.guessed &&
    page.lines.reduce((n, l) => n + l.line.chars.length, 0) === text.chars.length &&
    page.lines.every(({ line }) => {
      const first = text.chars[line.chars[0] ?? -1];
      if (!first) return false;
      const run = first.run;
      // 1行1命令。画面の側で命令の座標系を復元せず、行頭からの簡単な移動だけで描けるもの。
      return line.chars.length === run.count && line.chars.every((n, i) => n === run.first + i && !text.chars[n]!.hidden) &&
        run.matrix[0] === 1 && run.matrix[1] === 0 && run.matrix[2] === 0 && run.matrix[3] === 1 &&
        run.matrix[4] === first.matrix[4] && run.matrix[5] === first.matrix[5] && run.fontSize === first.matrix[0] &&
        run.hScale === 1 && !run.rise && !run.charSpacing && !run.wordSpacing;
    }) &&
    text.runs.every((r) => !r.font.vertical && r.font.kind !== "Type3" && !r.context && !r.clip && !r.mask && !r.fromAnnotation && !r.form && r.renderMode === 0 &&
      r.fillAlpha === 1 && r.ctm.every((v, i) => v === (i === 0 || i === 3 ? 1 : 0)));
}

/** 横書きの塗りの字が付く所。回転・線・読めない字などで範囲を確かめられないときは undefined。 */
function ink(ch: TextChar): Box | null | undefined {
  const [a, b, c, d, x, y] = ch.matrix;
  if (b || c || !(a > 0) || !(d > 0) || ch.renderMode !== 0) return;
  const box = glyphBox(ch.font, ch.glyph);
  if (!box) return box;
  return [x + a * box[0], y + d * box[1], x + a * box[2], y + d * box[3]];
}

/**
 * 白地に白い字が重なっていても、変更前の画素には見えない。別の行の字形が、伸ばす先に
 * 掛からないことも確かめる。高さは行の見立てでなく、実際の輪郭を囲む core の枠。
 * 新しい字は同じ行に既にあるものに限るので、同じ基準線なら上下の範囲は広がらない。
 */
function separated(page: PageEditor, independent: boolean): ViewData["surface"] {
  const areas = [];
  for (const run of page.text.runs) {
    let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
    for (let i = run.first; i < run.first + run.count; i++) {
      const box = ink(page.text.chars[i]!);
      if (box === undefined) return;
      if (box === null) continue;
      left = Math.min(left, box[0]);
      bottom = Math.min(bottom, box[1]);
      right = Math.max(right, box[2]);
      top = Math.max(top, box[3]);
    }
    if (right >= left) areas.push({ left, bottom, right, top, size: run.fontSize, y: run.matrix[5], fill: exactColor(run.fill) });
  }
  let near = false;
  for (const a of areas) for (const b of areas) {
    if (a === b) continue;
    const gap = Math.max(a.left - b.right, b.left - a.right - a.size, a.bottom - b.top, b.bottom - a.top);
    if (gap <= 0 && (independent || a.y !== b.y || !a.fill || a.fill !== b.fill)) return "obstructed";
    if (gap < a.size) near = true;
  }
  return independent && !near ? "text" : undefined;
}

/** 字の手前にあるものや切り抜きは、元の行から左右に1字ずつ伸ばした範囲で調べる。
 * before はその図を描く前に描かれた字の数。先の行の後・調べる行の前に描かれた図もある。
 * 行に掛かるものが、どれも行の字より前に描いた図・画像（字の後ろ）で、字は通常の重ね方・不透明なら "behind"：
 * 画面は、行の字を除いたページの画（row-ink.ts の下地）を背景にして確かめる。手前にあれば true、何もなければ false */
function obstructed(page: PageEditor, index: number): boolean | "behind" {
  const { text } = page;
  const line = page.lines[index];
  if (!line || !line.line.chars.length || line.direction[0] !== 1 || line.direction[1] !== 0 || line.normal[1] !== -1) return false;
  const quad = lineQuad(line);
  const left = quad[0]![0] - line.line.size, right = quad[1]![0] + line.line.size;
  const top = quad[0]![1], bottom = quad[2]![1];
  const overlaps = ([x, y, u, v]: readonly [number, number, number, number], pad = 0) =>
    x - pad < right && u + pad > left && y - pad < top && v + pad > bottom;
  let first = Infinity, last = -1;
  let plain = true;
  for (const i of line.line.chars) {
    first = Math.min(first, i);
    last = Math.max(last, i);
    const r = text.chars[i]?.run;
    if (!r || r.mask || (r.clip && (!r.clipExact || r.clip[0] > left || r.clip[2] < right || r.clip[1] > bottom || r.clip[3] < top))) return true;
    plain &&= !r.blended && r.fillAlpha === 1 && r.renderMode === 0;
  }
  if (page.annotations().some((a) => a.visible && (a.drawn || a.subtype !== "Link") && overlaps(a.box))) return true;
  // 前景は白くても字を隠す。背景でも、一色と決めつけて字を消すと下の色が欠ける。
  // ほかに図も画像もない紙の白い下塗りだけは、紙と同じ。字に付いて動く飾りは専用の手順が判断する。
  let behind = false;
  for (const s of text.shapes) {
    if (s.hidden || !overlaps(s.box, (s.stroke?.width ?? 0) / 2)) continue;
    if (s.fromAnnotation || s.before > first) return true;
    if (text.shapes.length > 1 || !!text.images.length || !!s.stroke || !s.fill || s.blended || !!s.mask || exactColor(s.fill.color) !== "rgb(255,255,255)") behind = true;
  }
  // 画像も、行の字より前に描いたもの（字の後ろ）だけ
  for (const i of text.images) {
    if (i.hidden || (i.box && !overlaps(i.box))) continue;
    if (i.fromAnnotation || i.before > first) return true;
    behind = true;
  }
  if (!behind) return false;
  if (!plain) return true;
  // 後ろの地を使うなら、行の字より後に描いたほかの字が行に掛からないことも（下地には、その字が字の下に入る）。
  // 字の原点と大きさからの粗い枠で近い字だけを選び、その字形の枠で確かめる（大きなページでも、写しを作るたびに読める軽さ）
  for (let k = last + 1; k < text.chars.length; k++) {
    const c = text.chars[k]!;
    if (c.hidden) continue;
    const [a, b, cc, d, x, y] = c.matrix;
    const size = Math.max(Math.hypot(a, b), Math.hypot(cc, d));
    if (Number.isFinite(size) && !overlaps([x - 2 * size, y - 2 * size, x + 2 * size, y + 2 * size])) continue;
    const box = ink(c);
    if (box === undefined || (box && overlaps(box))) return true;
  }
  return "behind";
}

/** 絵や他の字の前後を入れ替えない。飾り・かたまりの移動は、従来の映しの専用の手順で扱う。 */
export function surface(page: PageEditor, showing?: readonly number[]): ViewData["surface"] {
  try {
    return classify(page, showing);
  } catch {
    // 映しだけのために読む字形や注釈が壊れていても、編集と本来の描画を妨げない。
    return "obstructed";
  }
}

function classify(page: PageEditor, showing?: readonly number[]): ViewData["surface"] {
  const { text, lines } = page;
  const single = lines.length === 1 && lines[0]!.line.chars.length === text.chars.length;
  // 1行にまとめられても、別の命令で描いた白い字は白い図と同じく、後から入れた字を覆いうる。
  // 離れた所に図や写真があっても、ほかの字に対する判定は省かない。
  const compact = text.runs.length <= SHORT_RUNS && text.chars.length <= SHORT_CHARS;
  if (text.runs.length > 1 && text.runs.some((r) => {
    if (r.renderMode === 3) return false;
    if (r.renderMode !== 0 && compact) return true; // 線の太さや、字による切り抜きは輪郭の枠では分からない
    return exactColor(r.fill) === "rgb(255,255,255)" || (r.renderMode !== 0 && exactColor(r.stroke) === "rgb(255,255,255)");
  })) return "obstructed";
  const plain = textOnly(page);
  if (plain && single) return "single";
  if (plain || (text.complete && text.runs.length > 1 && compact)) {
    const result = separated(page, plain);
    if (result || plain) return result;
  }
  const watched = showing ?? (single ? [0] : []);
  if (watched.length < 1 || watched.length > SHORT_RUNS) return;
  const found = watched.map((index) => obstructed(page, index));
  if (found.includes(true)) return "obstructed";
  if (found.includes("behind")) return "behind";
}
