// 即時の映し：打った字を、pdf.js の描き直しを待たずに見せる。描き直しが届くまで、前の版の行（ページの画に見えて
// いるもの。段落の組み直しで動いた行も）の字形を背景の色で消し（字形が分からなければ行の枠ごと隠す）、今の版の行の
// 字形（core の輪郭：textSpacePath）を描く。描き直しが届けば消える。
// 確かに描けないとき（字形の分からない書体・塗り以外の描き方・背景が一色でない）は何も描かず、描き直しを待つ。
import { textSpacePath, type PageEditor, type Vector } from "@pdf-editor/core";
import type { PageGeometry } from "../view/PdfView";
import { lineKey, type Echo } from "./session";

export interface EchoDrawing {
  /** 隠す枠（表示の座標の "x,y x,y …"）。前の字形が分からない行だけ */
  readonly covers: readonly string[];
  /** 隠す前の字形（SVG の path の d。背景の色で、縁のぼかしのぶん太らせて塗る） */
  readonly erase: string;
  /** 字形（SVG の path の d）を、塗りの色ごとに */
  readonly glyphs: readonly { readonly d: string; readonly fill: string }[];
  readonly background: string;
}

/** 背景とみなす色が、隠す枠の画素のうちこれだけを占めていなければ、背景が一色でないとして描かない */
const UNIFORM = 0.5;
/** インクとみなす、背景からの色の隔たり（RGB の差の和） */
const INK_DISTANCE = 120;

export function drawEcho(editor: PageEditor, echo: Echo, geometry: PageGeometry): EchoDrawing | null {
  const rendered = geometry.rendered;
  if (rendered === null) return null;
  const pending = echo.covers.filter((c) => c.revision > rendered);
  if (pending.length === 0) return null;
  const [a, b, c, d, e, f] = geometry.toView;
  const toView = (p: Vector): Vector => [a * p[0] + c * p[1] + e, b * p[0] + d * p[1] + f];
  const covers = pending.map((cover) => cover.quad.map(toView));
  const at = (x: number, y: number) => {
    const v = toView([x, y]);
    return `${v[0].toFixed(2)} ${v[1].toFixed(2)}`;
  };
  let erase = "";
  for (const cover of pending) {
    for (const contour of cover.glyphs ?? []) {
      erase += `M${at(contour[0]!, contour[1]!)}`;
      for (let i = 2; i < contour.length; ) {
        if (contour[i] === 1) {
          erase += `L${at(contour[i + 1]!, contour[i + 2]!)}`;
          i += 3;
        } else {
          erase += `C${at(contour[i + 1]!, contour[i + 2]!)} ${at(contour[i + 3]!, contour[i + 4]!)} ${at(contour[i + 5]!, contour[i + 6]!)}`;
          i += 7;
        }
      }
      erase += "Z";
    }
  }

  // 今の版の、形の変わった行の字形（塗りの色ごと。色は文書の色、分からなければページの画から拾ったインクの色）
  const byColor = new Map<string, string>();
  for (const element of editor.lines.filter((l) => !echo.base.has(lineKey(l))).flatMap((l) => l.elements)) {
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

  const colors = sampleColors(geometry.canvas(), covers);
  if (!colors) return null;
  return {
    covers: covers.filter((_, i) => !pending[i]!.glyphs).map((q) => q.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(" ")),
    erase,
    glyphs: [...byColor].map(([fill, d]) => ({ d, fill: fill || colors.ink })),
    background: colors.background,
  };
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

/** 隠す枠の中の、ページの画の背景の色とインクの色。背景が一色でなければ null */
function sampleColors(canvas: HTMLCanvasElement | null, covers: readonly Vector[][]): { background: string; ink: string } | null {
  if (!canvas) return null;
  const css = canvas.getBoundingClientRect();
  if (!(css.width > 0 && css.height > 0)) return null;
  const [sx, sy] = [canvas.width / css.width, canvas.height / css.height];
  const xs = covers.flat().map((p) => p[0]);
  const ys = covers.flat().map((p) => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs) * sx));
  const y0 = Math.max(0, Math.floor(Math.min(...ys) * sy));
  const x1 = Math.min(canvas.width, Math.ceil(Math.max(...xs) * sx));
  const y1 = Math.min(canvas.height, Math.ceil(Math.max(...ys) * sy));
  if (x1 <= x0 || y1 <= y0) return null;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const data = context.getImageData(x0, y0, x1 - x0, y1 - y0).data;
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
