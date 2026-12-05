// 「見ている人の読み取り」を、行・段落の推定の正解にする（docs/layout.md、手順は test/reading/）。
// 読み手（人か、画を読めるモデル）は、ページを描いた画だけを見て、段落ごとに行の文字列を書き起こす。ここでは：
// 1. 書き起こした行を、ページの字に結び付ける（align）。字の位置と文字だけを使い、推定（src/text/layout.ts）にも
//    コンテンツの順にも頼らない：字を「同じ高さで隣り合う」ものどうしで横の並び（row）にし、行の文字列を、並びの
//    文字列の中から（読み違いを許して）探す。同じ文字列が何か所もあれば、書き起こしの前後の行に近いものを選ぶ。
//    画に見えるものと抽出した字が食い違うところは、画の側に合わせる：
//    - 見えない字（描かない・透明・何も描かない字形）は、読まれるはずがないので数えない。
//    - 点線・下線（記入欄や目次のリーダー）は、読み手が書いても書かなくても、数が違っても同じ。
//    - 書体の Unicode の対応が間違っている文書は、字形ごとの字を書き起こしから解読する（decipher）。
//    - 絵として描かれた字（ロゴなど）は結び付かない。同じ言葉が本文にあっても、本文の行の字を取らせない。
// 2. 複数の読み手の読み取りを1つにまとめる（combine）：全員が読んだ字を、全員の段落の分け方の共通の細分（piece）に
//    分ける。読み手の誰かがつないだ・迷った切れ目は「どちらとも言える切れ目」（link）として残す。
// 3. 推定の結果と比べる（score）。切れ目ごとの判断と「どちらとも言える」の印も比べる（breakScore）。
//    答えの分かっているページで、読み手の確かさを測る（calibrate）。
// コーパスのPDFの文章は配れないので、正解には字の番号（抽出の添字）だけを残す（labels）。
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bidiClass, bidiLevels, bidiMirror, rebreakText, visualOrder, type TextChar, type TextLayout } from "../../src";

/** 読み手の答え。段落ごとの、見たままの行。prev: "maybe" は「前の段落とつながっているかもしれない」 */
export interface ReadParagraph {
  readonly lines: readonly string[];
  readonly prev?: "maybe";
}
export interface Reading {
  readonly paragraphs: readonly ReadParagraph[];
}

type Box = readonly [number, number, number, number];

/** インクのある字（空白でない字） */
interface Ink {
  readonly index: number;
  /** そろえた文字（fold）。Unicode の分からない字は U+FFFD。書き起こしから解読した字は、その字に置き換わる（decipher） */
  readonly text: string[];
  /** 字形を決めるもの：書体と文字コード */
  readonly font: object;
  readonly code: number;
  /** 字が並ぶ向き（度。横書きは字の x 軸、縦書きの書体は字の下） */
  readonly angle: number;
  /** 横書き用の書体の字（縦に積んで、直立した縦書きの行にもなる） */
  readonly upright: boolean;
  readonly corners: readonly (readonly [number, number])[];
  readonly box: Box;
  /** 同じ字を同じ場所に重ねたもの（太字に見せる）の添字 */
  readonly twins: number[];
}

const UNKNOWN = "\uFFFD";
const RTL = /[\p{Script=Arabic}\p{Script=Hebrew}]/u;

/**
 * 読む順の行の文字列を、見える順（左から右）に並べる（UAX #9 の規則そのもの。推定の側の「見える順 → 読む順」は使わない）。
 * base は行の向き（1 は右から左）、shaped は右から左の並びの中の括弧などを、見える形の字にするか
 */
function shown(text: string, base: 0 | 1, shaped: boolean): string[] {
  const chars = Array.from(text.normalize("NFKC"));
  const codes = chars.map((c) => c.codePointAt(0)!);
  const levels = bidiLevels(codes.map(bidiClass), base, codes).levels;
  return fold(
    visualOrder(levels)
      .map((i) => (shaped && levels[i]! & 1 ? String.fromCodePoint(bidiMirror(codes[i]!) ?? codes[i]!) : chars[i]!))
      .join(""),
  );
}

/** 比べる前に文字をそろえる：合字・全角は NFKC、空白は落とす、引用符・ハイフンの類は1つに */
export function fold(s: string): string[] {
  const t = s
    .normalize("NFKC")
    .replace(/[\s\u00a0\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/gu, "")
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[‐‑‒–—―−\u00ad]/g, "-")
    .replace(/[·∙●▪■◦‣⁃]/g, "•");
  return Array.from(t);
}

function inkOf(c: TextChar, index: number, bounds: Box | undefined): Ink | null {
  if (/^\s+$/u.test(c.text)) return null;
  // 見えない字（描かない・透明・既定で表示されない層）は、画にないので読めない
  if (c.renderMode === 3 || c.hidden || (c.fillAlpha === 0 && c.strokeAlpha === 0)) return null;
  // 何も描かない字形（空白の字形に、空白でない Unicode が付いている書体がある）も、画にない
  if (c.font.presence(c.glyph) === "empty") return null;
  const m = c.matrix;
  if (!m.every(Number.isFinite)) return null;
  const xl = Math.hypot(m[0], m[1]);
  const yl = Math.hypot(m[2], m[3]);
  if (!(xl > 1e-6) || !(yl > 1e-6)) return null;
  const w = Math.max(0, c.glyph.width * (c.font.fontMatrix[0] ?? 0.001));
  const v = c.font.vertical;
  // 字の枠（文字空間）：横書きは原点から送り幅・書体の下端から上端。縦書きは原点（上の中央）から下へ送りの分
  const [x0, x1, y0, y1] = v ? [-w / 2, w / 2, Math.min(0, (c.glyph.vertical?.w1 ?? -1000) / 1000), 0] : [0, w, c.font.descent, c.font.ascent];
  const corners = [
    [x0, y0],
    [x1, y0],
    [x0, y1],
    [x1, y1],
  ].map(([x, y]) => [x! * m[0] + y! * m[2] + m[4], x! * m[1] + y! * m[3] + m[5]] as const);
  const cx = (corners[0]![0] + corners[3]![0]) / 2;
  const cy = (corners[0]![1] + corners[3]![1]) / 2;
  if (bounds && (cx < bounds[0] || cx > bounds[2] || cy < bounds[1] || cy > bounds[3])) return null;
  // 並ぶ向き：横書きは字の x 軸、縦書きは y 軸の逆（下）
  const d = v ? ([-m[2] / yl, -m[3] / yl] as const) : ([m[0] / xl, m[1] / xl] as const);
  const xs = corners.map((q) => q[0]);
  const ys = corners.map((q) => q[1]);
  const text = fold(c.text);
  return {
    index,
    text: c.text === "" || text.length === 0 ? [UNKNOWN] : text,
    font: c.font,
    code: c.glyph.code,
    angle: Math.round((Math.atan2(d[1], d[0]) * 180) / Math.PI),
    upright: !v,
    corners,
    box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
    twins: [],
  };
}

/** s は並ぶ向き、t はそれに垂直な向きへの射影 */
interface Span {
  readonly s0: number;
  readonly s1: number;
  readonly t0: number;
  readonly t1: number;
}
function spanOf(k: Ink, angle: number): Span {
  const r = (angle * Math.PI) / 180;
  const d = [Math.cos(r), Math.sin(r)] as const;
  let [s0, s1, t0, t1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const q of k.corners) {
    const s = q[0] * d[0] + q[1] * d[1];
    const t = q[1] * d[0] - q[0] * d[1];
    s0 = Math.min(s0, s);
    s1 = Math.max(s1, s);
    t0 = Math.min(t0, t);
    t1 = Math.max(t1, t);
  }
  return { s0, s1, t0, t1 };
}
const turn = (angle: number) => (angle - 90 <= -180 ? angle + 270 : angle - 90);

/** 重ね打ち（同じ字が同じ場所に。字の高さの 0.12 倍まで）は、先の1つだけを残す */
function withoutTwins(inks: readonly Ink[]): Ink[] {
  const dropped = new Set<Ink>();
  const all = inks.map((k) => ({ k, p: spanOf(k, k.angle) })).sort((a, b) => a.k.angle - b.k.angle || a.p.s0 - b.p.s0);
  for (let i = 0; i < all.length; i++) {
    const a = all[i]!;
    if (dropped.has(a.k)) continue;
    const tol = (a.p.t1 - a.p.t0) * 0.12;
    for (let j = i + 1; j < all.length && all[j]!.k.angle === a.k.angle && all[j]!.p.s0 - a.p.s0 < tol; j++) {
      const b = all[j]!;
      if (dropped.has(b.k) || Math.abs(b.p.t0 - a.p.t0) >= tol || b.k.text.join("") !== a.k.text.join("")) continue;
      dropped.add(b.k);
      a.k.twins.push(b.k.index);
    }
  }
  return inks.filter((k) => !dropped.has(k));
}

/**
 * 同じ高さで隣り合う字の並び（行の向きに沿った順）。離れていても、同じ高さで間に字がなければ続く。
 * groups は、行の向き（度）ごとの字
 */
function rowsOf(groups: ReadonlyMap<number, readonly Ink[]>): Ink[][] {
  const rows: Ink[][] = [];
  for (const [angle, inks] of groups) {
    const g = inks.map((k) => ({ k, p: spanOf(k, angle) })).sort((a, b) => a.p.t0 + a.p.t1 - (b.p.t0 + b.p.t1));
    const tallest = g.reduce((h, x) => Math.max(h, x.p.t1 - x.p.t0), 0);
    // 右隣・左隣：高さが半分以上重なる字のうち、並ぶ向きで最も近いもの。互いに隣どうしなら続く
    const right = new Map<number, number>();
    const left = new Map<number, number>();
    const mid = (i: number) => g[i]!.p.s0 + g[i]!.p.s1;
    for (let i = 0; i < g.length; i++) {
      const a = g[i]!.p;
      const ac = a.s0 + a.s1;
      const at = a.t0 + a.t1;
      const scan = (j: number) => {
        const b = g[j]!.p;
        const overlap = Math.min(a.t1, b.t1) - Math.max(a.t0, b.t0);
        if (overlap < 0.5 * Math.min(a.t1 - a.t0, b.t1 - b.t0)) return;
        const bc = b.s0 + b.s1;
        if (bc > ac) {
          const r = right.get(i);
          if (r === undefined || bc < mid(r)) right.set(i, j);
        } else if (bc < ac) {
          const l = left.get(i);
          if (l === undefined || bc > mid(l)) left.set(i, j);
        }
      };
      for (let j = i + 1; j < g.length && g[j]!.p.t0 + g[j]!.p.t1 - at <= 2 * tallest; j++) scan(j);
      for (let j = i - 1; j >= 0 && at - (g[j]!.p.t0 + g[j]!.p.t1) <= 2 * tallest; j--) scan(j);
    }
    const next = (i: number) => {
      const j = right.get(i);
      return j !== undefined && left.get(j) === i ? j : undefined;
    };
    for (let i = 0; i < g.length; i++) {
      const l = left.get(i);
      if (l !== undefined && right.get(l) === i) continue;
      const row: Ink[] = [];
      for (let k: number | undefined = i; k !== undefined; k = next(k)) row.push(g[k]!.k);
      rows.push(row);
    }
  }
  return rows;
}

interface Hit {
  readonly from: number;
  readonly to: number;
  readonly cost: number;
}

/** 点線・下線（記入欄や目次のリーダー）。読み手は数えて書かないので、いくつあっても・なくても同じに扱う */
const leader = (ch: string) => ch === "." || ch === "_";
/** リーダーを数えずに照らす行（リーダーだけの行は、ふつうに照らす） */
const loose = (pattern: readonly string[]) => pattern.some((ch) => !leader(ch));

/** pattern に近い、text の部分（読み違い・抜け・余りを合わせて limit まで）。重なるものは最も近い1つ */
function search(pattern: readonly string[], text: readonly string[], limit: number): Hit[] {
  const m = pattern.length;
  const n = text.length;
  if (m === 0 || n === 0) return [];
  const skip = loose(pattern);
  const drop = pattern.map((ch) => (skip && leader(ch) ? 0 : 1));
  let cost = new Float64Array(m + 1);
  let start = new Int32Array(m + 1);
  let cost2 = new Float64Array(m + 1);
  let start2 = new Int32Array(m + 1);
  for (let i = 1; i <= m; i++) cost[i] = cost[i - 1]! + drop[i - 1]!;
  const ends: Hit[] = [];
  let last: Hit | null = null;
  for (let j = 1; j <= n; j++) {
    const ch = text[j - 1]!;
    const pass = skip && leader(ch) ? 0 : 1;
    cost2[0] = 0;
    start2[0] = j;
    for (let i = 1; i <= m; i++) {
      const sub = ch === pattern[i - 1] ? 0 : ch === UNKNOWN ? 0.5 : 1;
      let c = cost[i - 1]! + sub;
      let s = start[i - 1]!;
      if (cost2[i - 1]! + drop[i - 1]! < c) {
        c = cost2[i - 1]! + drop[i - 1]!;
        s = start2[i - 1]!;
      }
      if (cost[i]! + pass < c) {
        c = cost[i]! + pass;
        s = start[i]!;
      }
      cost2[i] = c;
      start2[i] = s;
    }
    [cost, cost2] = [cost2, cost];
    [start, start2] = [start2, start];
    const hit = cost[m]! <= limit && start[m]! < j ? { from: start[m]!, to: j, cost: cost[m]! } : null;
    // 続く終わりの位置のうち、最も近いもの（同じなら先のもの）を1つ
    if (hit && last && hit.from < last.to) {
      if (hit.cost < last.cost) last = hit;
    } else {
      if (last && last.to > last.from) ends.push(last);
      last = hit;
    }
  }
  if (last && last.to > last.from) ends.push(last);
  return ends;
}

/** 行の文字数に応じた、読み違いの許し（短い行は1字も違えない） */
const allowance = (pattern: readonly string[]) => {
  const m = loose(pattern) ? pattern.filter((ch) => !leader(ch)).length : pattern.length;
  return m < 5 ? 0 : Math.max(1, Math.floor(m * 0.2));
};

interface Candidate {
  readonly inks: readonly Ink[];
  readonly cost: number;
  readonly box: Box;
  /** 縦に積んだ並び（直立した縦書き）で見つけた */
  readonly stacked: boolean;
}

const boxOf = (inks: readonly Ink[]): Box => [
  Math.min(...inks.map((k) => k.box[0])),
  Math.min(...inks.map((k) => k.box[1])),
  Math.max(...inks.map((k) => k.box[2])),
  Math.max(...inks.map((k) => k.box[3])),
];
const gap = (a: Box, b: Box) => Math.hypot(Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3]));

/**
 * 書体の Unicode の対応が間違っている文書（字は正しく見えるのに、抽出した文字は別の字・分からない字）を、書き起こしから
 * 解読する。字形（書体と文字コード）ごとに、見えている字を決める：
 * - 見つからなかった行と同じ長さの、並びの部分が、「同じ字形は同じ字に、違う字形は違う字に」対応すれば、その対応を採る。
 *   初めは、偶然には起きない長さの行（20字以上・8種類以上の字）だけ。対応が分かり始めたら、短い行も、分かっている字が
 *   4つ以上（分からない字の半分以上）合う部分から、残りの字形を足していく。
 * 字の文字（text）を、解読した字に置き換える。置き換わった字の数を返す。
 */
function decipher(patterns: readonly string[][], rows: readonly Ink[][]): number {
  const known = new Map<object, Map<number, string>>();
  const done = new Set<string[]>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of patterns) {
      const m = p.length;
      if (done.has(p) || m < 5) continue;
      const long = m >= 20 && new Set(p).size >= 8;
      if (known.size === 0 && !long) continue;
      window: for (const row of rows) {
        // 1つの字形が1字に当たる並びだけ（合字の字形は、この行では解読できない）
        for (let o = 0; o + m <= row.length; o++) {
          const fresh = new Map<object, Map<number, string>>();
          const images = new Map<object, Map<string, number>>();
          let same = 0;
          let learned = 0;
          let differs = false;
          let fits = true;
          for (let i = 0; i < m && fits; i++) {
            const k = row[o + i]!;
            const ch = p[i]!;
            const have = known.get(k.font)?.get(k.code);
            if (have !== undefined) {
              if (have === ch) same++;
              else fits = false;
              continue;
            }
            const f = fresh.get(k.font) ?? fresh.set(k.font, new Map()).get(k.font)!;
            const g = images.get(k.font) ?? images.set(k.font, new Map()).get(k.font)!;
            const was = f.get(k.code);
            if (was === undefined) {
              // 違う字形が同じ字に当たるなら、換字ではない
              if (g.has(ch)) fits = false;
              else {
                f.set(k.code, ch);
                g.set(ch, k.code);
                learned++;
                if (k.text.length !== 1 || k.text[0] !== ch) differs = true;
              }
            } else if (was !== ch) fits = false;
          }
          if (!fits) continue;
          if (!long && !(same >= 4 && same * 2 >= m - same)) continue;
          // 抽出した文字のとおりに読めている部分（その行は、ほかの行に取られただけ）からは、何も学ばない
          if (same === 0 && !differs) {
            done.add(p);
            break window;
          }
          for (const [font, f] of fresh) for (const [code, ch] of f) (known.get(font) ?? known.set(font, new Map()).get(font)!).set(code, ch);
          done.add(p);
          if (learned > 0) grew = true;
          break window;
        }
      }
    }
  }
  let changed = 0;
  for (const row of rows)
    for (const k of row) {
      const ch = known.get(k.font)?.get(k.code);
      if (ch === undefined || (k.text.length === 1 && k.text[0] === ch)) continue;
      k.text.splice(0, k.text.length, ch);
      changed++;
    }
  return changed;
}

export interface Aligned {
  /** 段落ごと・行ごとの字（抽出の添字。昇順）。見つからなかった行は null */
  readonly paragraphs: { readonly lines: (number[] | null)[]; readonly prev?: "maybe" }[];
  /** 画に見えるはずの、インクのある字の数 */
  readonly inks: number;
  /** どの行にも入らなかった字 */
  readonly unread: number[];
  /** 見つからなかった行。by は、その行に当たる字を先に取った行（あれば） */
  readonly missed: { readonly paragraph: number; readonly line: number; readonly text: string; readonly by: string[] }[];
  /** 抽出した文字が見えている字と違っていて、書き起こしから解読した字の数 */
  readonly deciphered: number;
}

/** 書き起こした行を、ページの字に結び付ける */
export function align(chars: readonly TextChar[], reading: Reading, bounds?: Box): Aligned {
  const inks: Ink[] = [];
  chars.forEach((c, i) => {
    const k = inkOf(c, i, bounds);
    if (k) inks.push(k);
  });
  const seen = withoutTwins(inks);
  // 並びの文字列と、その各文字がどの字のものか
  const textsOf = (rows: readonly Ink[][]) =>
    rows.map((row) => {
      const text: string[] = [];
      const owner: Ink[] = [];
      for (const k of row)
        for (const ch of k.text) {
          text.push(ch);
          owner.push(k);
        }
      return { text, owner };
    });
  const natural = new Map<number, Ink[]>();
  for (const k of seen) (natural.get(k.angle) ?? natural.set(k.angle, []).get(k.angle)!).push(k);
  const rows = rowsOf(natural);
  // 横書き用の書体の字を縦に積んだ行（直立した縦書き。横倒しの英数字は、もとから下向きに並ぶ）は、
  // 横の並びで見つからなかった行のためだけに、要るときに作る
  let upright: { rows: Ink[][]; texts: ReturnType<typeof textsOf> } | null = null;
  const stackedRows = () => {
    if (!upright) {
      const groups = new Map<number, Ink[]>();
      for (const [angle, inks] of natural) {
        const stack = inks.filter((k) => k.upright);
        if (stack.length) groups.set(turn(angle), [...stack, ...(natural.get(turn(angle)) ?? [])]);
      }
      const r = rowsOf(groups);
      upright = { rows: r, texts: textsOf(r) };
    }
    return upright;
  };
  interface Slot {
    readonly paragraph: number;
    readonly line: number;
    readonly order: number;
    readonly text: string;
    readonly pattern: string[];
    candidates: Candidate[];
    placed: Candidate | null;
  }
  const slots: Slot[] = [];
  reading.paragraphs.forEach((p, pi) => p.lines.forEach((text, li) => slots.push({ paragraph: pi, line: li, order: slots.length, text, pattern: fold(text), candidates: [], placed: null })));
  let texts = textsOf(rows);
  const find = (s: Slot) => {
    const limit = allowance(s.pattern);
    const candidates: Candidate[] = [];
    const add = (pat: readonly string[], among = texts, stacked = false) => {
      among.forEach(({ text, owner }) => {
        for (const h of search(pat, text, limit)) {
          const found = [...new Set(owner.slice(h.from, h.to))];
          const same = candidates.findIndex((c) => c.inks.length === found.length && c.inks[0] === found[0] && c.inks[c.inks.length - 1] === found[found.length - 1]);
          if (same < 0) candidates.push({ inks: found, cost: h.cost, box: boxOf(found), stacked });
          else if (h.cost < candidates[same]!.cost) candidates[same] = { inks: found, cost: h.cost, box: boxOf(found), stacked };
        }
      });
    };
    add(s.pattern);
    // 右から左の文字は、並び（左から右）では逆の順。数・英字が混ざる行は、見える順（Unicode の双方向の規則。行の向きは
    // どちらもありうる。右から左の並びの中の括弧は、見える形の字で入っている文書と、読む順の字のままの文書がある）
    if (RTL.test(s.text)) {
      add([...s.pattern].reverse());
      for (const base of [1, 0] as const) for (const shaped of [false, true]) add(shown(s.text, base, shaped));
      // 同じ場所を、合い方の悪い並べ方でも見つけたものは落とす（その場所の候補は、最もよく合う並べ方のものだけ。
      // 同じだけ合うなら、字を多く拾うほう：行の向きを逆に見た並べ方は、行の端の点を落として合う）
      const sets = candidates.map((c) => new Set(c.inks));
      const better = (o: Candidate, c: Candidate) => o.cost < c.cost || (o.cost === c.cost && o.inks.length > c.inks.length);
      const worse = candidates.map((c, i) => candidates.some((o, j) => j !== i && better(o, c) && o.inks.some((k) => sets[i]!.has(k))));
      candidates.splice(0, candidates.length, ...candidates.filter((_, i) => !worse[i]));
    }
    if (candidates.length === 0) add(s.pattern, stackedRows().texts, true);
    s.candidates = candidates;
    s.placed = null;
  };
  // 置く：ほかに候補のない行から。候補がいくつもある行は、書き起こしで前後の（もう置いた）行に近いものを選ぶ。
  // 手がかりが何もなければ、書き起こしの順で最初の行を、上・左の候補に置く。
  // 短い行は、その候補を中に含む長い行が置かれるまで待つ（絵の中の字と同じ言葉が本文の行の中にあっても、
  // 本文の行の字を取らない）
  const taken = new Set<Ink>();
  const free = (c: Candidate) => c.inks.every((k) => !taken.has(k));
  let within = new Map<Candidate, { slot: Slot; candidate: Candidate }[]>();
  const nest = () => {
    within = new Map();
    const all = slots.flatMap((slot) => slot.candidates.map((candidate) => ({ slot, candidate, set: new Set(candidate.inks) })));
    for (const a of all)
      for (const b of all) {
        const [c, d] = [a.candidate, b.candidate];
        if (a.slot === b.slot || d.inks.length <= c.inks.length) continue;
        if (c.box[0] < d.box[0] || c.box[1] < d.box[1] || c.box[2] > d.box[2] || c.box[3] > d.box[3]) continue;
        if (c.inks.every((k) => b.set.has(k))) (within.get(c) ?? within.set(c, []).get(c)!).push(b);
      }
  };
  const held = (c: Candidate) => (within.get(c) ?? []).some((o) => !o.slot.placed && free(o.candidate));
  const context = (s: Slot): Box[] => {
    const out: Box[] = [];
    for (const step of [-1, 1])
      for (let i = s.order + step; i >= 0 && i < slots.length; i += step)
        if (slots[i]!.placed) {
          out.push(slots[i]!.placed!.box);
          break;
        }
    return out;
  };
  const reach = (c: Candidate, around: readonly Box[]) => around.reduce((d, b) => d + gap(c.box, b), 0);
  const place = () => {
    for (;;) {
      let best: { slot: Slot; candidate: Candidate; margin: number } | null = null;
      let waiting: Slot | null = null;
      for (const s of slots) {
        if (s.placed) continue;
        const open = s.candidates.filter(free);
        if (open.length === 0) continue;
        // 読み違いの少ない候補だけを比べる
        const least = Math.min(...open.map((c) => c.cost));
        const good = open.filter((c) => c.cost <= least + 0.5);
        if (good.some(held)) continue;
        let pick: { candidate: Candidate; margin: number };
        if (good.length === 1) pick = { candidate: good[0]!, margin: Infinity };
        else {
          const around = context(s);
          if (around.length === 0) {
            waiting ??= s;
            continue;
          }
          const ranked = good.map((c) => ({ c, d: reach(c, around) })).sort((a, b) => a.d - b.d);
          pick = { candidate: ranked[0]!.c, margin: ranked[1]!.d - ranked[0]!.d };
        }
        if (!best || pick.margin > best.margin) best = { slot: s, ...pick };
        if (best.margin === Infinity) break;
      }
      if (!best && waiting) {
        const open = waiting.candidates.filter(free);
        const least = Math.min(...open.map((c) => c.cost));
        // ページの上・左から（ユーザー空間は上が大きい）
        const first = open.filter((c) => c.cost <= least + 0.5).sort((a, b) => b.box[3] - a.box[3] || a.box[0] - b.box[0])[0]!;
        best = { slot: waiting, candidate: first, margin: 0 };
      }
      if (!best) break;
      best.slot.placed = best.candidate;
      for (const k of best.candidate.inks) taken.add(k);
    }
  };
  slots.forEach(find);
  nest();
  place();
  // 見つからない行が残ったら、書体の Unicode の対応が間違っているのかもしれない。書き起こしから字を解読できたら、
  // 解読した字で初めからやり直す
  const deciphered = slots.some((s) => !s.placed) ? decipher(slots.filter((s) => !s.placed).map((s) => s.pattern), rows) : 0;
  if (deciphered > 0) {
    texts = textsOf(rows);
    if (upright) (upright as { texts: typeof texts; rows: Ink[][] }).texts = textsOf((upright as { rows: Ink[][] }).rows);
    taken.clear();
    slots.forEach(find);
    nest();
    place();
  }
  // 行の端で読み落とした字（句読点・注の印など）：同じ並びで、置いた行の字のすぐ隣（字の高さの 0.6 倍まで）に
  // 残った2字までは、その行に入れる（両隣にあれば近い方）。それより長く残ったものは、読まれなかった字。
  // 点線（リーダー）は、長さによらず、その前の字の行（右から左の行は、後ろの字の行）に入れる。
  // 横の並びでは横の行にだけ、縦に積んだ並びでは縦の行にだけ入れる（上下に隣り合う別の行に入れない）
  const owner = new Map<Ink, Slot>();
  for (const s of slots) for (const k of s.placed?.inks ?? []) owner.set(k, s);
  const extra = new Map<Slot, Ink[]>();
  const adopt = (rows: readonly Ink[][], stacked: boolean) => {
    const anchor = (k: Ink | undefined) => (k && owner.get(k)?.placed?.stacked === stacked && owner.get(k)!.placed!.inks.includes(k) ? k : null);
    const give = (ks: readonly Ink[], to: Slot) => {
      (extra.get(to) ?? extra.set(to, []).get(to)!).push(...ks);
      for (const k of ks) owner.set(k, to);
    };
    for (const row of rows) {
      for (let i = 0; i < row.length; ) {
        if (owner.has(row[i]!)) {
          i++;
          continue;
        }
        let j = i;
        while (j + 1 < row.length && !owner.has(row[j + 1]!)) j++;
        let run = row.slice(i, j + 1);
        const before = anchor(row[i - 1]);
        const after = anchor(row[j + 1]);
        i = j + 1;
        const dots = (k: Ink) => k.text.every(leader);
        if (after && RTL.test(after.text.join(""))) {
          let n = run.length;
          while (n > 0 && dots(run[n - 1]!)) n--;
          give(run.slice(n), owner.get(after)!);
          run = run.slice(0, n);
        } else if (before) {
          let n = 0;
          while (n < run.length && dots(run[n]!)) n++;
          give(run.slice(0, n), owner.get(before)!);
          // 点線の先に残った字は、点線をはさむので、前の行の「すぐ隣」ではない
          if (n > 0) {
            run = run.slice(n);
            if (run.length === 0 || run.length > 2 || !after) continue;
            const size = Math.max(run[0]!.box[2] - run[0]!.box[0], run[0]!.box[3] - run[0]!.box[1]);
            if (gap(after.box, run[run.length - 1]!.box) <= 0.6 * size) give(run, owner.get(after)!);
            continue;
          }
        }
        // 並びの初めの点線（前の行から続く記入欄）は、後ろの字の行に
        if (!before && after && run.every(dots)) {
          give(run, owner.get(after)!);
          continue;
        }
        if (run.length === 0 || run.length > 2) continue;
        const size = Math.max(run[0]!.box[2] - run[0]!.box[0], run[0]!.box[3] - run[0]!.box[1]);
        const dl = before ? gap(before.box, run[0]!.box) : Infinity;
        const dr = after ? gap(after.box, run[run.length - 1]!.box) : Infinity;
        if (Math.min(dl, dr) <= 0.6 * size) give(run, owner.get(dl <= dr ? before! : after!)!);
      }
    }
  };
  adopt(rows, false);
  if (upright) adopt((upright as { rows: Ink[][] }).rows, true);
  const paragraphs: { lines: (number[] | null)[]; prev?: "maybe" }[] = reading.paragraphs.map((p) => ({ lines: [], ...(p.prev ? { prev: p.prev } : {}) }));
  const missed: Aligned["missed"] = [];
  for (const s of slots) {
    if (!s.placed) {
      paragraphs[s.paragraph]!.lines.push(null);
      const by = new Set(s.candidates.flatMap((c) => c.inks.flatMap((k) => (owner.has(k) ? [owner.get(k)!.text] : []))));
      missed.push({ paragraph: s.paragraph, line: s.line, text: s.text, by: [...by] });
      continue;
    }
    const all = [...s.placed.inks, ...(extra.get(s) ?? [])];
    paragraphs[s.paragraph]!.lines.push(all.flatMap((k) => [k.index, ...k.twins]).sort((a, b) => a - b));
  }
  const twins = new Set(inks.flatMap((k) => k.twins));
  const unread = inks.filter((k) => !owner.has(k) && !twins.has(k.index)).map((k) => k.index);
  return { paragraphs, inks: inks.length, unread, missed, deciphered };
}

/** コーパスのページの正解の置き場所（<ファイル名>-<ページ>.json） */
export const labelsDir = fileURLToPath(new URL("../corpus/reading/", import.meta.url));
export const labelName = (file: string, page: number) => `${file.replace(/\.pdf$/i, "")}-${page}.json`;

/** 正解の1ページ分。字は抽出の添字で、文章は持たない */
export interface PageLabels {
  readonly file: string;
  /** 1 から */
  readonly page: number;
  /** 抽出した字の数と、その位置の要約（抽出の順が変わったら、添字は使えない） */
  readonly chars: number;
  readonly digest: string;
  readonly readers: readonly string[];
  /** 画に見えるはずの字のうち、正解に入った字の数と、全体の数 */
  readonly covered: readonly [number, number];
  /** 段落（全員の分け方の共通の細分）。行は字の添字の範囲（"3-40,42" の形） */
  readonly paragraphs: { readonly lines: readonly string[]; readonly unsureLines?: true }[];
  /**
   * どちらとも言える切れ目：段落 a と b（番号）は、1つの段落かもしれない。votes は読み手ごとの判断
   * （J: つないだ、S: 分けた、M: 分けたが迷った）
   */
  readonly links: readonly (readonly [number, number, string])[];
}

/** 字の位置の要約（文字は入れない：読み方の表が良くなっても、添字が同じなら正解は使える） */
export function digestOf(chars: readonly TextChar[]): string {
  const h = createHash("sha256");
  for (const c of chars) h.update(`${c.matrix[4].toFixed(2)},${c.matrix[5].toFixed(2)};`);
  return h.digest("hex").slice(0, 16);
}

const ranges = (xs: readonly number[]): string => {
  const out: string[] = [];
  for (let i = 0; i < xs.length; ) {
    let j = i;
    while (j + 1 < xs.length && xs[j + 1] === xs[j]! + 1) j++;
    out.push(i === j ? `${xs[i]}` : `${xs[i]}-${xs[j]}`);
    i = j + 1;
  }
  return out.join(",");
};
export const indices = (s: string): number[] =>
  s.split(",").flatMap((r) => {
    const [a, b] = r.split("-").map(Number);
    return Array.from({ length: (b ?? a!) - a! + 1 }, (_, i) => a! + i);
  });

export interface Combined {
  readonly paragraphs: { readonly lines: number[][]; readonly unsureLines: boolean }[];
  readonly links: [number, number, string][];
  readonly covered: number;
  /** 読み手ごとの段落（全部の行が見つかったもの）の数と、そのうち全員が同じ字の集まりにしたもの */
  readonly agreement: { readonly paragraphs: number; readonly same: number }[];
}

/** 複数の読み手の読み取りを、1つの正解にまとめる */
export function combine(readings: readonly Aligned[]): Combined {
  // 字 → 読み手ごとの（段落, 行）
  const where = readings.map((r) => {
    const m = new Map<number, [number, number]>();
    r.paragraphs.forEach((p, pi) => p.lines.forEach((l, li) => l?.forEach((c) => m.set(c, [pi, li]))));
    return m;
  });
  // 行の欠けた段落は、その読み手がどこまでを1つと読んだかが分からないので、その字は正解に入れない
  const broken = readings.map((r) => new Set(r.paragraphs.flatMap((p, i) => (p.lines.some((l) => l === null) ? [i] : []))));
  const common = [...where[0]!.keys()].filter((c) => where.every((m, r) => m.has(c) && !broken[r]!.has(m.get(c)![0]))).sort((a, b) => a - b);
  // 共通の細分：どの読み手でも同じ段落にある字の集まり。順は最初の読み手の段落・行の順
  const pieces = new Map<string, number[]>();
  for (const c of common) {
    const key = where.map((m) => m.get(c)![0]).join("|");
    (pieces.get(key) ?? pieces.set(key, []).get(key)!).push(c);
  }
  const order = [...pieces.entries()].sort((a, b) => {
    const [pa, la] = where[0]!.get(a[1][0]!)!;
    const [pb, lb] = where[0]!.get(b[1][0]!)!;
    return pa - pb || la - lb || a[1][0]! - b[1][0]!;
  });
  const ids = new Map(order.map(([key], i) => [key, i]));
  const pieceOf = new Map<number, number>();
  for (const [key, cs] of order) for (const c of cs) pieceOf.set(c, ids.get(key)!);
  const paragraphs = order.map(([, cs]) => {
    // 行：読み手ごとの行の分け方が同じなら、それ。違えば最初の読み手のもの（unsureLines）
    const split = where.map((m) => {
      const lines = new Map<number, number[]>();
      for (const c of cs) {
        const l = m.get(c)![1];
        (lines.get(l) ?? lines.set(l, []).get(l)!).push(c);
      }
      return [...lines.entries()].sort((a, b) => a[0] - b[0]).map(([, l]) => l);
    });
    const shape = (ls: number[][]) => ls.map((l) => l.join(",")).sort().join("|");
    return { lines: split[0]!, unsureLines: split.some((s) => shape(s) !== shape(split[0]!)) };
  });
  // 切れ目：読み手のある段落が2つ以上の piece を持てば、その読み手はそこをつないだ。prev: "maybe" は迷った
  const votes = new Map<string, string[]>();
  const vote = (a: number, b: number, r: number, v: string) => {
    if (a === b) return;
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    const vs = votes.get(key) ?? votes.set(key, Array<string>(readings.length).fill("S")).get(key)!;
    if (vs[r] !== "J") vs[r] = v;
  };
  readings.forEach((r, ri) => {
    let before: number | null = null;
    r.paragraphs.forEach((p, pi) => {
      const inside: number[] = [];
      for (const l of p.lines) for (const c of l ?? []) if (pieceOf.has(c) && !inside.includes(pieceOf.get(c)!)) inside.push(pieceOf.get(c)!);
      inside.sort((a, b) => a - b);
      for (let i = 1; i < inside.length; i++) vote(inside[i - 1]!, inside[i]!, ri, "J");
      if (broken[ri]!.has(pi) || inside.length === 0) {
        before = null;
        return;
      }
      if (p.prev === "maybe" && before !== null) vote(before, inside[0]!, ri, "M");
      before = inside[inside.length - 1]!;
    });
  });
  const links = [...votes.entries()].map(([key, vs]) => [...key.split(",").map(Number), vs.join("")] as [number, number, string]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const agreement = readings.map((r, ri) => {
    let n = 0;
    let same = 0;
    r.paragraphs.forEach((p, pi) => {
      if (broken[ri]!.has(pi)) return;
      n++;
      const cs = p.lines.flatMap((l) => l ?? []).filter((c) => pieceOf.has(c));
      const inside = new Set(cs.map((c) => pieceOf.get(c)!));
      if (inside.size === 1 && cs.length === order[[...inside][0]!]![1].length) same++;
    });
    return { paragraphs: n, same };
  });
  return { paragraphs, links, covered: common.length, agreement };
}

export function labelsOf(file: string, page: number, chars: readonly TextChar[], readers: readonly string[], inks: number, c: Combined): PageLabels {
  return {
    file,
    page,
    chars: chars.length,
    digest: digestOf(chars),
    readers,
    covered: [c.covered, inks],
    paragraphs: c.paragraphs.map((p) => ({ lines: p.lines.map(ranges), ...(p.unsureLines ? { unsureLines: true as const } : {}) })),
    links: c.links,
  };
}

/** a の集まりのうち、b の1つの集まりとちょうど同じ字のもの（b にない字は見ない）と、比べた数 */
export function sameGroups(a: readonly (readonly number[])[], b: readonly (readonly number[])[]): [number, number] {
  const inB = new Map<number, number>();
  b.forEach((p, i) => p.forEach((c) => inB.set(c, i)));
  const inA = new Set(a.flat());
  const sizeB = b.map((p) => p.filter((c) => inA.has(c)).length);
  let same = 0;
  let n = 0;
  for (const p of a) {
    const cs = p.filter((c) => inB.has(c));
    if (cs.length === 0) continue;
    n++;
    const owners = new Set(cs.map((c) => inB.get(c)!));
    if (owners.size === 1 && sizeB[[...owners][0]!] === cs.length) same++;
  }
  return [same, n];
}

/** 読み手の確かさ：答えの分かっているページ（Chromium の組版）の正解と比べる */
export interface Calibration {
  /** 正解の段落・行の数と、読み手が同じ字の集まりにしたもの */
  paragraphs: number;
  same: number;
  lines: number;
  sameLines: number;
  /** 判断が逆の切れ目（どちらも迷っていない：読み違い） */
  wrong: number;
  /** どちらかが迷った切れ目（どちらとも言える） */
  unsure: number;
}
export function calibrate(truth: Aligned, reader: Aligned): Calibration {
  const want = truth.paragraphs.map((p) => p.lines.flatMap((l) => l ?? []));
  const wantLines = truth.paragraphs.flatMap((p) => p.lines.map((l) => l ?? []));
  const got = reader.paragraphs.filter((p) => p.lines.every((l) => l)).map((p) => p.lines.flatMap((l) => l!));
  const gotLines = reader.paragraphs.flatMap((p) => p.lines.flatMap((l) => (l ? [l] : [])));
  // 正解と読み手を2人の読み手としてまとめると、判断の違う切れ目が残る
  const breaks = combine([truth, reader]).links.map((l) => l[2]);
  const wrong = breaks.filter((v) => v === "JS" || v === "SJ").length;
  return { paragraphs: want.length, same: sameGroups(want, got)[0], lines: wantLines.length, sameLines: sameGroups(wantLines, gotLines)[0], wrong, unsure: breaks.length - wrong };
}

/** 正解のファイルの中身（段落を1行に1つ。差分で、どの段落が変わったかが見える） */
export function labelsText(l: PageLabels): string {
  const head = Object.entries({ file: l.file, page: l.page, chars: l.chars, digest: l.digest, readers: l.readers, covered: l.covered }).map(([k, v]) => ` ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  const list = (name: string, xs: readonly unknown[], last: boolean) => [` ${JSON.stringify(name)}: [`, xs.map((x) => `  ${JSON.stringify(x)}`).join(",\n"), ` ]${last ? "" : ","}`].filter((x) => x !== "");
  return ["{", ...head, ...list("paragraphs", l.paragraphs, false), ...list("links", l.links, true), "}", ""].join("\n");
}

export interface Score {
  /** 正解の段落の数 */
  paragraphs: number;
  /** 推定の1つの段落と、ちょうど同じ字 */
  exact: number;
  /** 推定の段落が、どちらとも言える切れ目でつながる正解の段落をまとめたものと同じ（別の読み方として合っている） */
  open: number;
  split: number;
  merged: number;
  /** 正解の行（読み手の行の分け方がそろった段落のもの）の数と、推定の1つの行とちょうど同じ字のもの */
  lines: number;
  lineExact: number;
}

/** 推定の結果を、正解と比べる。正解に入っていない字は見ない */
export function score(layout: TextLayout, labels: PageLabels): Score {
  const truth = labels.paragraphs.map((p) => p.lines.map(indices));
  const piece = new Map<number, number>();
  truth.forEach((p, i) => p.forEach((l) => l.forEach((c) => piece.set(c, i))));
  const ours = new Map<number, number>();
  const ourLine = new Map<number, number>();
  const sizes = new Map<number, number>();
  const lineSizes = new Map<number, number>();
  const covers = new Map<number, Set<number>>();
  let n = 0;
  layout.paragraphs.forEach((p, i) => {
    for (const l of p.lines) {
      for (const c of l.chars) {
        if (!piece.has(c)) continue;
        ours.set(c, i);
        ourLine.set(c, n);
        sizes.set(i, (sizes.get(i) ?? 0) + 1);
        lineSizes.set(n, (lineSizes.get(n) ?? 0) + 1);
        (covers.get(i) ?? covers.set(i, new Set()).get(i)!).add(piece.get(c)!);
      }
      n++;
    }
  });
  const linked = new Map<number, Set<number>>();
  for (const [a, b] of labels.links) {
    (linked.get(a) ?? linked.set(a, new Set()).get(a)!).add(b);
    (linked.get(b) ?? linked.set(b, new Set()).get(b)!).add(a);
  }
  /** 正解の段落の集まりが、切れ目でひと続きにつながっている */
  const connected = (ps: Set<number>) => {
    const [first] = ps;
    const seen = new Set([first!]);
    const queue = [first!];
    while (queue.length) for (const q of linked.get(queue.pop()!) ?? []) if (ps.has(q) && !seen.has(q)) (seen.add(q), queue.push(q));
    return seen.size === ps.size;
  };
  const out: Score = { paragraphs: truth.length, exact: 0, open: 0, split: 0, merged: 0, lines: 0, lineExact: 0 };
  truth.forEach((p, i) => {
    const cs = p.flat();
    const found = new Set(cs.map((c) => ours.get(c) ?? -1));
    if (found.size > 1 || found.has(-1)) out.split++;
    // 推定の段落が持つ正解の段落が、全部そろっていて（字が欠けない）、切れ目でつながっていれば、別の読み方
    const whole = (o: number) => {
      const ps = covers.get(o)!;
      const total = [...ps].reduce((t, q) => t + truth[q]!.flat().length, 0);
      return total === sizes.get(o) && connected(ps);
    };
    const others = [...found].filter((o) => o !== -1 && covers.get(o)!.size > 1);
    const merged = others.some((o) => !whole(o));
    if (merged) out.merged++;
    if (found.size === 1 && !found.has(-1)) {
      if (others.length === 0) out.exact++;
      else if (!merged) out.open++;
    }
    if (labels.paragraphs[i]!.unsureLines) return;
    for (const l of p) {
      out.lines++;
      const ls = new Set(l.map((c) => ourLine.get(c) ?? -1));
      if (ls.size === 1 && !ls.has(-1) && lineSizes.get([...ls][0]!) === l.length) out.lineExact++;
    }
  });
  return out;
}

export interface BreakScore {
  /** 正解と比べられる切れ目（前後の行が、どちらも正解の段落の字を持つ）の数 */
  breaks: number;
  /** 判断が正解と食い違う切れ目（正解でどちらとも言える切れ目は、どちらでも合っている） */
  wrong: number;
  /** 推定が「どちらとも言える」とした切れ目（TextBreak.open）と、そのうち判断が正解と食い違うもの */
  flagged: number;
  flaggedWrong: number;
  /**
   * 切り替えて届く一致（score の exact + open）：推定が「どちらとも言える」とした切れ目のうち、食い違うものだけを
   * 切り替えた読み方（rebreakText）と、食い違う切れ目をすべて切り替えた読み方
   */
  reach: number;
  reachAll: number;
}

/**
 * 切れ目ごとの判断を、正解と比べる。行は、その字の最も多くが入る正解の段落のものとする。2行が同じ段落なら
 * つなぐのが正解、別の段落なら分けるのが正解、どちらとも言える切れ目でつながる別の段落なら、どちらでも合っている
 */
export function breakScore(layout: TextLayout, labels: PageLabels): BreakScore {
  const owner = new Map<number, number>();
  labels.paragraphs.forEach((p, i) => {
    for (const l of p.lines) for (const c of indices(l)) owner.set(c, i);
  });
  const group = labels.paragraphs.map((_, i) => i);
  const find = (i: number): number => (group[i] === i ? i : (group[i] = find(group[i]!)));
  for (const [a, b] of labels.links) group[find(a)] = find(b);
  const of = (line: number): number | null => {
    const count = new Map<number, number>();
    for (const c of layout.lines[line]!.chars) {
      const o = owner.get(c);
      if (o !== undefined) count.set(o, (count.get(o) ?? 0) + 1);
    }
    let best: number | null = null;
    for (const [o, n] of count) if (best === null || n > count.get(best)! || (n === count.get(best)! && o < best)) best = o;
    return best;
  };
  const out: BreakScore = { breaks: 0, wrong: 0, flagged: 0, flaggedWrong: 0, reach: 0, reachAll: 0 };
  const flagged = new Map<number, boolean>();
  const all = new Map<number, boolean>();
  layout.breaks.forEach((b, k) => {
    const [pa, pb] = [of(b.after), of(b.before)];
    if (pa === null || pb === null) return;
    out.breaks++;
    if (b.open) out.flagged++;
    if (pa !== pb && find(pa) === find(pb)) return;
    if ((pa !== pb) === b.split) return;
    out.wrong++;
    all.set(k, !b.split);
    if (!b.open) return;
    out.flaggedWrong++;
    flagged.set(k, !b.split);
  });
  const right = (l: TextLayout) => {
    const s = score(l, labels);
    return s.exact + s.open;
  };
  out.reach = right(rebreakText(layout, flagged));
  out.reachAll = right(rebreakText(layout, all));
  return out;
}
