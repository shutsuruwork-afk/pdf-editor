// 範囲は「明示的に選択した字」か「利用者が画で囲んだ矩形」。ページ中の位置を手がかりに
// 式の外側へ広げることはしない。行による選択では別の行や隣接するセルの字を拾わない。
import type { PageEditor } from "../edit/editor";
import type { Position } from "../edit/paragraph";
import { textSpacePath } from "../font/draw";
import type { PdfFont } from "../font/font";
import type { Box, TextChar } from "../text/extract";
import { toneOf } from "../text/rules";
import { CannotRead, type Atom, type Bar, type MathSelection, type Reading } from "./model";
import { mark } from "./symbols";

const contains = (b: Box, x: number, y: number) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
const crosses = (a: Box, b: Box) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
const inside = (a: Box, b: Box, margin = 0) => a[0] >= b[0] - margin && a[1] >= b[1] - margin && a[2] <= b[2] + margin && a[3] <= b[3] + margin;
const valid = (b: Box) => b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];

function cells(page: PageEditor, a: Position, b: Position): Set<number> {
  const ok = (p: Position) => Number.isInteger(p.line) && Number.isInteger(p.index) && p.index >= 0 && p.index <= (page.lines[p.line]?.elements.length ?? -1);
  if (!ok(a) || !ok(b)) throw new CannotRead("selection");
  if (a.line > b.line || a.line === b.line && a.index > b.index) [a, b] = [b, a];
  const out = new Set<number>();
  for (let i = a.line; i <= b.line; i++) {
    const line = page.lines[i]!;
    const end = i === b.line ? b.index : line.elements.length;
    for (let j = i === a.line ? a.index : 0; j < end; j++) {
      const e = line.elements[j]!;
      if (e.kind !== "cell") continue;
      for (const id of e.chars) out.add(id);
      if (out.size > 768) throw new CannotRead("complex");
    }
  }
  if (!out.size) throw new CannotRead("empty");
  return out;
}

function visible(ch: TextChar): boolean {
  const mode = ch.renderMode & 3;
  return !ch.hidden && ((mode === 0 || mode === 2) && ch.fillAlpha > 0 || (mode === 1 || mode === 2) && ch.strokeAlpha > 0);
}

type Outline = ReturnType<typeof textSpacePath>;

/** 同じ Type 1 の文字コードで、輪郭を読む仕事だけを選択一つの間で使い回す。位置・切り抜き・警告は使い回さない。 */
class Outlines {
  private readonly fonts = new Map<PdfFont, Map<number, Outline>>();
  private kept = 0;
  private remaining = 8192;
  path(ch: TextChar): Outline {
    const { font, glyph } = ch;
    if (!font.type1) return textSpacePath(font, glyph, "glyf");
    const previous = this.fonts.get(font);
    const found = previous?.get(glyph.code);
    if (found !== undefined) return found;
    const path = textSpacePath(font, glyph, "glyf");
    const count = path?.length ?? 0;
    if (this.kept < 128 && count <= this.remaining) {
      if (previous) previous.set(glyph.code, path);
      else this.fonts.set(font, new Map([[glyph.code, path]]));
      this.kept++;
      this.remaining -= count;
    }
    return path;
  }
}

/** 文字の原点は、積分や大きな括弧では字の上端になる。送り幅だけで囲まず実際の輪郭を優先。 */
function ink(ch: TextChar, width: number, em: number, read: Reading, outlines: Outlines): Box | null {
  const [a, b, c, d, x, y] = ch.matrix;
  const path = outlines.path(ch);
  if (!path) {
    if (!ch.text.trim() && ch.text) return null;
    return [x, y - 0.14 * em, x + Math.max(width, 0.15 * em), y + 0.71 * em];
  }
  if (!path.length) return null;
  read.spend(path.length);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const take = (u: number, v: number) => {
    const xx = a * u + c * v + x, yy = b * u + d * v + y;
    x0 = Math.min(x0, xx);
    y0 = Math.min(y0, yy);
    x1 = Math.max(x1, xx);
    y1 = Math.max(y1, yy);
  };
  for (const s of path) {
    if (s.op === "curve") { take(s.x1, s.y1); take(s.x2, s.y2); }
    take(s.x, s.y);
  }
  return [x0, y0, x1, y1];
}

interface Ink { readonly index: number; readonly box: Box; readonly atom: Atom }

/** 矩形内の横棒（§8.5）。短い分数線は 4pt に届かないことがある。表の罫線とは別に採る。 */
function rules(page: PageEditor, scope: Box, letters: Ink[], read: Reading, explicit: boolean): Bar[] {
  const bars: Bar[] = [];
  const m = Math.max(...letters.map((v) => v.atom.em));
  const body: Box = [
    Math.min(...letters.map((l) => l.box[0])), Math.min(...letters.map((l) => l.box[1])),
    Math.max(...letters.map((l) => l.box[2])), Math.max(...letters.map((l) => l.box[3])),
  ];
  const graphic = (b: Box) => {
    // 項の間の、小さく独立に描かれた記号かもしれない。これを飛ばして左右の項を連結しない。
    if (inside(b, scope) && contains(body, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2) &&
        Math.max(b[2] - b[0], b[3] - b[1]) < 2 * m && !letters.some((l) => crosses(l.box, b))) {
      throw new CannotRead("unreadable");
    }
    read.note("graphics", b);
  };
  for (const im of page.text.images) {
    if (im.hidden || im.alpha === 0 || im.box && !crosses(scope, im.box) || im.clip && !crosses(scope, im.clip)) continue;
    // 画像の下にある字が、上から塗りつぶされた内容である可能性。画像に描かれた一部だけを落とすことも避ける。
    read.spend(letters.length);
    if (!im.box || letters.some((l) => crosses(l.box, im.box!))) throw new CannotRead("overlap");
    graphic(im.box);
  }
  const near: Box = explicit ? scope : [scope[0], scope[1] - 0.35 * m, scope[2], scope[3] + 0.35 * m];
  for (const s of page.text.shapes) {
    const b = s.box;
    const stroke = s.stroke?.width ?? 0;
    const extent: Box = [b[0] - stroke / 2, b[1] - stroke / 2, b[2] + stroke / 2, b[3] + stroke / 2];
    if (s.hidden || !crosses(near, extent) || s.clip && !crosses(near, s.clip)) continue;
    const paint = s.fill?.alpha ? s.fill : s.stroke?.alpha ? s.stroke : null;
    if (!paint) continue;
    read.spend(letters.length);
    const tint = toneOf(paint.color);
    const width = b[2] - b[0], height = b[3] - b[1];
    const y = (b[1] + b[3]) / 2;
    // 塗りつぶし・太線と見分けられない字や、背景と同じ色の字は採らない。
    for (const letter of letters) {
      if (!crosses(letter.box, extent)) continue;
      if (letter.index < s.before && (s.fill && height > letter.atom.em * 0.15 ||
          stroke > letter.atom.em * 0.15 || inside(letter.box, extent))) throw new CannotRead("overlap");
      if (s.fill && letter.index >= s.before && inside(letter.box, b)) {
        const ch = page.text.chars[letter.index]!;
        const color = toneOf((ch.renderMode & 3) === 1 ? ch.stroke : ch.fill);
        if (tint.every((v, i) => Math.abs(color[i]! - v) < 0.04)) throw new CannotRead("overlap");
      }
    }
    if (tint.every((v) => v > 0.97)) {
      if (letters.some((l) => l.index < s.before && crosses(l.box, b))) throw new CannotRead("overlap");
      continue;
    }
    if (s.fromAnnotation || paint.alpha < 0.05 || height + stroke > 0.14 * m || width < Math.max(0.16 * m, 2.8 * (height + stroke)) ||
        s.curves > 0 || s.stroke?.dashed || s.mask || s.blended || s.throughText ||
        (s.stroke && !s.fill ? s.lines.length !== 4 : s.lines.length !== 16)) {
      if (!s.fill || !inside(scope, b)) graphic(extent);
      continue;
    }
    if (s.clip && !inside(b, s.clip)) { read.cautions.add("edge"); continue; }
    // 横線の端だけが枠にかかった場合は、枠の内側だけを使う。線の外の字を足さない。
    if (explicit && !inside(b, scope, 0.02)) read.note("edge", extent);
    if (!inside(b, scope, explicit ? 0.12 * m : 0.35 * m) || explicit && (y < scope[1] || y > scope[3])) continue;
    if (bars.some((l) => Math.abs(l.y - y) < 0.015 * m && Math.abs(b[0] - l.left) < 0.015 * m && Math.abs(b[2] - l.right) < 0.015 * m)) continue;
    if (bars.length > 72) throw new CannotRead("complex");
    bars.push({ left: explicit ? Math.max(b[0], scope[0]) : b[0], right: explicit ? Math.min(b[2], scope[2]) : b[2], y });
  }
  return bars;
}

export function selected(page: PageEditor, s: MathSelection, read: Reading): { atoms: Atom[]; bars: Bar[] } {
  if (!page.text.complete) throw new CannotRead("incomplete");
  const chosen = s.kind === "text" ? cells(page, s.anchor, s.focus) : null;
  const scope = s.kind === "box" ? s.box : page.bounds;
  // CSS の幅の端数を紙面に戻した丸めを許す。欄外・CropBox の外にある字は含めない。
  if (!valid(scope) || !inside(scope, page.bounds, 0.1)) throw new CannotRead("selection");
  const outlines = new Outlines();
  const letters: Ink[] = [];
  const other: Box[] = [];
  let measured = 0;
  for (const [index, ch] of page.text.chars.entries()) {
    const [a, b, c, d, x, y] = ch.matrix;
    const em = Math.hypot(c, d), width = a * ch.glyph.width * ch.font.fontMatrix[0]!;
    if (chosen && !chosen.has(index)) {
      // 一部だけ選ばれた積分・分子など：別の字は読まず、矩形の内側に他の原点があることだけを覚える。
      if (visible(ch) && (!ch.text || ch.text.trim() !== "")) other.push([x, y, x + width, y + 0.4 * em]);
      continue;
    }
    if (!chosen && (x > scope[2] + 2 * em || x + width < scope[0] - 2 * em || y > scope[3] + 5 * em || y < scope[1] - 3 * em)) continue;
    if (!visible(ch)) {
      if (chosen || contains(scope, x, y)) read.cautions.add("hidden");
      continue;
    }
    if (++measured > 2048) throw new CannotRead("complex");
    const box = ink(ch, width, em, read, outlines);
    if (!box || ch.run.clip && !crosses(box, ch.run.clip)) continue;
    if (!crosses(box, scope)) {
      if (box[0] < scope[2] && box[2] > scope[0] && box[1] >= scope[3]) other.push(box);
      continue;
    }
    if (!valid(box) || !Number.isFinite(width) || !(em > 0.001 && em < 1e6)) throw new CannotRead("unreadable");
    // 明示した枠からはみ出す字を勝手に拾わない。1点でもかすれば拾う、というルールでは隣の式や本文を含む。
    if (!inside(box, scope, 0.01) || !inside(box, page.bounds, 0.01)) {
      if (chosen) throw new CannotRead("incomplete");
      other.push(box);
      read.note("edge", box);
      continue;
    }
    if (ch.run.clip && !inside(box, ch.run.clip, 0.01) || !ch.run.clipExact || ch.run.mask ||
        ch.source.fromAnnotation || page.text.executions[ch.run.execution]?.guessed) throw new CannotRead("incomplete");
    if (a <= 0 || d <= 0 || Math.abs(b) > 0.025 * a || Math.abs(c) > 0.4 * d || ch.font.vertical) throw new CannotRead("unreadable");
    // 白い文字やほとんど透明な字が白い紙・背景に隠れているかどうかは分からない。
    const mode = ch.renderMode & 3;
    const colored = (mode === 0 || mode === 2) && ch.fillAlpha > 0.05 && toneOf(ch.fill).some((v) => v < 0.97) ||
        (mode === 1 || mode === 2) && ch.strokeAlpha > 0.05 && toneOf(ch.stroke).some((v) => v < 0.97);
    if (!colored) throw new CannotRead("overlap");
    const meaning = mark(ch, read);
    if (!ch.font.drawnAlike(ch.glyph) || ch.font.kind === "Type3" || !ch.font.embedded && !ch.font.standard14) read.note("character", box);
    const large = meaning.kind === "fence" || meaning.kind === "limit" || meaning.kind === "integral";
    const rise = meaning.part === "up" ? 0.38 : meaning.part === "down" ? -0.22 : 0;
    const atom: Atom = {
      ...meaning, left: x, right: x + Math.max(width, 0.08 * em), bottom: box[1], top: box[3],
      base: large ? (box[1] + box[3]) / 2 - 0.25 * em : y + rise * em, em: rise ? 0.7 * em : em,
    };
    if (letters.some((l) => atom.tex === l.atom.tex && atom.part === l.atom.part && box.every((v, i) => Math.abs(v - l.box[i]!) < em * 0.018))) {
      read.note("character", box);
      continue;
    }
    if (letters.length >= 512) throw new CannotRead("complex");
    letters.push({ index, box, atom });
  }
  if (!letters.length) throw new CannotRead("empty");
  const atoms = letters.map((l) => l.atom);
  const bounds: Box = chosen ? [
    Math.min(...atoms.map((v) => v.left)), Math.min(...atoms.map((v) => v.bottom)),
    Math.max(...atoms.map((v) => v.right)), Math.max(...atoms.map((v) => v.top)),
  ] : scope;
  if (chosen && other.some((b) => crosses(bounds, b))) read.cautions.add("edge");
  const em = Math.max(...atoms.map((a) => a.em));
  const bars = rules(page, bounds, letters, read, !chosen).map((bar) => {
    read.spend(other.length);
    const otherAbove = other.some(([l, bottom, r]) => r > bar.left && l < bar.right && bottom > bar.y && bottom - bar.y < em * 0.95);
    return { ...bar, otherAbove };
  });
  return { atoms, bars };
}
