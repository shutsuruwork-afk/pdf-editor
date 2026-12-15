// 即時の映しで消す行の字形（ユーザー空間）。予測と確定で曲線の計算順を変えない。
// 座標ごとに配列を作らず、移した数をそのまま輪郭に積む。
import type { PathSegment, ViewChar } from "@pdf-editor/core";

export function appendContours(out: number[][], path: readonly PathSegment[], matrix: ViewChar["matrix"]) {
  const [a, b, c, d, e, f] = matrix;
  let contour: number[] | undefined;
  const put = (x: number, y: number) => {
    contour!.push(a * x + c * y + e, b * x + d * y + f);
  };
  for (const s of path) {
    if (s.op === "move") {
      contour = [];
      out.push(contour);
      put(s.x, s.y);
    } else if (contour && s.op === "line") {
      contour.push(1);
      put(s.x, s.y);
    } else if (contour && s.op === "curve") {
      contour.push(2);
      put(s.x1, s.y1);
      put(s.x2, s.y2);
      put(s.x, s.y);
    }
  }
}

type Contours = readonly (readonly number[])[];
/** 同じ位置に別の字が来ることもある。番号や枠だけでなく、曲線の全座標で確かめる。 */
export function sameContours(a: Contours, b: Contours): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const p = a[i]!, q = b[i]!;
    if (p.length !== q.length) return false;
    for (let j = 0; j < p.length; j++) if (p[j] !== q[j]) return false;
  }
  return true;
}
