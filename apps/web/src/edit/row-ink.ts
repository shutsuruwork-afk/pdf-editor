// 単純な一行の即時表示。最終の描き直しは常に保存と同じ書き出しを pdf.js で行う。
// 白紙に字だけで、既にある字を同じ大きさ・色・行で使う場合に限る。変更前の行を同じ画素の
// 格子に描き、元の紙面と全画素で照合する。画面の側で送りや改行を決めない。
import type { PathSegment, Vector, ViewChar } from "@pdf-editor/core";
import { MAX_PROOF_PIXELS } from "../view/ground";
import type { PageGeometry } from "../view/PdfView";
import type { PageView } from "./client";
import { exactColor } from "./color";
import { lineQuad } from "./lines";

interface Outline {
  path: Path2D;
  bounds: [number, number, number, number];
}

interface Glyph {
  outline: Outline;
  advance: number;
  matrix: ViewChar["matrix"];
}

interface Row {
  glyphs: Glyph[];
  color: string;
  size: number;
}

interface Basis {
  row: Row;
  single: boolean;
  otherRows: PageView["otherRows"];
  line: number;
  quad: readonly Vector[];
  rendered: number;
  view: PageGeometry["toView"];
  ratio: number;
  box: { x: number; y: number; w: number; h: number };
}

export interface RowInk {
  basis: Basis;
  source: HTMLCanvasElement;
  row: Row;
  area: { left: number; top: number; width: number; height: number };
  width: number;
  height: number;
}

// 独立した一行か、ほかの行を照合できる紙面なら、後の打鍵の分も一緒に確かめる。広くても元の読取上限まで。
const BAND_PIXELS = 100_000;
const EXTRA_EM = 8;
const paths = new WeakMap<readonly PathSegment[], Outline>();
const bases = new WeakMap<HTMLCanvasElement, Basis>();
const painted = new WeakMap<HTMLCanvasElement, RowInk>();

// pdf.js（Commands.getPath）は、文字空間での座標を、使える環境では半精度で渡す。
// 例：2048単位の書体の 1368.5 は、半精度なら 1368。以後の描画だけ合わせても字の縁が違う。
const point = "Float16Array" in globalThis && "f16round" in Math && typeof Math.f16round === "function"
  ? Math.f16round as typeof Math.fround : Math.fround;

/** もとが2次の曲線は、両端から求めた制御点が一致する。3次と同じ曲線でも、画素に落とす時の
 * 丸めが違う。2次は2次のまま、文字空間で一度だけ作る（core の toCubic の逆）。 */
function outline(segments: readonly PathSegment[]): Outline {
  const known = paths.get(segments);
  if (known) return known;
  const path = new Path2D();
  let x = 0, y = 0, startX = 0, startY = 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const include = (rawX: number, rawY: number): [number, number] => {
    const u = point(rawX), v = point(rawY);
    x0 = Math.min(x0, u);
    y0 = Math.min(y0, v);
    x1 = Math.max(x1, u);
    y1 = Math.max(y1, v);
    return [u, v];
  };
  // 最後の直線は core では暗黙。紙面と同様、閉じる点まで明示的に引く。
  const finish = () => {
    if (x !== startX || y !== startY) path.lineTo(point(startX), point(startY));
  };
  for (const s of segments) {
    if (s.op === "move") {
      finish();
      startX = s.x;
      startY = s.y;
      path.moveTo(...include(s.x, s.y));
    } else if (s.op === "line") path.lineTo(...include(s.x, s.y));
    else {
      const cx = x + 1.5 * (s.x1 - x), cy = y + 1.5 * (s.y1 - y);
      const dx = s.x + 1.5 * (s.x2 - s.x), dy = s.y + 1.5 * (s.y2 - s.y);
      if (Math.abs(cx - dx) < 1e-12 && Math.abs(cy - dy) < 1e-12) {
        path.quadraticCurveTo(...include(cx, cy), ...include(s.x, s.y));
      } else {
        path.bezierCurveTo(...include(s.x1, s.y1), ...include(s.x2, s.y2), ...include(s.x, s.y));
      }
    }
    x = s.x;
    y = s.y;
  }
  finish();
  path.closePath();
  const made: Outline = { path, bounds: [x0, y0, x1, y1] };
  paths.set(segments, made);
  return made;
}

function rowOf(editor: PageView, index: number): Row | null {
  const line = editor.lines[index];
  if ((editor.surface !== "single" && editor.surface !== "text") || !line || line.locked || line.direction[0] !== 1 || line.direction[1] !== 0 ||
      line.normal[0] !== 0 || line.normal[1] !== -1 || !line.elements.length || line.elements.length > 96) return null;
  const glyphs: Glyph[] = [];
  let size = 0, color = "";
  for (const [i, cell] of line.elements.entries()) {
    if (cell.kind !== "cell") return null;
    const chars = editor.cellChars(index, i);
    if (chars?.length !== 1) return null;
    const ch = chars[0]!;
    if (ch.hidden || ch.renderMode !== 0 || ch.fillAlpha !== 1) return null;
    const [a, b, c, d, x, y] = ch.matrix;
    // 横書き、正の送り。同じ基準線、同じ大きさ。描く位置には、編集の写しの値をそのまま使う。
    if (b || c || a !== d || a < 4 || !Number.isInteger(a) || !Number.isFinite(x) || (!i && !Number.isInteger(x * 2)) || !Number.isInteger(y * 2)) return null;
    if (i) {
      const prev = glyphs[i - 1]!.matrix;
      if (a !== size || y !== prev[5] || x <= prev[4] || x - prev[4] > size) return null;
    }
    const fill = exactColor(ch.fill);
    if (!fill || (i && color !== fill)) return null;
    const segments = editor.outline(ch);
    if (!segments || (!segments.length && ch.text !== " ")) return null;
    color = fill;
    size = a;
    glyphs.push({ outline: outline(segments), advance: cell.advance, matrix: ch.matrix });
  }
  return { glyphs, color, size };
}

/** 線分も曲線も制御点が囲む範囲に収まる。消す字・入れる字とも、照合する範囲と縁の余白から出さない。 */
function fits({ box, view: [a, b, c, d, e, f], ratio }: Basis, row: Row): boolean {
  return row.glyphs.every(({ matrix: [, , , , x, y], outline: { bounds: [u, v, w, h] } }) => {
    if (w < u || h < v) return true; // 輪郭のない空白
    // 紙の回転は直角の整数倍。対角の二点を移せば、向きが変わっても左右・上下の端が分かる。
    const x0 = x + row.size * u, x1 = x + row.size * w;
    const y0 = y + row.size * v, y1 = y + row.size * h;
    const left = (a * x0 + c * y0 + e) * ratio, right = (a * x1 + c * y1 + e) * ratio;
    const top = (b * x0 + d * y0 + f) * ratio, bottom = (b * x1 + d * y1 + f) * ratio;
    return Math.min(left, right) >= box.x + 2 && Math.max(left, right) <= box.x + box.w - 2 &&
      Math.min(top, bottom) >= box.y + 2 && Math.max(top, bottom) <= box.y + box.h - 2;
  });
}

function paint(canvas: HTMLCanvasElement, basis: Basis, row: Row): CanvasRenderingContext2D | null {
  // pdf.js と同じ不透明な面。透明な canvas は、白く埋めてもブラウザが縮めるときの補間が異なる。
  const ctx = canvas.getContext("2d", { alpha: false, willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = row.color;
  const [a, b, c, d, e, f] = basis.view;
  const r = basis.ratio;
  // 行の始まり、その中の字の位置の順に移す。紙面と同じ順でないと、縮めたときの丸めが違う。
  const [, , , , left, baseline] = row.glyphs[0]!.matrix;
  ctx.setTransform(a * r, b * r, c * r, d * r, e * r, f * r);
  ctx.translate(left, baseline);
  // pdf.js の CanvasGraphics.setFont と同じく、16〜100 の範囲の字に対し、倍率を別に当てる。
  // 先に積を求めると、特に縮小時、小さい字の縁で差が出る。
  const size = Math.min(100, Math.max(16, row.size));
  const scale = row.size / size;
  ctx.scale(1, -1);
  if (scale !== 1) ctx.scale(scale, scale);
  for (const glyph of row.glyphs) {
    ctx.save();
    ctx.translate((glyph.matrix[4] - left) / scale, 0);
    ctx.scale(size, -size);
    ctx.fill(glyph.outline.path);
    ctx.restore();
  }
  ctx.resetTransform();
  return ctx;
}

/** 手の空いた所で、一行と次の字の入るところを確かめる。大きい用紙は全体の写しを作らない。 */
export function prepareRow(editor: PageView, line: number, geometry: PageGeometry): void {
  const source = geometry.canvas();
  const [a, b, c, d, e, f] = geometry.toView;
  const ratio = window.devicePixelRatio || 1;
  const upright = a !== 0 && !b && !c && d === -a;
  const turned = b !== 0 && !a && !d && b === c;
  if ((editor.surface !== "single" && editor.surface !== "text") || !source || source.width * source.height > MAX_PROOF_PIXELS || geometry.rendered === null ||
      (!upright && !turned) || !Number.isInteger(ratio)) return;
  try {
    const row = rowOf(editor, line);
    if (!row || (editor.surface === "text" && row.size * Math.hypot(a, b) * ratio < 4)) return;
    const quad = lineQuad(editor.lines[line]!);
    const xs = quad.map(([u, v]) => (u * a + v * c + e) * ratio);
    const ys = quad.map(([u, v]) => (u * b + v * d + f) * ratio);
    const area = (em: number) => {
      const dx = row.size * a * ratio * em, dy = row.size * b * ratio * em;
      const x = Math.max(0, Math.floor(Math.min(...xs) + Math.min(0, dx)) - 2);
      const y = Math.max(0, Math.floor(Math.min(...ys) + Math.min(0, dy)) - 2);
      const w = Math.min(source.width, Math.ceil(Math.max(...xs) + Math.max(0, dx)) + 2) - x;
      const h = Math.min(source.height, Math.ceil(Math.max(...ys) + Math.max(0, dy)) + 2) - y;
      return { x, y, w, h };
    };
    const single = editor.surface === "single";
    let box = area(single || editor.otherRows ? EXTRA_EM : 1);
    if (box.w * box.h > BAND_PIXELS) box = area(1);
    const basis = { row, single, otherRows: editor.otherRows, line, quad, ratio, view: geometry.toView, rendered: geometry.rendered, box };
    const { x, y, w, h } = box;
    if (w <= 0 || h <= 0 || w * h > BAND_PIXELS || !fits(basis, row)) return;
    const test = document.createElement("canvas");
    test.width = source.width;
    test.height = source.height;
    const ctx = paint(test, basis, row);
    const original = source.getContext("2d");
    if (!ctx || !original) return;
    const proposed = new Uint32Array(ctx.getImageData(x, y, w, h).data.buffer);
    const actual = new Uint32Array(original.getImageData(x, y, w, h).data.buffer);
    let printed = false;
    for (let i = 0; i < actual.length; i++) {
      if (actual[i] !== proposed[i]) return;
      if (actual[i] !== 0xffffffff) printed = true;
    }
    if (printed) bases.set(source, basis);
  } catch {
    // 一時的な描画面の確保や画素の読み出しができなくても、入力と本来の描き直しを妨げない。
  }
}

function oneChange(old: Glyph[], next: Glyph[], edits: number): boolean {
  if (old.length === next.length || old[0]!.matrix[4] !== next[0]!.matrix[4] || old[0]!.matrix[5] !== next[0]!.matrix[5]) return false;
  const [short, long] = old.length < next.length ? [old, next] : [next, old];
  let cut = 0;
  while (cut < short.length && short[cut]!.outline === long[cut]!.outline && short[cut]!.matrix[4] === long[cut]!.matrix[4]) cut++;
  const added = long[cut]!;
  if (!old.some((g) => g.outline === added.outline)) return false;
  // 文字列を続けて入れたときも、前の映しを継ぎ合わせず、紙面の確定画から毎回確かめる。
  // 版ごとに1字増え、もとの行を動かさず、同じ行にあった字と送りで行末を伸ばした場合だけ。
  if (long.length > short.length + 1) {
    if (short !== old || cut !== short.length || edits !== long.length - short.length) return false;
    return long.slice(cut).every((g, i) => {
      const prev = long[cut + i - 1]!;
      return g.advance > 0 && old.some((known) => g.outline === known.outline && g.advance === known.advance) &&
        Math.abs(g.matrix[4] - (prev.matrix[4] + prev.advance)) < 1e-10;
    });
  }
  if (cut === short.length) return true;
  const shift = long[cut + 1]!.matrix[4] - added.matrix[4];
  // 同じ送りを順に足した浮動小数の端数だけ許す（描く座標の丸めには使わない）。
  return short.slice(cut).every((g, i) => {
    const moved = long[cut + i + 1]!;
    return g.outline === moved.outline && Math.abs(moved.matrix[4] - (g.matrix[4] + shift)) < 1e-10;
  });
}

export function rowInk(editor: PageView, line: number, quad: readonly Vector[] | null, geometry: PageGeometry, edits = 0): RowInk | null {
  const source = geometry.canvas();
  if ((editor.surface !== "single" && editor.surface !== "text") || !source) return null;
  const basis = bases.get(source);
  if (!basis || basis.line !== line || basis.rendered !== geometry.rendered || basis.ratio !== (window.devicePixelRatio || 1) ||
      !basis.view.every((v, i) => geometry.toView[i] === v)) return null;
  // 行の外を同じと証明できないときは、履歴も、続けて打った複数の版も先に映さない。
  const other = editor.otherRows;
  const independent = basis.single || editor.surface === "single" ? basis.single && editor.surface === "single" && line === 0 :
    !!other && !!basis.otherRows && other[0] === line && other.length === basis.otherRows.length && basis.otherRows.every((v, i) => v === other[i]);
  if (quad) {
    if (quad.length !== basis.quad.length || !quad.every(([u, v], i) => basis.quad[i]![0] === u && basis.quad[i]![1] === v)) return null;
  } else if (!independent) return null;
  const row = rowOf(editor, line);
  if (!row || row.color !== basis.row.color || row.size !== basis.row.size || !fits(basis, row) ||
      !oneChange(basis.row.glyphs, row.glyphs, quad && independent ? edits : 0)) return null;
  const { width, height } = source.getBoundingClientRect();
  if (Math.round(width * basis.ratio) !== source.width || Math.round(height * basis.ratio) !== source.height) return null;
  const { x, y, w, h } = basis.box;
  const scaleX = width / source.width, scaleY = height / source.height;
  return { source, basis, row, width, height, area: { left: x * scaleX, top: y * scaleY, width: w * scaleX, height: h * scaleY } };
}

/** 次を待つ間だけ、同じ原画の上で最後の確定行を残せるか。 */
export function samePaper(ink: RowInk, geometry: PageGeometry, revision: number): boolean {
  const { source, basis } = ink;
  if (geometry.rendered !== basis.rendered || basis.rendered >= revision || geometry.canvas() !== source ||
      basis.ratio !== (window.devicePixelRatio || 1) || !basis.view.every((v, i) => geometry.toView[i] === v)) return false;
  const { width, height } = source.getBoundingClientRect();
  return width === ink.width && height === ink.height && Math.round(width * basis.ratio) === source.width && Math.round(height * basis.ratio) === source.height;
}

export function paintRow(target: HTMLCanvasElement, ink: RowInk): boolean {
  try {
    // 同じ面で、予測した字形も置き方も全部その通りなら、確定の知らせで同じものを塗り直さない。
    const previous = painted.get(target);
    const glyphs = ink.row.glyphs;
    if (previous?.basis === ink.basis && previous.row.glyphs.length === glyphs.length &&
        glyphs.every((g, i) => {
          const old = previous.row.glyphs[i]!;
          return old.outline === g.outline && old.matrix[4] === g.matrix[4];
        })) return true;
    painted.delete(target);
    target.width = ink.source.width;
    target.height = ink.source.height;
    if (!paint(target, ink.basis, ink.row)) return false;
    painted.set(target, ink);
    return true;
  } catch {
    return false;
  }
}
