// Type 2 の charstring（Adobe Technical Note #5177）を実行する：輪郭（絶対座標の線・3次曲線）と送り幅、それに
// サブルーチンを展開した charstring（幅の数を除く）。字形を別の CFF に写す（Phase 3）・字形を比べるのに使う。
//
// サブルーチンの展開は、命令の列を書き写して作る：callsubr・callgsubr とその番号を、サブルーチンの中身（return を
// 除く）に置き換える。ヒント（hstem・vstem・hintmask など）はそのまま残すので、ヒントを使う描画でも元と同じ。
// 演算（12 3〜12 30 の算術・記憶）を使う charstring は読まない（今のフォントではまず使われない）。

import { FontFormatError } from "./binary";

/** 輪郭の1つの区切り */
export type PathSegment =
  | { readonly op: "move"; readonly x: number; readonly y: number }
  | { readonly op: "line"; readonly x: number; readonly y: number }
  | { readonly op: "curve"; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly x: number; readonly y: number };

export interface Type2Glyph {
  /** 送り幅（フォントの単位） */
  readonly width: number;
  /** 輪郭（move で始まる閉じた輪郭の並び。閉じる線は書かない） */
  readonly path: readonly PathSegment[];
  /** サブルーチンを展開し、幅の数を除いた charstring（endchar で終わる） */
  readonly flat: Uint8Array;
  /** endchar で、ほかの2字を重ねる（seac と同じ）：[adx, ady, bchar, achar]（StandardEncoding のコード） */
  readonly seac: readonly [number, number, number, number] | null;
}

export interface Type2Context {
  readonly localSubrs: readonly Uint8Array[];
  readonly globalSubrs: readonly Uint8Array[];
  readonly nominalWidthX: number;
  readonly defaultWidthX: number;
}

const bias = (n: number) => (n < 1240 ? 107 : n < 33900 ? 1131 : 32768);

/** 数の字句（§3.2）。[値, 長さ]。数でなければ null */
function number(cs: Uint8Array, i: number): [number, number] | null {
  const b = cs[i]!;
  if (b >= 32 && b <= 246) return [b - 139, 1];
  if (b >= 247 && b <= 250) return [(b - 247) * 256 + (cs[i + 1] ?? 0) + 108, 2];
  if (b >= 251 && b <= 254) return [-(b - 251) * 256 - (cs[i + 1] ?? 0) - 108, 2];
  if (b === 28) {
    const v = ((cs[i + 1] ?? 0) << 8) | (cs[i + 2] ?? 0);
    return [v > 0x7fff ? v - 0x10000 : v, 3];
  }
  if (b === 255) {
    const v = (((cs[i + 1] ?? 0) << 24) | ((cs[i + 2] ?? 0) << 16) | ((cs[i + 3] ?? 0) << 8) | (cs[i + 4] ?? 0)) | 0;
    return [v / 65536, 5];
  }
  return null;
}

/** 幅を数えるのに使う、最初の「積んだ数を消す」命令（§3.1） */
const STACK_CLEARING = new Set([1, 3, 18, 23, 19, 20, 4, 21, 22, 14]);

export function runType2(charstring: Uint8Array, ctx: Type2Context): Type2Glyph {
  const out: number[] = [];
  const path: PathSegment[] = [];
  /** 積んだ数と、その字句のバイト列（書き写すため） */
  let stack: { value: number; raw: Uint8Array }[] = [];
  let x = 0;
  let y = 0;
  let stems = 0;
  let width: number | null = null;
  let seac: [number, number, number, number] | null = null;
  let ended = false;
  let depth = 0;

  const emitOperands = (from = 0) => {
    for (let k = from; k < stack.length; k++) out.push(...stack[k]!.raw);
  };
  const emit = (...bytes: number[]) => out.push(...bytes);
  const moveTo = (nx: number, ny: number) => {
    x = nx;
    y = ny;
    path.push({ op: "move", x, y });
  };
  const lineTo = (nx: number, ny: number) => {
    x = nx;
    y = ny;
    path.push({ op: "line", x, y });
  };
  const curveTo = (x1: number, y1: number, x2: number, y2: number, nx: number, ny: number) => {
    path.push({ op: "curve", x1, y1, x2, y2, x: nx, y: ny });
    x = nx;
    y = ny;
  };
  /** 最初の積んだ数を消す命令：引数の数が決まりより1つ多ければ、先頭が幅 */
  const takeWidth = (op: number) => {
    if (width !== null) return 0;
    const n = stack.length;
    const extra = op === 21 ? n > 2 : op === 4 || op === 22 ? n > 1 : op === 14 ? n === 1 || n === 5 : n % 2 === 1;
    width = extra ? ctx.nominalWidthX + stack[0]!.value : ctx.defaultWidthX;
    return extra ? 1 : 0;
  };

  const run = (cs: Uint8Array) => {
    if (++depth > 10) throw new FontFormatError("charstring: subroutines nested too deeply");
    for (let i = 0; i < cs.length && !ended; ) {
      const num = number(cs, i);
      if (num) {
        stack.push({ value: num[0], raw: cs.subarray(i, i + num[1]) });
        i += num[1];
        if (stack.length > 48) throw new FontFormatError("charstring: operand stack overflow");
        continue;
      }
      const op = cs[i]!;
      if (op === 12) {
        const e = cs[i + 1];
        i += 2;
        // 12 0 は廃止された dotsection（何もしない。書き写さない）
        if (e === 0) continue;
        if (e === undefined || e < 34 || e > 37) throw new FontFormatError(`charstring: operator 12 ${e} is not read`);
        const a = stack.map((s) => s.value);
        if (width === null) width = ctx.defaultWidthX;
        if (e === 35) {
          // flex：dx1 dy1 dx2 dy2 dx3 dy3 dx4 dy4 dx5 dy5 dx6 dy6 fd
          let [px, py] = [x, y];
          const pts: number[] = [];
          for (let k = 0; k < 12; k += 2) {
            px += a[k] ?? 0;
            py += a[k + 1] ?? 0;
            pts.push(px, py);
          }
          curveTo(pts[0]!, pts[1]!, pts[2]!, pts[3]!, pts[4]!, pts[5]!);
          curveTo(pts[6]!, pts[7]!, pts[8]!, pts[9]!, pts[10]!, pts[11]!);
        } else if (e === 34) {
          // hflex：dx1 dx2 dy2 dx3 dx4 dx5 dx6
          const [dx1, dx2, dy2, dx3, dx4, dx5, dx6] = a as [number, number, number, number, number, number, number];
          const x1 = x + dx1, y1 = y, x2 = x1 + dx2, y2 = y1 + dy2, x3 = x2 + dx3, y3 = y2;
          const x4 = x3 + dx4, y4 = y2, x5 = x4 + dx5, y5 = y, x6 = x5 + dx6, y6 = y;
          curveTo(x1, y1, x2, y2, x3, y3);
          curveTo(x4, y4, x5, y5, x6, y6);
        } else if (e === 36) {
          // hflex1：dx1 dy1 dx2 dy2 dx3 dx4 dx5 dy5 dx6
          const [dx1, dy1, dx2, dy2, dx3, dx4, dx5, dy5, dx6] = a as [number, number, number, number, number, number, number, number, number];
          const x1 = x + dx1, y1 = y + dy1, x2 = x1 + dx2, y2 = y1 + dy2, x3 = x2 + dx3, y3 = y2;
          const x4 = x3 + dx4, y4 = y2, x5 = x4 + dx5, y5 = y4 + dy5, x6 = x5 + dx6, y6 = y;
          curveTo(x1, y1, x2, y2, x3, y3);
          curveTo(x4, y4, x5, y5, x6, y6);
        } else {
          // flex1：dx1 dy1 … dx5 dy5 d6
          const d = a.slice(0, 10);
          let [px, py] = [x, y];
          const pts: number[] = [];
          for (let k = 0; k < 10; k += 2) {
            px += d[k] ?? 0;
            py += d[k + 1] ?? 0;
            pts.push(px, py);
          }
          const dx = pts[8]! - x;
          const dy = pts[9]! - y;
          const d6 = a[10] ?? 0;
          const [x6, y6] = Math.abs(dx) > Math.abs(dy) ? [pts[8]! + d6, y] : [x, pts[9]! + d6];
          curveTo(pts[0]!, pts[1]!, pts[2]!, pts[3]!, pts[4]!, pts[5]!);
          curveTo(pts[6]!, pts[7]!, pts[8]!, pts[9]!, x6, y6);
        }
        emitOperands();
        emit(12, e);
        stack = [];
        continue;
      }
      i++;
      if (op === 10 || op === 29) {
        // サブルーチン：番号（積んだ最後の数）を除き、中身を書き写す。前に積んだ数は、中身の命令の引数として残る
        const index = stack.pop();
        if (!index) throw new FontFormatError("charstring: subroutine call without an index");
        const subrs = op === 10 ? ctx.localSubrs : ctx.globalSubrs;
        const sub = subrs[index.value + bias(subrs.length)];
        if (!sub) throw new FontFormatError(`charstring: no subroutine ${index.value}`);
        run(sub);
        continue;
      }
      if (op === 11) {
        // return：呼び出し元に戻る（積んだ数はそのまま）
        depth--;
        return;
      }
      const skip = STACK_CLEARING.has(op) ? takeWidth(op) : 0;
      const a = stack.slice(skip).map((s) => s.value);
      switch (op) {
        case 1:
        case 3:
        case 18:
        case 23:
          stems += a.length >> 1;
          emitOperands(skip);
          emit(op);
          break;
        case 19:
        case 20: {
          // 前に積んだ数は、続きの vstem
          stems += a.length >> 1;
          emitOperands(skip);
          const n = (stems + 7) >> 3;
          emit(op, ...cs.subarray(i, i + n));
          i += n;
          break;
        }
        case 21:
          moveTo(x + (a[0] ?? 0), y + (a[1] ?? 0));
          emitOperands(skip);
          emit(op);
          break;
        case 22:
          moveTo(x + (a[0] ?? 0), y);
          emitOperands(skip);
          emit(op);
          break;
        case 4:
          moveTo(x, y + (a[0] ?? 0));
          emitOperands(skip);
          emit(op);
          break;
        case 5:
          for (let k = 0; k + 1 < a.length; k += 2) lineTo(x + a[k]!, y + a[k + 1]!);
          emitOperands();
          emit(op);
          break;
        case 6:
        case 7: {
          let horizontal = op === 6;
          for (const d of a) {
            if (horizontal) lineTo(x + d, y);
            else lineTo(x, y + d);
            horizontal = !horizontal;
          }
          emitOperands();
          emit(op);
          break;
        }
        case 8:
        case 24: {
          // rrcurveto：{dxa dya dxb dyb dxc dyc}+。rcurveline は、最後に dxd dyd の線
          const curves = op === 24 ? a.length - 2 : a.length;
          let k = 0;
          for (; k + 6 <= curves; k += 6) {
            const x1 = x + a[k]!, y1 = y + a[k + 1]!, x2 = x1 + a[k + 2]!, y2 = y1 + a[k + 3]!;
            curveTo(x1, y1, x2, y2, x2 + a[k + 4]!, y2 + a[k + 5]!);
          }
          if (op === 24 && k + 1 < a.length) lineTo(x + a[k]!, y + a[k + 1]!);
          emitOperands();
          emit(op);
          break;
        }
        case 25: {
          let k = 0;
          for (; k + 1 < a.length - 6; k += 2) lineTo(x + a[k]!, y + a[k + 1]!);
          if (k + 5 < a.length) {
            const x1 = x + a[k]!, y1 = y + a[k + 1]!, x2 = x1 + a[k + 2]!, y2 = y1 + a[k + 3]!;
            curveTo(x1, y1, x2, y2, x2 + a[k + 4]!, y2 + a[k + 5]!);
          }
          emitOperands();
          emit(op);
          break;
        }
        case 26: {
          // vvcurveto：dx1? {dya dxb dyb dyc}+
          let k = 0;
          let dx1 = 0;
          if (a.length % 4 === 1) dx1 = a[k++]!;
          for (; k + 3 < a.length; k += 4) {
            const x1 = x + dx1, y1 = y + a[k]!, x2 = x1 + a[k + 1]!, y2 = y1 + a[k + 2]!;
            curveTo(x1, y1, x2, y2, x2, y2 + a[k + 3]!);
            dx1 = 0;
          }
          emitOperands();
          emit(op);
          break;
        }
        case 27: {
          // hhcurveto：dy1? {dxa dxb dyb dxc}+
          let k = 0;
          let dy1 = 0;
          if (a.length % 4 === 1) dy1 = a[k++]!;
          for (; k + 3 < a.length; k += 4) {
            const x1 = x + a[k]!, y1 = y + dy1, x2 = x1 + a[k + 1]!, y2 = y1 + a[k + 2]!;
            curveTo(x1, y1, x2, y2, x2 + a[k + 3]!, y2);
            dy1 = 0;
          }
          emitOperands();
          emit(op);
          break;
        }
        case 30:
        case 31: {
          // vhcurveto・hvcurveto：向きを交互に。最後の組に5つ目の数があれば、終わりの点の残りの向き
          let horizontal = op === 31;
          for (let k = 0; k + 3 < a.length; k += 4) {
            const last = k + 8 > a.length;
            const extra = last && a.length - k === 5 ? a[k + 4]! : 0;
            if (horizontal) {
              const x1 = x + a[k]!, y1 = y, x2 = x1 + a[k + 1]!, y2 = y1 + a[k + 2]!;
              curveTo(x1, y1, x2, y2, x2 + extra, y2 + a[k + 3]!);
            } else {
              const x1 = x, y1 = y + a[k]!, x2 = x1 + a[k + 1]!, y2 = y1 + a[k + 2]!;
              curveTo(x1, y1, x2, y2, x2 + a[k + 3]!, y2 + extra);
            }
            horizontal = !horizontal;
          }
          emitOperands();
          emit(op);
          break;
        }
        case 14: {
          if (a.length >= 4) seac = [a[0]!, a[1]!, a[2]!, a[3]!];
          emitOperands(skip);
          emit(14);
          ended = true;
          break;
        }
        default:
          throw new FontFormatError(`charstring: operator ${op} is not read`);
      }
      stack = [];
    }
    depth--;
  };
  run(charstring);
  if (!ended) emit(14);
  return { width: width ?? ctx.defaultWidthX, path, flat: Uint8Array.from(out), seac };
}
