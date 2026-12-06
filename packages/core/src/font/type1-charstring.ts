// Type 1 の charstring（Adobe Type 1 Font Format 第 6 章）を実行し、字形の輪郭と送り幅を得る。
// 慣習のサブルーチン（OtherSubrs 0〜3：flex・ヒントの差し替え）は、fontTools・FreeType と同じに扱う：flex は、
// rmoveto で集めた点から2本の曲線を作り、ヒントの差し替えは描く形に関わらないので、引数だけ残す。seac（アクセントを
// 重ねる字）は、StandardEncoding の2字を、アクセントを (adx + sbx - asb, ady) だけずらして重ねる。

import { FontFormatError } from "./binary";
import { encodingTable } from "./encodings";
import { CHARSTRING_KEY, decrypt, type Type1Program } from "./type1";
import { designEm, type GlyphOutline } from "./outline";
import type { PathSegment } from "./type2";

export interface Type1Glyph {
  /** 送り幅（hsbw・sbw の wx） */
  readonly width: number;
  /** 左の余白（hsbw・sbw の sbx） */
  readonly sidebearing: number;
  /** 輪郭（絶対座標） */
  readonly path: PathSegment[];
}

/** グリフ名 name の charstring を実行する。読めなければ FontFormatError */
export function runType1(program: Type1Program, name: string, depth = 0): Type1Glyph {
  const raw = program.charStrings.get(name);
  if (!raw) throw new FontFormatError(`Type 1: no glyph ${name}`);
  if (depth > 2) throw new FontFormatError("Type 1: seac nested too deeply");
  const plain = (bytes: Uint8Array) => (program.lenIV < 0 ? bytes : decrypt(bytes, CHARSTRING_KEY).subarray(program.lenIV));
  const subrs = new Map<number, Uint8Array>();
  const subr = (i: number) => {
    let s = subrs.get(i);
    if (!s) {
      const r = program.subrs[i];
      if (!r) throw new FontFormatError(`Type 1: no subroutine ${i}`);
      s = plain(r);
      subrs.set(i, s);
    }
    return s;
  };

  const stack: number[] = [];
  const path: PathSegment[] = [];
  let [x, y] = [0, 0];
  let width = 0;
  let sbx = 0;
  let flexing = false;
  // seac の引数（クロージャの中で書くので、入れ物に）
  const composite: { seac: [number, number, number, number, number] | null } = { seac: null };
  let calls = 0;
  const need = (n: number) => {
    if (stack.length < n) throw new FontFormatError("Type 1: the stack is short");
  };
  const take = (n: number) => {
    need(n);
    const args = stack.slice(stack.length - n);
    stack.length = 0;
    return args;
  };
  // 輪郭が始まっているか（closepath のあとに moveto なしで描けば、いまの点から始まる。fontTools と同じ）
  let started = false;
  const moveTo = (dx: number, dy: number) => {
    [x, y] = [x + dx, y + dy];
    path.push({ op: "move", x, y });
    started = true;
  };
  const begin = () => {
    if (!started) path.push({ op: "move", x, y });
    started = true;
  };
  const lineTo = (dx: number, dy: number) => {
    begin();
    [x, y] = [x + dx, y + dy];
    path.push({ op: "line", x, y });
  };
  const curveTo = (dx1: number, dy1: number, dx2: number, dy2: number, dx3: number, dy3: number) => {
    begin();
    const [x1, y1] = [x + dx1, y + dy1];
    const [x2, y2] = [x1 + dx2, y1 + dy2];
    [x, y] = [x2 + dx3, y2 + dy3];
    path.push({ op: "curve", x1, y1, x2, y2, x, y });
  };

  /** charstring を実行する。endchar に着いたら true */
  const run = (cs: Uint8Array, level: number): boolean => {
    if (level > 10) throw new FontFormatError("Type 1: subroutines nested too deeply");
    let i = 0;
    while (i < cs.length) {
      if (++calls > 100_000) throw new FontFormatError("Type 1: the charstring does not end");
      const v = cs[i++]!;
      if (v >= 32) {
        if (v <= 246) stack.push(v - 139);
        else if (v <= 250) stack.push((v - 247) * 256 + cs[i++]! + 108);
        else if (v <= 254) stack.push(-(v - 251) * 256 - cs[i++]! - 108);
        else {
          if (i + 4 > cs.length) throw new FontFormatError("Type 1: a number is cut short");
          stack.push(((cs[i]! << 24) | (cs[i + 1]! << 16) | (cs[i + 2]! << 8) | cs[i + 3]!) | 0);
          i += 4;
        }
        if (stack.length > 64) throw new FontFormatError("Type 1: the stack overflows");
        continue;
      }
      switch (v) {
        case 1: // hstem
        case 3: // vstem
          stack.length = 0;
          break;
        case 4: // vmoveto
          if (flexing) {
            // flex の点：rmoveto と同じ並び（dx は 0）
            need(1);
            stack.splice(stack.length - 1, 0, 0);
            break;
          }
          moveTo(0, take(1)[0]!);
          break;
        case 5: {
          const [dx, dy] = take(2);
          lineTo(dx!, dy!);
          break;
        }
        case 6:
          lineTo(take(1)[0]!, 0);
          break;
        case 7:
          lineTo(0, take(1)[0]!);
          break;
        case 8: {
          const a = take(6);
          curveTo(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!);
          break;
        }
        case 9: // closepath（いまの点は動かさない）
          stack.length = 0;
          started = false;
          break;
        case 10: {
          // callsubr
          need(1);
          if (run(subr(stack.pop()!), level + 1)) return true;
          break;
        }
        case 11: // return
          return false;
        case 12: {
          const op = cs[i++];
          switch (op) {
            case 0: // dotsection
            case 1: // vstem3
            case 2: // hstem3
              stack.length = 0;
              break;
            case 6: {
              // seac
              const [asb, adx, ady, bchar, achar] = take(5);
              composite.seac = [asb!, adx!, ady!, bchar!, achar!];
              return true;
            }
            case 7: {
              // sbw
              const [sx, sy, wx] = take(4);
              sbx = sx!;
              width = wx!;
              [x, y] = [sx!, sy!];
              break;
            }
            case 12: {
              // div
              need(2);
              const b = stack.pop()!;
              const a = stack.pop()!;
              if (b === 0) throw new FontFormatError("Type 1: division by zero");
              stack.push(a / b);
              break;
            }
            case 16: {
              // callothersubr：0 = flex の終わり、1 = flex の始まり。ほかは引数を残す（続く pop・callsubr が使う）
              need(2);
              const other = stack.pop()!;
              const n = stack.pop()!;
              if (other === 0 && n === 3) {
                flex();
                flexing = false;
              } else if (other === 1 && n === 0) flexing = true;
              break;
            }
            case 17: // pop：callothersubr の結果（引数がそのまま残っている）
              break;
            case 33: {
              // setcurrentpoint
              const [sx, sy] = take(2);
              [x, y] = [sx!, sy!];
              break;
            }
            default:
              // 仕様にない演算子：何もしない（fontTools と同じ。古い書き出しが置くことがある）
              if (op === undefined) throw new FontFormatError("Type 1: the charstring is cut short");
              stack.length = 0;
          }
          break;
        }
        case 13: {
          // hsbw
          const [sx, wx] = take(2);
          sbx = sx!;
          width = wx!;
          [x, y] = [sx!, 0];
          break;
        }
        case 14: // endchar
          return true;
        case 21: {
          // rmoveto（flex の間は、点を残しておく）
          if (flexing) {
            need(2);
            break;
          }
          const [dx, dy] = take(2);
          moveTo(dx!, dy!);
          break;
        }
        case 22:
          if (flexing) {
            need(1);
            stack.push(0);
            break;
          }
          moveTo(take(1)[0]!, 0);
          break;
        case 30: {
          const [dy1, dx2, dy2, dx3] = take(4);
          curveTo(0, dy1!, dx2!, dy2!, dx3!, 0);
          break;
        }
        case 31: {
          const [dx1, dx2, dy2, dy3] = take(4);
          curveTo(dx1!, 0, dx2!, dy2!, 0, dy3!);
          break;
        }
        default:
          // 仕様にない演算子（コーパスに 15 を置くものがある）：何もしない（fontTools と同じ）
          stack.length = 0;
      }
    }
    return false;
  };

  /** flex：集めた点（基準の点と 6 つの点、高さ、終わりの点）から2本の曲線 */
  const flex = () => {
    need(17);
    const a = stack.splice(stack.length - 17, 17);
    const [rpx, rpy, c1x, c1y, c2x, c2y, p2x, p2y, c3x, c3y, c4x, c4y, p3x, p3y, , fx, fy] = a as number[];
    curveTo(c1x! + rpx!, c1y! + rpy!, c2x!, c2y!, p2x!, p2y!);
    curveTo(c3x!, c3y!, c4x!, c4y!, p3x!, p3y!);
    // サブルーチン 0 の setcurrentpoint が使う
    stack.push(fx!, fy!);
  };

  run(plain(raw), 0);
  if (composite.seac) {
    const [asb, adx, ady, bchar, achar] = composite.seac;
    const base = STANDARD_NAMES[bchar];
    const accent = STANDARD_NAMES[achar];
    if (!base || !accent) throw new FontFormatError("Type 1: seac names no standard character");
    const b = runType1(program, base, depth + 1);
    const a = runType1(program, accent, depth + 1);
    const [ox, oy] = [adx + sbx - asb, ady];
    const shifted = a.path.map((s): PathSegment => (s.op === "curve" ? { ...s, x1: s.x1 + ox, y1: s.y1 + oy, x2: s.x2 + ox, y2: s.y2 + oy, x: s.x + ox, y: s.y + oy } : { ...s, x: s.x + ox, y: s.y + oy }));
    return { width, sidebearing: sbx, path: [...path, ...b.path, ...shifted] };
  }
  return { width, sidebearing: sbx, path };
}

/** StandardEncoding：コード → グリフ名（ないところは ""） */
const STANDARD_NAMES: readonly string[] = encodingTable("Standard");

/** Type 1 のグリフを、形式によらない字形に（outline.ts。設計の単位：designEm）。字形を回す単位なら FontFormatError */
export function type1GlyphOutline(program: Type1Program, name: string): GlyphOutline {
  const em = designEm(program.fontMatrix ?? [0.001, 0, 0, 0.001, 0, 0]);
  const g = runType1(program, name);
  return { path: g.path, advance: g.width, em, clockwise: false };
}
