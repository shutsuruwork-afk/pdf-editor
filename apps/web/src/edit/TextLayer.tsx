// ページの字の層：ページの行を、見えない字（透明）として、ページの画の字の上に置く。字はページの画（pdf.js）が描いた
// ものが見え、この層は見せない。読むためのもの：AI のブラウザ操作（Playwright の getByText・アクセシビリティの木）、
// 読み上げ、ブラウザのページ内検索が、紙面の字を読み、語の場所を知り、その語を押せる。
// 押す・なぞる・ダブルクリックは、層の下の PageOverlay が座標で受ける（この層の要素は、押された場所を伝えるだけ）。
// 語は、行の要素の境目（stops）で置く：語の要素の枠は、画の字の枠と同じ。
import { memo } from "react";
import type { EditableLine, Vector } from "@pdf-editor/core";
import { PageView } from "./client";

/** 語と語の間（空白の字・字のない隙間）と、語（続いた字） */
interface Piece {
  readonly text: string;
  readonly width: number;
  readonly space: boolean;
}

/**
 * 合字（ﬁ・ﬂ など。U+FB00〜FB06）は、読む人・探す人の打つ字に開く：「difﬁcult」を「difficult」で見つけられるように
 */
export function plainText(text: string): string {
  return text.replace(/[\uFB00-\uFB06]/gu, (c) => c.normalize("NFKC"));
}

/** 行の要素を、語と語の間に分ける（境目は stops：要素 i は stops[i]〜stops[i+1]） */
export function linePieces(line: EditableLine): Piece[] {
  const out: { text: string; width: number; space: boolean }[] = [];
  line.elements.forEach((el, i) => {
    const width = line.stops[i + 1]! - line.stops[i]!;
    const space = el.kind === "gap" || el.blank || /^\s+$/u.test(el.text);
    const text = el.kind === "gap" ? " " : el.blank && !/^\s+$/u.test(el.text) ? " " : plainText(el.text);
    const last = out[out.length - 1];
    if (last && last.space === space) {
      last.text += text;
      last.width += width;
    } else out.push({ text, width, space });
  });
  // 語の間は、いくつ続いても1つの空白として読む
  for (const p of out) if (p.space) p.text = " ";
  return out;
}

interface LineProps {
  line: EditableLine;
  index: number;
  /** ユーザー空間 → ページの枠の CSS px（PageGeometry.toView） */
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

const TextLine = memo(function TextLine({ line, index, a, b, c, d, e, f }: LineProps) {
  const start = line.stops[0];
  if (start === undefined || line.elements.length === 0) return null;
  const height = line.ascent + line.descent;
  if (!(height > 0)) return null;
  const [ox, oy] = PageView.point(line, start, line.baseline - line.ascent);
  const linear = (v: Vector): Vector => [a * v[0] + c * v[1], b * v[0] + d * v[1]];
  const [dx, dy] = linear(line.direction);
  const [nx, ny] = linear(line.normal);
  const [x, y] = [a * ox + c * oy + e, b * ox + d * oy + f];
  // 横書きで、傾き・裏返しのない行（ほとんどの行）は、CSS px で置く。ほかは、行の中の座標（行の向き・行送りの向き。
  // ユーザー空間の長さ）からの変換で置く（変換を付けた要素は、ページの合成の手間が増える：200ページの本で、打つたびの
  // 主スレッドの仕事が 4〜6ms 延びた）
  const straight = Math.abs(dy) < 1e-6 * Math.abs(dx) && Math.abs(nx) < 1e-6 * Math.abs(ny) && dx > 0 && ny > 0;
  const [k, h] = straight ? [dx, height * ny] : [1, height];
  const style: React.CSSProperties = straight
    ? { left: x, top: y, height: h, fontSize: h * 0.8, lineHeight: `${h}px` }
    : { transform: `matrix(${dx},${dy},${nx},${ny},${x},${y})`, height: h, fontSize: h * 0.8, lineHeight: `${h}px` };
  const pieces = linePieces(line);
  return (
    <span data-text-line={index} className="text-line" style={style}>
      {pieces.map((p, i) =>
        p.space ? (
          <span key={i} className="text-gap" style={{ width: Math.max(0, p.width * k) }}>
            {" "}
          </span>
        ) : (
          <span key={i} className="text-word" style={{ width: Math.max(0, p.width * k) }}>
            {p.text}
          </span>
        ),
      )}
    </span>
  );
});

/**
 * ページの行（view の lines）を、見えない字の層として置く。段落（view の paragraphs。読む順）ごとにまとめる：読む側には
 * 段落の切れ目が分かる。置く場所は行ごとで、まとめの要素は場所を持たない
 */
export const TextLayer = memo(function TextLayer({ lines, paragraphs, page, a, b, c, d, e, f }: { lines: readonly EditableLine[]; paragraphs: readonly (readonly number[])[]; page: number } & Omit<LineProps, "line" | "index">) {
  const line = (i: number) => {
    const l = lines[i];
    return l ? <TextLine key={i} line={l} index={i} a={a} b={b} c={c} d={d} e={e} f={f} /> : null;
  };
  const placed = new Set<number>();
  for (const p of paragraphs) for (const i of p) placed.add(i);
  return (
    <div className="text-layer" data-text-layer={page + 1}>
      {paragraphs.map((p, n) => (
        <div key={`p${n}`} role="paragraph" data-text-paragraph={n}>
          {p.map(line)}
        </div>
      ))}
      {lines.map((_, i) => (placed.has(i) ? null : line(i)))}
    </div>
  );
});
