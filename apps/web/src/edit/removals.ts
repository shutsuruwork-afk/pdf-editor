// 編集器が受け入れた操作だけを、Undo の単位と一緒に持つ。文字列は worker の外に出さない。
// 位置は編集した時点のもの。あとで同じ語を検索して元の位置を推測しない。
import { offsetOf, type PageEditor, type Position, type TextRemoval } from "@pdf-editor/core";

export type InputChange = { from: Position; to: Position; text: string } | { at: Position; erase: 1 | -1 };

export interface InputTrace {
  readonly previous?: InputTrace;
  readonly page: number;
  readonly before: string;
  readonly from: number;
  readonly to: number;
  readonly erase: -1 | 0 | 1;
  readonly selected: boolean;
  readonly uncertain?: true;
}

export function recordInput(previous: InputTrace | undefined, page: PageEditor, change: InputChange,
  options: { join?: boolean; refill?: InputTrace } = {}): InputTrace {
  // 編集器も既に読んだ文（組み直しを元に戻すための fullText）。編集前のページを丸ごと保持しない。
  // 一続きの打鍵・同じ向きの削除は、編集器が一単位にまとめた範囲だけ最初の位置に集約。
  // 一文字ごとのページ全文を保持しない。方向を変えた削除は別々に追う。
  if (options.join && previous?.page === page.index && previous.erase === ("at" in change ? change.erase : 0)) return previous;
  const { text: before, starts } = page.fullText();
  const from = offsetOf(page, starts, "at" in change ? change.at : change.from);
  const to = "at" in change || change.from === change.to ? from : offsetOf(page, starts, change.to);
  // 空になった段落に打ち直すとき、最後に一字ずつ消した範囲を新しい選択と取り違えない。
  const selected = options.refill ? options.refill.selected : from !== to;
  return { previous, page: page.index, before, from, to, erase: "at" in change ? change.erase : 0, selected };
}

// 折り返しの変化で空白や段落の切れ目の「読み方」は変わる。位置を合わせるときだけ省き、
// 実際に探す文は、最初のページの元の空白・表記を保った部分文字列にする。
const ink = (s: string) => s.replace(/[\s\u00ad]/gu, "");
/** Local added content never deletes a remembered term. Continue mapping the
 * old paper only when the new reading proves a single, unique insertion. */
export function recordAddition(previous:InputTrace|undefined,page:number,before:string,after:string):InputTrace|undefined {
  const old=ink(before),next=ink(after);
  if(old===next)return previous;
  let prefix=0,suffix=0;
  while(prefix<old.length&&old[prefix]===next[prefix])prefix++;
  while(suffix<old.length&&old[old.length-1-suffix]===next[next.length-1-suffix])suffix++;
  const certain=next.length>old.length&&prefix===old.length-suffix;
  const from=positions(before)[prefix]??before.length;
  return {previous,page,before,from,to:from,erase:0,selected:false,...(!certain&&{uncertain:true as const})};
}
export class RemovalMismatch extends Error {
  constructor() {
    super("消した文字の位置を確かめられませんでした。変更を元に戻して確認してください。");
  }
}

// 表記を取り出す時の位置。offsetOf と同じ UTF-16 単位。
function positions(text: string) {
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i++) if (ink(text[i]!)) offsets.push(i);
  return offsets;
}

function onPage(page: number, edits: InputTrace[], final: string, saved: WeakSet<InputTrace>): TextRemoval[] {
  if(edits.some(e=>e.uncertain))throw new RemovalMismatch();
  const original = edits[0]!.before;
  const source = ink(original);
  const current = ink(final);
  const offsets = positions(original);
  let latest: number[] | undefined;
  // 今の字が元のどの字か。-1 は入力した字で、後で消しても無関係な元の情報を消してはいけない。
  let origin: number[] = offsets.map((_, i) => i);
  let before = source;
  const cuts = new Set<number>();
  const selections = new Map<number, number>();
  const savedEdges = new Set<number>();
  for (const [i, edit] of edits.entries()) {
    const after = edits[i + 1] ? ink(edits[i + 1]!.before) : current;
    if (i && saved.has(edits[i - 1]!)) {
      // 保存の時に消えていた範囲。その両隣を後から消しても、以前取り除いた
      // 文書情報が復活しないようにする。取消で外れた版にはこの印も付かない。
      let prev = -1;
      for (const j of origin) if (j >= 0) {
        if (j > prev + 1) {
          savedEdges.add(prev + 1);
          savedEdges.add(j);
        }
        prev = j;
      }
      if (source.length > prev + 1) savedEdges.add(prev + 1);
    }
    if (before === after && !edit.selected) continue;
    let a = ink(edit.before.slice(0, edit.from)).length;
    let b = edit.to === edit.from ? a : ink(edit.before.slice(0, edit.to)).length;
    // 前後の1字は、合字や折り返しの端では UTF-16 の1単位とは限らない。
    if (edit.erase < 0) a -= before.length - after.length;
    if (edit.erase > 0) b += before.length - after.length;
    const n = after.length - (before.length - (b - a));
    if (a < 0 || b < a || b > before.length || n < 0 || !after.startsWith(before.slice(0, a)) ||
        !after.endsWith(before.slice(b))) throw new RemovalMismatch();
    if (edit.selected && a < b) {
      // 別々に選んで消した二つの語を、隣同士だからと一続きの削除対象にしない。
      const range = origin.slice(a, b).filter(j => j >= 0);
      if (range.length) {
        const from = range[0]!, to = range[range.length - 1]! + 1;
        cuts.add(from);
        cuts.add(to);
        if (to - from === range.length) selections.set(from, to);
      }
    }
    origin = origin.slice(0, a).concat(new Array<number>(n).fill(-1), origin.slice(b));
    before = after;
  }

  const changed = (a: number, b: number, c: number, d: number) => {
    if (source.slice(a, b) !== current.slice(c, d)) return true;
    // 語全体を選択して空白だけ異なる表記に置き換えた場合も、元の表記の複製を調べる。
    latest ??= positions(final);
    return original.slice(offsets[a], offsets[b - 1]! + 1) !== final.slice(latest[c], latest[d - 1]! + 1);
  };
  const removed = new Map<string, TextRemoval>();
  const add = (start: number, end: number) => {
    const text = original.slice(offsets[start], offsets[end - 1]! + 1);
    if (!text.normalize("NFKC").replace(/[\s\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "")) throw new RemovalMismatch();
    removed.set(text, { page, text });
  };
  // 残った元の字に挟まれた範囲ごとに見る。一字ずつ消した「名前」も、最後の一字が
  // 別の Undo 単位になっても一つの対象。そこに同じ文を打ち直したら、削除は取り消された。
  let old = 0;
  let now = 0;
  for (let i = 0; i <= origin.length; i++) {
    const j = i === origin.length ? source.length : origin[i]!;
    if (j < 0) continue;
    if (j > old && changed(old, j, now, i)) {
      let start = old;
      // 同じ見た目の文字列でも、別の行へ移した語はその場に戻した語ではない。
      // 選んで消した語に隣の一字を加えて消しても、選んだ語そのものを見落とさない。
      for (let k = old; k < j; k++) {
        const end = selections.get(k);
        if (end !== undefined && end <= j) add(k, end);
        if (k === old) continue;
        const space = original.slice(offsets[k - 1]! + 1, offsets[k]);
        if (savedEdges.has(k) || space.includes("\n") || (space && cuts.has(k))) {
          add(start, k);
          start = k;
        }
      }
      add(start, j);
    }
    old = j + 1;
    now = i + 1;
  }
  return [...removed.values()];
}

/** 保存時に、現行履歴だけをページごとに辿る。初めの文と同じ字を別の場所に打っても取り消しにはならない。 */
export function removals(trace: InputTrace | undefined, current: (index: number) => PageEditor | null, saved: WeakSet<InputTrace>): TextRemoval[] {
  const pages = new Map<number, InputTrace[]>();
  for (let item = trace; item; item = item.previous) {
    const edits = pages.get(item.page) ?? [];
    edits.push(item);
    pages.set(item.page, edits);
  }
  const out: TextRemoval[] = [];
  for (const [page, edits] of pages) {
    if (!edits.some(e => e.erase || e.to !== e.from)) continue;
    const now = current(page);
    if (!now || now.index !== page) throw new RemovalMismatch();
    for (const item of onPage(page, edits.reverse(), now.fullText().text, saved)) out.push(item);
  }
  return out;
}
