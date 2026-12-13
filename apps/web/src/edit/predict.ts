// 打った字を、worker の編集を待たずに映す（予測の映し）。字や図形の多いページでは、core の編集（書き戻して、ページを
// 読み直す）に 0.1〜0.3 秒かかる。そのあいだ、打った字を、キャレットの書体の見本（core の caretPalette：書体の字形と、
// 命令の状態から求めた送り）でキャレットの所に差し込んだ行の形を作り、即時の映し（echo.ts）と同じ形で描く：前の行の
// 字形を消し、予測の行の字形を描く。
// 行の寄せ方と、どこまで足しても折り返さないか（caretRoom）は、worker が段落の組み直しを文書に書かずに試して決めた
// もの：始まりぞろえは後ろの字を送り、終わり・中央ぞろえは前の字を戻し（中央は半分ずつ）、両端ぞろえ（最後でない行）は
// 行の両端を保って、語の間を同じだけ詰める。足すと折り返す行（始まり・両端ぞろえ）では、打った字は映し、行に入り
// きらない行末の語は映さない（次の行へ移るのは、worker の答えで映る）。和文の字（漢字・かな）は、1字ごとに折り返せる
// 語とみる。打った字の語ごと折り返すなら、予測しない。
// 折り返して増える行が収まらず、編集が断られる（caretRoom の full）なら、予測しない（知らせは、worker の答えで出る）。
// worker の答え（その打鍵までを行った編集の状態）が届けば、その打鍵の予測は捨て、残りの打鍵だけを、届いた状態の
// キャレットに差し込み直す。
// 予測は core の実際の編集と違いうる（字詰め・書体の選び方）：違えば、答えが届いたときに本当の形に置き換わる。
// 見本にない全角の字（書体に字形のない漢字・かななど。打つと core が似た書体などから字形を足す：大きな和文の書体では
// 1 秒ほどかかる）は、仮の字で映す：キャレットの書体の字の大きさで1字送り（1 em）の所に、ブラウザの書体で描く
// （standIn。echo.ts）。形は、字形を足した後の描き直しで置き換わる。
// 予測しないとき：見本にない字（全角の字のほか：その書体で書けない字・空白）・選択の範囲を置き換える・キャレットの
// 行の字が届いていない・ページの画が今の版より古いのに映しがない（drawEcho が確かめる）。
import type { CaretPalette, EditableLine, LineElement, PaletteChar, Vector, ViewChar } from "@pdf-editor/core";
import type { PageView } from "./client";
import { lineKey, lineQuad, samePosition } from "./lines";
import type { Echo, EchoCover, Snapshot } from "./session";

/** 予測した状態：映しと選択を予測の行で置き換えた編集の状態と、予測の行に置き換えたページの写し */
export interface Prediction {
  readonly snapshot: Snapshot;
  readonly view: PageView;
}

/** 仮の字：書体に字形のない全角の字を、キャレットの書体の字の大きさで、ブラウザの書体で描く（echo.ts） */
export type StandIn = PaletteChar & { readonly standIn: true };

export const isStandIn = (c: ViewChar): c is StandIn => (c as Partial<StandIn>).standIn === true;

/** 1字送り（1 em）で組まれる全角の字：漢字・かな・全角の記号と英数字 */
const FULL_WIDTH = /^[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3134f}]$/u;

/**
 * 見本にない字 t の仮の字（横書きの行の、全角の字だけ）。形と位置の手本は、見本の字（キャレットの書体・大きさ・色）。
 * 送りは、その書体の 1 em（字の行列の、行の向きの長さ）
 */
export function standIn(t: string, palette: CaretPalette, direction: Vector): StandIn | null {
  if (!FULL_WIDTH.test(t) || Math.abs(direction[1]) > 1e-6 || direction[0] <= 0) return null;
  const template = palette.chars[0]?.[1];
  if (!template) return null;
  const [a, b] = template.matrix;
  const advance = a * direction[0] + b * direction[1];
  if (!(advance > 0)) return null;
  return { ...template, text: t, outline: -1, advance, standIn: true };
}

/** 語の区切り（隙間・空白の字） */
const isSpace = (e: LineElement) => e.kind === "gap" || /^\s+$/u.test(e.text);

/** 前後で行を折り返せる字：漢字・かななど（和文は語の間を空けない。行頭・行末の禁則は、予測では見ない） */
const CJK = /^[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff01-\uff60\u{20000}-\u{3134f}]/u;
const isCjk = (e: LineElement | undefined) => e?.kind === "cell" && CJK.test(e.text);

/** 要素 k の前（k − 1 と k の間）で折り返せるか */
const breakable = (elements: readonly LineElement[], k: number) => isSpace(elements[k]!) || isCjk(elements[k]) || isCjk(elements[k - 1]);

/**
 * 届いた編集の状態 real と、そのページの写し view・キャレットの見本 palette に、まだ答えの届いていない打鍵 typed
 * （順に）を当てた状態。used は、見本を作った後に答えの届いた打鍵の送り（見本の、折り返さない幅のうち使った分）。
 * 予測できなければ null
 */
export function predictTyping(real: Snapshot, view: PageView, palette: CaretPalette | null, typed: readonly string[], used = 0): Prediction | null {
  const sel = real.selection;
  if (!palette?.room || !sel || typed.length === 0 || !samePosition(sel.anchor, sel.focus)) return null;
  if (sel.page !== view.index || palette.page !== view.index || palette.line !== sel.focus.line) return null;
  const echo = real.echo && real.echo.page === view.index ? real.echo : null;
  const L = sel.focus.line;
  // ページを分けてあるページ：映しは、1つのページ（枠）の画の上に描く。前の映しが別のページのものなら、予測しない。
  // 字だけの続きのページ（ViewSheets.plain）の行は、画面が、行の字形から描く（映しは要らない）：予測の行に置き換えた
  // 写しを渡すだけ
  const sheet = view.sheetOf(L);
  const live = sheet > 0 && view.sheets?.plain[sheet] === true;
  if (!live && echo && echo.sheet !== sheet) return null;
  const line = view.lines[L];
  if (!line || line.locked) return null;
  const templates = new Map(palette.chars);
  const added: PaletteChar[] = [];
  for (const t of typed) {
    const p = templates.get(t) ?? standIn(t, palette, line.direction);
    if (!p) return null;
    added.push(p);
  }
  // 行の字（写しに入っていなければ、消す字形も、動かす字も分からない）
  const cells: (readonly ViewChar[])[] = [];
  for (const [k, e] of line.elements.entries()) {
    if (e.kind !== "cell") {
      cells.push([]);
      continue;
    }
    const chars = view.cellChars(L, k);
    if (!chars) return null;
    cells.push(chars);
  }
  const at = sel.focus.index;
  const dir = line.direction;
  const total = added.reduce((sum, p) => sum + p.advance, 0);
  const { anchor } = palette.room;
  const fits = used + total <= palette.room.limit + 1e-9;
  // 折り返すと断られる（足す行が収まらない）なら、映さない：映すと、打った字が、断られて消える
  if (!fits && (palette.room.full || (anchor !== "start" && anchor !== "justify"))) return null;

  // 打った字の原点：後ろの字の原点（そこに入る）。なければ前の字の原点に、その送りを足した所
  const next = line.elements[at];
  const prev = line.elements[at - 1];
  let origin: readonly [number, number];
  let start: number;
  if (next?.kind === "cell" && cells[at]![0]) {
    origin = [cells[at]![0]!.matrix[4], cells[at]![0]!.matrix[5]];
    start = next.start;
  } else if (prev?.kind === "cell" && cells[at - 1]![0]) {
    const m = cells[at - 1]![0]!.matrix;
    origin = [m[4] + prev.advance * dir[0], m[5] + prev.advance * dir[1]];
    start = prev.start + prev.advance;
  } else return null;

  // 要素ごとの、行の向きに動かす長さ（k は元の行の要素の番号。打った字は、その前の要素の動きに続く）
  const n = line.elements.length;
  const spaces = line.elements.filter((e, k) => isSpace(e) && k < n - 1).length;
  const before = (k: number): number => {
    if (fits && anchor === "center") return -total / 2;
    if (fits && anchor === "end") return -total;
    return 0;
  };
  let squeeze = 0;
  if (fits && anchor === "justify") {
    if (spaces === 0) return null;
    squeeze = total / spaces;
  }
  // 両端ぞろえで詰めるときは、語の間ごとに squeeze ずつ前へ寄る
  const shifts: number[] = [];
  let acc = 0;
  for (let k = 0; k < n; k++) {
    shifts.push((k < at ? before(k) : before(k) + total) - acc);
    if (squeeze > 0 && isSpace(line.elements[k]!) && k < n - 1) acc += squeeze;
  }
  const insertShift = before(at) - (squeeze > 0 ? line.elements.slice(0, at).filter((e, k) => isSpace(e) && k < n - 1).length * squeeze : 0);
  const move = (m: ViewChar["matrix"], by: number): ViewChar["matrix"] => [m[0], m[1], m[2], m[3], m[4] + by * dir[0], m[5] + by * dir[1]];

  let s = 0;
  const newCells: LineElement[] = [];
  const newChars: ViewChar[][] = [];
  for (const p of added) {
    const m = p.matrix;
    newChars.push([{ ...p, matrix: [m[0], m[1], m[2], m[3], origin[0] + (s + insertShift) * dir[0], origin[1] + (s + insertShift) * dir[1]] }]);
    newCells.push({ kind: "cell", chars: [], text: p.text, start: start + s + insertShift, advance: p.advance, lead: 0, blank: false });
    s += p.advance;
  }
  let elements: LineElement[] = [
    ...line.elements.slice(0, at).map((e, k) => (shifts[k] ? { ...e, start: e.start + shifts[k]! } : e)),
    ...newCells,
    ...line.elements.slice(at).map((e, j) => ({ ...e, start: e.start + shifts[at + j]! })),
  ];
  let chars: (readonly ViewChar[])[] = [
    ...cells.slice(0, at).map((list, k) => (shifts[k] ? list.map((c) => ({ ...c, matrix: move(c.matrix, shifts[k]!) })) : list)),
    ...newChars,
    ...cells.slice(at).map((list, j) => list.map((c) => ({ ...c, matrix: move(c.matrix, shifts[at + j]!) }))),
  ];
  // 境目：元の行の境目を、境目の後ろの要素と同じだけ動かす（行の終わりは、最後の要素と同じ）。打った字の後ろの境目は、
  // 打った字の終わり
  const stopShift = (k: number) => (k < n ? shifts[k]! : (shifts[n - 1] ?? 0));
  let stops = [
    ...line.stops.slice(0, at + 1).map((x, k) => x + (k === at ? insertShift : stopShift(k))),
    ...added.map((_, i) => line.stops[at]! + insertShift + added.slice(0, i + 1).reduce((sum, p) => sum + p.advance, 0)),
    ...line.stops.slice(at + 1).map((x, j) => x + stopShift(at + 1 + j)),
  ];
  if (!fits) {
    // 折り返す：行の終わりが、元の終わりに折り返さない幅を足した所に収まるまで、行末の語を映さない（打った字の語は残す）
    const limit = line.stops[n]! + Math.max(0, palette.room.limit - used);
    let end = elements.length;
    while (end > 0 && stops[end]! > limit + 1e-6) {
      // 1語ぶん戻る：折り返せる所まで（語の区切り。和文の字は1字ごと）。行末の空白は残さない
      let k = end - 1;
      while (k > 0 && !breakable(elements, k)) k--;
      while (k > 0 && isSpace(elements[k - 1]!)) k--;
      end = k;
    }
    if (end <= at + added.length) return null;
    // 行末に残る語の区切りも映さない
    while (end > 0 && isSpace(elements[end - 1]!)) end--;
    elements = elements.slice(0, end);
    chars = chars.slice(0, end);
    stops = stops.slice(0, end + 1);
  }
  const predicted: EditableLine = { ...line, elements, stops };

  // 映し：予測の行を、今の版より後の形として描く。前の行は、映しが描いている行なら置き換えるだけ、ページの画に
  // ある行なら、その字形を消す
  const revision = real.revision + 1;
  const oldKey = lineKey(line);
  const fresh = new Map(echo?.fresh ?? []);
  const born = fresh.get(oldKey);
  fresh.delete(oldKey);
  fresh.set(lineKey(predicted), revision);
  const cover: EchoCover = { born: born ?? -1, revision, quad: lineQuad(line), glyphs: glyphsOf(view, cells) };
  const predictedEcho: Echo = live
    ? // 字形から描くページ：映しは、前のもの（元のページの、まだ画に届いていない操作）のまま。なければ、空の映し
      (echo ?? { page: view.index, sheet, since: real.revision, fresh: new Map(), covers: [], moves: [], marks: [] })
    : {
        page: view.index,
        sheet,
        since: echo?.since ?? real.revision,
        fresh,
        covers: [...(echo?.covers ?? []), cover],
        moves: echo?.moves ?? [],
        marks: echo?.marks ?? [],
      };
  const caret = { line: L, index: at + added.length };
  return {
    snapshot: { ...real, selection: { page: view.index, anchor: caret, focus: caret }, ghost: null, echo: predictedEcho, dirty: true, predicted: added.length },
    view: view.withLine(L, predicted, chars),
  };
}

/** 行の字の字形（ユーザー空間の輪郭。session.ts の lineGlyphs と同じ形）。字形の分からない字があれば null */
function glyphsOf(view: PageView, cells: readonly (readonly ViewChar[])[]): number[][] | null {
  const out: number[][] = [];
  for (const list of cells) {
    for (const ch of list) {
      if (ch.hidden || ch.renderMode === 3 || ch.renderMode === 7) continue;
      const path = view.outline(ch);
      if (!path) {
        if (ch.text.trim() === "") continue;
        return null;
      }
      const [a, b, c, d, e, f] = ch.matrix;
      const at = (x: number, y: number) => [a * x + c * y + e, b * x + d * y + f];
      let contour: number[] | null = null;
      for (const s of path) {
        if (s.op === "move") {
          contour = [...at(s.x, s.y)];
          out.push(contour);
        } else if (contour && s.op === "line") contour.push(1, ...at(s.x, s.y));
        else if (contour && s.op === "curve") contour.push(2, ...at(s.x1, s.y1), ...at(s.x2, s.y2), ...at(s.x, s.y));
      }
    }
  }
  return out;
}
