// 線のない欄と折り返し。同じ高さの相手、上下の行でくり返す組み、書体の切り替わりを手がかりにする。
// 座標は layout.ts の読む向き（右から左の行は鏡に映した後）。テキストは読む順。
import type { TextChar } from "./extract";
import type { BreakReason, TextBreak, TextLine, WidthSource } from "./layout";

type Ink = { readonly index: number; readonly size: number };

/** 広い空きの前後で書体が変わる。字のない幅だけでは見分けられない、欄の始まりか */
export function fieldGap(inks: readonly Ink[], chars: readonly TextChar[], k: number, gap: number, nextGap: number, bullet: boolean): boolean {
  const p = inks[k - 1]!;
  const q = inks[k]!;
  const em = Math.min(p.size, q.size);
  const at = (i: number) => chars[inks[i]!.index]!;
  const left = at(k - 1).font;
  const right = at(k).font;

  // 見出しの両脇などで、端に際立って大きい番号・印。行の中の強調では分けない。
  if (Math.max(p.size, q.size) >= 1.5 * em && (p.size > q.size ? k : inks.length - k) <= 10) {
    const side = p.size > q.size ? inks.slice(0, k) : inks.slice(k);
    const text = side.map((g) => chars[g.index]!.text).join("");
    if (/^\p{Nd}{4,}$/u.test(text) || (k === 1 && /^\p{So}$/u.test(text) && /\p{L}/u.test(at(k).text))) return true;
  }
  if (gap < em || k + 2 >= inks.length) return false;
  // 次の項目の印・小項目の1字（前後を空け、書体を戻して語が始まる）。行末を指すだけの印は含めない。
  if (bullet) return true;
  if (nextGap >= 0.5 * em && at(k + 1).font === left && /^\p{Ll}$/u.test(at(k).text)
    && /^\p{Lu}/u.test(at(k + 1).text) && /^\p{Ll}/u.test(at(k + 2).text)) return true;
  // 「見出し：値　見出し：値」と、見出しの書体・末尾の区切り・値の書体をくり返す。
  const label = (i: number) => {
    for (let j = i; j < Math.min(i + 48, inks.length - 1); j++) {
      if (at(j).font !== right) return false;
      if (at(j + 1).font === left) return /[\p{Pd}:：]$/u.test(at(j).text);
    }
    return false;
  };
  return label(0) && label(k);
}

type Line = Pick<TextLine, "size" | "position" | "start" | "end" | "text"> & {
  readonly colon: boolean;
  readonly breakable: boolean;
  readonly lower: boolean;
  readonly unfinished: boolean;
  readonly bullet: boolean;
  readonly leader: boolean;
  readonly cjkStart: boolean;
};

/** 同じ高さの手前と先にある最も近い片 */
export interface Neighbours {
  before: Line | null;
  after: Line | null;
}

const short = (l: Line) => l.end - l.start < 10 * l.size;
const aligned = (l: Line, r: Line | null): r is Line =>
  !!r && short(r) && Math.abs(l.position - r.position) < 0.15 * Math.min(l.size, r.size);
// 片側だけの番号は、本文の行番号でもある。両側に同じ番号があるときだけ項目の番号と見る。
const numbered = (l: Line, n: Neighbours) =>
  aligned(l, n.before) && aligned(l, n.after) && n.before.text === n.after.text && /^\p{Nd}+$/u.test(n.before.text);

/** 上下2行に、同じ高さ・同じ位置でくり返す短い答え・見出しがそれぞれ付く */
function separateRows(a: Line, b: Line, x: Neighbours, y: Neighbours, above?: Neighbours, below?: Neighbours): boolean {
  const tol = 0.15 * Math.min(a.size, b.size);
  const partners = (u: Line | null, v: Line | null) => {
    if (!aligned(a, u) || !aligned(b, v) || u === v) return false;
    if (Math.abs(u.start - v.start) > tol && Math.abs(u.end - v.end) > tol) return false;
    // 手前の箇条の印は行の始まりを示す。後ろに句読点だけが並んでも、答えが並ぶとは読まない。
    const repeated = u.text !== "" && u.text === v.text && (u === x.before || /[\p{L}\p{Nd}\p{So}]/u.test(u.text));
    return repeated || (u.colon && v.colon) || (a.colon && b.colon) || (numbered(a, x) && numbered(b, y));
  };
  if (partners(x.after, y.after) || partners(x.before, y.before)) return true;
  // すでに値の付いた項目。値が隣の段の一部でないことは、近くにも同じ答えがあることで確かめる。
  const v = x.after;
  if (a.colon && aligned(a, v) && b.start >= a.start - 0.25 * a.size &&
    [above?.after, below?.after].some((t) => t && t.text === v.text && Math.abs(t.start - v.start) < tol)) return true;
  // 小見出しの下で、見出しと値の組、または並んだ選択肢が一段深い位置から始まる。
  return b.start - a.start >= 0.75 * a.size && aligned(b, y.after) && ((b.colon && short(a)) || (a.colon && short(b)));
}

const contact = (s: string) => s.length <= 256 && /^(?:https?:\/\/|www\.)\S+$|^[^\s@]+@[^\s@]+\.[^\s@]+$/iu.test(s);
const key = (s: string) => /^\p{L}{1,12}\.?\s+\p{Nd}{1,4}\s+[\p{Pd}:：]\s/u.test(s);

/** 収まらなかったのではなく、日付・番号・連絡先などを1行ずつ並べた手がかり */
function separateRecords(a: Line, b: Line, centered: boolean, guessed: boolean): boolean {
  const em = Math.max(a.size, b.size);
  if (Math.abs(a.start - b.start) <= 0.15 * em && a.text !== b.text) {
    // 同じ形の「語 数字 区切り」で始まるか、同じ言い出しの後にそれぞれ数を含む案内。
    if (key(a.text) && key(b.text)) return true;
    const head = /^\p{Lu}\p{L}*\s+\p{L}+\s+\p{L}+\s+/u.exec(a.text)?.[0];
    if (head && b.text.startsWith(head) && /\p{Nd}/u.test(a.text) && /\p{Nd}/u.test(b.text)) return true;
  }
  if (!guessed) return false;
  if (centered && (contact(b.text) || (/\p{Nd}$/u.test(a.text) && /^[^:：]{1,24}[:：]\s*\(?\p{Nd}/u.test(b.text)))) return true;
  if (!short(a) || !short(b)) return false;
  if (/\p{L}/u.test(a.text) && /^\p{Nd}{4,}([./-]\p{Nd}+)*$/u.test(b.text)) return true;
  // 短い行が行送りを広く取り、読み終わりがそろう。右端いっぱいに見えるのは右寄せのため。
  return a.text !== b.text && b.position - a.position > 1.5 * em && Math.abs(a.end - b.end) < 0.1 * em;
}

/** 狭い欄で同じ細かい行送りをくり返し、隣の欄とは行送りが合わない */
function narrowStack(a: Line, b: Line, c: Line, neighbours: ReadonlyMap<Line, Neighbours>): boolean {
  const em = Math.min(a.size, b.size, c.size);
  const same = (l: Line) => short(l) && Math.abs(l.start - b.start) < 0.15 * em && l.size <= 1.1 * em;
  const pitch = b.position - a.position;
  if (a.text === b.text || a.text === c.text || b.text === c.text) return false;
  if (pitch > 1.25 * em || Math.abs(c.position - b.position - pitch) > 0.1 * em || !same(a) || !same(b) || !same(c)) return false;
  const lined = (l: Line) => {
    const n = neighbours.get(l)!;
    return aligned(l, n.before) || aligned(l, n.after);
  };
  return !lined(b) || !lined(c);
}

/** 短い2行の、中心だけが正確にそろう */
export function centeredPair(a: Line, b: Line): boolean {
  const em = Math.min(a.size, b.size);
  return short(a) && short(b) && b.position - a.position <= 1.25 * em &&
    Math.abs(a.start + a.end - b.start - b.end) <= 0.1 * em && Math.abs(a.start - b.start) >= 0.1 * em;
}

interface Boundary {
  readonly why: BreakReason | null;
  readonly first: boolean;
  readonly centered: boolean;
  readonly boxed: boolean;
  readonly sentence: boolean;
  readonly flows: boolean;
  readonly source: WidthSource;
  readonly settled: number | null;
  readonly slack: number;
}

/** 行末の余り・隣の字だけでの判断を、前後の行と照らす。根拠が片方に決まらない所は切り替えられる。 */
export function fieldReading(
  chain: readonly Line[],
  i: number,
  neighbours: ReadonlyMap<Line, Neighbours>,
  beside: ReadonlySet<Line>,
  { why, first, centered, boxed, sentence, flows, source, settled, slack }: Boundary,
): Pick<TextBreak, "split" | "reason" | "open"> | null {
  const [a, b] = [chain[i]!, chain[i + 1]!];
  const prev = chain[i - 1];
  const next = chain[i + 2];
  const em = Math.max(a.size, b.size);
  const guessed = source === "frame" || source === "centered";
  const starts = Math.abs(a.start - b.start) < 0.5 * em;
  const near = (x: number, y: number) => Math.abs(x - y) < 0.1 * em;
  const pitch = b.position - a.position;
  const wrap = { split: false, reason: "sentence", open: true } as const;

  if (!why) {
    const x = neighbours.get(a)!;
    const y = neighbours.get(b)!;
    // 先が小文字でも、各行に答えが並べば設問の方を取る。文が続く読み方も残す。
    if (!boxed && separateRows(a, b, x, y, prev && neighbours.get(prev), next && neighbours.get(next))) {
      return { split: true, reason: "column", open: sentence };
    }
    if (sentence) return null;
    // そろった短い値が別々の語なら、二つの欄か、たまたま並ぶ二つの段かは確定しない。
    if (!boxed && starts && !short(a) && !short(b) && aligned(a, x.after) && aligned(b, y.after) &&
      near(x.after.start, y.after.start) && !x.after.breakable && !y.after.breakable &&
      /^\p{L}+$/u.test(x.after.text) && /^\p{L}+$/u.test(y.after.text)) return { split: true, reason: "column", open: true };
    if (separateRecords(a, b, centered, guessed)) return { split: true, reason: "column", open: guessed };
    // 両端ぞろえの中で、文末の1行だけがわずかに短い。次の語が入らなくても別の段落かもしれない。
    if (!first && prev && settled !== null && starts && a.breakable && near(prev.end, settled) && near(b.end, settled)
      && settled - a.end > 0.3 * em && !short(a) && !short(b) && /[.!?。！？]$/u.test(a.text) && (/^\p{Lu}/u.test(b.text) || b.cjkStart)) {
      return { split: true, reason: "indent", open: true };
    }
    return null;
  }

  if (why === "room") {
    // 見立てた余白に次の語がぎりぎり入るだけのとき、欄の並ばない長い行は切らない。
    if (source === "frame" && !flows && !a.leader && a.end - a.start > 20 * em && !beside.has(a) && !beside.has(b)
      && (starts || a.bullet) && slack < (/[\p{Pd},]$/u.test(a.text) ? 1 : 0.5)) return wrap;
    // 1項目の右の一部だけに続きがあり、次の項目で元の位置に戻る。
    if (guessed && next && b.start - a.start >= 10 * em && Math.abs(a.end - b.end) < 0.15 * em && Math.abs(next.start - a.start) < 0.15 * em) {
      const last = /\s\p{L}+$/u.exec(a.text)?.[0];
      if (last && b.text.endsWith(last)) return wrap;
    }
    // 中央寄せで読点を挟んで並ぶ名前など。
    if (centered && !first && prev && /[,、，]$/u.test(a.text) && /[,、，]$/u.test(prev.text)) return wrap;
  }
  // 欄外の注。行頭だけがそろいの許す幅を外れても、中心がそろい、文が続くなら字下げではない。
  if (why === "indent" && sentence && Math.abs(a.start + a.end - b.start - b.end) < 0.2 * em) return wrap;
  if (boxed || (why !== "column" && why !== "branches" && why !== "room" && why !== "word")) return null;

  if (!first && prev && a.lower && a.unfinished && a.breakable && (slack < 0 || /^\p{Ps}/u.test(b.text)) && narrowStack(prev, a, b, neighbours)) return wrap;
  if (why === "branches") return null;
  // 1語ずつ、狭い欄いっぱいに積んだ見出し。1行ずつが独立した一覧なら高さのそろう相手がいる。
  const title = (l: Line) => /^\p{Lu}\p{Ll}+$/u.test(l.text);
  if (why === "word" && slack < 0 && title(a) && title(b) &&
    ((prev && title(prev) && narrowStack(prev, a, b, neighbours)) || (next && title(next) && narrowStack(a, b, next, neighbours)))) return wrap;
  if (why !== "column" && slack < 0.15 && !a.breakable && b.breakable && near(a.start, b.start) && pitch <= 1.5 * em &&
    short(a) && short(b) && title(a) && /^\p{Lu}\p{Ll}/u.test(b.text) && !(beside.has(a) && beside.has(b))) return wrap;
  // 図の中で2行だけを近づけ、ぴったり中央にそろえた短い語。並んだ別の図の語とは切り離す。
  if (centeredPair(a, b) && a.text !== b.text && (!prev || a.position - prev.position >= 1.2 * pitch) &&
    (!next || next.position - b.position >= 1.2 * pitch) && /^\p{L}[\p{L}\p{M}]+$/u.test(a.text) && /^\p{L}[\p{L}\p{M} ]+$/u.test(b.text)) return wrap;
  return null;
}
