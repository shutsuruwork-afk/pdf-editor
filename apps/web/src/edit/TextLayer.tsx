// ページの字の層：ページの行を、見えない字（透明）として、ページの画の字の上に置く。字はページの画（pdf.js）が描いた
// ものが見え、この層は見せない。読むためのもの：AI のブラウザ操作（Playwright の getByText・アクセシビリティの木）、
// 読み上げ、ブラウザのページ内検索が、紙面の字を読み、語の場所を知り、その語を押せる。
// 押す・なぞる・ダブルクリックは、層の下の PageOverlay が座標で受ける（この層の要素は、押された場所を伝えるだけ）。
// 語は、行の要素の境目（stops）で置く：語の要素の枠は、画の字の枠と同じ。
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { EditableLine, Vector } from "@pdf-editor/core";
import { PageView } from "./client";
import { plainText } from "./lines";

/** 語と語の間（空白の字・字のない隙間）と、語（続いた字） */
interface Piece {
  readonly text: string;
  readonly width: number;
  readonly space: boolean;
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
 * 一度に置く要素の数（語と語の間）のおおよその上限。細かい字のページ（1万3千字）の行を一度に置くと、置いて組むだけで
 * 主スレッドの仕事が 60〜100ms になった（監査の 4-2）。残りは次の手の空いたときに続ける（1回は数 ms）。編集で多くの
 * 行が変わったとき（段落の組み直し・取り消し）も同じ
 */
const CHUNK = 80;

type Matrix = Pick<LineProps, "a" | "b" | "c" | "d" | "e" | "f">;
/** 表示上の区切りではない。同じ行のかたまりは React が中を歩き直さない。DOM の段落・行・語は不変。 */
const GROUP = 32;
type Section = { number: number | null; hasRows: boolean; ids: readonly number[]; blocks?: readonly (readonly number[])[] };
type Group = { sections: readonly Section[]; ids: readonly number[] };
function groupRows(paragraphs: readonly (readonly number[])[], count: number): Group[] {
  const sections: Section[][] = [];
  const part = (ids: readonly number[]) => {
    const blocks: number[][] = [];
    for (let i = 0; i < ids.length; i += GROUP) blocks.push(ids.slice(i, i + GROUP));
    return blocks;
  };
  const included = new Set<number>();
  let group: Section[] = [], cost = 0;
  const put = (s: Section) => {
    if (group.length && cost + s.ids.length > GROUP) { sections.push(group); group = []; cost = 0; }
    group.push(s); cost += Math.max(1, s.ids.length);
  };
  paragraphs.forEach((ids, number) => {
    for (const i of ids) included.add(i);
    put({ number, ids, hasRows: ids.some(i => i >= 0 && i < count), blocks: ids.length > GROUP ? part(ids) : undefined });
  });
  const extra: number[] = [];
  for (let i = 0; i < count; i++) if (!included.has(i)) extra.push(i);
  for (const ids of part(extra)) put({ number: null, ids, hasRows: true });
  if (group.length) sections.push(group);
  return sections.map(group => ({ sections: group, ids: group.flatMap(s => s.ids) }));
}
type Drawn = readonly (EditableLine | undefined)[];
function rowNode(i: number, line: EditableLine | undefined, matrix: Matrix) {
  return line ? <TextLine key={i} line={line} index={i} {...matrix} /> : null;
}
const sameRows = (a: Drawn, b: Drawn) => a.length === b.length && a.every((line, i) => line === b[i]);
const LineBlock = memo(function LineBlock({ ids, rows, matrix }: { ids: readonly number[]; rows: Drawn; matrix: Matrix }) {
  return <>{ids.map((i, n) => rowNode(i, rows[n], matrix))}</>;
}, (a, b) => a.ids === b.ids && a.matrix === b.matrix && sameRows(a.rows, b.rows));
const SectionGroup = memo(function SectionGroup({ group, rows, matrix }: { group: Group; rows: Drawn; matrix: Matrix }) {
  let start = 0;
  return <>{group.sections.map(s => {
    const at = start;
    start += s.ids.length;
    // まだ一行も読めない段落に空の箱だけを作らない。もともと空の段落はそのまま。
    if (s.hasRows && !s.ids.some((_, n) => rows[at + n] !== undefined)) return null;
    const nodes = s.blocks
      ? s.blocks.map((ids, n) => <LineBlock key={n} ids={ids} rows={rows.slice(at + GROUP * n, at + GROUP * n + ids.length)} matrix={matrix} />)
      : s.ids.map((i, n) => rowNode(i, rows[at + n], matrix));
    return s.number === null ? nodes : <div key={`p${s.number}`} role="paragraph" data-text-paragraph={s.number}>{nodes}</div>;
  })}</>;
}, (a, b) => a.group === b.group && a.matrix === b.matrix && sameRows(a.rows, b.rows));

/**
 * ページの行（view の lines）を、見えない字の層として置く。段落（view の paragraphs。読む順）ごとにまとめる：読む側には
 * 段落の切れ目が分かる。置く場所は行ごとで、まとめの要素は場所を持たない。置いた行と違う行は、読む順に CHUNK ずつ
 * 置き換えていく（それまでは前の行のまま）
 */
export const TextLayer = memo(function TextLayer({ lines, paragraphs, pending, page, a, b, c, d, e, f }: {
  lines: readonly EditableLine[];
  paragraphs: readonly (readonly number[])[];
  /** 今の写しより前の行を置いている（打っているあいだ）。data-complete を付けない */
  pending: boolean;
  page: number;
} & Omit<LineProps, "line" | "index">) {
  // 読む順の行（段落の順、段落に入らない行は後ろ）
  const order = useMemo(() => {
    const placed = new Set<number>();
    const out: number[] = [];
    for (const p of paragraphs) for (const i of p) if (lines[i] && !placed.has(i)) (placed.add(i), out.push(i));
    lines.forEach((_, i) => placed.has(i) || out.push(i));
    return out;
  }, [lines, paragraphs]);
  // 置いた行（行の番号ごと。描き終えた形）。今の行と違う行を、読む順に CHUNK ずつ置き換える：初めの CHUNK はすぐに、
  // 残りは手の空いたときに（tick を進めて、もう一度）
  const applied = useRef<readonly (EditableLine | undefined)[]>([]);
  const [tick, setTick] = useState(0);
  const { shown, rest } = useMemo(() => {
    const shown = applied.current.slice(0, lines.length);
    let budget = CHUNK;
    let rest = false;
    for (const i of order) {
      if (shown[i] === lines[i]) continue;
      if (budget <= 0) {
        rest = true;
        break;
      }
      shown[i] = lines[i];
      budget -= lines[i]!.elements.length + 1;
    }
    return { shown, rest };
    // tick：手の空いたときに、続きを置く
  }, [lines, order, tick]);
  useEffect(() => {
    applied.current = shown;
    if (!rest) return;
    const next = () => setTick((t) => t + 1);
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(next, { timeout: 200 });
      return () => cancelIdleCallback(id);
    }
    const id = setTimeout(next, 0);
    return () => clearTimeout(id);
  }, [shown, rest]);

  const sections = useMemo(() => groupRows(paragraphs, lines.length), [paragraphs, lines.length]);
  const matrix = useMemo(() => ({ a, b, c, d, e, f }), [a, b, c, d, e, f]);
  return (
    <div className="text-layer" data-text-layer={page + 1} data-complete={(!rest && !pending) || undefined}>
      {/* 各かたまりが前回の行を覚えるので、ページ全体の古い配列をかたまりごとに残さない。 */}
      {sections.map((group, i) => <SectionGroup key={i} group={group} rows={group.ids.map(n => shown[n])} matrix={matrix} />)}
    </div>
  );
});
