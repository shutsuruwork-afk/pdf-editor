// 即時の映し：打った字を、pdf.js の描き直しを待たずに見せる。描き直しが届くまで、ページの画の写しに、編集の順に
// 「前の版の行（段落の組み直しで変わった行も）の字形を背景の色で消す（字形が分からなければ行の枠ごと）・後ろへ
// 送ったかたまりを、画のまま移す」を当て、その上に、今の版の変わった行の字形（core の輪郭：textSpacePath）を描く。
// 描き直しが届けば消える。
// 伸ばした欄・枠（かたまりに stretch の印）は、かたまりが動いた跡に、core が選んだ帯（字のインクのない所。幅ごとに
// 別の所でよい）を横切る画素の1行を続ける（切れ目をまたぐ辺・地の色は、行送りの向きに変わらない：その1行を続けた
// 画が、伸ばした後の画）。縮めたときは、跡の全体を、かたまりの先にあった色にする。
// 確かに描けないとき（字形の分からない書体・塗り以外の描き方・背景が一色でない・傾いたかたまり）は何も描かず、
// 描き直しを待つ。
import { textSpacePath, type PageEditor, type Vector } from "@pdf-editor/core";
import type { PageGeometry } from "../view/PdfView";
import { lineKey, lineQuad, type Echo } from "./session";

/** ページの画の写しに当てる操作：1つの編集のぶん。消してから、移す */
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
}

export interface EchoDrawing {
  /** 操作（古い順） */
  readonly steps: readonly EchoStep[];
  /** 操作の当たる範囲（表示の座標の [x0, y0, x1, y1]）：ここにだけ、ページの画の写しを重ねる */
  readonly area: readonly [number, number, number, number];
  /** 字形（SVG の path の d）を、塗りの色ごとに */
  readonly glyphs: readonly { readonly d: string; readonly fill: string }[];
}

/** 背景とみなす色が、隠す枠の画素のうちこれだけを占めていなければ、背景が一色でないとして描かない */
const UNIFORM = 0.5;
/** インクとみなす、背景からの色の隔たり（RGB の差の和） */
const INK_DISTANCE = 120;

/** 消す字形の path（表示の座標）。打つたびに作り直さない（行の数だけ手間が増える） */
const erasePaths = new WeakMap<object, { view: string; d: string }>();

export function drawEcho(editor: PageEditor, echo: Echo, geometry: PageGeometry): EchoDrawing | null {
  const rendered = geometry.rendered;
  // ページの画が、基準の版より古い（取り消しのあとなど）：画と基準が合わないので、描き直しを待つ
  if (rendered === null || rendered < echo.since) return null;
  // ページの画にある（画の版より前にその形になり、後でなくなった）前の字だけを消す
  const pending = echo.covers.filter((c) => c.born <= rendered && c.revision > rendered);
  const moving = echo.moves.filter((m) => m.revision > rendered);
  // 今の版の、ページの画にない行（画の版より後に、今の形になった）。かたまりごと移っただけの行は、画の中で移す
  const changed = editor.lines.filter((l) => (echo.fresh.get(lineKey(l)) ?? -1) > rendered);
  if (pending.length === 0 && moving.length === 0 && changed.length === 0) return null;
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
  const steps = new Map<number, { erase: Map<string, string>; cover: Map<string, string>; moves: EchoStep["moves"][number][] }>();
  const stepOf = (revision: number) => {
    let step = steps.get(revision);
    if (!step) steps.set(revision, (step = { erase: new Map(), cover: new Map(), moves: [] }));
    return step;
  };
  // 背景の色：消す行ごとに、その枠の画から（地の色のある行と、ない行が混ざっていてもよい）。一色でない行があれば、
  // 描き直しを待つ。インクの色（文書の色が分からない字に使う）は、最初の行のもの
  const canvas = geometry.canvas();
  const colors = sampleColors(canvas, covers, rendered);
  if (!colors || colors.some((c) => c === null)) return null;
  pending.forEach((cover, k) => {
    const quad = covers[k]!;
    const fill = colors[k]!.background;
    grow(Math.min(...quad.map((p) => p[0])) - 2, Math.min(...quad.map((p) => p[1])) - 2, Math.max(...quad.map((p) => p[0])) + 2, Math.max(...quad.map((p) => p[1])) + 2);
    const step = stepOf(cover.revision);
    if (!cover.glyphs) {
      step.cover.set(fill, (step.cover.get(fill) ?? "") + `M${quad.map((p) => `${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join("L")}Z`);
      return;
    }
    let made = erasePaths.get(cover);
    if (!made || made.view !== view) {
      let path = "";
      for (const contour of cover.glyphs) {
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
      erasePaths.set(cover, (made = { view, d: path }));
    }
    step.erase.set(fill, (step.erase.get(fill) ?? "") + made.d);
  });
  // 後ろへ送ったかたまり：表示の座標で、辺が縦横に沿った矩形を、縦か横にだけ移すもの（傾いた行の段落は、描き直しを待つ）。
  // かたまりの矩形は、見えるものを囲む（線は、太さの半分まで）。ページの画では、細い線は画素1つの幅で描かれ
  // （太さのない罫線は、矩形に高さがない）、縁はぼかしで画素の境目まで広がる：画素の半分だけ広げて、外側の画素の
  // 境目にそろえる（そろえないと、罫線が元の所に残る・縁の薄い画素が取り残される）
  const pixel = canvas && canvas.width > 0 && canvas.clientWidth > 0 ? canvas.clientWidth / canvas.width : 1;
  const outward = (v: number, side: -1 | 1) => (side < 0 ? Math.floor(v / pixel - 0.5) : Math.ceil(v / pixel + 0.5)) * pixel;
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
  for (const element of changed.flatMap((l) => l.elements)) {
    if (element.kind !== "cell") continue;
    for (const i of element.chars) {
      const ch = editor.text.chars[i]!;
      if (ch.hidden) continue;
      if (ch.renderMode !== 0 || ch.fillAlpha < 1) return null;
      // 画面のページの画は pdf.js が描く：TrueType の字も pdf.js と同じに置く
      const path = textSpacePath(ch.font, ch.glyph, "glyf");
      if (!path) {
        if (ch.text.trim() === "") continue; // 空白：描くものがない
        return null;
      }
      const [ma, mb, mc, md, me, mf] = ch.matrix;
      const at = (x: number, y: number) => {
        const v = toView([ma * x + mc * y + me, mb * x + md * y + mf]);
        return `${v[0].toFixed(2)} ${v[1].toFixed(2)}`;
      };
      let d = "";
      for (const s of path) {
        if (s.op === "move") d += `M${at(s.x, s.y)}`;
        else if (s.op === "line") d += `L${at(s.x, s.y)}`;
        else d += `C${at(s.x1, s.y1)} ${at(s.x2, s.y2)} ${at(s.x, s.y)}`;
      }
      const color = cssColor(ch.fill) ?? "";
      byColor.set(color, (byColor.get(color) ?? "") + d);
    }
  }

  // 文書の色の分からない字の色：ページの画のインクの色（消す行から。なければ、描く行の枠から）
  let ink = colors[0]?.ink;
  if (ink === undefined && byColor.has("")) {
    ink = sampleColors(canvas, changed.slice(0, 1).map((l) => lineQuad(l).map(toView)), rendered)?.[0]?.ink;
    if (ink === undefined) return null;
  }
  const list = (m: Map<string, string>) => [...m].map(([fill, d]) => ({ d, fill }));
  return {
    steps: [...steps].sort(([p], [q]) => p - q).map(([, step]) => ({ erase: list(step.erase), cover: list(step.cover), moves: step.moves })),
    area,
    glyphs: [...byColor].map(([fill, d]) => ({ d, fill: fill || ink! })),
  };
}

/**
 * ページの画の写し（target。area の所だけを、ページの画と同じ画素の細かさで持つ）に、操作を当てる。
 * source はページの画、width は、ページの枠の幅（CSS px）
 */
export function paintEcho(target: HTMLCanvasElement, source: HTMLCanvasElement, width: number, drawing: EchoDrawing): { left: number; top: number; width: number; height: number } | null {
  const ratio = source.width / width;
  if (!(ratio > 0) || !Number.isFinite(ratio)) return null;
  // 範囲を、ページの画の画素にそろえる
  const [x0, y0] = [Math.max(0, Math.floor(drawing.area[0] * ratio)), Math.max(0, Math.floor(drawing.area[1] * ratio))];
  const [x1, y1] = [Math.min(source.width, Math.ceil(drawing.area[2] * ratio)), Math.min(source.height, Math.ceil(drawing.area[3] * ratio))];
  if (x1 <= x0 || y1 <= y0) return null;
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
    if (step.moves.length === 0) continue;
    // 移す：どのかたまりも、この編集の前の画から取る（移した先が、ほかのかたまりの元の所に重なってもよい）。
    // 画素の境目にそろえる
    context.setTransform(1, 0, 0, 1, 0, 0);
    copy ??= document.createElement("canvas");
    [copy.width, copy.height] = [target.width, target.height];
    copy.getContext("2d")!.drawImage(target, 0, 0);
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
  context.setTransform(1, 0, 0, 1, 0, 0);
  return { left: x0 / ratio, top: y0 / ratio, width: (x1 - x0) / ratio, height: (y1 - y0) / ratio };
}

/** 字の塗りの色（デバイスの色空間と、成分の数で同じに読める ICC・Cal の色空間）。ほかは null（ページの画から拾う） */
function cssColor(color: { readonly space: string; readonly values: readonly number[] }): string | null {
  const v = color.values.map((x) => Math.min(1, Math.max(0, x)));
  const rgb = (r: number, g: number, b: number) => `rgb(${[r, g, b].map((x) => Math.round(x * 255)).join(",")})`;
  const gray = ["DeviceGray", "CalGray"].includes(color.space) || (color.space === "ICCBased" && v.length === 1);
  const rgbSpace = ["DeviceRGB", "CalRGB"].includes(color.space) || (color.space === "ICCBased" && v.length === 3);
  const cmyk = color.space === "DeviceCMYK" || (color.space === "ICCBased" && v.length === 4);
  if (gray && v.length === 1) return rgb(v[0]!, v[0]!, v[0]!);
  if (rgbSpace && v.length === 3) return rgb(v[0]!, v[1]!, v[2]!);
  if (cmyk && v.length === 4) return rgb((1 - v[0]!) * (1 - v[3]!), (1 - v[1]!) * (1 - v[3]!), (1 - v[2]!) * (1 - v[3]!));
  return null;
}

type Colors = { background: string; ink: string };

/** 拾った色：同じページの画（同じ版）の同じ範囲なら、拾い直さない（画素を読むのは、打つたびにするには重い） */
let sampledBefore: { canvas: HTMLCanvasElement; rendered: number; colors: Map<string, (Colors | null)[] | null> } | null = null;

/**
 * 範囲（regions：表示の座標の点の集まり。それぞれを囲む矩形）ごとの、ページの画の背景の色とインクの色。背景が一色で
 * ない範囲は null。画を読めなければ、全体が null。画素は、全部の範囲を囲む矩形を1度に読む
 */
function sampleColors(canvas: HTMLCanvasElement | null, regions: readonly Vector[][], rendered: number): (Colors | null)[] | null {
  if (!canvas) return null;
  if (regions.length === 0) return [];
  if (!sampledBefore || sampledBefore.canvas !== canvas || sampledBefore.rendered !== rendered) sampledBefore = { canvas, rendered, colors: new Map() };
  const boxes = regions.map((r) => [Math.min(...r.map((p) => p[0])), Math.min(...r.map((p) => p[1])), Math.max(...r.map((p) => p[0])), Math.max(...r.map((p) => p[1]))] as const);
  const key = boxes.map((b) => b.map((v) => Math.round(v)).join(",")).join(";");
  let colors = sampledBefore.colors.get(key);
  if (colors === undefined) sampledBefore.colors.set(key, (colors = readColors(canvas, boxes)));
  return colors;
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
  const context = canvas.getContext("2d");
  if (!context) return null;
  const all = context.getImageData(x0, y0, x1 - x0, y1 - y0).data;
  const width = x1 - x0;
  return rects.map((r) => (r[2] > r[0] && r[3] > r[1] ? colorsIn(all, width, r[0] - x0, r[1] - y0, r[2] - x0, r[3] - y0) : null));
}

/** 読んだ画素（all。1行が width 画素）の、矩形 [x0, x1) × [y0, y1) の中の、背景の色とインクの色 */
function colorsIn(all: Uint8ClampedArray, width: number, x0: number, y0: number, x1: number, y1: number): Colors | null {
  const data = new Uint8ClampedArray((x1 - x0) * (y1 - y0) * 4);
  for (let y = y0; y < y1; y++) data.set(all.subarray((y * width + x0) * 4, (y * width + x1) * 4), (y - y0) * (x1 - x0) * 4);
  // 色を 16 段に丸めて数える
  const counts = new Map<number, number>();
  const total = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    const key = ((data[i]! >> 4) << 8) | ((data[i + 1]! >> 4) << 4) | (data[i + 2]! >> 4);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let [bgKey, bgCount] = [-1, 0];
  for (const [k, n] of counts) if (n > bgCount) [bgKey, bgCount] = [k, n];
  if (bgCount / total < UNIFORM) return null;
  // 背景：その段の画素の平均。インク：背景から十分に離れた画素のうち、最も多い段の平均
  const mean = (match: (r: number, g: number, b: number) => boolean): [number, number, number] | null => {
    let [r, g, b, n] = [0, 0, 0, 0];
    for (let i = 0; i < data.length; i += 4) {
      if (!match(data[i]!, data[i + 1]!, data[i + 2]!)) continue;
      [r, g, b, n] = [r + data[i]!, g + data[i + 1]!, b + data[i + 2]!, n + 1];
    }
    return n > 0 ? [r / n, g / n, b / n] : null;
  };
  const bucket = (r: number, g: number, b: number) => ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
  const background = mean((r, g, b) => bucket(r, g, b) === bgKey)!;
  const far = (r: number, g: number, b: number) => Math.abs(r - background[0]) + Math.abs(g - background[1]) + Math.abs(b - background[2]) > INK_DISTANCE;
  const inkCounts = new Map<number, number>();
  for (let i = 0; i < data.length; i += 4) {
    if (!far(data[i]!, data[i + 1]!, data[i + 2]!)) continue;
    const k = bucket(data[i]!, data[i + 1]!, data[i + 2]!);
    inkCounts.set(k, (inkCounts.get(k) ?? 0) + 1);
  }
  let [inkKey, inkCount] = [-1, 0];
  for (const [k, n] of inkCounts) if (n > inkCount) [inkKey, inkCount] = [k, n];
  const ink = inkKey >= 0 ? mean((r, g, b) => bucket(r, g, b) === inkKey)! : ([0, 0, 0] as [number, number, number]);
  const css3 = (v: readonly number[]) => `rgb(${v.map((x) => Math.round(x)).join(",")})`;
  return { background: css3(background), ink: css3(ink) };
}
