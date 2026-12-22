// 行と選択の、小さな関数（画面の流れと、文書を持つ流れの両方で使う。core の重い部分を引き込まない）
import { linePoint, type EditableLine, type Position, type Vector } from "@pdf-editor/core";

/** 行の文字列（隙間は空白1つ） */
export const lineString = (line: EditableLine) => line.elements.map((e) => (e.kind === "cell" ? e.text : " ")).join("");

/**
 * 読む・写すための字：合字（ﬁ・ﬂ など。U+FB00〜FB06）を、読む人・探す人の打つ字に開く（「difﬁcult」を「difficult」で
 * 見つけられる・貼った先で探せる）。字の層（TextLayer）と、コピーの文字列に使う。文書の字は変えない
 */
export function plainText(text: string): string {
  return text.replace(LIGATURE, (c) => c.normalize("NFKC"));
}
const LIGATURE = /[\uFB00-\uFB06]/gu;

/**
 * plainText で開いた文字列と、その各位置（と終わり）の元の文字列での位置。開いた合字の2字目からは -1（そこで切れない）。
 * 開いた文字列で探した所を、文書の字の位置に戻すのに使う
 */
export function plainMap(text: string): { text: string; at: number[] } {
  let out = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const code = c.charCodeAt(0);
    const p = code >= 0xfb00 && code <= 0xfb06 ? c.normalize("NFKC") : c;
    for (let j = 0; j < p.length; j++) at.push(j === 0 ? i : -1);
    out += p;
  }
  at.push(text.length);
  return { text: out, at };
}

/**
 * ページの文（PageEditor.fullText）の、行の終わりに残ったハイフン（語の途中で折り返した印。core は、つないだ語がページの
 * ほかの所にあるときだけ外す）の、plainMap の文字列での位置。字と字の間で、次の行の頭にあるものだけ。探すときに、
 * あってもなくても当たるようにする（AI が「fundamental」で「funda-mental」を探せる）
 */
export function lineEndHyphens(text: string, starts: readonly number[], at: readonly number[]): number[] {
  const breaks = new Set(starts);
  const raw = new Set<number>();
  for (const s of starts) {
    const r = s - 1;
    if (r > 0 && HYPHEN.test(text[r]!) && LETTER.test(text[r - 1]!) && breaks.has(r + 1) && LETTER.test(text[r + 1] ?? "")) raw.add(r);
  }
  const out: number[] = [];
  for (let p = 0; p < at.length && raw.size > 0; p++) if (raw.has(at[p]!)) out.push(p);
  return out;
}
const HYPHEN = /^[-\u2010]$/u;
const LETTER = /^\p{L}$/u;

/**
 * text の find の occurrence 番目（1 から。なければ、ちょうど1つのとき）の範囲。soft（行の終わりのハイフンの位置）は、
 * あってもなくても当たる：「fundamental」は「funda-mental」にも当たる（範囲はハイフンを含む）
 */
export function findIn(text: string, find: string, occurrence?: number, soft: readonly number[] = []): { from: number; to: number } | { status: "missing" } | { status: "ambiguous"; count: number } {
  if (find === "") return { status: "missing" };
  const found = new Map<number, number>();
  for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + 1)) found.set(at, at + find.length);
  if (soft.length > 0) {
    // ハイフンを抜いた文で探し、元の文の範囲に戻す（ハイフンをまたぐものだけ：またがないものは上で見つけた）
    const skip = new Set(soft);
    let bare = "";
    const back: number[] = [];
    for (let i = 0; i < text.length; i++) if (!skip.has(i)) { bare += text[i]; back.push(i); }
    back.push(text.length);
    for (let at = bare.indexOf(find); at >= 0; at = bare.indexOf(find, at + 1)) {
      const from = back[at]!, to = back[at + find.length - 1]! + 1;
      if (to - from > find.length && !found.has(from)) found.set(from, to);
    }
  }
  const all = [...found].sort((a, b) => a[0] - b[0]);
  if (occurrence === undefined && all.length > 1) return { status: "ambiguous", count: all.length };
  const hit = all[(occurrence ?? 1) - 1];
  return hit ? { from: hit[0], to: hit[1] } : { status: "missing" };
}

/**
 * 直しの、変わる所：find と replace の頭と終わりの、同じ字の数（重ならない。サロゲートの組は割らない）。AI は前後の字を
 * 添えて指すので（「主な評価軸（案）」→「主な評価軸（最終案）」）、人に見せる・印を付けるのは変わる所（「案」→「最終案」）
 */
export function changedPart(find: string, replace: string): { head: number; tail: number } {
  const max = Math.min(find.length, replace.length);
  let head = 0;
  while (head < max && find[head] === replace[head]) head++;
  if (head > 0 && /[\uD800-\uDBFF]/.test(find[head - 1]!)) head--;
  let tail = 0;
  while (tail < max - head && find[find.length - 1 - tail] === replace[replace.length - 1 - tail]) tail++;
  if (tail > 0 && /[\uDC00-\uDFFF]/.test(find[find.length - tail]!)) tail--;
  return { head, tail };
}

/**
 * 元の字 raw（合字は開いていない）を replace に直す文字列の、変わらない合字を、元の字のままにする：AI は合字を開いた字
 * （plainText）で指すので、そのまま入れると、触っていない合字まで打ち直す（書体に f や i の字形がなければ、断られる）。
 * 頭と終わりの変わらない所は、元の字。間は、合字のある語が、どちらにも1つだけあるとき
 */
export function keepLigatures(raw: string, replace: string): string {
  const { text, at } = plainMap(raw);
  let { head, tail } = changedPart(text, replace);
  // 合字の途中では切らない
  while (at[head]! < 0) head--;
  while (at[text.length - tail]! < 0) tail--;
  const [from, to] = [at[head]!, at[text.length - tail]!];
  const was = raw.slice(from, to);
  let now = replace.slice(head, replace.length - tail);
  for (const [word] of was.matchAll(LIGATURE_WORD)) {
    const plain = plainText(word);
    const places = wordsOf(now).filter((w) => w[0] === plain);
    if (places.length === 1 && wordsOf(plainText(was)).filter((w) => w[0] === plain).length === 1) now = now.slice(0, places[0]!.index) + word + now.slice(places[0]!.index + plain.length);
  }
  return raw.slice(0, from) + now + raw.slice(to);
}
const wordsOf = (text: string) => [...text.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
/** 合字（plainMap が開くもの）のある語 */
const LIGATURE_WORD = /[\p{L}\p{M}\p{N}]*[\ufb00-\ufb06][\p{L}\p{M}\p{N}]*/gu;

/** 行の形（基準線・両端・文字列）。同じ版の同じ行は、同じ形 */
export function lineKey(line: EditableLine): string {
  return `${line.baseline}|${line.stops[0]!}|${line.stops[line.stops.length - 1]!}|${lineString(line)}`;
}

/**
 * 画面の流れの、ページの写しの行の lineKey（写しの行は、届いた後に変えない：オブジェクトごとに覚える）。映しは、打つ
 * たびにページのすべての行の形を見る：字の多いページで、打つたびに作り直さない
 */
const viewKeys = new WeakMap<EditableLine, string>();
export function viewLineKey(line: EditableLine): string {
  let key = viewKeys.get(line);
  if (key === undefined) viewKeys.set(line, (key = lineKey(line)));
  return key;
}

/** 行の枠（ユーザー空間の4点）。字のはみ出し（アクセント・斜体）のぶん、字の大きさの 0.2 倍だけ広げる */
export function lineQuad(line: EditableLine): Vector[] {
  const margin = 0.2 * line.line.size;
  const [from, to] = [line.stops[0]! - margin, line.stops[line.stops.length - 1]! + margin];
  const [top, bottom] = [line.baseline - line.ascent - margin, line.baseline + line.descent + margin];
  return [linePoint(line, from, top), linePoint(line, to, top), linePoint(line, to, bottom), linePoint(line, from, bottom)];
}

export const samePosition = (a: Position, b: Position) => a.line === b.line && a.index === b.index;
const precedes = (a: Position, b: Position) => a.line < b.line || (a.line === b.line && a.index < b.index);
/** 選択の、読む順で前の端と後ろの端 */
export const ordered = (sel: { readonly anchor: Position; readonly focus: Position }): [Position, Position] => (precedes(sel.focus, sel.anchor) ? [sel.focus, sel.anchor] : [sel.anchor, sel.focus]);
