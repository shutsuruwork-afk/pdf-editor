// 単純な一行の即時表示。最終の描き直しは常に保存と同じ書き出しを pdf.js で行う。
// 白紙に字だけで、既にある字を同じ大きさ・色・行で使う場合に限る。変更前の行を同じ画素の
// 格子に描き、元の紙面と全画素で照合する。画面の側で送りや改行を決めない。
// 字の後ろに画像・図のある行（surface が behind）は、白紙の代わりに、行の字を除いたページを pdf.js で描いた画
// （下地。backdrop.ts と PageGeometry.drawAlike）を帯の背景にして、同じく全画素で照合する。
import { editedAdjustment, type PathSegment, type Vector, type ViewChar } from "@pdf-editor/core";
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
  /** 行頭（最初の字の原点）から、この字の原点まで。pdf.js が命令の中で足す送りと同じ値 */
  x: number;
}

interface Row {
  glyphs: Glyph[];
  color: string;
  size: number;
  /**
   * 字を置く始まり：pdf.js が字を描く命令の始まりに移す所（Tm の行列で移してから、この点へ）。glyph.x は、ここからの送り。
   * 命令の置き方の分からない行は、最初の字の原点（textMatrix は null）
   */
  origin: readonly [number, number];
  textMatrix: ViewChar["matrix"] | null;
}

interface Basis {
  row: Row;
  /** 帯の背景：行の字を除いたページの画（ページの画と同じ大きさ）。null なら白 */
  backdrop: HTMLCanvasElement | null;
  single: boolean;
  line: number;
  quad: readonly Vector[];
  rendered: number;
  view: PageGeometry["toView"];
  ratio: number;
  box: { x: number; y: number; w: number; h: number };
  /** ページの画の大きさ（画素）。帯がその端まであれば、字のインクが端の外へ出てもよい（どちらの画にも描かれない） */
  size: { width: number; height: number };
  /** 照合の合わなかった画素の、いちばん右の列（ページの画の画素）。すべて合えば -1 */
  mismatch: number;
  /** ページの画の、画面での大きさ（CSS px）。確かめたとき（手の空いたとき）に読む：打つたびに読むと、キーの処理の
   * 中で配置を計算させる。変われば、この確かめは捨てる（sized） */
  css: { width: number; height: number };
}

export interface RowInk {
  basis: Basis;
  source: HTMLCanvasElement;
  row: Row;
  /** この画素の列（ページの画の画素）より左は、ページの画のまま（照合の合わなかった所を描かない） */
  keep: number;
  area: { left: number; top: number; width: number; height: number };
  /** 見せる面の置き場所（CSS px。area の左上から） */
  place: { left: number; top: number; width: number; height: number };
  /**
   * 見せる面に写す、ページの画の画素の範囲（帯とまわり）。null なら、見せる面がページの画と同じ大きさの面そのもの。
   * ページの画が画面で伸び縮みしない（画面の大きさ×画素の比＝画素）ときだけ、描いた面から帯とまわりだけを写して見せる
   * （打つたびに、ページの大きさの面を画面に送らない）。伸び縮みするときは、ブラウザが縮める補間がページの画と同じに
   * なるよう、同じ大きさの面を同じ所に重ねる
   */
  band: { x: number; y: number; w: number; h: number } | null;
}

// 独立した一行か、ほかの行を照合できる紙面なら、後の打鍵の分も一緒に確かめる。広くても元の読取上限まで。
const BAND_PIXELS = 100_000;
/** 照合する紙の画の大きさの上限（画素）。大きい紙は、試しに描く面も大きい */
const MAX_PROOF_PIXELS = 1_200_000;
const EXTRA_EM = 8;
/** 帯のまわりに写す、ページの画の幅（画素） */
const RING = 2;
const paths = new WeakMap<readonly PathSegment[], Outline>();
/** 3次の書体（Type 1・CFF）の輪郭：2次に直さずに作ったもの */
const cubicPaths = new WeakMap<readonly PathSegment[], Outline>();
const bases = new WeakMap<HTMLCanvasElement, Basis>();
const painted = new WeakMap<HTMLCanvasElement, RowInk>();
/** 映しの面に、帯のまわり（RING）をページの画から写し終えた確かめ（同じ確かめの間は、打つたびに写し直さない） */
const ringed = new WeakMap<HTMLCanvasElement, Basis>();
/** 帯とまわりだけを見せるとき（RowInk の band）の、描く面（ページの画と同じ大きさ。画面には置かない） */
const works = new WeakMap<HTMLCanvasElement, HTMLCanvasElement>();
/** 確かめた行のあるページの画の、画面での大きさを見張る（変われば、その確かめを捨てる） */
const sized = typeof ResizeObserver === "function"
  ? new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      // ページの画は描き直すたびに替わる：外された画は見張らない
      if (!target.isConnected) sized!.unobserve(target);
      const basis = bases.get(target as HTMLCanvasElement);
      // （getBoundingClientRect と、端数の桁が違うことがある）
      if (basis && (Math.abs(contentRect.width - basis.css.width) > 0.01 || Math.abs(contentRect.height - basis.css.height) > 0.01)) bases.delete(target as HTMLCanvasElement);
    }
  })
  : null;

// pdf.js（Commands.getPath）は、文字空間での座標を、使える環境では半精度で渡す。
// 例：2048単位の書体の 1368.5 は、半精度なら 1368。以後の描画だけ合わせても字の縁が違う。
const point = "Float16Array" in globalThis && "f16round" in Math && typeof Math.f16round === "function"
  ? Math.f16round as typeof Math.fround : Math.fround;

/** もとが2次の曲線は、両端から求めた制御点が一致する。3次と同じ曲線でも、画素に落とす時の
 * 丸めが違う。2次は2次のまま、文字空間で一度だけ作る（core の toCubic の逆）。
 * 3次の書体（core の写しの run.quadratic が false）の字形は、たまたま制御点が一致しても3次のまま（pdf.js と同じ。
 * tracemonkey の NimbusRomNo9L-Medi の l の左下：2次で描くと、字の縁の4画素が 1〜8 階調違った）。
 * 書体の分からない字（打つ字の見本）は、同じ輪郭を3次の書体の字として作ってあれば、それを使う */
function outline(segments: readonly PathSegment[], quadratic?: boolean): Outline {
  const cubic = quadratic === false;
  const known = cubicPaths.get(segments) ?? (cubic ? undefined : paths.get(segments));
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
      if (!cubic && Math.abs(cx - dx) < 1e-12 && Math.abs(cy - dy) < 1e-12) {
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
  (cubic ? cubicPaths : paths).set(segments, made);
  return made;
}

function rowOf(editor: PageView, index: number): Row | null {
  const line = editor.lines[index];
  if (editor.surface === "obstructed" || !line || line.locked || line.direction[0] !== 1 || line.direction[1] !== 0 ||
      line.normal[0] !== 0 || line.normal[1] !== -1 || !line.elements.length || line.elements.length > 96) return null;
  const glyphs: Glyph[] = [];
  const sources: ViewChar[] = [];
  let size = 0, color = "";
  // 語の間の隙間（gap）は字を描かない：前の字からの送りの確かめだけを緩める
  let gap = false;
  // pdf.js（showText）は、命令の始まりから、字幅×(大きさ×0.001) を順に足した送りだけ、行頭から移して字を描く。
  // 写しの位置（core が 行頭＋送り で求めた値）から行頭を引くと、端数のある行頭では最後の桁が違う
  // （15.166＋13.768−15.166 ≠ 13.768）。core の送り（字幅×0.001×大きさ）を順に足して、すべての字の位置に戻るとき
  // （1つの命令の字、隙間・字間なし）だけ、字幅を戻して pdf.js と同じ足し方で送る
  let exact = true, core = 0, pdf = 0;
  for (const [i, cell] of line.elements.entries()) {
    if (cell.kind === "gap") {
      gap = true;
      exact = false;
      continue;
    }
    const chars = editor.cellChars(index, i);
    if (chars?.length !== 1) return null;
    const ch = chars[0]!;
    if (ch.hidden || ch.renderMode !== 0 || ch.fillAlpha !== 1) return null;
    const [a, b, c, d, x, y] = ch.matrix;
    const prev = glyphs[glyphs.length - 1];
    // 横書き、正の送り。同じ基準線、同じ大きさ。描く位置には、編集の写しの値をそのまま使う。
    if (b || c || a !== d || a < 4 || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (prev && (a !== size || y !== prev.matrix[5] || x <= prev.matrix[4] || (!gap && x - prev.matrix[4] > size))) return null;
    gap = false;
    const fill = exactColor(ch.fill);
    if (!fill || (prev && color !== fill)) return null;
    const segments = editor.outline(ch);
    if (!segments || (!segments.length && ch.text !== " ")) return null;
    if (prev) {
      core += prev.advance;
      // 予測の写しは、同じ位置を別の足し方で求める（最後の桁だけ違いうる）。字間・語間・送りの調整はこれより遥かに大きい
      exact &&= Math.abs(glyphs[0]!.matrix[4] + core - x) <= 1e-9 * Math.max(1, Math.abs(x));
    }
    color = fill;
    size = a;
    glyphs.push({ outline: outline(segments, ch.run?.quadratic), advance: cell.advance, matrix: ch.matrix, x: pdf });
    sources.push(ch);
    const width = Math.round(cell.advance * 1000 / a);
    if (exact && width * 0.001 * a === cell.advance) pdf += width * (a * 0.001);
    else exact = false;
  }
  if (!glyphs.length) return null;
  const placed = byRun(glyphs, sources, size);
  if (placed) return { glyphs, color, size, ...placed };
  if (!exact) {
    // 送りを戻せない行は、写しの位置から引く。字の大きさが整数・行頭と基準線が 0.5 の倍数の行だけ（引き算で戻る値）
    const [, , , , left, baseline] = glyphs[0]!.matrix;
    if (!Number.isInteger(size) || !Number.isInteger(left * 2) || !Number.isInteger(baseline * 2)) return null;
    for (const g of glyphs) g.x = g.matrix[4] - left;
  }
  const [, , , , left, baseline] = glyphs[0]!.matrix;
  return { glyphs, color, size, origin: [left, baseline], textMatrix: null };
}

/** TJ の数が小数4桁までか（書き直しが、編集した行の数を丸める桁。それより細かい数は、書き直すと変わる） */
const fourPlaces = (n: number) => Math.round(n * 1e4) / 1e4 === n;

/**
 * 行の字が1つの命令の字（命令の最初の字から）なら、pdf.js（showText）と同じ足し方で置く：命令の始まり（Tm で移して、
 * Td の移しの和）から、TJ の数（−数×大きさ÷1000）と字幅（字幅×(大きさ×0.001)）を順に足す。数と始まりは core の写しの
 * 値（書き直しが書いた数を読んだもの）。予測の行（画面が字を動かした・足した行）で、写しの数で字の位置に戻らない字は、
 * 書き直しがその字の前に書く数（core の editedAdjustment）で置く。置けなければ null（これまでの置き方）
 */
function byRun(glyphs: Glyph[], chars: readonly ViewChar[], size: number): Pick<Row, "origin" | "textMatrix"> | null {
  const run = chars[0]!.run;
  if (!run || chars[0]!.order !== 0 || !run.opening || run.start[0] !== 0 || run.start[1] !== 0 || run.hScale !== 1 || run.rise !== 0 ||
      run.charSpacing !== 0 || run.wordSpacing !== 0 || run.fontSize !== size) return null;
  const tm = run.textMatrix;
  if (tm && (tm[0] !== 1 || tm[1] !== 0 || tm[2] !== 0 || tm[3] !== 1)) return null;
  const [lx, ly] = run.lineOffset;
  // 命令の始まり（ユーザー空間）：core の行の行列の原点と、計算の端数の範囲で同じ（CTM が移しだけでなければ、字の位置で合わない）
  const ox = tm ? lx + tm[4] : lx, oy = tm ? ly + tm[5] : ly;
  if (Math.abs(glyphs[0]!.matrix[5] - oy) > 1e-9 * Math.max(1, Math.abs(oy))) return null;
  const fs = size;
  /** core の足し方のペン（字の位置と比べる）と、pdf.js の足し方の送り */
  let pen = 0, x = 0, order = -1;
  const xs: number[] = [];
  for (const [i, g] of glyphs.entries()) {
    const ch = chars[i]!;
    if (ch.run && ch.run !== run) return null;
    if (ch.order !== undefined) {
      if (ch.order <= order) return null;
      order = ch.order;
    }
    const target = g.matrix[4] - ox;
    let kerns = ch.kerns ?? [];
    if (!kerns.every(fourPlaces)) return null;
    let at = pen;
    for (const n of kerns) at += (-n / 1000) * fs;
    if (Math.abs(at - target) > 1e-9 * Math.max(1, Math.abs(g.matrix[4]))) {
      // 書き直しが、この字の前に書く数（予測の行：中央・終わりぞろえで行の始まりが動いた・字を足した）
      let n: number;
      try {
        n = editedAdjustment(target - pen, fs);
      } catch {
        return null;
      }
      kerns = n ? [n] : [];
      at = pen + (n ? (-n / 1000) * fs : 0);
      if (Math.abs(at - target) > 1e-4 * fs) return null;
    }
    for (const n of kerns) x += (-1 * n * fs) / 1000;
    xs.push(x);
    // 字幅（字形の単位）：core の送り（字幅×0.001×大きさ）に戻るものだけ
    const width = Math.round(g.advance * 1000 / fs);
    if (width * 0.001 * fs !== g.advance) return null;
    pen = at + width * 0.001 * fs;
    x += width * (fs * 0.001);
  }
  for (const [i, g] of glyphs.entries()) g.x = xs[i]!;
  return { origin: [lx, ly], textMatrix: tm };
}

/**
 * 線分も曲線も制御点が囲む範囲に収まる。消す字・入れる字とも、照合する範囲と縁の余白から出さない。
 * 帯がページの画の端まである向きは、その端の外へ出てよい（ページの端で切れた行：描き直しにも映しにも描かれない）
 */
function fits({ box, size, view: [a, b, c, d, e, f], ratio }: Basis, row: Row): boolean {
  const minX = box.x > 0 ? box.x + 2 : -Infinity, maxX = box.x + box.w < size.width ? box.x + box.w - 2 : Infinity;
  const minY = box.y > 0 ? box.y + 2 : -Infinity, maxY = box.y + box.h < size.height ? box.y + box.h - 2 : Infinity;
  return row.glyphs.every(({ matrix: [, , , , x, y], outline: { bounds: [u, v, w, h] } }) => {
    if (w < u || h < v) return true; // 輪郭のない空白
    // 紙の回転は直角の整数倍。対角の二点を移せば、向きが変わっても左右・上下の端が分かる。
    const x0 = x + row.size * u, x1 = x + row.size * w;
    const y0 = y + row.size * v, y1 = y + row.size * h;
    const left = (a * x0 + c * y0 + e) * ratio, right = (a * x1 + c * y1 + e) * ratio;
    const top = (b * x0 + d * y0 + f) * ratio, bottom = (b * x1 + d * y1 + f) * ratio;
    return Math.min(left, right) >= minX && Math.max(left, right) <= maxX && Math.min(top, bottom) >= minY && Math.max(top, bottom) <= maxY;
  });
}

function paint(ctx: CanvasRenderingContext2D, basis: Basis, row: Row): void {
  // 見せる・比べるのは帯だけ：帯だけを白く（下地があれば、下地の画素に）する（打つたびに、ページ全体の大きさの面を塗らない）
  ctx.resetTransform();
  const { x, y, w, h } = basis.box;
  if (basis.backdrop) {
    // copy は、描く画の外（面のほかの所すべて）も消す：帯の中だけに限る（帯のまわりは、写したまま残す）
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.globalCompositeOperation = "copy";
    ctx.drawImage(basis.backdrop, x, y, w, h, x, y, w, h);
    ctx.restore();
  } else {
    ctx.fillStyle = "#fff";
    ctx.fillRect(x, y, w, h);
  }
  ctx.fillStyle = row.color;
  const [a, b, c, d, e, f] = basis.view;
  const r = basis.ratio;
  // 行の始まり、その中の字の位置の順に移す。紙面と同じ順でないと、縮めたときの丸めが違う。
  ctx.setTransform(a * r, b * r, c * r, d * r, e * r, f * r);
  if (row.textMatrix) ctx.transform(...row.textMatrix);
  ctx.translate(row.origin[0], row.origin[1]);
  // pdf.js の CanvasGraphics.setFont と同じく、16〜100 の範囲の字に対し、倍率を別に当てる。字の大きさも同じ式
  // （大きさ÷倍率）。先に積を求めると、特に縮小時、小さい字の縁で差が出る。
  const size = Math.min(100, Math.max(16, row.size));
  const scale = row.size / size;
  ctx.scale(1, -1);
  if (scale !== 1) ctx.scale(scale, scale);
  const glyphSize = row.size / scale;
  for (const glyph of row.glyphs) {
    ctx.save();
    ctx.translate(glyph.x / scale, 0);
    ctx.scale(glyphSize, -glyphSize);
    ctx.fill(glyph.outline.path);
    ctx.restore();
  }
  ctx.resetTransform();
}

/**
 * 手の空いた所で、一行と次の字の入るところを確かめる。大きい用紙は全体の写しを作らない。
 * backdrop は、行の字を除いたページの画（ページの画と同じ描き方）：字の後ろに画像・図のある行（surface が behind）は、
 * これがなければ確かめない。確かめられたら true
 */
export function prepareRow(editor: PageView, line: number, geometry: PageGeometry, backdrop: HTMLCanvasElement | null = null): boolean {
  const source = geometry.canvas();
  // 前に確かめた行は忘れる（確かめられなければ、どの行も近似の映し）
  if (source) bases.delete(source);
  const [a, b, c, d, e, f] = geometry.toView;
  const ratio = window.devicePixelRatio || 1;
  const upright = a !== 0 && !b && !c && d === -a;
  const turned = b !== 0 && !a && !d && b === c;
  if (editor.surface === "obstructed" || !source || source.width * source.height > MAX_PROOF_PIXELS || geometry.rendered === null ||
      (!upright && !turned) || !Number.isInteger(ratio)) return false;
  if (editor.surface === "behind" ? !backdrop || backdrop.width !== source.width || backdrop.height !== source.height : backdrop) return false;
  try {
    const row = rowOf(editor, line);
    if (!row || (editor.surface !== "single" && row.size * Math.hypot(a, b) * ratio < 4)) return false;
    const quad = lineQuad(editor.lines[line]!);
    // 照合する帯の、行と直角の向きは、行の枠でなく字形の輪郭の上下まで（字の詰まった紙面では、行の枠の端に隣の行の
    // インクが掛かる）。入れる字は同じ行にある字形に限るので、上下は広がらない（fits が確かめる）
    const baseline = row.glyphs[0]!.matrix[5];
    let low = Infinity, high = -Infinity;
    for (const g of row.glyphs) {
      const [, v, , h] = g.outline.bounds;
      if (h < v) continue;
      low = Math.min(low, baseline + row.size * v);
      high = Math.max(high, baseline + row.size * h);
    }
    if (!(high >= low)) return false;
    const across = quad.map(([u], i): Vector => [u, i < 2 ? high : low]);
    const xs = across.map(([u, v]) => (u * a + v * c + e) * ratio);
    const ys = across.map(([u, v]) => (u * b + v * d + f) * ratio);
    // 行の後ろへ em、前へ 1 em（中央・終わりぞろえの行は、字を足すと行の始まりが戻る）
    const bx = -row.size * a * ratio, by = -row.size * b * ratio;
    const area = (em: number) => {
      const dx = row.size * a * ratio * em, dy = row.size * b * ratio * em;
      const x = Math.max(0, Math.floor(Math.min(...xs) + Math.min(0, dx, bx)) - 2);
      const y = Math.max(0, Math.floor(Math.min(...ys) + Math.min(0, dy, by)) - 2);
      const w = Math.min(source.width, Math.ceil(Math.max(...xs) + Math.max(0, dx, bx)) + 2) - x;
      const h = Math.min(source.height, Math.ceil(Math.max(...ys) + Math.max(0, dy, by)) + 2) - y;
      return { x, y, w, h };
    };
    const single = editor.surface === "single";
    let box = area(single ? EXTRA_EM : 1);
    if (box.w * box.h > BAND_PIXELS) box = area(1);
    const basis = { row, backdrop, single, line, quad, ratio, view: geometry.toView, rendered: geometry.rendered, box, size: { width: source.width, height: source.height }, mismatch: -1, css: { width: 0, height: 0 } };
    const { x, y, w, h } = box;
    if (w <= 0 || h <= 0 || w * h > BAND_PIXELS || !fits(basis, row)) return false;
    const ctx = surface(document.createElement("canvas"), source);
    const original = source.getContext("2d");
    if (!ctx || !original) return false;
    paint(ctx, basis, row);
    const proposed = new Uint32Array(ctx.getImageData(x, y, w, h).data.buffer);
    const actual = new Uint32Array(original.getImageData(x, y, w, h).data.buffer);
    // 合わない画素は、横書きの紙（右へ進む）でだけ、いちばん右の列を覚えて許す（rowInk が、そこより右だけを描く）
    const [a0, b0, c0, d0] = geometry.toView;
    const plain = a0 > 0 && !b0 && !c0 && d0 < 0;
    let printed = false, mismatch = -1;
    for (let i = 0; i < actual.length; i++) {
      if (actual[i] !== proposed[i]) {
        if (!plain) return false;
        mismatch = Math.max(mismatch, x + (i % w));
      } else if (actual[i] !== 0xffffffff) printed = true;
    }
    if (!printed) return false;
    const { width: cssWidth, height: cssHeight } = source.getBoundingClientRect();
    bases.set(source, { ...basis, mismatch, css: { width: cssWidth, height: cssHeight } });
    sized?.observe(source);
    return true;
  } catch {
    // 一時的な描画面の確保や画素の読み出しができなくても、入力と本来の描き直しを妨げない。
    return false;
  }
}

/**
 * 前の行 old から1字（続けて打った分は、その字数）を足した・消した行 next か。そうなら変わり始める字の番号、違えば -1。
 * 1字の増減では、増減した所の前の字・後ろの字が、それぞれ同じだけ動いてよい（中央・終わりぞろえの行は、行の始まりが
 * 動く）：前の字が動いたら 0
 */
function oneChange(old: Glyph[], next: Glyph[], edits: number): number {
  if (old.length === next.length || old[0]!.matrix[5] !== next[0]!.matrix[5]) return -1;
  const [short, long] = old.length < next.length ? [old, next] : [next, old];
  // 文字列を続けて入れたときも、前の映しを継ぎ合わせず、紙面の確定画から毎回確かめる。
  // 版ごとに1字増え、もとの行を動かさず、同じ行にあった字と送りで行末を伸ばした場合だけ。
  if (long.length > short.length + 1) {
    let cut = 0;
    while (cut < short.length && short[cut]!.outline === long[cut]!.outline && short[cut]!.matrix[4] === long[cut]!.matrix[4]) cut++;
    if (old[0]!.matrix[4] !== next[0]!.matrix[4] || !old.some((g) => g.outline === long[cut]!.outline)) return -1;
    if (short !== old || cut !== short.length || edits !== long.length - short.length) return -1;
    return long.slice(cut).every((g, i) => {
      const prev = long[cut + i - 1]!;
      return g.advance > 0 && old.some((known) => g.outline === known.outline && g.advance === known.advance) &&
        Math.abs(g.matrix[4] - (prev.matrix[4] + prev.advance)) < 1e-10;
    }) ? cut : -1;
  }
  let cut = 0;
  while (cut < short.length && short[cut]!.outline === long[cut]!.outline) cut++;
  const added = long[cut]!;
  if (!old.some((g) => g.outline === added.outline)) return -1;
  // 同じ送りを足した浮動小数の端数だけ許す（描く座標の丸めには使わない）。
  const same = (from: Glyph[], to: Glyph[], shift: number) =>
    from.every((g, i) => g.outline === to[i]!.outline && Math.abs(to[i]!.matrix[4] - (g.matrix[4] + shift)) < 1e-10);
  const before = cut > 0 ? long[0]!.matrix[4] - short[0]!.matrix[4] : 0;
  if (!same(short.slice(0, cut), long.slice(0, cut), before)) return -1;
  if (cut < short.length && !same(short.slice(cut), long.slice(cut + 1), long[cut + 1]!.matrix[4] - short[cut]!.matrix[4])) return -1;
  return short.slice(0, cut).every((g, i) => g.matrix[4] === long[i]!.matrix[4]) ? cut : 0;
}

export function rowInk(editor: PageView, line: number, quad: readonly Vector[] | null, geometry: PageGeometry, edits = 0): RowInk | null {
  const source = geometry.canvas();
  if (editor.surface === "obstructed" || !source) return null;
  const basis = bases.get(source);
  if (!basis || basis.line !== line || basis.rendered !== geometry.rendered || basis.ratio !== (window.devicePixelRatio || 1) ||
      !basis.view.every((v, i) => geometry.toView[i] === v)) return null;
  // 行の外を同じと証明できないときは、続けて打った複数の版も先に映さない（字だけの一行のページだけ）。
  const independent = basis.single && editor.surface === "single" && line === 0;
  if (quad) {
    if (quad.length !== basis.quad.length || !quad.every(([u, v], i) => basis.quad[i]![0] === u && basis.quad[i]![1] === v)) return null;
  } else if (!independent) return null;
  const row = rowOf(editor, line);
  if (!row || row.color !== basis.row.color || row.size !== basis.row.size || !fits(basis, row)) return null;
  const cut = oneChange(basis.row.glyphs, row.glyphs, quad && independent ? edits : 0);
  if (cut < 0) return null;
  // 元の行に照合の合わない画素（ほかの行のインクの端・描き方の合わない字）があれば、それより右（横書きの紙で、
  // 変わり始める字のインクの左端から2画素手前まで）を描き、左は画のまま残す。合わない画素が、そこに掛かれば待つ
  let keep = basis.box.x;
  if (basis.mismatch >= 0) {
    const [a, , , , e] = basis.view;
    const left = Math.min(...[basis.row.glyphs[cut], row.glyphs[cut]].map((g) => (g ? (a * (g.matrix[4] + row.size * Math.min(0, g.outline.bounds[0])) + e) * basis.ratio : Infinity)));
    keep = Math.floor(left) - 2;
    if (!Number.isFinite(keep) || basis.mismatch >= keep) return null;
  }
  const { width, height } = basis.css;
  if (Math.round(width * basis.ratio) !== source.width || Math.round(height * basis.ratio) !== source.height) return null;
  const { x, y, w, h } = basis.box;
  const scaleX = width / source.width, scaleY = height / source.height;
  const area = { left: x * scaleX, top: y * scaleY, width: w * scaleX, height: h * scaleY };
  if (!unscaled(basis, source)) return { source, basis, row, keep, area, place: { left: -area.left, top: -area.top, width, height }, band: null };
  const band = ringBox(basis.box, source);
  const place = { left: (band.x - x) * scaleX, top: (band.y - y) * scaleY, width: band.w * scaleX, height: band.h * scaleY };
  return { source, basis, row, keep, area, place, band };
}

/** ページの画が画面で伸び縮みしないか（画面の大きさ×画素の比が、画素の数そのもの） */
const unscaled = (basis: Basis, source: HTMLCanvasElement) =>
  basis.css.width * basis.ratio === source.width && basis.css.height * basis.ratio === source.height;

/** 帯とまわり（RING）の範囲（ページの画の画素。画の端で切る） */
function ringBox({ x, y, w, h }: Basis["box"], source: HTMLCanvasElement): { x: number; y: number; w: number; h: number } {
  const x0 = Math.max(0, x - RING), y0 = Math.max(0, y - RING);
  const x1 = Math.min(source.width, x + w + RING), y1 = Math.min(source.height, y + h + RING);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 映しの面を、ページの画と同じ大きさ・不透明な面にする（大きさが同じなら作り直さない） */
function surface(target: HTMLCanvasElement, source: HTMLCanvasElement): CanvasRenderingContext2D | null {
  if (target.width !== source.width || target.height !== source.height) {
    ringed.delete(target);
    target.width = source.width;
    target.height = source.height;
  }
  // pdf.js と同じ不透明な面。透明な canvas は、白く埋めてもブラウザが縮めるときの補間が異なる。
  return target.getContext("2d", { alpha: false, willReadFrequently: true });
}

/** 帯とまわりだけを見せるときの、描く面（見せる面ごとに1つ） */
function workOf(target: HTMLCanvasElement): HTMLCanvasElement {
  let work = works.get(target);
  if (!work) works.set(target, (work = document.createElement("canvas")));
  return work;
}

/** 帯とまわりだけを見せる面（その大きさの、不透明な面） */
function shown(target: HTMLCanvasElement, band: { w: number; h: number }): CanvasRenderingContext2D | null {
  if (target.width !== band.w || target.height !== band.h) {
    ringed.delete(target);
    target.width = band.w;
    target.height = band.h;
  }
  return target.getContext("2d", { alpha: false, willReadFrequently: true });
}

/**
 * 帯のまわりも、ページの画の画素にする。画面の大きさと画素がわずかに違うと、ブラウザは縮めるときに帯の外の
 * 画素（不透明な面の黒）も混ぜ、帯の縁の1列が灰色になる（issue12120_reduced：行頭の左の 13 画素）。
 * 帯の外には描かないので、同じ確かめの間は1度だけ
 */
function ring(target: HTMLCanvasElement, ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, basis: Basis): void {
  if (ringed.get(target) === basis) return;
  const { x, y, w, h } = basis.box;
  const { x: x0, y: y0, w: rw, h: rh } = ringBox(basis.box, source);
  const x1 = x0 + rw, y1 = y0 + rh;
  const strips: [number, number, number, number][] = [[x0, y0, x1 - x0, y - y0], [x0, y + h, x1 - x0, y1 - y - h], [x0, y, x - x0, h], [x + w, y, x1 - x - w, h]];
  ctx.resetTransform();
  for (const [sx, sy, sw, sh] of strips) if (sw > 0 && sh > 0) ctx.drawImage(source, sx, sy, sw, sh, sx, sy, sw, sh);
  ringed.set(target, basis);
}

/**
 * 手の空いた所で、確かめた行の映しを描く面を先に用意する：ページの画と同じ大きさの面を作り、帯のまわりを写しておく
 * （打ってから作ると、大きな面を作る時間だけ、最初の1字の映しが遅れる）。描いて見せるのは paintRow
 */
export function warmRow(target: HTMLCanvasElement, geometry: PageGeometry): void {
  const source = geometry.canvas();
  const basis = source && bases.get(source);
  if (!source || !basis) return;
  try {
    const work = unscaled(basis, source) ? workOf(target) : target;
    const ctx = surface(work, source);
    if (ctx) ring(work, ctx, source, basis);
    if (work !== target) shown(target, ringBox(basis.box, source));
  } catch {
    // 面を用意できなくても、打ったときに paintRow が作る
  }
}

export function paintRow(target: HTMLCanvasElement, ink: RowInk): boolean {
  try {
    // 同じ面で、予測した字形も置き方も全部その通りなら、確定の知らせで同じものを塗り直さない。
    const previous = painted.get(target);
    const glyphs = ink.row.glyphs;
    if (previous?.basis === ink.basis && previous.keep === ink.keep && previous.row.glyphs.length === glyphs.length &&
        glyphs.every((g, i) => {
          const old = previous.row.glyphs[i]!;
          return old.outline === g.outline && old.matrix[4] === g.matrix[4] && old.x === g.x;
        })) return true;
    painted.delete(target);
    const work = ink.band ? workOf(target) : target;
    const ctx = surface(work, ink.source);
    if (!ctx) return false;
    paint(ctx, ink.basis, ink.row);
    const { x, y, h } = ink.basis.box;
    if (ink.keep > x) ctx.drawImage(ink.source, x, y, ink.keep - x, h, x, y, ink.keep - x, h);
    ring(work, ctx, ink.source, ink.basis);
    if (ink.band) {
      // 帯とまわりの画素を、そのまま見せる面へ写す（画素の値そのもの。drawImage は描く面の写しを取り、次に描くときに
      // ページの大きさの面を複製させる）
      const out = shown(target, ink.band);
      if (!out) return false;
      const { x: bx, y: by, w: bw, h: bh } = ink.band;
      out.putImageData(ctx.getImageData(bx, by, bw, bh), 0, 0);
    }
    painted.set(target, ink);
    return true;
  } catch {
    return false;
  }
}
