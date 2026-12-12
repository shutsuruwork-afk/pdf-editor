// 部品からの字の組み立て（Phase 3）：書体にない、アクセントの付いた字（é）を、同じ書体の元の字（e）とアクセント（´）
// から作る。元の字もアクセントも、その書体の作者の形のまま。
//
// 字は Unicode の正規分解（NFD）で、英字1つと印1つに分ける（é = e + U+0301）。i・j に上の印を付けるときは、点のない
// 字（ı・ȷ。なければ i・j から点の輪郭を除いたもの）を使う。
//
// アクセントの取り寄せ元（先にあるものから）：
// 1. 同じ印・同じ大小の、書体にあるほかの字（é がなく á があれば、á から a の輪郭を除いた残り）。作者が大文字の上に
//    付けた形（平たい・低い）と高さをそのまま使える
// 2. アクセントの字（´ U+00B4 など。なければ結合用の U+0301 など）。小文字の上に付ける高さで作られている
// 3. 同じ印の、大小の違う字（小文字の印を大文字に、またはその逆）
//
// 置き方（同梱の書体 70 の字体で、作者の置き方と比べて決めた：docs/decisions.md 2026-12-11）：
// - 縦（上の印）：元の字の上の線（小文字は x の高さ、大文字は大文字の高さ、h・l のように上に出る小文字はその上端）
//   から、取り寄せ元と同じすきまを空ける。小文字のすきまを大文字に使うときは 3/4 にする（作者は大文字の上の印を
//   近づける：すきまの比の中央値 0.8）。すきまが em の 0〜20% の外なら（上線の高さに作られた U+00AF、A の頂に
//   食い込ませた Å の輪など）、em の 6.5%（小文字の上のすきまの中央値）。下の印（セディーユ）は、作られた高さのまま。
// - 横（上の印）：元の字の、上の線のあたり（線の下 10% から上 5% em）のインクの真ん中に、アクセントの「付け根」
//   （インクの外接矩形の真ん中と、下 1/4 のインクの真ん中の、間）を合わせる。´ ` は下の端を字に向けて置かれるので、
//   外接矩形の真ん中では作者の位置から外れる。斜体は、付け根と上の線の高さの差に傾きを掛けた分ずらす。
//   下の印は、元の字の下の線のあたり（下から x の高さの 12%）のインクの真ん中に、アクセントの上 1/4 の真ん中を。
//   作者の置き方とのずれ：立体で中央値 10/1000 em、90% が 43/1000 em 以内。斜体で中央値 19/1000 em。
// 組み立てない字：ogonek（ą ę。付く位置が字ごとに違い、決まりで置くと作者と 42/1000 em ずれる）、d・l・t・L の
// caron（ď ľ ť Ľ はアポストロフィの形）、g・k・l・n・r のセディーユ（ラトビア語のコンマの形）、印が2つ以上の字。

import { FontFormatError } from "./binary";
import { reversePath, scaleOutline, type GlyphOutline, type OutlineSegment } from "./outline";

/** 組み立てに使う、同じ書体の字形とフォントの値 */
export interface ComposeParts {
  /** 同じ書体の字 ch の字形。なければ null */
  glyph(ch: string): GlyphOutline | null;
  /** フォントの記述（FontDescriptor）の値（1 em = 1000）。字形から測れないときに使う。なければ null */
  readonly xHeight: number | null;
  readonly capHeight: number | null;
  /** 傾き（x が y あたりに進む量。ItalicAngle が -12° なら tan 12°） */
  readonly slant: number;
}

/** 付けられる印：上の印と、下の印（セディーユ）。値は、印だけの字（spacing）と結合用の字 */
const MARKS: ReadonlyMap<string, { readonly below: boolean; readonly accents: readonly string[] }> = new Map([
  ["\u0300", { below: false, accents: ["`", "\u0300"] }],
  ["\u0301", { below: false, accents: ["\u00B4", "\u0301"] }],
  ["\u0302", { below: false, accents: ["\u02C6", "\u0302"] }],
  ["\u0303", { below: false, accents: ["\u02DC", "\u0303"] }],
  // U+00AF は、上線の形（送り幅いっぱいに長い）に作る書体がある（Arimo など）。Type 1 の macron は U+00AF の名前
  ["\u0304", { below: false, accents: ["\u0304", "\u02C9", "\u00AF"] }],
  ["\u0306", { below: false, accents: ["\u02D8", "\u0306"] }],
  ["\u0307", { below: false, accents: ["\u02D9", "\u0307"] }],
  ["\u0308", { below: false, accents: ["\u00A8", "\u0308"] }],
  ["\u030A", { below: false, accents: ["\u02DA", "\u030A"] }],
  ["\u030B", { below: false, accents: ["\u02DD", "\u030B"] }],
  ["\u030C", { below: false, accents: ["\u02C7", "\u030C"] }],
  ["\u0327", { below: true, accents: ["\u00B8", "\u0327"] }],
]);

/** 字の部品：元の英字（大文字か）・印。組み立てない字は null */
export function letterParts(ch: string): { readonly base: string; readonly mark: string; readonly upper: boolean } | null {
  const parts = [...ch.normalize("NFD")];
  if (parts.length !== 2) return null;
  const [base, mark] = parts as [string, string];
  if (!/^[A-Za-z]$/.test(base) || !MARKS.has(mark)) return null;
  if (mark === "\u030C" && "dltL".includes(base)) return null;
  if (mark === "\u0327" && "gklnrGKLNR".includes(base)) return null;
  return { base, mark, upper: base !== base.toLowerCase() };
}

/** 字 ch に付ける印の字（印だけの字・結合用の字。先に使うものから）。組み立てない字は空 */
export function accentsOf(ch: string): readonly string[] {
  const parts = letterParts(ch);
  return parts ? MARKS.get(parts.mark)!.accents : [];
}

/** 同じ印の字（取り寄せ元の 1・3）。Latin-1・Latin Extended-A・B・Additional から */
const examples = new Map<string, string[]>();
const examplesOf = (mark: string): readonly string[] => {
  if (examples.size === 0) {
    for (const [from, to] of [[0xc0, 0x24f], [0x1e00, 0x1eff]] as const) {
      for (let p = from; p <= to; p++) {
        const ch = String.fromCodePoint(p);
        const parts = letterParts(ch);
        if (!parts || ch.normalize("NFC") !== ch) continue;
        (examples.get(parts.mark) ?? examples.set(parts.mark, []).get(parts.mark)!).push(ch);
      }
    }
  }
  return examples.get(mark) ?? [];
};

type Pt = readonly [number, number];
type Box = readonly [number, number, number, number];

/** 輪郭ごとの区切り（move で始まる） */
function contoursOf(path: readonly OutlineSegment[]): OutlineSegment[][] {
  const out: OutlineSegment[][] = [];
  for (const s of path) {
    if (s.op === "move") out.push([]);
    else if (out.length === 0) throw new FontFormatError("outline: a segment before any move");
    out[out.length - 1]!.push(s);
  }
  return out;
}

/** 輪郭の上の点（曲線は 8 つに分けた点）：インクの端を測るため（制御点はインクの外にある） */
function pointsOf(path: readonly OutlineSegment[]): Pt[] {
  const out: Pt[] = [];
  let px = 0;
  let py = 0;
  for (const s of path) {
    if (s.op === "quad") {
      for (let i = 1; i <= 8; i++) {
        const t = i / 8;
        const u = 1 - t;
        out.push([u * u * px + 2 * u * t * s.x1 + t * t * s.x, u * u * py + 2 * u * t * s.y1 + t * t * s.y]);
      }
    } else if (s.op === "curve") {
      for (let i = 1; i <= 8; i++) {
        const t = i / 8;
        const u = 1 - t;
        out.push([u * u * u * px + 3 * u * u * t * s.x1 + 3 * u * t * t * s.x2 + t * t * t * s.x, u * u * u * py + 3 * u * u * t * s.y1 + 3 * u * t * t * s.y2 + t * t * t * s.y]);
      }
    } else out.push([s.x, s.y]);
    px = s.x;
    py = s.y;
  }
  return out;
}

const boxOf = (points: readonly Pt[]): Box => {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
  return [x0, y0, x1, y1];
};

/** 高さ lo〜hi のインクの、横の真ん中。そこにインクがなければ fallback */
const middleBetween = (points: readonly Pt[], lo: number, hi: number, fallback: number): number => {
  let [x0, x1] = [Infinity, -Infinity];
  for (const [x, y] of points) if (y >= lo && y <= hi) [x0, x1] = [Math.min(x0, x), Math.max(x1, x)];
  return x0 === Infinity ? fallback : (x0 + x1) / 2;
};

const movePath = (path: readonly OutlineSegment[], dx: number, dy: number): OutlineSegment[] =>
  path.map((s) =>
    s.op === "curve"
      ? { op: "curve", x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy, x: s.x + dx, y: s.y + dy }
      : s.op === "quad"
        ? { op: "quad", x1: s.x1 + dx, y1: s.y1 + dy, x: s.x + dx, y: s.y + dy }
        : { op: s.op, x: s.x + dx, y: s.y + dy },
  );

/** 点のない i・j：輪郭のうち、いちばん下の輪郭の上端より上にあるもの（点）を除く。点が分かれていなければ null */
export function dotless(g: GlyphOutline): GlyphOutline | null {
  const contours = contoursOf(g.path).map((c) => ({ c, box: boxOf(pointsOf(c)) }));
  if (contours.length < 2) return null;
  const lowest = contours.reduce((a, b) => (b.box[1] < a.box[1] ? b : a));
  const dots = contours.filter((x) => x.box[1] >= lowest.box[3]);
  const stem = contours.filter((x) => x.box[3] <= lowest.box[3]);
  if (dots.length === 0 || dots.length + stem.length !== contours.length) return null;
  return { ...g, path: stem.flatMap((x) => x.c) };
}

/** 字形を、単位 em・外側の輪郭の向き clockwise にそろえる */
const align = (g: GlyphOutline, em: number, clockwise: boolean): GlyphOutline => {
  const s = scaleOutline(g, em);
  return s.clockwise === clockwise ? s : { ...s, path: reversePath(s.path), clockwise };
};

/**
 * 本物の字 real から、元の字 base の輪郭（同じ大きさで、どれも同じだけずれた位置のもの）を除いた残り（印の輪郭）を、
 * 元の字の位置に戻したもの。base の輪郭がすべて見つからなければ null
 */
function markOf(real: GlyphOutline, base: GlyphOutline): OutlineSegment[] | null {
  const tolerance = real.em * 0.004;
  const wanted = contoursOf(base.path).map((c) => boxOf(pointsOf(c)));
  const found = contoursOf(real.path).map((c) => ({ c, box: boxOf(pointsOf(c)) }));
  if (wanted.length === 0) return null;
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance;
  // 元の字の最初の輪郭と同じ大きさの輪郭それぞれで、ずれを決めて、ほかの輪郭もそのずれで見つかるか
  const [w0] = wanted as [Box];
  for (const anchor of found) {
    const [dx, dy] = [anchor.box[0] - w0[0], anchor.box[1] - w0[1]];
    const left = [...found];
    const ok = wanted.every((w) => {
      const i = left.findIndex((f) => near(f.box[0], w[0] + dx) && near(f.box[1], w[1] + dy) && near(f.box[2], w[2] + dx) && near(f.box[3], w[3] + dy));
      return i >= 0 && left.splice(i, 1).length > 0;
    });
    if (ok && left.length > 0) return movePath(left.flatMap((f) => f.c), -dx, -dy);
  }
  return null;
}

/** 字の上下の線の高さ（字形の単位）：平らな字の上端、なければフォントの記述の値 */
function heights(parts: ComposeParts, em: number, clockwise: boolean): { x: number | null; cap: number | null } {
  const top = (chars: string): number | null => {
    for (const ch of chars) {
      const g = parts.glyph(ch);
      if (g && g.path.length > 0) return boxOf(pointsOf(align(g, em, clockwise).path))[3];
    }
    return null;
  };
  const described = (v: number | null) => (v !== null && v > 0 ? (v / 1000) * em : null);
  // 平らな字、なければ記述の値、なければ上が丸い・弧の字（上に少しはみ出す：em の 1〜2%）
  return { x: top("xzvwyu") ?? described(parts.xHeight) ?? top("nmrpqacoes"), cap: top("HIETLFNKMZ") ?? described(parts.capHeight) ?? top("ABDPRUVWXY") };
}

/**
 * 字 ch を、同じ書体の部品（元の字とアクセント）から組み立てる。組み立てない字・部品がない・高さが分からなければ null。
 * 字形の単位・向き・送り幅は元の字のもの
 */
export function composeAccented(ch: string, parts: ComposeParts): GlyphOutline | null {
  const want = letterParts(ch);
  if (!want) return null;
  const { below } = MARKS.get(want.mark)!;
  /** 元の英字の字形（上の印の i・j は点のないもの） */
  const baseOf = (letter: string, mark: string): GlyphOutline | null => {
    if (!(letter === "i" || letter === "j") || MARKS.get(mark)!.below) return parts.glyph(letter);
    const plain = parts.glyph(letter === "i" ? "\u0131" : "\u0237");
    if (plain) return plain;
    const dotted = parts.glyph(letter);
    return dotted ? dotless(dotted) : null;
  };
  const found = baseOf(want.base, want.mark);
  if (!found || found.path.length === 0) return null;
  const { em, clockwise } = found;
  const base = pointsOf(found.path);
  const baseBox = boxOf(base);
  const h = heights(parts, em, clockwise);
  // 高さが測れなければ、元の字の上端で代え（小文字は x の高さの字、大文字は大文字の高さの字が多い）、もう一方は
  // x の高さが大文字の高さの 0.7（同梱の書体の中央値。0.62〜0.76）として見積もる
  const cap = h.cap ?? (want.upper ? baseBox[3] : null);
  const xHeight = h.x ?? (want.upper ? (cap ?? 0) * 0.7 : baseBox[3]);
  const capHeight = cap ?? xHeight / 0.7;
  if (!(xHeight > 0 && capHeight > xHeight)) return null;
  /**
   * 印を付ける上の線：大文字は大文字の高さ、上に出る小文字（h・l。上端が x の高さと大文字の高さの間の 6 割より上）は
   * その上端、ほかの小文字は x の高さ（g の耳のように少し出るだけの字は、作者も印を上げない）
   */
  const lineOf = (top: number, upper: boolean) => (upper ? capHeight : top > xHeight + (capHeight - xHeight) * 0.6 ? top : xHeight);

  // アクセント（輪郭と、取り寄せ元の上の線からのすきま。下の印は、すきまを使わない）
  const fromExample = (upper: boolean) => {
    for (const e of examplesOf(want.mark)) {
      if (e === ch) continue;
      const p = letterParts(e)!;
      if (p.upper !== upper) continue;
      const real = parts.glyph(e);
      const b = real ? baseOf(p.base, p.mark) : null;
      if (!real || !b) continue;
      const [r, bb] = [align(real, em, clockwise), align(b, em, clockwise)];
      const rest = markOf(r, bb);
      if (!rest) continue;
      const box = boxOf(pointsOf(rest));
      const top = boxOf(pointsOf(bb.path))[3];
      // 印が字の上（下）に離れていなければ、輪郭の分け方が違う（字と印を1つの輪郭にした書体など）
      if (below ? box[3] > xHeight * 0.4 : box[1] < Math.min(top, lineOf(top, upper)) * 0.8) continue;
      return { path: rest, gap: box[1] - lineOf(top, upper), upper };
    }
    return null;
  };
  const fromAccent = () => {
    for (const a of MARKS.get(want.mark)!.accents) {
      const g = parts.glyph(a);
      if (!g || g.path.length === 0) continue;
      const path = align(g, em, clockwise).path;
      return { path, gap: boxOf(pointsOf(path))[1] - xHeight, upper: false };
    }
    return null;
  };
  const mark: { readonly path: readonly OutlineSegment[]; readonly gap: number; readonly upper: boolean } | null = fromExample(want.upper) ?? fromAccent() ?? fromExample(!want.upper);
  if (!mark) return null;

  const accent = pointsOf(mark.path);
  const box = boxOf(accent);
  let dx: number;
  let dy: number;
  if (below) {
    dy = 0;
    const lo = -em * 0.02;
    const hi = xHeight * 0.12;
    const at = middleBetween(base, lo, hi, (baseBox[0] + baseBox[2]) / 2);
    const top = box[3] - (box[3] - box[1]) * 0.25;
    const root = middleBetween(accent, top, box[3], (box[0] + box[2]) / 2);
    dx = at + parts.slant * (box[3] - (box[3] - box[1]) * 0.125 - (lo + hi) / 2) - root;
  } else {
    let gap = mark.gap;
    if (mark.upper !== want.upper) gap = want.upper ? gap * 0.75 : gap / 0.75;
    if (!(gap >= 0 && gap <= em * 0.2)) gap = em * 0.065 * (want.upper ? 0.75 : 1);
    const line = lineOf(baseBox[3], want.upper);
    dy = line + gap - box[1];
    const level = want.upper ? capHeight : xHeight;
    const at = middleBetween(base, level * 0.9, level + em * 0.05, (baseBox[0] + baseBox[2]) / 2);
    const foot = middleBetween(accent, box[1], box[1] + (box[3] - box[1]) * 0.25, (box[0] + box[2]) / 2);
    const root = ((box[0] + box[2]) / 2 + foot) / 2;
    const rootY = box[1] + dy + (box[3] - box[1]) * 0.125;
    dx = at + parts.slant * (rootY - (level * 0.95 + em * 0.025)) - root;
    // 印が字に重なるなら（上の線より高く出る字）、置き方が合っていない
    if (box[1] + dy < baseBox[3] - em * 0.03) return null;
  }
  // フォントの単位が整数の書体は、ずらす量を整数に（元の点の座標を整数のまま保つ）
  if (em >= 256) [dx, dy] = [Math.round(dx), Math.round(dy)];
  return { path: [...found.path, ...movePath(mark.path, dx, dy)], advance: found.advance, em, clockwise };
}
