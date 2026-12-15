// 図形・画像を動かす：後ろに続くものを送るとき（flow.ts）、字の行と一緒に、図形（経路の塗り・線）・画像・フォームの
// 描いたものを、同じだけ動かす。
//
// 図形・画像の場所は、描いた時点の座標系（CTM。§8.3.4）で決まる。動かすには、描く命令の前で、座標系を平行に移す：
//
//   q 1 0 0 1 tx ty cm  …描く命令…  Q
//
// 元の命令は、1バイトも書き直さない（経路の数を書き直すと、丸めで形が変わる）。動かした分を戻せば、足した命令が
// 外れて、元のバイト列に戻る。何をまとめて動かすか（運び手）は、命令の並びと切り抜きから決める：
//
// - 塗る単位：経路を作る命令から塗る命令まで、画像・フォームの Do、インライン画像。q…Q で包んでも、後ろの命令の
//   状態は変わらない。フォームの Do は、フォームの描いたもの（中の字も）を、まとめて動かす。
// - 切り抜き（§8.5.4）に切られているもの（窓より大きい画像・切り抜きで形を作った図・シェーディングの塗り）は、
//   切り抜きと一緒でなければ動かせない：切り抜きを設定した q…Q のまとまりごと動かす（q のすぐ後ろに cm を置く。
//   まとまりの中の切り抜きも、一緒に動く）。まとまりの中のものは、すべて同じだけ動く：1つのもの。字を描く命令を
//   含むまとまりは、動かさない（字は、字を描く命令の場所で動かす。2つの仕組みで、二重に動かさない）。
// - 動かす範囲の外で設定された切り抜きは、窓：動かない。窓に切られているものは動かせず、切られていないものは、
//   窓の中でだけ動かせる。
// - 動かす範囲の外で決まる見た目を持つものは、動かせない：パターンの塗り（パターンの空間は、ページ・フォームの
//   空間に付く。§8.7.3.1）、ソフトマスク（設定した時点の座標系に付く。§11.6.5.1）、字の形の切り抜き（§9.4.3）。
//
// どの命令の所の座標系・切り抜きも、抽出（text/extract.ts）が読んだもの（実行の始まりの座標系・切り抜きの経路の
// 記録）を、q・Q・cm でたどり直して求める（経路や切り抜きの計算を、ここに二重に持たない）。
//
// 伸ばす：罫線の表の欄・段落を囲む枠は、動かすのではなく、伸ばす（切れ目より下の頂点だけを動かす。縦の辺が長く
// なる）。これは、経路を作る命令の数を書き直す（座標系を移しても、形は変わらない）。書く数は、動かす長さを
// 丸めてから足す：戻せば、元の数に戻る。伸ばせるのは、この実行の命令がそのまま描いた、単独で動かせる経路だけ
// （切り抜きに切られていない・マスクやパターンに縛られていない）。

import type { ContentOp } from "../content/parse";
import { PAINT, PATH, tracked } from "../content/program";
import { multiply, operandMatrix, type Box, type MaskSource, type Matrix, type PageText, type TextChar } from "../text/extract";
import { formatNumber } from "../writer";

/** まとめて動かすもの（運び手）：塗る単位か、q…Q のまとまり */
export interface GraphicCarrier {
  /**
   * 動かす範囲。group は、q…Q のまとまり（q の命令の番号。座標系は、q のすぐ後ろで移す）。なければ、塗る単位
   * （first から last までの命令を、q … Q で包む）
   */
  readonly group: number | null;
  readonly first: number;
  readonly last: number;
  /** まとまりが、q・(cm)・塗る単位1つ・Q だけか（動かした分が 0 に戻ったら、q と Q も外す） */
  readonly sole: boolean;
  /** 描いた図形・画像（PageText の番号）と、中で描いたフォームの実行（その字・図形・画像は、一緒に動く） */
  readonly shapes: readonly number[];
  readonly images: readonly number[];
  readonly executions: readonly number[];
  /** 見えるものを囲む矩形（切り抜きの中に見える部分。線の太さを含む。字は含まない）。見えるものがなければ null */
  readonly box: Box | null;
  /** 描いたものすべて（見えないものも）を囲む矩形。中のフォームの字を含む */
  readonly extent: Box | null;
  /** 範囲の決まらないものを含む（切り抜きのないシェーディング：ページの全体を塗る） */
  readonly unbounded: boolean;
  readonly movable: boolean;
  /** 窓：動かす範囲の外で設定された切り抜き（なければ null）。見えるものは、この中でだけ動かせる */
  readonly window: Box | null;
  /** 動かす範囲の始まりの座標系 */
  readonly matrix: Matrix;
}

/** コンテンツの1回の実行（execution）の、動かせるものの読み取り */
export interface PageGraphics {
  readonly execution: number;
  readonly ops: readonly ContentOp[];
  readonly carriers: readonly GraphicCarrier[];
  /** 図形・画像（PageText の番号）・中のフォームの実行 → 運び手の番号。この実行（と、その中のフォーム）のものだけ */
  readonly ofShape: ReadonlyMap<number, number>;
  readonly ofImage: ReadonlyMap<number, number>;
  readonly ofExecution: ReadonlyMap<number, number>;
  /** 伸ばせる経路：図形（PageText の番号）→ 経路を作る命令から塗る命令までの範囲と、その座標系 */
  readonly paths: ReadonlyMap<number, PathUnit>;
}

/** 図形の経路（この実行の命令が、そのまま描いたもの）：命令の範囲（first 〜 last。last が塗る命令）と、座標系 */
export interface PathUnit {
  readonly first: number;
  readonly last: number;
  readonly matrix: Matrix;
}

/** 書き換え：コンテンツの範囲 [start, end) を bytes に（start = end なら、そこに足す） */
export interface ContentEdit {
  readonly start: number;
  readonly end: number;
  readonly bytes: Uint8Array;
}

const SHOW = new Set(["Tj", "TJ", "'", '"']);

interface Group {
  readonly open: number;
  /** 閉じる Q の番号（閉じていなければ、命令の数） */
  close: number;
  closed: boolean;
  readonly parent: number;
  /** q の所の座標系と切り抜き */
  readonly ctm: Matrix;
  readonly clip: Box | null;
  readonly exact: boolean;
  /** 字を描く命令を含む・テキストオブジェクトの中で始まる */
  text: boolean;
  readonly inText: boolean;
  /** 中の単位（入れ子の中も。切り抜きだけの経路も） */
  readonly units: number[];
}

interface Unit {
  readonly first: number;
  readonly last: number;
  readonly kind: "path" | "clip" | "image" | "form";
  /** すぐ外のまとまり（なければ -1） */
  readonly group: number;
  readonly ctm: Matrix;
  readonly clip: Box | null;
  readonly exact: boolean;
  /** 単位だけを包めない：テキストオブジェクトの中・経路の途中に別の命令・経路が切り抜きも設定する・シェーディング */
  readonly bound: boolean;
  readonly shapes: number[];
  readonly images: number[];
  readonly executions: number[];
  /** この実行の命令が描いたもの（塗りのあるもの）の、切り抜く前の範囲 */
  full: Box | null;
  /** 描いたもの（塗りのあるもの。中のフォームのものも）の、切り抜きの中の範囲 */
  painted: Box | null;
  /** そのうち、見えるもの（字を除く） */
  seen: Box | null;
  /** 描いたものすべて */
  extent: Box | null;
  unbounded: boolean;
  /** 範囲の外で決まる見た目：字の形の切り抜き・この実行のパターンの塗り・推測で読んだフォーム */
  tied: boolean;
  readonly masks: MaskSource[];
}

// 先に経路を描き切り、その後ろは文字だけのページ。コンテンツの位置も、
// 読み取った経路の全要素も同じときだけ運び手を共有する。後続にグループ、
// 画像、フォーム等がある場合は、前にさかのぼる判断があるので必ず読み直す。
const textOnly = new Set(["BT", "ET", "Tc", "Tw", "Tz", "TL", "Tf", "Tr", "Ts", "Td", "TD", "Tm", "T*", ...SHOW]);
const pictures = new WeakMap<object, { shapes: PageText["shapes"]; result: PageGraphics }>();

export function pageGraphics(owner: object, text: PageText, ops: readonly ContentOp[]): PageGraphics {
  const shapes = text.shapes;
  const end = shapes.at(-1)?.op ?? -1;
  const last = pictures.get(owner);
  pictures.delete(owner);
  let only = tracked(owner) && text.complete && text.executions.length === 1 && shapes.length >= 32 && shapes.length <= 32_768 &&
    !text.images.length && !text.clips.length && end >= 0 && end < ops.length;
  for (let i = end + 1; only && i < ops.length; i++) if (!textOnly.has(ops[i]!.operator)) only = false;
  if (only && last && last.result.ops[end] === ops[end] && shapes.length === last.shapes.length &&
      shapes.every((s, i) => s === last.shapes[i])) {
    const result = { ...last.result, ops };
    pictures.set(owner, { shapes: last.shapes, result });
    return result;
  }
  const result = readGraphics(text, ops, 0);
  if (only) {
    let size = 0;
    for (const shape of shapes) if ((size += shape.lines.length) > 262_144) return result;
    for (let i = 0; i <= end; i++) if (!PATH.has(ops[i]!.operator) && !PAINT.has(ops[i]!.operator)) return result;
    pictures.set(owner, { shapes: shapes.slice(), result });
  }
  return result;
}

/**
 * 実行 execution（命令の列 ops）の、動かせるものを読む。text は、そのページの抽出
 */
export function readGraphics(text: PageText, ops: readonly ContentOp[], execution: number): PageGraphics {
  const base = text.executions[execution];
  const none: PageGraphics = { execution, ops, carriers: [], ofShape: new Map(), ofImage: new Map(), ofExecution: new Map(), paths: new Map() };
  if (!base) return none;

  // 命令 → 描いたもの
  const shapeAt = new Map<number, number>();
  text.shapes.forEach((s, i) => {
    if (s.execution === execution) shapeAt.set(s.op, i);
  });
  const imageAt = new Map<number, number>();
  text.images.forEach((s, i) => {
    if (s.execution === execution) imageAt.set(s.op, i);
  });
  const clipAt = new Map<number, { clip: Box | null; exact: boolean }>();
  for (const c of text.clips) if (c.execution === execution) clipAt.set(c.op, c);
  // 中のフォームの実行 → それを描いた、この実行の Do（呼んだ側は、必ず前の番号）
  const root: number[] = [];
  const formsAt = new Map<number, number[]>();
  text.executions.forEach((e, i) => {
    const op = !e.caller ? -1 : e.caller.execution === execution ? e.caller.op : (root[e.caller.execution] ?? -1);
    root.push(op);
    if (op < 0) return;
    const list = formsAt.get(op);
    if (list) list.push(i);
    else formsAt.set(op, [i]);
  });

  // 命令の並びをたどる
  const groups: Group[] = [];
  const units: Unit[] = [];
  const unitAt = new Map<number, number>();
  const open: number[] = [];
  const stack: { ctm: Matrix; clip: Box | null; exact: boolean }[] = [];
  let [ctm, clip, exact] = [base.matrix, base.clip, base.clipExact];
  let inText = false;
  /** Q が、対になる q なしに現れた：表示するソフトごとに、状態の戻し方が違う。何も動かさない */
  let unbalanced = false;
  let [pathStart, pathClip, pathForeign] = [-1, false, false];
  const add = (first: number, last: number, kind: Unit["kind"], bound: boolean): Unit => {
    const unit: Unit = { first, last, kind, group: open.length > 0 ? open[open.length - 1]! : -1, ctm, clip, exact, bound, shapes: [], images: [], executions: [], full: null, painted: null, seen: null, extent: null, unbounded: false, tied: false, masks: [] };
    unitAt.set(last, units.length);
    for (const g of open) groups[g]!.units.push(units.length);
    units.push(unit);
    return unit;
  };
  for (let i = 0; i < ops.length; i++) {
    const { operator, operands } = ops[i]!;
    if (pathStart >= 0 && !PATH.has(operator) && !PAINT.has(operator) && operator !== "W" && operator !== "W*") pathForeign = true;
    if (PATH.has(operator)) {
      if (pathStart < 0) pathStart = i;
    } else if (operator === "W" || operator === "W*") {
      if (pathStart < 0) pathStart = i;
      pathClip = true;
    } else if (PAINT.has(operator)) {
      const shape = shapeAt.get(i);
      if (shape !== undefined || pathClip) {
        const unit = add(pathStart < 0 ? i : pathStart, i, shape !== undefined ? "path" : "clip", inText || pathForeign || pathClip);
        if (shape !== undefined) unit.shapes.push(shape);
      }
      if (pathClip) {
        // 切り抜きは、この経路の後ろから効く
        const c = clipAt.get(i);
        if (c) [clip, exact] = [c.clip, c.exact];
        else exact = false;
      }
      [pathStart, pathClip, pathForeign] = [-1, false, false];
    } else if (operator === "q") {
      stack.push({ ctm, clip, exact });
      open.push(groups.length);
      groups.push({ open: i, close: ops.length, closed: false, parent: open.length > 1 ? open[open.length - 2]! : -1, ctm, clip, exact, text: false, inText, units: [] });
    } else if (operator === "Q") {
      const g = open.pop();
      const s = stack.pop();
      if (g === undefined || !s) unbalanced = true;
      else {
        groups[g]!.close = i;
        groups[g]!.closed = true;
        ({ ctm, clip, exact } = s);
      }
    } else if (operator === "cm") {
      const m = operandMatrix(operands);
      if (m) ctm = multiply(m, ctm);
    } else if (operator === "BT") inText = true;
    else if (operator === "ET") inText = false;
    else if (SHOW.has(operator)) {
      for (const g of open) groups[g]!.text = true;
    } else if (operator === "Do" || operator === "BI" || operator === "sh") {
      const image = imageAt.get(i);
      const forms = operator === "Do" ? formsAt.get(i) : undefined;
      if (image !== undefined) add(i, i, "image", inText || text.images[image]!.kind === "shading").images.push(image);
      else if (forms) add(i, i, "form", inText).executions.push(...forms);
    }
  }

  // 単位ごとの、描いたものの範囲と、範囲の外で決まる見た目
  const union = (a: Box | null, b: Box | null): Box | null => (!a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
  const cut = (box: Box, by: Box | null): Box | null => {
    if (!by) return box;
    const b: Box = [Math.max(box[0], by[0]), Math.max(box[1], by[1]), Math.min(box[2], by[2]), Math.min(box[3], by[3])];
    return b[0] <= b[2] && b[1] <= b[3] ? b : null;
  };
  const patterned = (c: { space: string; pattern?: string }) => c.space === "Pattern" || c.pattern !== undefined;
  const unitOf = (at: number, op: number): Unit | undefined => {
    const k = at === execution ? unitAt.get(op) : (root[at] ?? -1) >= 0 ? unitAt.get(root[at]!) : undefined;
    return k === undefined ? undefined : units[k];
  };
  const ofShape = new Map<number, Unit>();
  const ofImage = new Map<number, Unit>();
  text.shapes.forEach((s, i) => {
    const unit = unitOf(s.execution, s.op);
    if (!unit) return;
    ofShape.set(i, unit);
    if (s.execution !== execution) unit.shapes.push(i);
    const fill = s.fill !== null && s.fill.alpha > 0;
    const stroke = s.stroke !== null && s.stroke.alpha > 0;
    // 線の太さの半分だけ、経路の外に出る（角の尖りは見ない）
    const half = stroke ? s.stroke!.width / 2 : 0;
    const box: Box = [s.box[0] - half, s.box[1] - half, s.box[2] + half, s.box[3] + half];
    const inside = cut(box, s.clip);
    unit.extent = union(unit.extent, inside);
    if (!fill && !stroke) return;
    if (s.execution === execution) unit.full = union(unit.full, box);
    unit.painted = union(unit.painted, inside);
    if (!s.hidden) unit.seen = union(unit.seen, inside);
    if (s.throughText || (s.execution === execution && ((fill && patterned(s.fill!.color)) || (stroke && patterned(s.stroke!.color))))) unit.tied = true;
    if (s.mask) unit.masks.push(s.mask);
  });
  text.images.forEach((s, i) => {
    const unit = unitOf(s.execution, s.op);
    if (!unit) return;
    ofImage.set(i, unit);
    if (s.execution !== execution) unit.images.push(i);
    if (!s.box) {
      unit.unbounded = true;
      return;
    }
    const inside = cut(s.box, s.clip);
    unit.extent = union(unit.extent, inside);
    if (!(s.alpha > 0)) return;
    if (s.execution === execution && s.kind !== "shading") unit.full = union(unit.full, s.box);
    unit.painted = union(unit.painted, inside);
    if (!s.hidden) unit.seen = union(unit.seen, inside);
    if (s.throughText) unit.tied = true;
    if (s.mask) unit.masks.push(s.mask);
  });
  // 中のフォームの字
  if (formsAt.size > 0) {
    for (const c of text.chars) {
      const run = c.run;
      if (run.execution === execution || (root[run.execution] ?? -1) < 0) continue;
      const unit = units[unitAt.get(root[run.execution]!)!];
      if (!unit) continue;
      const inside = cut(charBox(c), run.clip);
      unit.extent = union(unit.extent, inside);
      const inked = run.renderMode !== 3 && (run.fillAlpha > 0 || run.strokeAlpha > 0);
      if (inked) unit.painted = union(unit.painted, inside);
      if (run.mask && !unit.masks.includes(run.mask)) unit.masks.push(run.mask);
    }
    for (const unit of units) if (unit.executions.some((e) => text.executions[e]!.guessed !== null)) unit.tied = true;
  }

  // 単位ごとの、動かす範囲：単位だけ（"unit"）か、外のまとまり（その番号）。どれでも動かせなければ null
  const within = (b: Box, c: Box) => b[0] >= c[0] && b[1] >= c[1] && b[2] <= c[2] && b[3] <= c[3];
  const strictly = (b: Box, c: Box) => b[0] > c[0] && b[1] > c[1] && b[2] < c[2] && b[3] < c[3];
  /** 窓 window が、単位の描いたものを切っていないか */
  const clear = (unit: Unit, window: Box | null, windowExact: boolean, alone: boolean): boolean => {
    if (window === null) return true;
    if (!windowExact) return false;
    // 単位だけを動かすとき、この実行の命令が描いたものは、切り抜く前の範囲が分かる。まとまり・フォームでは、中の
    // 切り抜きに切られた後の範囲しか分からない：窓の縁に触れていなければ、窓には切られていない
    if (alone && unit.kind !== "form") return unit.full === null || within(unit.full, window);
    return unit.painted === null || strictly(unit.painted, window);
  };
  const usable = (g: Group) => !g.text && !g.inText;
  const scopeOf = (unit: Unit): "unit" | number | null => {
    if (!unit.bound && !unit.unbounded && clear(unit, unit.clip, unit.exact, true)) return "unit";
    for (let g = unit.group; g >= 0; g = groups[g]!.parent) {
      const group = groups[g]!;
      if (!usable(group)) return null;
      if (!unit.unbounded && clear(unit, group.clip, group.exact, false)) return g;
    }
    return null;
  };
  const drawing = units.map((u) => u.kind !== "clip");
  const scopes = units.map((u, k) => (drawing[k] ? scopeOf(u) : null));
  const required = new Set(scopes.filter((s): s is number => typeof s === "number"));
  /** 単位を運ぶまとまり：外のまとまりのうち、動かす範囲に選ばれた、いちばん外のもの */
  const carrying = (unit: Unit): number => {
    let found = -1;
    for (let g = unit.group; g >= 0; g = groups[g]!.parent) if (required.has(g)) found = g;
    return found;
  };
  /** マスクを設定した命令が、動かす範囲（この実行の命令 lo〜hi。両端を含まない）の中か */
  const maskInside = (m: MaskSource, lo: number, hi: number): boolean => {
    const op = m.execution === execution ? m.op : (root[m.execution] ?? -1);
    return op > lo && op < hi;
  };
  const invertible = (m: Matrix) => {
    const det = m[0] * m[3] - m[1] * m[2];
    return Number.isFinite(det) && Math.abs(det) > 0 && m.every(Number.isFinite);
  };
  const sound = text.complete && !unbalanced;

  const carriers: GraphicCarrier[] = [];
  const result = { execution, ops, carriers, ofShape: new Map<number, number>(), ofImage: new Map<number, number>(), ofExecution: new Map<number, number>(), paths: new Map<number, PathUnit>() };
  const made = new Map<number, number>();
  const assign = (unit: Unit, k: number) => {
    for (const i of unit.shapes) result.ofShape.set(i, k);
    for (const i of unit.images) result.ofImage.set(i, k);
    for (const e of unit.executions) result.ofExecution.set(e, k);
  };
  units.forEach((unit, u) => {
    if (!drawing[u]) return;
    // 伸ばせる経路：単独で動かせる（切り抜きに切られていない）・範囲の外で決まる見た目を持たない
    if (unit.kind === "path" && unit.shapes.length === 1 && sound && scopes[u] === "unit" && !unit.tied && invertible(unit.ctm) && unit.masks.length === 0) {
      result.paths.set(unit.shapes[0]!, { first: unit.first, last: unit.last, matrix: unit.ctm });
    }
    const g = carrying(unit);
    if (g >= 0) {
      // まとまりごと：中の単位は、すべて一緒
      let k = made.get(g);
      if (k === undefined) {
        const group = groups[g]!;
        const members = group.units.map((i) => units[i]!).filter((m) => m.kind !== "clip");
        const movable =
          sound && usable(group) && invertible(group.ctm) &&
          members.every((m) => !m.tied && !m.unbounded && clear(m, group.clip, group.exact, false) && m.masks.every((x) => maskInside(x, group.open, group.close)));
        const only = group.units.length === 1 ? units[group.units[0]!]! : null;
        k = carriers.length;
        made.set(g, k);
        carriers.push({
          group: group.open,
          first: group.open,
          last: group.close,
          sole: group.closed && only !== null && only.first === group.open + 2 && only.last === group.close - 1,
          shapes: members.flatMap((m) => m.shapes),
          images: members.flatMap((m) => m.images),
          executions: members.flatMap((m) => m.executions),
          box: members.reduce<Box | null>((b, m) => union(b, m.seen), null),
          extent: members.reduce<Box | null>((b, m) => union(b, m.extent), null),
          unbounded: members.some((m) => m.unbounded),
          movable,
          window: group.clip,
          matrix: group.ctm,
        });
      }
      assign(unit, k);
      return;
    }
    // 単位だけ。すぐ外のまとまりが、この単位だけを描くなら（q … cm … 単位 … Q）、そのまとまりの座標系を移す：
    // 包む命令を重ねない（前に包んだものは、その cm を書き直す）
    const outer = unit.group >= 0 ? groups[unit.group]! : null;
    const lifted = outer !== null && outer.closed && usable(outer) && outer.units.length === 1;
    const [lo, hi] = lifted ? [outer.open, outer.close] : [unit.first - 1, unit.last + 1];
    const matrix = lifted ? outer.ctm : unit.ctm;
    const movable = sound && scopes[u] === "unit" && !unit.tied && invertible(matrix) && unit.masks.every((x) => maskInside(x, lo, hi));
    assign(unit, carriers.length);
    carriers.push({
      group: lifted ? outer.open : null,
      first: lifted ? outer.open : unit.first,
      last: lifted ? outer.close : unit.last,
      sole: lifted && unit.first === outer.open + 2 && unit.last === outer.close - 1,
      shapes: unit.shapes,
      images: unit.images,
      executions: unit.executions,
      box: unit.seen,
      extent: unit.extent,
      unbounded: unit.unbounded,
      movable,
      window: unit.clip,
      matrix,
    });
  });
  return result;
}

/** 字を囲む矩形（ページのユーザー空間）：書体の上端から下端 × 送り */
function charBox(c: TextChar): Box {
  const m = c.matrix;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of c.font.vertical ? [[-0.5, 0], [0.5, 0]] : [[0, c.font.descent], [0, c.font.ascent]]) {
    const px = x! * m[0] + y! * m[2] + m[4];
    const py = x! * m[1] + y! * m[3] + m[5];
    xs.push(px, px + c.advance[0]);
    ys.push(py, py + c.advance[1]);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * 運び手を by（ページのユーザー空間）だけ動かしたときの、その座標系での平行移動（書く値：丸めたもの）。
 * 丸めは、ページの上で 1e-9 より細かい桁（座標系の拡大に合わせる）
 */
export function carrierShift(carrier: GraphicCarrier, by: readonly [number, number]): [number, number] {
  const [a, b, c, d] = carrier.matrix;
  const det = a * d - b * c;
  const exact = [(by[0] * d - by[1] * c) / det, (by[1] * a - by[0] * b) / det];
  const grid = gridOf(carrier);
  return [Math.round(exact[0]! * grid) / grid + 0, Math.round(exact[1]! * grid) / grid + 0];
}

/** 平行移動の値を丸める細かさ（1 / 刻み） */
function gridOf(carrier: { readonly matrix: Matrix }): number {
  const scale = Math.max(Math.abs(carrier.matrix[0]), Math.abs(carrier.matrix[1]), Math.abs(carrier.matrix[2]), Math.abs(carrier.matrix[3]));
  const digits = Math.min(15, Math.max(0, 9 + Math.ceil(Math.log10(scale))));
  return 10 ** digits;
}

/** 平行移動だけの cm か。そうなら、その長さ */
function translation(op: ContentOp | undefined): [number, number] | null {
  if (!op || op.operator !== "cm" || op.operands.length !== 6) return null;
  const m = operandMatrix(op.operands);
  return m && m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 ? [m[4], m[5]] : null;
}

/**
 * 運び手（graphics.carriers の番号）を、moves の長さ（ページのユーザー空間）だけ動かす書き換え。
 * まとまりは、q のすぐ後ろの平行移動（前に足したもの・前からあるもの）に足し、なければ置く。0 になれば外す
 * （q・単位・Q だけになったまとまりは、q と Q も）。塗る単位は、q 1 0 0 1 tx ty cm … Q で包む
 */
export function moveGraphics(graphics: PageGraphics, moves: ReadonlyMap<number, readonly [number, number]>): ContentEdit[] {
  const { ops } = graphics;
  const bytes = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
  const edits: ContentEdit[] = [];
  for (const [k, by] of [...moves].sort((a, b) => graphics.carriers[a[0]]!.first - graphics.carriers[b[0]]!.first)) {
    const carrier = graphics.carriers[k]!;
    const t = carrierShift(carrier, by);
    if (carrier.group === null) {
      if (t[0] === 0 && t[1] === 0) continue;
      edits.push({ start: ops[carrier.first]!.start, end: ops[carrier.first]!.start, bytes: bytes(`q 1 0 0 1 ${formatNumber(t[0])} ${formatNumber(t[1])} cm `) });
      edits.push({ start: ops[carrier.last]!.end, end: ops[carrier.last]!.end, bytes: bytes(" Q") });
      continue;
    }
    const q = ops[carrier.group]!;
    const next = ops[carrier.group + 1];
    const own = translation(next);
    if (!own) {
      if (t[0] === 0 && t[1] === 0) continue;
      edits.push({ start: q.end, end: q.end, bytes: bytes(` 1 0 0 1 ${formatNumber(t[0])} ${formatNumber(t[1])} cm`) });
      continue;
    }
    const grid = gridOf(carrier);
    const sum = [Math.round((own[0] + t[0]) * grid) / grid + 0, Math.round((own[1] + t[1]) * grid) / grid + 0];
    if (sum[0] !== 0 || sum[1] !== 0) {
      edits.push({ start: next!.start, end: next!.end, bytes: bytes(`1 0 0 1 ${formatNumber(sum[0]!)} ${formatNumber(sum[1]!)} cm`) });
    } else if (carrier.sole) {
      // q cm 単位 Q → 単位
      edits.push({ start: q.start, end: ops[carrier.group + 2]!.start, bytes: new Uint8Array(0) });
      edits.push({ start: ops[carrier.last - 1]!.end, end: ops[carrier.last]!.end, bytes: new Uint8Array(0) });
    } else {
      edits.push({ start: q.end, end: next!.end, bytes: new Uint8Array(0) });
    }
  }
  return edits;
}

/** 図形の経路の形（ページのユーザー空間） */
export interface PathOutline {
  /** 頂点（x, y の並び）：経路を作る命令の、座標の組の順。re は、四隅（x y・x+w y・x+w y+h・x y+h） */
  readonly points: readonly number[];
  /** 直線の辺（頂点の番号の組）。re の四辺・h で閉じる辺・塗る経路の、閉じていない部分を閉じる辺を含む */
  readonly segments: readonly (readonly [number, number])[];
  /** 曲線（頂点の番号：始まり・制御点2つ・終わり） */
  readonly curves: readonly (readonly [number, number, number, number])[];
}

const numbers = (operands: readonly unknown[], count: number): number[] | null =>
  operands.length === count && operands.every((v) => typeof v === "number" && Number.isFinite(v)) ? (operands as number[]) : null;

/**
 * 図形 shape（PageText の番号）の経路の形。伸ばせる経路（graphics.paths）でなければ・読めない命令があれば null。
 * filled は、塗る図形か（閉じていない部分を閉じる辺も、形の縁）
 */
export function pathOutline(graphics: PageGraphics, shape: number, filled: boolean): PathOutline | null {
  const unit = graphics.paths.get(shape);
  if (!unit) return null;
  const m = unit.matrix;
  const points: number[] = [];
  const segments: [number, number][] = [];
  const curves: [number, number, number, number][] = [];
  const add = (x: number, y: number): number => {
    points.push(x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]);
    return points.length / 2 - 1;
  };
  let [current, start, open] = [-1, -1, false];
  const close = () => {
    if (filled && open && current !== start && start >= 0) segments.push([current, start]);
  };
  for (let i = unit.first; i < unit.last; i++) {
    const { operator, operands } = graphics.ops[i]!;
    if (operator === "h") {
      if (current >= 0 && start >= 0 && current !== start) segments.push([current, start]);
      current = start;
      open = false;
      continue;
    }
    const n = numbers(operands, operator === "m" || operator === "l" ? 2 : operator === "c" ? 6 : 4);
    if (!n) return null;
    if (operator === "m") {
      close();
      current = start = add(n[0]!, n[1]!);
      open = false;
    } else if (operator === "re") {
      close();
      const [x, y, w, h] = n as [number, number, number, number];
      const [a, b, c, d] = [add(x, y), add(x + w, y), add(x + w, y + h), add(x, y + h)];
      segments.push([a, b], [b, c], [c, d], [d, a]);
      current = start = a;
      open = false;
    } else {
      if (current < 0) return null;
      if (operator === "l") {
        const p = add(n[0]!, n[1]!);
        segments.push([current, p]);
        current = p;
      } else if (operator === "c") {
        const [p1, p2, p3] = [add(n[0]!, n[1]!), add(n[2]!, n[3]!), add(n[4]!, n[5]!)];
        curves.push([current, p1, p2, p3]);
        current = p3;
      } else if (operator === "v") {
        const [p2, p3] = [add(n[0]!, n[1]!), add(n[2]!, n[3]!)];
        curves.push([current, current, p2, p3]);
        current = p3;
      } else if (operator === "y") {
        const [p1, p3] = [add(n[0]!, n[1]!), add(n[2]!, n[3]!)];
        curves.push([current, p1, p3, p3]);
        current = p3;
      } else return null;
      open = true;
    }
  }
  close();
  return { points, segments, curves };
}

/** 伸ばし方：ユーザー空間で、normal の向きに level 以上にある頂点を、normal の向きに by だけ動かす */
export interface Stretch {
  readonly normal: readonly [number, number];
  readonly level: number;
  readonly by: number;
}

/**
 * 図形 shape の経路を伸ばす書き換えと、頂点が実際に動く向きと長さ（ユーザー空間。書く数は丸める）。伸ばせなければ
 * null：伸ばせる経路でない・re の四隅が、矩形のまま動かせない（座標系が傾いていて、辺の途中で分かれる）
 */
export function stretchPath(graphics: PageGraphics, shape: number, stretch: Stretch): { readonly edits: ContentEdit[]; readonly actual: readonly [number, number] } | null {
  const unit = graphics.paths.get(shape);
  if (!unit) return null;
  const m = unit.matrix;
  const [a, b, c, d] = m;
  const det = a * d - b * c;
  const by = [stretch.by * stretch.normal[0], stretch.by * stretch.normal[1]];
  const grid = gridOf(unit);
  const round = (v: number) => Math.round(v * grid) / grid + 0;
  // 経路の座標系での、動かす長さ（丸めたもの）と、それがユーザー空間で動く長さ
  const delta = [round((by[0]! * d - by[1]! * c) / det), round((by[1]! * a - by[0]! * b) / det)] as const;
  const actual = [delta[0] * a + delta[1] * c, delta[0] * b + delta[1] * d] as const;
  const moved = (x: number, y: number) => (x * a + y * c + m[4]) * stretch.normal[0] + (x * b + y * d + m[5]) * stretch.normal[1] >= stretch.level;
  const bytes = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
  const edits: ContentEdit[] = [];
  for (let i = unit.first; i < unit.last; i++) {
    const op = graphics.ops[i]!;
    if (op.operator === "h") continue;
    const n = numbers(op.operands, op.operator === "m" || op.operator === "l" ? 2 : op.operator === "c" ? 6 : 4);
    if (!n) return null;
    let out: number[];
    if (op.operator === "re") {
      const [x, y, w, h] = n as [number, number, number, number];
      const [m00, m10, m11, m01] = [moved(x, y), moved(x + w, y), moved(x + w, y + h), moved(x, y + h)];
      if (m00 === m10 && m01 === m11 && (m00 === m01 || delta[0] === 0)) {
        // 下の辺と上の辺（経路の座標系の y）で分かれる・すべて動く・どれも動かない
        const [y0, y1] = [m00 ? delta[1] : 0, m01 ? delta[1] : 0];
        out = [round(x + (m00 && m01 ? delta[0] : 0)), round(y + y0), w, round(h + y1 - y0)];
      } else if (m00 === m01 && m10 === m11 && delta[1] === 0) {
        const [x0, x1] = [m00 ? delta[0] : 0, m10 ? delta[0] : 0];
        out = [round(x + x0), y, round(w + x1 - x0), h];
      } else return null;
    } else {
      out = [...n];
      for (let k = 0; k + 1 < n.length; k += 2) {
        if (!moved(n[k]!, n[k + 1]!)) continue;
        out[k] = round(n[k]! + delta[0]);
        out[k + 1] = round(n[k + 1]! + delta[1]);
      }
    }
    if (out.every((v, k) => v === n[k])) continue;
    edits.push({ start: op.start, end: op.end, bytes: bytes(`${out.map(formatNumber).join(" ")} ${op.operator}`) });
  }
  return { edits, actual };
}

/**
 * 経路の部分（§8.5.2.1 の subpath）：m・re から、次の m・re の前まで。命令の範囲（first 〜 last − 1）と、頂点
 * （ページのユーザー空間。x, y の並び：経路を作る命令の、座標の組の順。re は、四隅を x y・x+w y・x+w y+h・x y+h の順）
 */
export interface Subpath {
  readonly first: number;
  readonly last: number;
  readonly points: readonly number[];
}

/**
 * 図形 shape の経路を、部分に分ける。伸ばせる経路（graphics.paths）でない・曲線がある・読めない命令があれば null
 */
export function subpaths(graphics: PageGraphics, shape: number): Subpath[] | null {
  const unit = graphics.paths.get(shape);
  if (!unit) return null;
  const m = unit.matrix;
  const out: { first: number; last: number; points: number[] }[] = [];
  const at = (x: number, y: number) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
  for (let i = unit.first; i < unit.last; i++) {
    const { operator, operands } = graphics.ops[i]!;
    const current = out[out.length - 1];
    if (operator === "h") {
      if (!current) return null;
      current.last = i + 1;
      continue;
    }
    if (operator !== "m" && operator !== "l" && operator !== "re") return null;
    const n = numbers(operands, operator === "re" ? 4 : 2);
    if (!n) return null;
    if (operator === "l") {
      if (!current) return null;
      current.points.push(...at(n[0]!, n[1]!));
      current.last = i + 1;
      continue;
    }
    const [x, y, w, h] = n as [number, number, number, number];
    out.push({ first: i, last: i + 1, points: operator === "m" ? at(x, y) : [...at(x, y), ...at(x + w, y), ...at(x + w, y + h), ...at(x, y + h)] });
  }
  return out;
}

/**
 * 図形 shape の経路を、部分ごとに作り直す書き換えと、書いた頂点（ユーザー空間。書く数は丸める）。parts は、手本に
 * する部分（subpaths の番号）と、その頂点の新しい位置（ユーザー空間。手本の頂点と同じ順・同じ数）：手本と同じ命令の
 * 並びで、数だけを替えて書く。parts が空なら、経路ごと（塗る命令も）外す。作り直せなければ null：re の四隅が、
 * その座標系で、辺のそろった矩形にならない
 */
export function redrawPath(graphics: PageGraphics, shape: number, parts: readonly { readonly like: number; readonly points: readonly number[] }[]): { readonly edits: ContentEdit[]; readonly points: readonly (readonly number[])[] } | null {
  const unit = graphics.paths.get(shape);
  const subs = subpaths(graphics, shape);
  if (!unit || !subs) return null;
  const { ops } = graphics;
  const bytes = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
  if (parts.length === 0) return { edits: [{ start: ops[unit.first]!.start, end: ops[unit.last]!.end, bytes: new Uint8Array(0) }], points: [] };
  const m = unit.matrix;
  const [a, b, c, d] = m;
  const det = a * d - b * c;
  const grid = gridOf(unit);
  const round = (v: number) => Math.round(v * grid) / grid + 0;
  /** ユーザー空間の点を、経路の座標系へ（丸めた値） */
  const local = (x: number, y: number): [number, number] => [round(((x - m[4]) * d - (y - m[5]) * c) / det), round(((y - m[5]) * a - (x - m[4]) * b) / det)];
  const user = (x: number, y: number): [number, number] => [x * a + y * c + m[4], x * b + y * d + m[5]];
  const text: string[] = [];
  const written: number[][] = [];
  for (const part of parts) {
    const sub = subs[part.like];
    if (!sub || part.points.length !== sub.points.length) return null;
    const points: number[] = [];
    let k = 0;
    for (let i = sub.first; i < sub.last; i++) {
      const op = ops[i]!;
      if (op.operator === "h") {
        text.push("h");
        continue;
      }
      if (op.operator === "re") {
        const [p0, p1, p2, p3] = [0, 1, 2, 3].map((j) => local(part.points[k + 2 * j]!, part.points[k + 2 * j + 1]!)) as [[number, number], [number, number], [number, number], [number, number]];
        k += 8;
        // 四隅が、その座標系で矩形のまま（x y・x+w y・x+w y+h・x y+h）
        const scale = Math.max(1, ...p0.map(Math.abs), ...p2.map(Math.abs));
        const same = (u: number, v: number) => Math.abs(u - v) <= 2 / grid + 1e-12 * scale;
        if (!same(p1[1], p0[1]) || !same(p3[0], p0[0]) || !same(p2[0], p1[0]) || !same(p2[1], p3[1])) return null;
        const [x, y, w, h] = [p0[0], p0[1], round(p1[0] - p0[0]), round(p3[1] - p0[1])];
        text.push(`${[x, y, w, h].map(formatNumber).join(" ")} re`);
        points.push(...user(x, y), ...user(x + w, y), ...user(x + w, y + h), ...user(x, y + h));
        continue;
      }
      const p = local(part.points[k]!, part.points[k + 1]!);
      k += 2;
      text.push(`${formatNumber(p[0])} ${formatNumber(p[1])} ${op.operator}`);
      points.push(...user(p[0], p[1]));
    }
    written.push(points);
  }
  return { edits: [{ start: ops[unit.first]!.start, end: ops[unit.last - 1]!.end, bytes: bytes(text.join(" ")) }], points: written };
}
