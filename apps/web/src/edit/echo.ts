// 即時の映し：打った字を、pdf.js の描き直しを待たずに見せる。描き直しが届くまで、ページの画の写しに、編集の順に
// 「前の版の行（段落の組み直しで変わった行も）の字形を背景の色で消す（字形が分からなければ行の枠ごと）・後ろへ
// 送ったかたまりを、画のまま移す」を当て、その上に、今の版の変わった行の字形（core の輪郭：ページの写しの outline）を描く。
// 描き直しが届けば消える。
// 伸ばした欄・枠（かたまりに stretch の印）は、かたまりが動いた跡に、core が選んだ帯（字のインクのない所。幅ごとに
// 別の所でよい）を横切る画素の1行を続ける（切れ目をまたぐ辺・地の色は、行送りの向きに変わらない：その1行を続けた
// 画が、伸ばした後の画）。縮めたときは、跡の全体を、かたまりの先にあった色にする。
// 字と一緒に動いた飾り（下線・取り消し線・地の色。Echo.marks）は、その編集の所で、ページの画にある前の範囲を、
// 周りの色（core が「字のインクも、ほかのものもない」と返した所の画素の色）で埋め、終わりに、今の範囲を飾りの色で
// 塗る（字の下の飾りは、ページの画の写しに。字の上の飾りは、字形の上に）。
// 確かに描けないとき（字形の分からない書体・塗り以外の描き方・背景が一色でない・傾いたかたまり・色の分からない
// 飾り）は何も描かず、描き直しを待つ。
import { PLAIN_MARGIN, type EditableLine, type Vector } from "@pdf-editor/core";
import type { PageView } from "./client";
import type { PageGeometry } from "../view/PdfView";
import { cssColor, exactColor } from "./color";
import { lineKey, lineQuad } from "./lines";
import { groundFor } from "../view/ground";
import { rowInk, type RowInk } from "./row-ink";
import { isStandIn } from "./predict";
import type { Echo } from "./session";

/** ページの画の写しに当てる操作：1つの編集のぶん。消して、飾りの前の範囲を埋めてから、移す */
export interface EchoStep {
  /** その行の背景の色（fill）で消す前の字形（path の d。表示の座標。縁のぼかしのぶん太らせて塗る） */
  readonly erase: readonly { readonly d: string; readonly fill: string }[];
  /** 枠ごと消す所（path の d。前の字形が分からない行だけ） */
  readonly cover: readonly { readonly d: string; readonly fill: string }[];
  /**
   * 画のまま移す矩形（表示の座標）と、移す長さ。元の所は、その場所の背景の色（fill）で塗る。trail があれば、動いた跡
   * （元の所から、移した先まで）の全体を埋める：repeat は、from の帯（表示の座標の [x0, y0, x1, y1]。送る向きと
   * 直角に並び、矩形の幅を分ける）ごとに、帯の中ほどを横切る画素の1行を続け、clear は fill で塗る
   */
  readonly moves: readonly {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly dx: number;
    readonly dy: number;
    readonly fill: string;
    readonly trail?: "repeat" | "clear";
    readonly from?: readonly (readonly [number, number, number, number])[];
  }[];
  /** 字と一緒に動いた飾りの、前の範囲（表示の座標の矩形。画素の外側へ丸めてある）：周りの色（fill）で埋める */
  readonly wipe: readonly { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly fill: string }[];
}

export interface EchoDrawing {
  /** 画像の上の一行だけを除いた、同じ版の画 */
  readonly ground?: HTMLCanvasElement;
  /** 操作（古い順） */
  readonly steps: readonly EchoStep[];
  /** 操作の当たる範囲（表示の座標の [x0, y0, x1, y1]）：ここにだけ、ページの画の写しを重ねる */
  readonly area: readonly [number, number, number, number];
  /** 字形（SVG の path の d）を、塗りの色ごとに */
  readonly glyphs: readonly { readonly d: string; readonly fill: string }[];
  /**
   * 仮の字（predict.ts の standIn：書体に字形のない全角の字）。ブラウザの書体で、字の大きさ 100 の字を transform
   * （SVG の matrix。字の原点が 0 0、上が −y）で置いて描く
   */
  readonly texts: readonly { readonly text: string; readonly transform: string; readonly fill: string }[];
  /**
   * 字と一緒に動いた飾りの、今の範囲（表示の座標の矩形）：操作をすべて当てた後に、飾りの色（fill）で塗る。字の下の
   * 飾り（paint）は、ページの画の写しに、字の上の飾り（over）は、字形の上に
   */
  readonly paint: readonly EchoRect[];
  readonly over: readonly EchoRect[];
}

export interface EchoRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fill: string;
}

/** 背景とみなす色が、隠す枠の画素のうちこれだけを占めていなければ、背景が一色でないとして描かない */
const UNIFORM = 0.5;
/** インクとみなす、背景からの色の隔たり（RGB の差の和） */
const INK_DISTANCE = 120;

/**
 * 字形の番号は文書ごと、消す字の位置や版もページごとに重なる。番号や枠でなく、実際の輪郭を
 * 鍵にする（OutlineStore は同じ輪郭の配列を返す）。消す前の字形にも、同じ規則を使う。
 * 弱い参照なので、閉じた文書の字形を残さない。同じ形は置く位置と表示への写し方を区別する。
 */
let madePaths = { view: "", size: 0, paths: new WeakMap<object, Map<string, string>>() };
function madePath(view: string, outline: object, placement: string, make: () => string): string {
  if (madePaths.view !== view || madePaths.size >= 50_000) madePaths = { view, size: 0, paths: new WeakMap() };
  let at = madePaths.paths.get(outline);
  if (!at) madePaths.paths.set(outline, (at = new Map()));
  let d = at.get(placement);
  if (d === undefined) {
    at.set(placement, (d = make()));
    madePaths.size++;
  }
  return d;
}

/**
 * 字が分かっているときは、確かめた一行だけを描く。色や輪郭が近いという理由では先に映さない。
 * 書体の追加を待つ仮の字は別の機能。これまでどおり、仮の字としてだけ描く。
 */
export function paperPreview(picture: EchoDrawing | RowInk | null): EchoDrawing | RowInk | null {
  return picture && ("row" in picture || picture.texts.length > 0) ? picture : null;
}

export function drawEcho(editor: PageView, echo: Echo, geometry: PageGeometry, verifiedOnly = false): EchoDrawing | RowInk | null {
  const rendered = geometry.rendered;
  // ページの画が、基準の版より古い（取り消しのあとなど）：画と基準が合わないので、描き直しを待つ
  if (rendered === null || rendered < echo.since) return null;
  // ページの画にある（画の版より前にその形になり、後でなくなった）前の字だけを消す
  const pending = echo.covers.filter((c) => c.born <= rendered && c.revision > rendered);
  const moving = echo.moves.filter((m) => m.revision > rendered);
  // 今の版の、ページの画にない行（画の版より後に、今の形になった）。かたまりごと移っただけの行は、画の中で移す
  const changedAt = editor.lines.flatMap((l, i) => ((echo.fresh.get(lineKey(l)) ?? -1) > rendered ? [i] : []));
  const changed = changedAt.map((i) => editor.lines[i]!);
  const marking = echo.marks.filter((m) => m.revision > rendered);
  if (pending.length === 0 && moving.length === 0 && changed.length === 0 && marking.length === 0) return null;
  if (!moving.length && !marking.length && editor.surface === "obstructed") return null;
  if (pending.length === 1 && changedAt.length === 1 && !moving.length && !marking.length) {
    // 連続する確定版で行が一つずつ入れ替わったと分かる場合だけ、行末への続きも調べる。
    const covers = verifiedOnly ? echo.covers.filter((c) => c.revision > rendered) : [];
    const edits = covers.length > 1 && echo.fresh.get(lineKey(changed[0]!)) === rendered + covers.length &&
      covers.every((c, i) => c.revision === rendered + i + 1 && (i ? c.born === rendered + i : c.born <= rendered)) ? covers.length : 0;
    const row = rowInk(editor, changedAt[0]!, pending[0]!.quad, geometry, edits);
    if (row) return row;
  }
  // 仮の字が入らない確定済みの写しには、表示しない近似の字形や消し跡を作らない。
  if (verifiedOnly) return null;
  const [a, b, c, d, e, f] = geometry.toView;
  const toView = (p: Vector): Vector => [a * p[0] + c * p[1] + e, b * p[0] + d * p[1] + f];
  const at = (x: number, y: number) => {
    const v = toView([x, y]);
    return `${v[0].toFixed(2)} ${v[1].toFixed(2)}`;
  };
  const covers = pending.map((cover) => cover.quad.map(toView));
  /** 表示への写し方（同じなら、前に作った path を使い回す。geometry.toView は描き直すたびに新しい配列） */
  const view = geometry.toView.join(" ");
  /** 操作の当たる範囲 */
  const area: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  const grow = (x0: number, y0: number, x1: number, y1: number) => {
    [area[0], area[1], area[2], area[3]] = [Math.min(area[0], x0), Math.min(area[1], y0), Math.max(area[2], x1), Math.max(area[3], y1)];
  };
  const steps = new Map<number, { erase: Map<string, string>; cover: Map<string, string>; moves: EchoStep["moves"][number][]; wipe: EchoStep["wipe"][number][] }>();
  const stepOf = (revision: number) => {
    let step = steps.get(revision);
    if (!step) steps.set(revision, (step = { erase: new Map(), cover: new Map(), moves: [], wipe: [] }));
    return step;
  };
  // 背景の色：消す行ごとに、その枠の画から（地の色のある行と、ない行が混ざっていてもよい）。一色でない行があれば、
  // 描き直しを待つ。インクの色（文書の色が分からない字に使う）は、最初の行のもの
  const canvas = geometry.canvas();
  let ground: HTMLCanvasElement | undefined;
  if (editor.surface === "pictured") {
    if (!canvas || moving.length || marking.length || pending.length !== 1 || changedAt.length !== 1 || changedAt[0] !== 0) return null;
    ground = groundFor(canvas, pending[0]!.quad, geometry.toView) ?? undefined;
    if (!ground) return null;
  }
  const colors = ground ? [] : sampleColors(canvas, covers, rendered);
  if (!colors || colors.some((c) => c === null)) return null;
  // ページの画の画素の大きさ（表示の座標）と、画素の外側の境目への丸め：見えるものの縁は、ぼかしで、画素の境目まで
  // 広がる（細い線は、画素1つの幅で描かれる）
  const pixel = canvas && canvas.width > 0 && canvas.clientWidth > 0 ? canvas.clientWidth / canvas.width : 1;
  const outward = (v: number, side: -1 | 1) => (side < 0 ? Math.floor(v / pixel - 0.5) : Math.ceil(v / pixel + 0.5)) * pixel;

  // 字と一緒に動いた飾り：編集の順に見て、ページの画にある範囲（消す）と、今の範囲（塗る）を決める。前の編集で
  // 塗るはずだった範囲は、画にはない：塗るのをやめるだけ
  type Rect = [number, number, number, number];
  /** 四角（ユーザー空間）を囲む、表示の座標の矩形 [x0, y0, x1, y1]。辺が縦横に沿っていなければ null */
  const upright = (quad: readonly Vector[]): Rect | null => {
    const q = quad.map(toView);
    const [x0, y0] = [Math.min(...q.map((p) => p[0])), Math.min(...q.map((p) => p[1]))];
    const [x1, y1] = [Math.max(...q.map((p) => p[0])), Math.max(...q.map((p) => p[1]))];
    return q.every((p) => Math.min(Math.abs(p[0] - x0), Math.abs(p[0] - x1)) < 0.05 && Math.min(Math.abs(p[1] - y0), Math.abs(p[1] - y1)) < 0.05) ? [x0, y0, x1, y1] : null;
  };
  const boxOf = (points: readonly Vector[]): Rect => [Math.min(...points.map((p) => p[0])), Math.min(...points.map((p) => p[1])), Math.max(...points.map((p) => p[0])), Math.max(...points.map((p) => p[1]))];
  const meet = (p: Rect, q: Rect) => p[0] < q[2] && p[2] > q[0] && p[1] < q[3] && p[3] > q[1];
  const quadKey = (q: readonly Vector[]) => q.map((p) => `${p[0].toFixed(4)},${p[1].toFixed(4)}`).join(" ");
  const middle = (q: readonly Vector[]): Vector => [q.reduce((sum, p) => sum + p[0], 0) / q.length, q.reduce((sum, p) => sum + p[1], 0) / q.length];
  // 画素の勘定（pdf.js の描き方を測って決めた。docs/decisions.md）：
  // - ページの画の画素の数は、整数に丸めてある：座標から決めた画素は、ページの端のほうで、最大 0.5 画素ずれる
  // - 面の縁は、掛かった画素の中だけに、ぼける。線は、画素1つより細くは描かれない：名目の縁から、さらに最大 0.5 画素
  // だから、埋める矩形は、面なら 0.5 画素、線なら 1 画素、外へ広げてから、画素の外側の境目へ丸める（reach）。
  // すぐ外のもの（PLAIN_MARGIN より近くにはない）の縁のぼかしに掛からないのは、PLAIN_MARGIN が画素 3 つ以上のとき：
  // それより狭い表示では、描き直しを待つ
  if (marking.length > 0 && PLAIN_MARGIN * Math.sqrt(Math.abs(a * d - b * c)) < 3 * pixel) return null;
  const reach = (v: number, side: -1 | 1, line: boolean) => (side < 0 ? Math.floor(v / pixel - (line ? 1 : 0.5)) : Math.ceil(v / pixel + (line ? 1 : 0.5))) * pixel;
  const wipes: { revision: number; rect: Rect; fill: string }[] = [];
  const paints = new Map<string, { revision: number; quad: readonly Vector[]; rect: Rect; fill: string; over: boolean; line: boolean }>();
  for (const mark of marking) {
    const fill = exactColor(mark.color);
    if (fill === null) return null;
    for (const [i, quad] of mark.from.entries()) {
      if (paints.delete(quadKey(quad))) continue;
      // ページの画にある範囲を、周りの色で埋める。色は、core が返した所（mark.paper：字のインクも、ほかの見える
      // ものの境目もない）の画素から。画素の外側へ丸めた矩形を埋める
      const [rect, beside] = [upright(quad), mark.paper[i] ? upright(mark.paper[i]!) : null];
      if (!rect || !beside) return null;
      const wipe: Rect = [reach(rect[0], -1, mark.line), reach(rect[1], -1, mark.line), reach(rect[2], 1, mark.line), reach(rect[3], 1, mark.line)];
      // 前の編集（まだ画に届いていない）が、消した行・送ったかたまり・埋めた範囲に掛かるなら、ページの画は、core の
      // 見た配置（この編集の前）と違う：描き直しを待つ
      const stale = (r: Rect) =>
        pending.some((cover, k) => cover.revision < mark.revision && meet(boxOf(covers[k]!), r)) ||
        moving.some((m) => m.revision < mark.revision && (meet(boxOf(m.quad.map(toView)), r) || meet(boxOf(m.quad.map((p) => toView([p[0] + m.by[0], p[1] + m.by[1]]))), r))) ||
        wipes.some((w) => w.revision < mark.revision && meet(w.rect, r));
      if (stale(wipe) || stale(beside)) return null;
      const paper = paperColor(canvas, beside, rendered);
      if (paper === null) return null;
      wipes.push({ revision: mark.revision, rect: wipe, fill: paper });
      stepOf(mark.revision).wipe.push({ x: wipe[0], y: wipe[1], width: wipe[2] - wipe[0], height: wipe[3] - wipe[1], fill: paper });
      grow(...wipe);
    }
    for (const quad of mark.to) {
      const rect = upright(quad);
      if (!rect) return null;
      paints.set(quadKey(quad), { revision: mark.revision, quad, rect, fill, over: mark.over, line: mark.line });
    }
  }
  const painting = [...paints.values()];
  // 塗る範囲が、後の編集で、かたまりごと送られた：今の場所が違う
  if (painting.some((p) => moving.some((m) => m.revision > p.revision && inside(m.quad, middle(p.quad))))) return null;
  // 別々の編集で塗る範囲が重なる：どちらが上かは、ここでは分からない（同じ編集の中は、描いた順に並んでいる）
  if (painting.some((p, i) => painting.some((q, j) => j > i && q.revision !== p.revision && meet(p.rect, q.rect)))) return null;
  const [paint, over]: [EchoRect[], EchoRect[]] = [[], []];
  for (const p of painting) {
    let [x0, y0, x1, y1] = p.rect;
    // 線は、画素1つの幅より細くは描かれない（pdf.js）
    if (p.line && y1 - y0 < pixel && x1 - x0 >= y1 - y0) [y0, y1] = [(y0 + y1) / 2 - pixel / 2, (y0 + y1) / 2 + pixel / 2];
    else if (p.line && x1 - x0 < pixel) [x0, x1] = [(x0 + x1) / 2 - pixel / 2, (x0 + x1) / 2 + pixel / 2];
    grow(x0 - pixel, y0 - pixel, x1 + pixel, y1 + pixel);
    (p.over ? over : paint).push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0, fill: p.fill });
  }

  pending.forEach((cover, k) => {
    const quad = covers[k]!;
    // 消す色：行の背景。飾りの前の範囲に掛かる行は、その範囲を埋める色（地の色の上の字を、地の色で消さない：
    // 地の色は、埋めてなくなる）
    const [qx0, qy0, qx1, qy1] = [Math.min(...quad.map((p) => p[0])), Math.min(...quad.map((p) => p[1])), Math.max(...quad.map((p) => p[0])), Math.max(...quad.map((p) => p[1]))];
    grow(qx0 - 2, qy0 - 2, qx1 + 2, qy1 + 2);
    if (ground) return; // 行を除いた画なので、塗って消さない
    const fill = wipes.find((w) => w.rect[0] < qx1 && w.rect[2] > qx0 && w.rect[1] < qy1 && w.rect[3] > qy0)?.fill ?? colors[k]!.background;
    const step = stepOf(cover.revision);
    if (!cover.glyphs) {
      step.cover.set(fill, (step.cover.get(fill) ?? "") + `M${quad.map((p) => `${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join("L")}Z`);
      return;
    }
    const glyphs = cover.glyphs;
    const made = madePath(view, glyphs, "", () => {
      let path = "";
      for (const contour of glyphs) {
        path += `M${at(contour[0]!, contour[1]!)}`;
        for (let i = 2; i < contour.length; ) {
          if (contour[i] === 1) {
            path += `L${at(contour[i + 1]!, contour[i + 2]!)}`;
            i += 3;
          } else {
            path += `C${at(contour[i + 1]!, contour[i + 2]!)} ${at(contour[i + 3]!, contour[i + 4]!)} ${at(contour[i + 5]!, contour[i + 6]!)}`;
            i += 7;
          }
        }
        path += "Z";
      }
      return path;
    });
    step.erase.set(fill, (step.erase.get(fill) ?? "") + made);
  });
  // 後ろへ送ったかたまり：表示の座標で、辺が縦横に沿った矩形を、縦か横にだけ移すもの（傾いた行の段落は、描き直しを待つ）。
  // かたまりの矩形は、見えるものを囲む（線は、太さの半分まで）。ページの画では、細い線は画素1つの幅で描かれ
  // （太さのない罫線は、矩形に高さがない）、縁はぼかしで画素の境目まで広がる：画素の半分だけ広げて、外側の画素の
  // 境目にそろえる（そろえないと、罫線が元の所に残る・縁の薄い画素が取り残される）
  for (const m of moving) {
    const quad = m.quad.map(toView);
    let [x0, y0] = [Math.min(...quad.map((p) => p[0])), Math.min(...quad.map((p) => p[1]))];
    let [x1, y1] = [Math.max(...quad.map((p) => p[0])), Math.max(...quad.map((p) => p[1]))];
    if (!quad.every((p) => Math.min(Math.abs(p[0] - x0), Math.abs(p[0] - x1)) < 0.05 && Math.min(Math.abs(p[1] - y0), Math.abs(p[1] - y1)) < 0.05)) return null;
    [x0, y0, x1, y1] = [outward(x0, -1), outward(y0, -1), outward(x1, 1), outward(y1, 1)];
    const [dx, dy] = [a * m.by[0] + c * m.by[1], b * m.by[0] + d * m.by[1]];
    if (Math.abs(dx) > 0.01 && Math.abs(dy) > 0.01) return null;
    grow(Math.min(x0, x0 + dx), Math.min(y0, y0 + dy), Math.max(x1, x1 + dx), Math.max(y1, y1 + dy));
    if (m.stretch?.longer) {
      // 伸ばした図形：跡に、core が選んだ帯（伸ばす図形の辺・地の色のほかに何も見えない所）を横切る画素の1行を
      // 続ける。帯の中ほどの1行が、帯の端のものの縁に掛からないこと：細い線は、画素1つの幅で描かれ、端から画素の
      // 半分まで出る。1行の両側に画素の半分の余りがあるのは、帯が画素 3 つより広いとき。帯がない・狭ければ、
      // 描き直しを待つ
      if (!m.stretch.from) return null;
      const down = Math.abs(dy) > 0.01;
      const from: [number, number, number, number][] = [];
      for (const band of m.stretch.from) {
        const q = band.map(toView);
        const [bx0, by0] = [Math.min(...q.map((p) => p[0])), Math.min(...q.map((p) => p[1]))];
        const [bx1, by1] = [Math.max(...q.map((p) => p[0])), Math.max(...q.map((p) => p[1]))];
        if (!q.every((p) => Math.min(Math.abs(p[0] - bx0), Math.abs(p[0] - bx1)) < 0.05 && Math.min(Math.abs(p[1] - by0), Math.abs(p[1] - by1)) < 0.05)) return null;
        if ((down ? by1 - by0 : bx1 - bx0) < 3 * pixel) return null;
        from.push([bx0, by0, bx1, by1]);
        // 写しに要るのは、帯の中ほどの1行
        const mid = down ? (by0 + by1) / 2 : (bx0 + bx1) / 2;
        if (down) grow(x0, mid - 2 * pixel, x1, mid + 2 * pixel);
        else grow(mid - 2 * pixel, y0, mid + 2 * pixel, y1);
      }
      from.sort((p, q) => (down ? p[0] - q[0] : p[1] - q[1]));
      grow(Math.min(x0, x0 + dx) - pixel, Math.min(y0, y0 + dy) - pixel, Math.max(x1, x1 + dx) + pixel, Math.max(y1, y1 + dy) + pixel);
      stepOf(m.revision).moves.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0, dx, dy, fill: "", trail: "repeat", from });
      continue;
    }
    // 移した後に空く所の背景の色：かたまりの、空く側の縁のすぐ外（上のものとの間の、何もない所）の画から拾う。
    // かたまりの中から拾うと、一緒に移る地の色（蛍光ペンなど）を拾う。打った行の背景とも限らない。一色でなければ、
    // 描き直しを待つ
    const EDGE = 3;
    const strip: Vector[] =
      Math.abs(dy) > 0.01
        ? [[x0, dy > 0 ? y0 - EDGE : y1], [x1, dy > 0 ? y0 : y1 + EDGE]]
        : [[dx > 0 ? x0 - EDGE : x1, y0], [dx > 0 ? x0 : x1 + EDGE, y1]];
    const fill = sampleColors(canvas, [strip], rendered)?.[0];
    if (!fill) return null;
    stepOf(m.revision).moves.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0, dx, dy, fill: fill.background, ...(m.stretch ? { trail: "clear" as const } : {}) });
  }

  // 形の変わった行の字形（塗りの色ごと。色は文書の色、分からなければページの画から拾ったインクの色）
  const byColor = new Map<string, string>();
  const texts: { text: string; transform: string; fill: string }[] = [];
  for (const [element, line, k] of changedAt.flatMap((l) => editor.lines[l]!.elements.map((e, k) => [e, l, k] as const))) {
    if (element.kind !== "cell") continue;
    // 字（写しは、映しで描く行の字を持つ。持っていなければ、確かには描けない）
    const chars = editor.cellChars(line, k);
    if (!chars) return null;
    for (const ch of chars) {
      if (ch.hidden) continue;
      if (ch.renderMode !== 0 || ch.fillAlpha < 1) return null;
      if (isStandIn(ch)) {
        // 字の原点と、1 em の横と上の向き（表示の座標）
        const [ma, mb, mc, md, me, mf] = ch.matrix;
        const o = toView([me, mf]);
        const x = toView([ma + me, mb + mf]);
        const y = toView([mc + me, md + mf]);
        const k = 1 / 100;
        const m = [(x[0] - o[0]) * k, (x[1] - o[1]) * k, -(y[0] - o[0]) * k, -(y[1] - o[1]) * k, o[0], o[1]];
        texts.push({ text: ch.text, transform: `matrix(${m.map((v) => v.toFixed(4)).join(" ")})`, fill: cssColor(ch.fill) ?? "" });
        continue;
      }
      // 画面のページの画は pdf.js が描く：TrueType の字も pdf.js と同じに置く
      const path = editor.outline(ch);
      if (!path) {
        if (ch.text.trim() === "") continue; // 空白：描くものがない
        return null;
      }
      // 同じ字形を同じ所に置く字（続けて打つあいだ、段落の多くの字）は、前に作った path を使う
      const d = madePath(view, path, ch.matrix.join(" "), () => {
        const [ma, mb, mc, md, me, mf] = ch.matrix;
        const at = (x: number, y: number) => {
          const v = toView([ma * x + mc * y + me, mb * x + md * y + mf]);
          return `${v[0].toFixed(2)} ${v[1].toFixed(2)}`;
        };
        let made = "";
        for (const s of path) {
          if (s.op === "move") made += `M${at(s.x, s.y)}`;
          else if (s.op === "line") made += `L${at(s.x, s.y)}`;
          else made += `C${at(s.x1, s.y1)} ${at(s.x2, s.y2)} ${at(s.x, s.y)}`;
        }
        return made;
      });
      const color = cssColor(ch.fill) ?? "";
      byColor.set(color, (byColor.get(color) ?? "") + d);
    }
  }

  // 文書の色の分からない字の色：ページの画のインクの色（消す行から。なければ、描く行の枠から）
  let ink = colors[0]?.ink;
  if (ink === undefined && (byColor.has("") || texts.some((t) => t.fill === ""))) {
    if (ground) return null; // 写真の色から字の色を推測しない
    ink = sampleColors(canvas, changed.slice(0, 1).map((l) => lineQuad(l).map(toView)), rendered)?.[0]?.ink;
    if (ink === undefined) return null;
  }
  const list = (m: Map<string, string>) => [...m].map(([fill, d]) => ({ d, fill }));
  return {
    ground,
    steps: [...steps].sort(([p], [q]) => p - q).map(([, step]) => ({ erase: list(step.erase), cover: list(step.cover), moves: step.moves, wipe: step.wipe })),
    area,
    glyphs: [...byColor].map(([fill, d]) => ({ d, fill: fill || ink! })),
    texts: texts.map((t) => ({ ...t, fill: t.fill || ink! })),
    paint,
    over,
  };
}

/** 点 p が、四角形 quad（順に並んだ4点）の中にあるか */
function inside(quad: readonly Vector[], p: Vector): boolean {
  let sign = 0;
  for (let i = 0; i < quad.length; i++) {
    const [a, b] = [quad[i]!, quad[(i + 1) % quad.length]!];
    const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (cross === 0) continue;
    if (sign !== 0 && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return true;
}

/**
 * ページの画の写し（target。area の所だけを、ページの画と同じ画素の細かさで持つ）に、操作を当てる。
 * source はページの画、width は、ページの枠の幅（CSS px）
 */
export function paintEcho(target: HTMLCanvasElement, source: HTMLCanvasElement, width: number, drawing: EchoDrawing): { left: number; top: number; width: number; height: number } | null {
  try {
    return composite(target, source, width, drawing);
  } catch {
    // 描画面の確保・転写で例外が出たときも、壊れた下地や、その上の字を表示しない。
    return null;
  }
}

function composite(target: HTMLCanvasElement, source: HTMLCanvasElement, width: number, drawing: EchoDrawing) {
  const ratio = source.width / width;
  if (!(ratio > 0) || !Number.isFinite(ratio)) return null;
  // 範囲を、ページの画の画素にそろえる
  const [x0, y0] = [Math.max(0, Math.floor(drawing.area[0] * ratio)), Math.max(0, Math.floor(drawing.area[1] * ratio))];
  const [x1, y1] = [Math.min(source.width, Math.ceil(drawing.area[2] * ratio)), Math.min(source.height, Math.ceil(drawing.area[3] * ratio))];
  if (x1 <= x0 || y1 <= y0) return null;
  if (drawing.ground) {
    [target.width, target.height] = [source.width, source.height];
    const context = target.getContext("2d", { alpha: false, willReadFrequently: true });
    if (!context) return null;
    context.drawImage(drawing.ground, 0, 0);
    const { width, height } = source.getBoundingClientRect();
    return { left: 0, top: 0, width, height };
  }
  [target.width, target.height] = [x1 - x0, y1 - y0];
  const context = target.getContext("2d");
  if (!context) return null;
  context.drawImage(source, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
  let copy: HTMLCanvasElement | null = null;
  for (const step of drawing.steps) {
    // 消す：表示の座標の path を、画素の座標へ
    context.setTransform(ratio, 0, 0, ratio, -x0, -y0);
    context.lineWidth = 1.5;
    context.lineJoin = "round";
    for (const c of step.cover) {
      context.fillStyle = c.fill;
      context.fill(new Path2D(c.d));
    }
    for (const e of step.erase) {
      const path = new Path2D(e.d);
      context.fillStyle = e.fill;
      context.strokeStyle = e.fill;
      context.fill(path);
      context.stroke(path);
    }
    // 飾りの前の範囲を、周りの色で埋める（画素の境目にそろえてある）
    context.setTransform(1, 0, 0, 1, 0, 0);
    for (const w of step.wipe) {
      const [wx, wy] = [Math.round(w.x * ratio) - x0, Math.round(w.y * ratio) - y0];
      context.fillStyle = w.fill;
      context.fillRect(wx, wy, Math.round((w.x + w.width) * ratio) - x0 - wx, Math.round((w.y + w.height) * ratio) - y0 - wy);
    }
    if (step.moves.length === 0) continue;
    // 移す：どのかたまりも、この編集の前の画から取る（移した先が、ほかのかたまりの元の所に重なってもよい）。
    // 画素の境目にそろえる
    context.setTransform(1, 0, 0, 1, 0, 0);
    copy ??= document.createElement("canvas");
    [copy.width, copy.height] = [target.width, target.height];
    const before = copy.getContext("2d");
    if (!before) return null;
    before.drawImage(target, 0, 0);
    const rects = step.moves.map((m) => {
      const [sx, sy] = [Math.round(m.x * ratio) - x0, Math.round(m.y * ratio) - y0];
      const [dx, dy] = [Math.round(m.dx * ratio), Math.round(m.dy * ratio)];
      // 帯：送る向きと直角の範囲（a〜b）と、元にする画素の1行（横へ送るなら1列）の位置（at）
      const from = (m.from ?? []).map(([bx0, by0, bx1, by1]) =>
        dy !== 0
          ? { a: Math.round(bx0 * ratio) - x0, b: Math.round(bx1 * ratio) - x0, at: Math.floor(((by0 + by1) / 2) * ratio) - y0 }
          : { a: Math.round(by0 * ratio) - y0, b: Math.round(by1 * ratio) - y0, at: Math.floor(((bx0 + bx1) / 2) * ratio) - x0 },
      );
      return { sx, sy, w: Math.round((m.x + m.width) * ratio) - x0 - sx, h: Math.round((m.y + m.height) * ratio) - y0 - sy, dx, dy, fill: m.fill, trail: m.trail, from };
    });
    for (const r of rects) {
      // 伸ばした図形の元の所は、跡（下で続ける画）と、移した先で埋まる
      if (r.trail === "repeat") continue;
      context.fillStyle = r.fill;
      if (r.trail === "clear") {
        // 縮めた図形：動いた跡の全体（かたまりの高さより長く動いても、その間も）を、かたまりの先にあった色にする
        const [fx, fy] = [Math.min(r.sx, r.sx + r.dx), Math.min(r.sy, r.sy + r.dy)];
        context.fillRect(fx, fy, Math.max(r.sx, r.sx + r.dx) + r.w - fx, Math.max(r.sy, r.sy + r.dy) + r.h - fy);
      } else context.fillRect(r.sx, r.sy, r.w, r.h);
    }
    // 伸ばした図形：跡に、帯ごとの画素の1行（横へ送るなら1列）を、この編集の前の画（前の字形を消したもの）から
    // 取って続ける。最初と最後の帯は、かたまりの端（外側へ丸めた分）まで
    context.imageSmoothingEnabled = false;
    for (const r of rects) {
      if (r.trail !== "repeat" || r.w <= 0 || r.h <= 0) continue;
      const [lo, hi] = r.dy !== 0 ? [r.sx, r.sx + r.w] : [r.sy, r.sy + r.h];
      r.from.forEach((band, i) => {
        const a = i === 0 ? lo : Math.min(hi, Math.max(lo, band.a));
        const b = i === r.from.length - 1 ? hi : Math.min(hi, Math.max(lo, band.b));
        if (b <= a) return;
        if (r.dy !== 0) context.drawImage(copy!, a, band.at, b - a, 1, a, r.dy > 0 ? r.sy : r.sy + r.h + r.dy, b - a, Math.abs(r.dy));
        else if (r.dx !== 0) context.drawImage(copy!, band.at, a, 1, b - a, r.dx > 0 ? r.sx : r.sx + r.w + r.dx, a, Math.abs(r.dx), b - a);
      });
    }
    context.imageSmoothingEnabled = true;
    for (const r of rects) if (r.w > 0 && r.h > 0) context.drawImage(copy, r.sx, r.sy, r.w, r.h, r.sx + r.dx, r.sy + r.dy, r.w, r.h);
  }
  // 字の下の飾りの、今の範囲を塗る（表示の座標のまま：縁のぼかしは、pdf.js が同じ矩形を塗ったときと同じ）
  context.setTransform(ratio, 0, 0, ratio, -x0, -y0);
  for (const p of drawing.paint) {
    context.fillStyle = p.fill;
    context.fillRect(p.x, p.y, p.width, p.height);
  }
  context.setTransform(1, 0, 0, 1, 0, 0);
  return { left: x0 / ratio, top: y0 / ratio, width: (x1 - x0) / ratio, height: (y1 - y0) / ratio };
}

// 読み出せない描画面は紙の色を推測せず、即時の映しだけを諦める。
function pixels(canvas: HTMLCanvasElement, x: number, y: number, w: number, h: number): Uint8ClampedArray | undefined {
  try {
    return canvas.getContext("2d")?.getImageData(x, y, w, h).data;
  } catch {
    return undefined;
  }
}

/** 同じ版の画素から拾った色を使い回す。手放したページの canvas を残さない。 */
function colorTable<T>() {
  const tables = new WeakMap<HTMLCanvasElement, { rendered: number; colors: Map<string, T | null> }>();
  return (canvas: HTMLCanvasElement, rendered: number) => {
    const known = tables.get(canvas);
    if (known && known.rendered === rendered) return known.colors;
    const colors = new Map<string, T | null>();
    tables.set(canvas, { rendered, colors });
    return colors;
  };
}

const papers = colorTable<string>();

/**
 * 範囲 rect（表示の座標の矩形。core が、周りの色だけが見えると返した所）の、ページの画の色。範囲の縁から
 * PAPER_INSET の内側の画素が、どれも同じ色のときだけ返す：画素が1つも取れない（表示が小さい）・色がそろわない
 * （core の見た配置と、画が違う）なら null
 */
function paperColor(canvas: HTMLCanvasElement | null, rect: readonly [number, number, number, number], rendered: number): string | null {
  if (!canvas) return null;
  const before = papers(canvas, rendered);
  const css = canvas.getBoundingClientRect();
  if (!(css.width > 0 && css.height > 0)) return null;
  const [sx, sy] = [canvas.width / css.width, canvas.height / css.height];
  const [x0, y0] = [Math.max(0, Math.ceil(rect[0] * sx + PAPER_INSET)), Math.max(0, Math.ceil(rect[1] * sy + PAPER_INSET))];
  const [x1, y1] = [Math.min(canvas.width, Math.floor(rect[2] * sx - PAPER_INSET)), Math.min(canvas.height, Math.floor(rect[3] * sy - PAPER_INSET))];
  if (x1 <= x0 || y1 <= y0) return null;
  const key = `${x0},${y0},${x1},${y1}`;
  const known = before.get(key);
  if (known !== undefined) return known;
  const data = pixels(canvas, x0, y0, x1 - x0, y1 - y0);
  let color: string | null = null;
  if (data && data.length >= 4) {
    const same = (i: number) => Math.abs(data[i]! - data[0]!) <= PAPER_SAME && Math.abs(data[i + 1]! - data[1]!) <= PAPER_SAME && Math.abs(data[i + 2]! - data[2]!) <= PAPER_SAME && data[i + 3] === 255;
    let uniform = true;
    for (let i = 0; i < data.length && uniform; i += 4) uniform = same(i);
    if (uniform) color = `rgb(${data[0]},${data[1]},${data[2]})`;
  }
  before.set(key, color);
  return color;
}

/** 紙の色の画素を「同じ色」とみなす、成分ごとの差 */
const PAPER_SAME = 2;
/**
 * 色を読む所の縁から、内側へ空ける画素：すぐ外のもの（飾りそのもの・字・ほかの線）の縁が掛かりうるのは、線の太りの
 * 0.5 画素と、画素の位置のずれの 0.5 画素まで（その先の、画素の境目までを、読まない）
 */
const PAPER_INSET = 1;

type Colors = { background: string; ink: string };

/** 拾った色：同じページの画（同じ版）の同じ範囲なら、拾い直さない（画素を読むのは、打つたびにするには重い） */
const sampled = colorTable<Colors>();

/**
 * 範囲（regions：表示の座標の点の集まり。それぞれを囲む矩形）ごとの、ページの画の背景の色とインクの色。背景が一色で
 * ない範囲は null。画を読めなければ、全体が null。画素は、全部の範囲を囲む矩形を1度に読む
 */
/**
 * 行（ユーザー空間の行の枠。lineQuad）の背景とインクの色を、ページの画から先に読んでおく：キャレットを置いた段落の
 * 行は、打つと消す行になる。最初の1字の映しで画素を読まずに済む（読んだ色は、映しが使うのと同じ範囲で覚える）
 */
export function warmColors(lines: readonly EditableLine[], geometry: PageGeometry): void {
  const [a, b, c, d, e, f] = geometry.toView;
  const toView = (p: Vector): Vector => [a * p[0] + c * p[1] + e, b * p[0] + d * p[1] + f];
  if (geometry.rendered !== null) sampleColors(geometry.canvas(), lines.map((l) => lineQuad(l).map(toView)), geometry.rendered);
}

function sampleColors(canvas: HTMLCanvasElement | null, regions: readonly Vector[][], rendered: number): (Colors | null)[] | null {
  if (!canvas) return null;
  if (regions.length === 0) return [];
  const before = sampled(canvas, rendered);
  const boxes = regions.map((r) => [Math.min(...r.map((p) => p[0])), Math.min(...r.map((p) => p[1])), Math.max(...r.map((p) => p[0])), Math.max(...r.map((p) => p[1]))] as const);
  // 範囲ごとに覚える（続けて打つあいだ、消す行は1つずつ増える：前の範囲を読み直さない）
  const keys = boxes.map((b) => b.map((v) => Math.round(v)).join(","));
  const missing = boxes.filter((_, i) => !before.has(keys[i]!));
  if (missing.length > 0) {
    const read = readColors(canvas, missing);
    if (!read) return null;
    let k = 0;
    boxes.forEach((_, i) => {
      if (!before.has(keys[i]!)) before.set(keys[i]!, read[k++]!);
    });
  }
  return keys.map((k) => before.get(k)!);
}

function readColors(canvas: HTMLCanvasElement, boxes: readonly (readonly [number, number, number, number])[]): (Colors | null)[] | null {
  const css = canvas.getBoundingClientRect();
  if (!(css.width > 0 && css.height > 0)) return null;
  const [sx, sy] = [canvas.width / css.width, canvas.height / css.height];
  const clamp = (b: readonly [number, number, number, number]) =>
    [Math.max(0, Math.floor(b[0] * sx)), Math.max(0, Math.floor(b[1] * sy)), Math.min(canvas.width, Math.ceil(b[2] * sx)), Math.min(canvas.height, Math.ceil(b[3] * sy))] as const;
  const rects = boxes.map(clamp);
  const x0 = Math.min(...rects.map((r) => r[0]));
  const y0 = Math.min(...rects.map((r) => r[1]));
  const x1 = Math.max(...rects.map((r) => r[2]));
  const y1 = Math.max(...rects.map((r) => r[3]));
  if (x1 <= x0 || y1 <= y0) return null;
  const all = pixels(canvas, x0, y0, x1 - x0, y1 - y0);
  if (!all) return null;
  const width = x1 - x0;
  return rects.map((r) => (r[2] > r[0] && r[3] > r[1] ? colorsIn(all, width, r[0] - x0, r[1] - y0, r[2] - x0, r[3] - y0) : null));
}

/**
 * 読んだ画素（all。1行が width 画素）の、矩形 [x0, x1) × [y0, y1) の中の、背景の色とインクの色。色は 16 段に丸めて
 * 数え（段の番号は12ビット）、最も多い段が背景（同じ数なら先に出てきた段）。インクは、背景から十分に離れた画素の
 * うち、最も多い段。どちらも、その段の画素の平均（打つたびに読むので、型付きの表で数え、画素を2度だけ回る）
 */
const allCounts = new Int32Array(4096);
const allFirst = new Int32Array(4096);
const allSums = new Float64Array(4096 * 3);
const farCounts = new Int32Array(4096);
const farFirst = new Int32Array(4096);
function colorsIn(all: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number): Colors | null {
  const total = (x1 - x0) * (y1 - y0);
  /** 最も多い段（同じ数なら先に出てきた段）。なければ -1 */
  const most = (counts: Int32Array, first: Int32Array) => {
    let best = -1;
    for (let k = 0; k < 4096; k++) {
      const n = counts[k]!;
      if (n > 0 && (best < 0 || n > counts[best]! || (n === counts[best]! && first[k]! < first[best]!))) best = k;
    }
    return best;
  };
  const meanOf = (k: number): [number, number, number] => [allSums[k * 3]! / allCounts[k]!, allSums[k * 3 + 1]! / allCounts[k]!, allSums[k * 3 + 2]! / allCounts[k]!];
  // 1度目：すべての画素を段ごとに数え、段ごとの和をとる
  allCounts.fill(0);
  allSums.fill(0);
  let seen = 0;
  for (let y = y0; y < y1; y++) {
    for (let i = (y * width + x0) * 4, end = (y * width + x1) * 4; i < end; i += 4) {
      const [r, g, b] = [all[i]!, all[i + 1]!, all[i + 2]!];
      const k = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      if (allCounts[k] === 0) allFirst[k] = seen++;
      allCounts[k] = allCounts[k]! + 1;
      allSums[k * 3] = allSums[k * 3]! + r;
      allSums[k * 3 + 1] = allSums[k * 3 + 1]! + g;
      allSums[k * 3 + 2] = allSums[k * 3 + 2]! + b;
    }
  }
  const bgKey = most(allCounts, allFirst);
  if (bgKey < 0 || allCounts[bgKey]! / total < UNIFORM) return null;
  const background = meanOf(bgKey);
  // 2度目：背景から十分に離れた画素を、段ごとに数える。インクは、その最も多い段の（すべての画素の）平均
  farCounts.fill(0);
  seen = 0;
  for (let y = y0; y < y1; y++) {
    for (let i = (y * width + x0) * 4, end = (y * width + x1) * 4; i < end; i += 4) {
      const [r, g, b] = [all[i]!, all[i + 1]!, all[i + 2]!];
      if (!(Math.abs(r - background[0]) + Math.abs(g - background[1]) + Math.abs(b - background[2]) > INK_DISTANCE)) continue;
      const k = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      if (farCounts[k] === 0) farFirst[k] = seen++;
      farCounts[k] = farCounts[k]! + 1;
    }
  }
  const inkKey = most(farCounts, farFirst);
  const ink = inkKey >= 0 ? meanOf(inkKey) : ([0, 0, 0] as [number, number, number]);
  const css3 = (v: readonly number[]) => `rgb(${v.map((x) => Math.round(x)).join(",")})`;
  return { background: css3(background), ink: css3(ink) };
}
