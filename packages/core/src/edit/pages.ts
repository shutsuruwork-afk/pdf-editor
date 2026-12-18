// ページをまたぐ流れ：ページ分け（どこで分けるか）と、縦に続く1枚（原本の読み方）。
// 設計は docs/decisions.md の「ページをまたぐ流れの設計」。
//
// 行が増えて、ページの本文の下の端を越えた分は、すぐ後ろに足した続きのページに載せる。編集器は、元のページと続きの
// ページを、縦に続く1枚のページ（下へ、どこまでも続く）として読み、直す：
//
//   - 文書：ページ木には、元のページと続きのページが並ぶ。どちらも、原本（内容のすべてを持つページのオブジェクト。
//     ページ木の外）から、載らないものを消した写し（sheets.ts）。原本の中では、どのページのものも、そのページでの
//     位置に置いてある（続きのページのものは、本文の上の端から）：別のページのものが、同じ所に重なる。
//   - 読み方：続きのページ k のものを、ずれ offsets[k] だけ行送りの向きへ移して読む（tallText・tallGraphics・
//     tallAnnotations）：縦に続く1枚の上では、どのものも、ページの下の端がなかったときの位置にある（送る長さは、
//     これまでどおり、元の位置と段落の下の端だけで決まる：flow.ts の jointShifts）。行・段落の推定も、1枚の上で
//     （ページの境で分かれた段落も、1つの段落）。元のページの、本文の下のもの（柱・ページ番号）だけは、別に読む
//     （1枚の上では、続きのページのものと重なる）。
//   - ページ分け（paginate）：1枚の上の配置だけから決める。本文の下の端を越えるものの上で切り、そこから先を次の
//     ページへ。切れ目は、どのものもまたがない所（重なる行・触れ合う図形・表は、丸ごと送る）。打つ順によらない。
//   - 書き戻し：計画は1枚の上で立て、動かす長さだけを、ページでの長さに直す（1枚の上の動き −（ずれの変わった分））。
//     書き戻しと確かめは、原本の実際の位置で行う。

import type { PdfDocument } from "../document";
import { PdfDict, PdfRef, type PdfObject } from "../objects";
import type { Box, PageImage, PageShape, PageText, TextChar, TextRun } from "../text/extract";
import { layoutText, type TextBreak, type TextLayout, type Vector } from "../text/layout";
import type { PlacedAnnotation } from "./annotations";
import { markText } from "./flow";
import type { PageGraphics } from "./graphics";
import type { EditableLine } from "./line";

/** ページ分けの単位：切れ目が、またがないもの（行・図形と画像のまとまり・注釈）。位置は、縦に続く1枚の上（行送りの向き） */
export interface PageUnit {
  /** 上の端・下の端（下の端が、本文の下の端を越えたら、次のページへ） */
  readonly t0: number;
  readonly t1: number;
  /**
   * 切れ目が、またげない範囲。字の行は、ベースラインのまわりだけ（行の上の端・下の端は、上下の行と重なりうる：
   * 行の高さで比べると、行送りの詰まった段落は、どこでも切れない）。なければ、上の端から下の端まで
   */
  readonly core?: readonly [number, number];
  /**
   * 次のページへ送れるか：流れが動かすもの（組み直す段落の行・流れの層のもの）と、もう続きのページにあるもの。
   * 送れないもの（流れの外の字・図形・画像）は、元のページの、元の所に残る
   */
  readonly rides: boolean;
  /**
   * 字に重ねてあるもの（リンク・蛍光ペンなどの注釈）：切れ目は、またがないが、切れ目の位置は、下のもの（字の行）が
   * 決める（範囲が行より少し高いリンクが最初の行にあるだけで、続きのページの行の位置が変わらないように）
   */
  readonly over?: boolean;
  /**
   * 元の位置にある（1枚の上で、動いていない）：元のページでは、作者が置いた所。本文の下の端（行から読む）を少し
   * 越えていても（最後の行より下まである表の枠・リンクの範囲）、それだけでは、切れ目を作らない：打って消すと、
   * ページの数も元に戻る
   */
  readonly home?: boolean;
}

/** 本文の範囲（行送りの向きの位置：上の端・下の端） */
export interface PageBody {
  readonly top: number;
  readonly bottom: number;
}

/** ページ分け */
export interface Pagination {
  /** ページを分ける所（縦に続く1枚の上の位置。前から）：cuts[k − 1] が、続きのページ k の、本文の上の端に来る */
  readonly cuts: readonly number[];
  /** ものの載るページを決める境（core の位置と比べる：sheetAt）。cuts と同じ数 */
  readonly marks: readonly number[];
  /** 単位ごとの、載るページ（units と同じ並び。送れないものは 0） */
  readonly sheets: readonly number[];
}

/** 字の行の、切れ目がまたげない範囲（上の端 t0・下の端 t1 から）：ベースラインの少し上から、ベースラインまで */
export function lineCore(t0: number, t1: number): [number, number] {
  return [t0 + 0.5 * (t1 - t0), t0 + 0.8 * (t1 - t0)];
}

/**
 * ページを分ける（縦に続く1枚の上の配置だけから決まる：打つ順によらない）。本文の下の端を越えるもののうち、
 * いちばん上のものから先を、次のページへ送る。同じ高さに並ぶもの・重なるもの（core が重なる：表・触れ合う図形と、
 * その横の行）は、分けない。切れ目は、送るもののいちばん上（残るものの core より上へは、上げない）。
 * 分けなくてよければ、cuts は空。分けられなければ null：
 * - 送れないものが、最初の切れ目より下にある（流れの列の横に本文が並ぶ：段組み。下に動かせない図がある…）
 * - 丸ごとでも、1ページに収まらないものがある
 */
export function paginate(units: readonly PageUnit[], body: PageBody, tolerance: number): Pagination | null {
  const height = body.bottom - body.top;
  if (!(height > 0)) return null;
  const core = (u: PageUnit) => u.core ?? [u.t0, u.t1];
  const sheets = units.map(() => 0);
  let left: number[] = [];
  units.forEach((u, i) => {
    if (u.rides && u.t1 >= u.t0) left.push(i);
  });
  const cuts: number[] = [];
  const marks: number[] = [];
  let bottom = body.bottom;
  for (;;) {
    // このページに収まらないもの：その、いちばん上から先を、次のページへ
    let mark = Infinity;
    for (const i of left) if (units[i]!.t1 > bottom + tolerance && !(cuts.length === 0 && units[i]!.home)) mark = Math.min(mark, core(units[i]!)[0]);
    if (mark === Infinity) break;
    // 同じ高さに並ぶもの・重なるものは、一緒に送る
    const goes = (i: number) => core(units[i]!)[0] >= mark - tolerance || core(units[i]!)[1] > mark + tolerance;
    for (let moved = true; moved; ) {
      moved = false;
      for (const i of left) {
        if (goes(i) && core(units[i]!)[0] < mark) {
          mark = core(units[i]!)[0];
          moved = true;
        }
      }
    }
    const below = left.filter(goes);
    const stay = left.filter((i) => !goes(i));
    // 続きのページに、何も載らない：丸ごとでも収まらないものがある
    if ((cuts.length > 0 && stay.length === 0) || cuts.length >= 256) return null;
    // 切れ目の位置は、重ねてあるもの（over）でないものが決める（重ねてあるものだけなら、それが決める）
    const firm = below.some((i) => !units[i]!.over) ? below.filter((i) => !units[i]!.over) : below;
    let cut = Math.min(...firm.map((i) => units[i]!.t0));
    for (const i of stay) cut = Math.max(cut, core(units[i]!)[1]);
    cut = Math.min(cut, ...firm.map((i) => core(units[i]!)[0]));
    cuts.push(cut);
    marks.push(mark);
    for (const i of below) sheets[i] = cuts.length;
    left = below;
    bottom = cut + height;
  }
  // 送れないものは、元のページの、最初の切れ目より上にあること
  if (cuts.length > 0 && units.some((u) => !u.rides && u.t1 >= u.t0 && core(u)[1] > marks[0]! + tolerance)) return null;
  return { cuts, marks, sheets };
}

/** 位置 at（core の位置。縦に続く1枚の上）のものが載るページ：単位にならないもの（見えない字の行・空の行）に使う */
export function sheetAt(marks: readonly number[], at: number, tolerance: number): number {
  let k = 0;
  while (k < marks.length && at >= marks[k]! - tolerance) k++;
  return k;
}

/** ページごとのずれ（縦に続く1枚の上の位置 − そのページでの位置）：続きのページの最初のものが、本文の上の端に来る */
export function sheetOffsets(cuts: readonly number[], body: PageBody): number[] {
  return [0, ...cuts.map((c) => c - body.top)];
}

/**
 * ページを分けてある元のページの、覚え（DocumentEditor が、覚えた読み方と一緒に持つ：取り消しと一緒に戻る）。
 * 字・図形・画像は原本の読み取りの番号、注釈は pageAnnotations の番号
 */
export interface Spread {
  /** 原本：内容のすべてを持つページのオブジェクト（ページ木の外。保存されない） */
  readonly master: PdfRef;
  /** 元のページ（ページ木の中。しおり・リンクの行き先が指す、前からのオブジェクト）と、続きのページ（前から） */
  readonly home: PdfRef;
  readonly pages: readonly PdfRef[];
  /** ページを分けた向き（行送りの向き。単位ベクトル）・本文の範囲と、ページごとのずれ（[0] は元のページ：0） */
  readonly normal: Vector;
  readonly body: PageBody;
  readonly offsets: readonly number[];
  /** 続きのページに載る字：[from, to, ページ]（to は含まない。番号の順。ここにない字は、元のページ） */
  readonly chars: readonly (readonly [number, number, number])[];
  /** 続きのページに載る図形・画像・注釈 → ページ */
  readonly shapes: ReadonlyMap<number, number>;
  readonly images: ReadonlyMap<number, number>;
  readonly annotations: ReadonlyMap<number, number>;
}

/** 字ごとの、載るページ（count は、原本の字の数） */
export function charSheets(spread: Pick<Spread, "chars">, count: number): Uint16Array {
  const out = new Uint16Array(count);
  for (const [from, to, sheet] of spread.chars) out.fill(sheet, Math.max(0, from), Math.min(count, to));
  return out;
}

/** 字ごとの載るページ → 続きのページに載る字の範囲（Spread.chars） */
export function charRanges(sheets: ArrayLike<number>): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let i = 0; i < sheets.length; ) {
    const k = sheets[i]!;
    let j = i + 1;
    while (j < sheets.length && sheets[j] === k) j++;
    if (k !== 0) out.push([i, j, k]);
    i = j;
  }
  return out;
}

const moveBox = (b: Box, v: Vector): Box => [b[0] + v[0], b[1] + v[1], b[2] + v[0], b[3] + v[1]];
const moveClip = (b: Box | null, v: Vector): Box | null => (b ? moveBox(b, v) : null);

/** 図形・画像を描いたコンテンツの実行（フォームの中のものは、そのフォームの字と同じページ）ごとの、載るページを引く */
export interface SheetLookup {
  readonly char: (index: number) => number;
  readonly shape: (index: number) => number;
  readonly image: (index: number) => number;
  readonly annotation: (index: number) => number;
  /** ページ k のずれ（ユーザー空間のベクトル） */
  readonly vector: (sheet: number) => Vector;
  readonly count: number;
}

export function sheetLookup(spread: Spread, chars: number): SheetLookup {
  const of = charSheets(spread, chars);
  const vectors = spread.offsets.map((o): Vector => [o * spread.normal[0], o * spread.normal[1]]);
  return {
    char: (i) => of[i] ?? 0,
    shape: (i) => spread.shapes.get(i) ?? 0,
    image: (i) => spread.images.get(i) ?? 0,
    annotation: (i) => spread.annotations.get(i) ?? 0,
    vector: (k) => vectors[k] ?? [0, 0],
    count: spread.offsets.length,
  };
}

/**
 * 原本の読み取り real を、縦に続く1枚の上の読み取りにする：続きのページのもの（字・その命令の実行・図形・画像）を、
 * そのページのずれだけ移す。切り抜きの範囲も、ものと一緒に移す（ものと切り抜きの重なり方は、そのページでのまま）。
 * 番号と並びは real と同じ：runs[k]・chars[i] は、real の同じ番号のもの。切り抜きの記録（clips）と実行（executions）は、
 * いくつものページのものが共に使う：実際の位置のまま（図形・画像の運び手は、real から読んで tallGraphics で移す）
 */
export function tallText(real: PageText, at: SheetLookup): PageText {
  const none = (v: Vector) => v[0] === 0 && v[1] === 0;
  const runs = new Map<TextRun, TextRun>();
  const runOf = (run: TextRun): TextRun => {
    let found = runs.get(run);
    if (!found) {
      const v = at.vector(run.count > 0 ? at.char(run.first) : 0);
      found = none(v)
        ? run
        : {
            ...run,
            matrix: [run.matrix[0], run.matrix[1], run.matrix[2], run.matrix[3], run.matrix[4] + v[0], run.matrix[5] + v[1]],
            ctm: [run.ctm[0], run.ctm[1], run.ctm[2], run.ctm[3], run.ctm[4] + v[0], run.ctm[5] + v[1]],
            clip: moveClip(run.clip, v),
          };
      runs.set(run, found);
    }
    return found;
  };
  // 字のない実行の載るページは、同じ行の行列を共にする組（segment）の、前の実行と同じ
  const chars = real.chars.map((c, i): TextChar => {
    const v = at.vector(at.char(i));
    const run = runOf(c.run);
    if (none(v)) return run === c.run ? c : { ...c, run };
    return { ...c, run, matrix: [c.matrix[0], c.matrix[1], c.matrix[2], c.matrix[3], c.matrix[4] + v[0], c.matrix[5] + v[1]] };
  });
  const shapes = real.shapes.map((s, i): PageShape => {
    const v = at.vector(at.shape(i));
    if (none(v)) return s;
    return { ...s, lines: s.lines.map((x, k) => x + v[k % 2]!), box: moveBox(s.box, v), clip: moveClip(s.clip, v) };
  });
  const images = real.images.map((s, i): PageImage => {
    const v = at.vector(at.image(i));
    if (none(v)) return s;
    return { ...s, box: moveClip(s.box, v), clip: moveClip(s.clip, v) };
  });
  return { ...real, chars, shapes, images, runs: real.runs.map(runOf) };
}

/**
 * 原本から読んだ運び手（graphics.ts。実際の位置）を、縦に続く1枚の上のものにする：続きのページの運び手の範囲・窓と、
 * 伸ばせる経路の座標系を、そのページのずれだけ移す。命令の場所・番号は、そのまま
 */
export function tallGraphics(real: PageGraphics, text: PageText, at: SheetLookup): PageGraphics {
  const firstChar = new Map<number, number>();
  text.chars.forEach((c, i) => {
    if (!firstChar.has(c.run.execution)) firstChar.set(c.run.execution, i);
  });
  let changed = false;
  const carriers = real.carriers.map((c) => {
    const inner = c.executions.map((e) => firstChar.get(e)).find((i) => i !== undefined);
    const sheet = c.shapes.length > 0 ? at.shape(c.shapes[0]!) : c.images.length > 0 ? at.image(c.images[0]!) : inner !== undefined ? at.char(inner) : 0;
    const v = at.vector(sheet);
    if (v[0] === 0 && v[1] === 0) return c;
    changed = true;
    return { ...c, box: moveClip(c.box, v), extent: moveClip(c.extent, v), window: moveClip(c.window, v) };
  });
  const paths = new Map(real.paths);
  for (const [shape, unit] of real.paths) {
    const v = at.vector(at.shape(shape));
    if (v[0] === 0 && v[1] === 0) continue;
    changed = true;
    const m = unit.matrix;
    paths.set(shape, { ...unit, matrix: [m[0], m[1], m[2], m[3], m[4] + v[0], m[5] + v[1]] });
  }
  return changed ? { ...real, carriers, paths } : real;
}

/** ページの注釈（実際の位置）を、縦に続く1枚の上のものにする */
export function tallAnnotations(real: readonly PlacedAnnotation[], at: SheetLookup): PlacedAnnotation[] {
  return real.map((a, i) => {
    const v = at.vector(at.annotation(i));
    if (v[0] === 0 && v[1] === 0) return a;
    return { ...a, box: moveBox(a.box, v), quads: a.quads ? a.quads.map((q) => q.map((x, k) => x + v[k % 2]!)) : null };
  });
}

/** 縦に続く1枚の範囲：元のページの範囲から、最後の続きのページの範囲まで */
export function tallBounds(bounds: readonly [number, number, number, number], at: SheetLookup): [number, number, number, number] {
  const v = at.vector(at.count - 1);
  return [Math.min(bounds[0], bounds[0] + v[0]), Math.min(bounds[1], bounds[1] + v[1]), Math.max(bounds[2], bounds[2] + v[0]), Math.max(bounds[3], bounds[3] + v[1])];
}

/**
 * 縦に続く1枚の読み取り text の、行と段落の推定。本文（元のページの本文と、続きのページのもの）は、1枚の上で、
 * ひと続きに読む（ページの境で分かれた段落も、1つの段落）。元のページの、本文の下にあるもの（柱・ページ番号）は、
 * 別に読む：1枚の上では、続きのページのものと重なる。行・段落は、本文、本文の下のもの、の順
 */
export function spreadLayout(text: PageText, bounds: readonly [number, number, number, number], at: SheetLookup, body: PageBody, normal: Vector): TextLayout {
  const along = (x: number, y: number) => x * normal[0] + y * normal[1];
  const under = (i: number) => {
    const c = text.chars[i]!;
    return at.char(i) === 0 && along(c.matrix[4], c.matrix[5]) > body.bottom;
  };
  const slack = 1e-6 * Math.max(1, Math.abs(body.bottom));
  const shapeUnder = (s: PageShape, i: number) => at.shape(i) === 0 && Math.max(along(s.box[0], s.box[1]), along(s.box[2], s.box[1]), along(s.box[0], s.box[3]), along(s.box[2], s.box[3])) > body.bottom + slack;
  const some = text.chars.some((_, i) => under(i));
  const upper = layoutText(text.chars, { bounds: tallBounds(bounds, at), shapes: text.shapes.filter((s, i) => !shapeUnder(s, i)), only: (i) => !under(i) });
  if (!some) return upper;
  const lower = layoutText(text.chars, { bounds, shapes: text.shapes.filter(shapeUnder), only: under });
  const base = upper.lines.length;
  return {
    lines: [...upper.lines, ...lower.lines],
    paragraphs: [...upper.paragraphs, ...lower.paragraphs],
    breaks: [...upper.breaks, ...lower.breaks.map((b): TextBreak => ({ ...b, after: b.after + base, before: b.before + base }))],
    duplicates: new Map([...upper.duplicates, ...lower.duplicates]),
    rooms: new Map([...upper.rooms, ...lower.rooms]),
  };
}

/** 本文の範囲を読むための、ページの行の印（何も直していないときのもの） */
export interface BodyMark {
  /** 数（とローマ数字だけの行）を "0" に置き換えた文・字の大きさ・行の向きの範囲（どのページにも同じ所にある行を見分ける） */
  readonly text: string;
  readonly size: number;
  readonly start: number;
  readonly end: number;
  readonly baseline: number;
  /** 行送りの向きの、上の端と下の端 */
  readonly top: number;
  readonly bottom: number;
}

/** 本文の範囲を読むページ：行の印（行送りの向きが同じ、見える行）と、ページの範囲（行送りの向き・行の向き） */
export interface BodyPage {
  readonly marks: readonly BodyMark[];
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

const sameMark = (a: BodyMark, b: BodyMark): boolean => {
  const near = 0.05 * a.size;
  return (
    a.text === b.text && Math.abs(a.size - b.size) <= 0.01 * a.size && Math.abs(a.baseline - b.baseline) <= near &&
    (Math.abs(a.start - b.start) <= near || Math.abs(a.end - b.end) <= near || Math.abs((a.start + a.end) / 2 - (b.start + b.end) / 2) <= near)
  );
};

/**
 * 本文の範囲（決定 7）：このページ own と、前後のページ others の、どのページにも同じ所にある行（柱・ページ番号）を
 * 除いた行の、いちばん上・いちばん下（作者が、そこまで使った。ページの端からの余白で比べる）。
 * - 下：作者の使った深さ（前後のページより浅いページ：章の終わりは、前後の深さ）と、このページのいちばん狭い余白
 *   （上・左・右）を下の余白に映した深さの、深いほうまで。柱・ページ番号は越えない。
 *   作者の使った深さは「そこまでは使った」という下の限りで、「そこで終わり」の証拠ではない（短いページばかりの文書・
 *   1ページだけの文書・スライド）：場所があるのにページを増やすと、ページが増えたこと（収まらなかった印）が嘘に
 *   なる。迷ったら、このページに置く。
 * - 上：前後のページの、いちばん上まで。上の柱は越えない。
 * - 柱・ページ番号は、どのページにも同じ所にある行のうち、前後のどのページの本文よりも外にあるもの。
 * 行がなければ null。depth は、このページの本文の、いちばん下
 */
export function bodyRange(own: BodyPage, others: readonly BodyPage[]): (PageBody & { readonly depth: number }) | null {
  const pages = [own, ...others];
  /** どのページにも同じ所にある行（ほかのページの同じ所に、数のほかは同じ文の行がある） */
  // 同じ文の印だけを比べる（ページの行どうしを総当たりで比べると、行の多い5ページで数 ms かかる）
  const byText = new Map<string, { page: BodyPage; mark: BodyMark }[]>();
  for (const page of pages) {
    for (const mark of page.marks) {
      if (mark.text === "") continue;
      const list = byText.get(mark.text);
      if (list) list.push({ page, mark });
      else byText.set(mark.text, [{ page, mark }]);
    }
  }
  const repeated = (page: BodyPage, m: BodyMark) => m.text !== "" && (byText.get(m.text) ?? []).some((x) => x.page !== page && sameMark(m, x.mark));
  const bodies = pages.map((p) => p.marks.filter((m) => !repeated(p, m)));
  if (bodies[0]!.length === 0) return null;
  let [above, below] = [Infinity, Infinity];
  pages.forEach((p, k) => {
    for (const m of bodies[k]!) [above, below] = [Math.min(above, m.top - p.top), Math.min(below, p.bottom - m.bottom)];
  });
  const ownTop = Math.min(...bodies[0]!.map((m) => m.top));
  const ownBottom = Math.max(...bodies[0]!.map((m) => m.bottom));
  // このページの柱・ページ番号：どのページにも同じ所にある行のうち、前後のどのページの本文よりも外にあるもの
  // （本文の下にあるもののいちばん上・本文の上にあるもののいちばん下）。前後のページに、それより先まで本文が
  // あれば、本文の中の行（書式の見出し・同じ文の行）：本文の端にしない（流れは、そこで止まる：動かさない行）
  const pinned = own.marks.filter((m) => repeated(own, m));
  const near = (m: BodyMark) => 0.05 * m.size;
  const footer = Math.min(Infinity, ...pinned.filter((m) => m.top >= ownBottom && own.bottom - m.top <= below + near(m)).map((m) => m.top));
  const header = Math.max(-Infinity, ...pinned.filter((m) => m.bottom <= ownTop && m.bottom - own.top <= above + near(m)).map((m) => m.bottom));
  const sides = Math.min(...bodies[0]!.map((m) => Math.min(m.start - own.left, own.right - m.end)));
  const narrow = Math.min(ownTop - own.top, sides);
  if (narrow >= 0) below = Math.min(below, narrow);
  const top = Math.max(own.top, own.top + Math.max(0, above), header);
  const bottom = Math.min(own.bottom, own.bottom - Math.max(0, below), footer);
  return bottom > top ? { top, bottom, depth: ownBottom } : null;
}

/** ページの行の、本文の範囲を読むための覚え（何も直していないときの行から。向きは、行ごと） */
export interface AuthoredLine {
  readonly text: string;
  readonly size: number;
  readonly direction: Vector;
  readonly normal: Vector;
  readonly baseline: number;
  readonly start: number;
  readonly end: number;
  readonly ascent: number;
  readonly descent: number;
}

/** 見える行の覚え（見えない字だけの行・注釈の外観の字だけの行は、本文を決めない） */
export function authoredBodyLines(lines: readonly EditableLine[], fromAnnotation: (line: EditableLine) => boolean): AuthoredLine[] {
  return lines
    .filter((l) => l.locked !== "invisible" && !fromAnnotation(l))
    .map((l) => ({ text: markText(l), size: l.line.size, direction: l.direction, normal: l.normal, baseline: l.baseline, start: l.stops[0] ?? 0, end: l.stops[l.stops.length - 1] ?? 0, ascent: l.ascent, descent: l.descent }));
}

/** 行送りの向き normal の行の印と、ページの範囲 bounds（ユーザー空間）を、その向きで */
export function bodyPage(lines: readonly AuthoredLine[], bounds: readonly [number, number, number, number], normal: Vector): BodyPage {
  const d: Vector = [-normal[1], normal[0]];
  const corners = [[bounds[0], bounds[1]], [bounds[2], bounds[1]], [bounds[0], bounds[3]], [bounds[2], bounds[3]]] as const;
  const ts = corners.map(([x, y]) => x * normal[0] + y * normal[1]);
  const marks: BodyMark[] = [];
  let along: Vector | null = null;
  for (const l of lines) {
    if (l.normal[0] * normal[0] + l.normal[1] * normal[1] < 0.9999) continue;
    along ??= l.direction;
    marks.push({ text: l.text, size: l.size, start: Math.min(l.start, l.end), end: Math.max(l.start, l.end), baseline: l.baseline, top: l.baseline - l.ascent, bottom: l.baseline + l.descent });
  }
  // 行の向きの範囲は、行の向き（行の座標の向き）で測る
  const [ax, ay] = along ?? d;
  const ss = corners.map(([x, y]) => x * ax + y * ay);
  return { marks, top: Math.min(...ts), bottom: Math.max(...ts), left: Math.min(...ss), right: Math.max(...ss) };
}

/** ページの地：続きのページにも載せる図形・画像（PageText の番号） */
export interface PageGround {
  readonly shapes: ReadonlySet<number>;
  readonly images: ReadonlySet<number>;
}

/**
 * ページの地（決定 12）：本文の全体を、覆うか囲むもの（ページの地の色・下地の画像・本文を囲む枠）。続きのページにも
 * 載せる：色の地に白い字の文書で、送った字が白いページに出ない。本文 R は、作者の本文の行（何も直していないときの
 * 行 lines のうち、本文の範囲 body にあるもの）の、行の向きの範囲 × 本文の範囲（行送りの向き normal）。
 * - 図形：辺がどれも直線で、R の中を1つも通らず、辺の全体が R を囲む（R は、一様に塗られるか、一様に空いていて
 *   囲まれる：塗り方の規則によらない）。曲線のある経路は、どこを通るか分からない：地にしない。
 * - 画像・シェーディング：描く範囲が、ちょうど矩形で（PageImage.upright）、R を含む。
 * - 切り抜いてあれば、切り抜きが、ちょうど矩形で、R を含む（そうでなければ、R のどこが見えるか分からない）。
 * 見えないもの・注釈の外観のもの・字の形で切り抜いたもの・続きのページへ送ったもの（sent）は、地でない。
 * 箱だけで決めない（1つの経路に描いた、書式のすべての罫線は、箱は本文を囲むが、地ではない）。迷ったら、載せない
 * （柱・ページ番号は、続きのページに写さない：決定 8）。文書の今の配置だけで決まる（どの段落を直したかによらない）
 */
export function pageGround(text: PageText, body: PageBody, normal: Vector, lines: readonly AuthoredLine[], sent: { readonly shape: (index: number) => boolean; readonly image: (index: number) => boolean }): PageGround {
  const shapes = new Set<number>();
  const images = new Set<number>();
  const none: PageGround = { shapes, images };
  let d: Vector | null = null;
  let [s0, s1, size] = [Infinity, -Infinity, Infinity];
  for (const l of lines) {
    if (l.normal[0] * normal[0] + l.normal[1] * normal[1] < 0.9999) continue;
    d ??= l.direction;
    if (l.direction[0] * d[0] + l.direction[1] * d[1] < 0.9999) continue;
    const near = 1e-3 * l.size;
    if (l.baseline - l.ascent < body.top - near || l.baseline + l.descent > body.bottom + near) continue;
    [s0, s1, size] = [Math.min(s0, l.start, l.end), Math.max(s1, l.start, l.end), Math.min(size, l.size)];
  }
  if (!d || !(s1 > s0) || !(body.bottom > body.top)) return none;
  const near = 1e-3 * size;
  const [t0, t1] = [body.top, body.bottom];
  const along = (x: number, y: number) => x * d[0] + y * d[1];
  const down = (x: number, y: number) => x * normal[0] + y * normal[1];
  /** R の角（ユーザー空間） */
  const corners = [[s0, t0], [s1, t0], [s0, t1], [s1, t1]].map(([s, t]) => [s! * d[0] + t! * normal[0], s! * d[1] + t! * normal[1]] as const);
  /** 軸に平行な矩形 box が、R を含むか */
  const holds = (box: Box) => corners.every(([x, y]) => x >= box[0] - near && x <= box[2] + near && y >= box[1] - near && y <= box[3] + near);
  const seen = (clip: Box | null, exact: boolean) => clip === null || (exact && holds(clip));
  /** 線分が、R の中（縁より内）を通るか（Liang–Barsky） */
  const crosses = (a0: number, b0: number, a1: number, b1: number): boolean => {
    let [u0, u1] = [0, 1];
    const clip = (p: number, q: number): boolean => {
      if (p === 0) return q > 0;
      const r = q / p;
      if (p < 0) u0 = Math.max(u0, r);
      else u1 = Math.min(u1, r);
      return u0 < u1;
    };
    const [da, db] = [a1 - a0, b1 - b0];
    return clip(-da, a0 - (s0 + near)) && clip(da, s1 - near - a0) && clip(-db, b0 - (t0 + near)) && clip(db, t1 - near - b0);
  };
  text.shapes.forEach((shape, i) => {
    if (shape.hidden || shape.fromAnnotation || shape.throughText || sent.shape(i)) return;
    if (!((shape.fill !== null && shape.fill.alpha > 0) || (shape.stroke !== null && shape.stroke.alpha > 0))) return;
    if (shape.curves > 0 || shape.lines.length === 0 || !seen(shape.clip, shape.clipExact)) return;
    let [a0, a1, b0, b1] = [Infinity, -Infinity, Infinity, -Infinity];
    const e = shape.lines;
    for (let k = 0; k + 3 < e.length; k += 4) {
      const [p0, q0, p1, q1] = [along(e[k]!, e[k + 1]!), down(e[k]!, e[k + 1]!), along(e[k + 2]!, e[k + 3]!), down(e[k + 2]!, e[k + 3]!)];
      if (![p0, q0, p1, q1].every(Number.isFinite) || crosses(p0, q0, p1, q1)) return;
      [a0, a1, b0, b1] = [Math.min(a0, p0, p1), Math.max(a1, p0, p1), Math.min(b0, q0, q1), Math.max(b1, q0, q1)];
    }
    if (a0 <= s0 + near && a1 >= s1 - near && b0 <= t0 + near && b1 >= t1 - near) shapes.add(i);
  });
  text.images.forEach((image, i) => {
    if (image.hidden || image.fromAnnotation || image.throughText || !(image.alpha > 0) || sent.image(i)) return;
    if (!image.upright || !seen(image.clip, image.clipExact)) return;
    // シェーディングの box は、切り抜きの範囲（切り抜いていなければ null：どこまでも塗る）
    if (image.box === null ? image.kind === "shading" : holds(image.box)) images.add(i);
  });
  return none;
}

/** ページ木（§7.7.3）の中の、ページ home の場所：親の節・その /Kids（配列。間接オブジェクトなら、その参照）・上の節（親から根へ） */
export interface PageSpot {
  readonly home: PdfRef;
  readonly parent: PdfRef;
  readonly kids: readonly PdfObject[];
  readonly kidsRef: PdfRef | null;
  /** 親から根までの節と、その /Count */
  readonly chain: readonly { readonly ref: PdfRef; readonly dict: PdfDict; readonly count: number }[];
}

const sameRef = (a: PdfObject | undefined, b: PdfRef): boolean => a instanceof PdfRef && a.num === b.num && a.gen === b.gen;

/**
 * ページ home の、ページ木の中の場所。続きのページを足せる形でなければ null：親が間接オブジェクトの節で、その /Kids が
 * home を1度だけ指し、根までの節の /Count が、どれも数であること
 */
export function pageSpot(doc: PdfDocument, home: PdfRef): PageSpot | null {
  const page = doc.resolve(home);
  if (!(page instanceof PdfDict)) return null;
  const parent = page.get("Parent");
  if (!(parent instanceof PdfRef)) return null;
  const chain: { ref: PdfRef; dict: PdfDict; count: number }[] = [];
  const seen = new Set<number>();
  for (let at: PdfObject | undefined = parent; at !== undefined && at !== null; ) {
    if (!(at instanceof PdfRef) || seen.has(at.num) || chain.length > 64) return null;
    seen.add(at.num);
    const dict = doc.resolve(at);
    if (!(dict instanceof PdfDict)) return null;
    const count = doc.resolve(dict.get("Count"));
    if (typeof count !== "number" || !Number.isInteger(count) || count < 1) return null;
    chain.push({ ref: at, dict, count });
    at = dict.get("Parent");
  }
  const listed = chain[0]!.dict.get("Kids");
  const kids = doc.resolve(listed);
  if (!Array.isArray(kids) || kids.filter((k) => sameRef(k, home)).length !== 1) return null;
  return { home, parent, kids, kidsRef: listed instanceof PdfRef ? listed : null, chain };
}

/**
 * ページ home のすぐ後ろの続きのページを、was から now に替える、ページ木の書き換え（オブジェクトの参照 → 新しい値）：
 * 親の /Kids と、根までの節の /Count。変わらなければ空
 */
export function relistPages(spot: PageSpot, was: readonly PdfRef[], now: readonly PdfRef[]): { ref: PdfRef; value: PdfObject }[] {
  if (was.length === now.length && was.every((r, k) => sameRef(now[k], r))) return [];
  const kids: PdfObject[] = [];
  for (const k of spot.kids) {
    if (was.some((r) => sameRef(k, r))) continue;
    kids.push(k);
    if (sameRef(k, spot.home)) kids.push(...now);
  }
  const delta = now.length - was.length;
  const out: { ref: PdfRef; value: PdfObject }[] = [];
  if (spot.kidsRef) out.push({ ref: spot.kidsRef, value: kids });
  spot.chain.forEach((node, k) => {
    if (delta === 0 && !(k === 0 && !spot.kidsRef)) return;
    const dict = new PdfDict(new Map(node.dict.map));
    if (k === 0 && !spot.kidsRef) dict.map.set("Kids", kids);
    dict.map.set("Count", node.count + delta);
    out.push({ ref: node.ref, value: dict });
  });
  return out;
}
