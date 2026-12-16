// 行の即時表示のためだけの印。白い地に見えても、そこに白い図や切り抜きがあれば
// 入れた字が欠けうる。画素の比較だけで判断せず、core の読んだページの条件も絞る。
import { canonicalStandard14, glyphBox, type Box, type OutlineTable, type PageEditor, type TextChar } from "@pdf-editor/core";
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
 * before はその図を描く前に描かれた字の数。先の行の後・調べる行の前に描かれた図もある。 */
function obstructed(page: PageEditor, index: number): boolean | "pictured" {
  const { text } = page;
  const line = page.lines[index];
  if (!line || !line.line.chars.length || line.direction[0] !== 1 || line.direction[1] !== 0 || line.normal[1] !== -1) return false;
  const quad = lineQuad(line);
  const left = quad[0]![0] - line.line.size, right = quad[1]![0] + line.line.size;
  const top = quad[0]![1], bottom = quad[2]![1];
  const overlaps = ([x, y, u, v]: readonly [number, number, number, number], pad = 0) =>
    x - pad < right && u + pad > left && y - pad < top && v + pad > bottom;
  let first = Infinity;
  for (const i of line.line.chars) {
    first = Math.min(first, i);
    const r = text.chars[i]?.run;
    if (!r || r.mask || (r.clip && (!r.clipExact || r.clip[0] > left || r.clip[2] < right || r.clip[1] > bottom || r.clip[3] < top))) return true;
  }
  // 前景は白くても字を隠す。背景でも、一色と決めつけて字を消すと下の色が欠ける。
  // ほかに図も画像もない紙の白い下塗りだけは、紙と同じ。字に付いて動く飾りは専用の手順が判断する。
  if (text.shapes.some((s) => {
    if (s.hidden || !overlaps(s.box, (s.stroke?.width ?? 0) / 2)) return false;
    return s.fromAnnotation || s.before > first || text.shapes.length > 1 || !!text.images.length || !!s.stroke ||
      !s.fill || s.blended || !!s.mask || exactColor(s.fill.color) !== "rgb(255,255,255)";
  }) ||
    page.annotations().some((a) => a.visible && (a.drawn || a.subtype !== "Link") && overlaps(a.box))) return true;
  const images = text.images.filter((i) => !i.hidden && (!i.box || overlaps(i.box)));
  if (!images.length) return false;
  // 前景に画像があれば待つ。画像を先に描いてから文字を描いた一行目に限り、行そのものを
  // 除いた画を用意できる。命令を抜くと別の図や行が変わる場合は、画素の照合でも退ける。
  if (images.some((i) => i.fromAnnotation || i.before > first || !i.box) || !text.complete || index !== 0 ||
      !line.line.chars.every((i, n) => i === n && !text.chars[i]!.hidden && text.chars[i]!.run.execution === 0) ||
      text.runs.some((r) => r.renderMode >= 4 || r.font.kind === "Type3")) return true;
  if (text.chars.length > 4096) return true;
  for (let i = line.line.chars.length; i < text.chars.length; i++) {
    const ch = text.chars[i]!;
    if (ch.hidden || ch.renderMode === 3) continue;
    const box = ink(ch);
    if (box === undefined) {
      // 同梱の標準14書体だけは縦の範囲が分かる。いちばん広い書体も -0.31〜1.04 em の内。
      // 水平方向の伸び縮みには頼らず、上下に2字以上離れた別の行だけを省く。
      const [, b, c, d, , y] = ch.matrix;
      if (!ch.font.embedded && ch.font.kind === "Type1" && canonicalStandard14(ch.font.name) === ch.font.name &&
          ch.renderMode === 0 && !b && !c && d > 0 &&
          (y + 2 * d < bottom || y - 2 * d > top)) continue;
      return true;
    }
    if (box && overlaps(box)) return true;
  }
  return "pictured";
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
  if (watched.length === 1) {
    const kind = obstructed(page, watched[0]!);
    if (kind) return kind === "pictured" ? kind : "obstructed";
  } else if (watched.length > 1 && watched.length <= SHORT_RUNS && watched.some((index) => obstructed(page, index))) return "obstructed";
}

/**
 * 取り消し・やり直しでは、編集した行の枠が届かない。字だけの短いページ（surface が text）なら、
 * 調べる行以外の描画が全部同じと確かめられる場合がある。ハッシュではなく、そのまま比べる数列。
 * 先頭は行番号。以後は描画順に、調べる行には 0、ほかには字数・色の成分数と値・各字の輪郭番号と変換6値。
 * 輪郭番号は文書の中で、書体と字形の組ごとに異なる。座標や色を丸めない。
 */
export function otherRows(page: PageEditor, line: number, outlines: OutlineTable): readonly number[] | undefined {
  try {
    const { text } = page;
    if (text.runs.length > 4 || text.chars.length > 96) return;
    const own = text.chars[page.lines[line]?.line.chars[0] ?? -1]?.run;
    if (!own) return;
    const out = [line];
    for (const run of text.runs) {
      if (run === own) {
        out.push(0);
        continue;
      }
      const color = run.fill;
      if (!run.count || !exactColor(color) || !color.values.every(Number.isFinite)) return;
      out.push(run.count, color.values.length, ...color.values);
      for (let i = run.first; i < run.first + run.count; i++) {
        const ch = text.chars[i]!;
        const id = outlines.id(ch.font, ch.glyph);
        if (id < 0 || !ch.matrix.every(Number.isFinite)) return;
        out.push(id, ...ch.matrix);
      }
    }
    return out;
  } catch {
    // ほかの行を比べられなくても、本文の編集や本来の描画は妨げない。
  }
}
