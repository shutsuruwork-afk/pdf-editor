// 書き戻した内容も最初から実行する。繰り返して現れる「文字列を描く」命令のうち、
// デコードとペンの計算の入力が全く同じものだけ、前回の数値を使う。
// 色・切り抜き・印・文脈・出所は位置の計算への入力ではなく、今回の実行から毎回作る。
import type { ContentOp } from "../content/parse";
import { PAINT, PATH } from "../content/program";
import type { PageShape, TextChar, TextRun } from "./extract";

export type ShowItems = readonly (readonly [Uint8Array, number] | number)[];

type Shown = { readonly run: TextRun; readonly items: ShowItems };
type Drawing = { readonly last: ContentOp; readonly count: number; readonly shapes: readonly PageShape[]; readonly edges: number };
type Sample = { readonly shows: Shown[]; chars: readonly TextChar[]; drawing?: Drawing };
const last = new WeakMap<object, Sample>();
/** 編集直後に組む字。通常の layoutText の入力と混ぜない。 */
export const measuredBy = new WeakMap<readonly TextChar[], object>();

function sameItems(a: ShowItems, b: ShowItems): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (typeof x === "number" || typeof y === "number") {
      if (!Object.is(x, y)) return false;
    } else {
      if (x[1] !== y[1] || x[0].length !== y[0].length) return false;
      for (let j = 0; j < x[0].length; j++) if (x[0][j] !== y[0][j]) return false;
    }
  }
  return true;
}

/** 先頭が経路を作って塗るだけの区間なら、経路が空に戻る所まで。切り抜きも状態の変更も含まない。 */
function drawingEnd(ops: readonly ContentOp[]): number {
  let count = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!.operator;
    if (PAINT.has(op)) count = i + 1;
    else if (!PATH.has(op)) break;
  }
  return count >= 64 ? count : 0;
}

export class Repetition {
  private readonly before: Sample | undefined;
  private shift = 0;
  private readonly current: Sample = { shows: [], chars: [] };
  readonly drawingEnd: number;

  constructor(private readonly owner: object, private readonly ops: readonly ContentOp[]) {
    this.before = last.get(owner);
    last.delete(owner);
    this.drawingEnd = drawingEnd(ops);
  }

  /** pageProgram が命令を共有するのは、同じバイト列か、先頭からそこまで一致したときだけ。 */
  drawing(): Drawing | null {
    const old = this.before?.drawing;
    return old && old.count === this.drawingEnd && old.last === this.ops[old.count - 1] ? old : null;
  }

  painted(shapes: readonly PageShape[], edges: number): void {
    if (shapes.length <= 32_768 && edges <= 65_536) {
      this.current.drawing = { last: this.ops[this.drawingEnd - 1]!, count: this.drawingEnd, shapes: shapes.slice(), edges };
    }
  }

  shown(run: TextRun, items: ShowItems): { run: TextRun; chars: readonly TextChar[] } | null {
    const before = this.before;
    const index = this.current.shows.length;
    this.current.shows.push({ run, items });
    if (!before) return null;
    // 一つの文字列が複数に割れたり消えたりしても、次の命令で再び対応を取る。
    // 対応は計算を試す順序だけに使い、毎回同じ条件を全て照らし合わせる。
    const near = index + this.shift;
    const a = before.shows[near];
    if (a && this.same(a, run, items)) return { run: a.run, chars: before.chars };
    for (let step = 1; step <= 3; step++) {
      const left = before.shows[near - step];
      if (left && this.same(left, run, items)) {
        this.shift -= step;
        return { run: left.run, chars: before.chars };
      }
      const right = before.shows[near + step];
      if (right && this.same(right, run, items)) {
        this.shift += step;
        return { run: right.run, chars: before.chars };
      }
    }
    return null;
  }

  private same(old: Shown, run: TextRun, items: ShowItems): boolean {
    const r = old.run;
    if (r.font !== run.font || !Object.is(r.fontSize, run.fontSize) || !Object.is(r.charSpacing, run.charSpacing) ||
        !Object.is(r.wordSpacing, run.wordSpacing) || !Object.is(r.hScale, run.hScale) || !Object.is(r.rise, run.rise) ||
        !Object.is(r.start[0], run.start[0]) || !Object.is(r.start[1], run.start[1])) return false;
    for (let i = 0; i < 6; i++) if (!Object.is(r.matrix[i], run.matrix[i])) return false;
    return sameItems(old.items, items);
  }

  finish(chars: readonly TextChar[]): void {
    if (chars.length + this.current.shows.length > 32_768) return;
    this.current.chars = chars.slice();
    last.set(this.owner, this.current);
    measuredBy.set(chars, this.owner);
  }
}
