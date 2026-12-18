// 似た書体（Phase 3）：元の書体にない字を、同梱の自由な書体から、元の書体の形に合わせて作る。
//
// 元の書体の字（文書の書体のプログラムにある、英字と数字）を手本にして：
// 1. 候補を安く絞る：字ごとの送り幅の比と高さの比が、字によらず一定か（同じ骨組みの書体ほど一定）。書体の
//    ファイルを読まずに絞れるよう、比べる値は小さな目録（SimilarSignature）にしておける（rankSimilar）。
// 2. 絞った候補を合わせる：可変フォントは、幅の軸を送り幅の比が 1 になる位置に、太さの軸をインクの面積が同じになる
//    位置にする。それから縦横の倍率（高さ・送り幅の比の中央値）と、傾き（x' = x + k·y。いくつかの字の形の違いが
//    最も小さい k）。
// 3. 形の違い（outlineDifference：違う画素の面積 / 輪郭の長さ。em あたりの平均のずれ）の平均が最も小さい候補を選ぶ。
// 選んだ書体と合わせ方で、ない字を作る（similarGlyph）。形の違いは、知らせ方を決めるのに使う。
// コーパスで、ある字を隠して作ると（1つ抜き）、本物との違いは中央値 7/1000 em（docs/fonts.md・docs/decisions.md）。

import { PdfError } from "../errors";
import { FontFormatError } from "./binary";
import { trueTypeGlyphOutline, type GlyphOutline } from "./outline";
import { parseSfnt, type Sfnt } from "./sfnt";
import { variationAxes, type VariationAxis } from "./variation";

type Pt = [number, number];

/**
 * 同梱の書体（1つのファイル。可変フォントは軸ごと）。書体を部分に分けて配るときは、まず土台（手本の英字・数字）を
 * 渡し、ほかの字は、その字を含む部分（Unicode の 128 字ごと：similarPart）を足す（addPart）
 */
export class SimilarFont {
  readonly axes: readonly VariationAxis[];
  private readonly parts: { readonly sfnt: Sfnt; readonly cmap: Sfnt["cmaps"][number] | undefined }[] = [];
  private readonly cache = new Map<string, GlyphOutline | null>();
  /** まだ足していない部分の番号（部分に分けていない書体なら空） */
  private readonly missing: Set<number>;

  constructor(
    /** 見分ける名前（目録と同じ。ファイルの名前など） */
    readonly id: string,
    /** 知らせに出す名前（書体のファミリーとスタイル） */
    readonly name: string,
    readonly sfnt: Sfnt,
    /** 部分に分けた書体の、土台のほかの部分の番号（similarPart）。なければ、sfnt が書体の全体 */
    parts: readonly number[] = [],
  ) {
    this.axes = variationAxes(sfnt);
    this.missing = new Set(parts);
    this.addSfnt(sfnt);
  }

  private addSfnt(sfnt: Sfnt): void {
    if (!sfnt.table("glyf")) throw new FontFormatError("similar: only TrueType outlines");
    const cmap = sfnt.cmaps.find((c) => c.platform === 3 && (c.encoding === 1 || c.encoding === 10)) ?? sfnt.cmaps.find((c) => c.platform === 0);
    this.parts.push({ sfnt, cmap });
  }

  /** 部分 part（similarPart の番号）を足す */
  addPart(part: number, sfnt: Sfnt): void {
    if (!this.missing.delete(part)) return;
    this.addSfnt(sfnt);
    this.cache.clear();
  }

  /** 字 ch を引くのに、まだ足していない部分が要るなら、その番号（要らない・書体にその部分がなければ null。土台にある字は要らない） */
  wantedPart(ch: string): number | null {
    const part = similarPart(canonical(ch).codePointAt(0)!);
    return this.missing.has(part) && !this.glyph(ch) ? part : null;
  }

  /** 字 ch の字形（軸の位置 location で。互換漢字は、統合漢字の字形）。なければ null */
  glyph(ch: string, location?: Readonly<Record<string, number>>): GlyphOutline | null {
    ch = canonical(ch);
    const key = location ? `${ch}|${this.axes.map((a) => location[a.tag] ?? a.default).join(",")}` : ch;
    const known = this.cache.get(key);
    if (known !== undefined) return known;
    let g: GlyphOutline | null = null;
    for (const { sfnt, cmap } of this.parts) {
      const gid = cmap?.glyph(ch.codePointAt(0)!) ?? 0;
      if (gid <= 0 || gid >= sfnt.numGlyphs) continue;
      try {
        g = trueTypeGlyphOutline(sfnt, gid, location);
      } catch (e) {
        if (!(e instanceof FontFormatError)) throw e;
      }
      break;
    }
    if (this.cache.size > 4096) this.cache.clear();
    this.cache.set(key, g);
    return g;
  }
}

/**
 * 似た書体で引く字：CJK 互換漢字（U+F900〜U+FAFF・U+2F800〜U+2FA1F。ToUnicode がこちらを指す文書がある）は、正規化
 * （NFC）した統合漢字。同梱の書体は互換漢字をほとんど持たないが、正規化した字は同じ字
 */
const canonical = (ch: string): string => (/^[\uf900-\ufaff\u{2f800}-\u{2fa1f}]$/u.test(ch) ? ch.normalize("NFC") : ch);

/** 同梱の書体を分けて配るときの、字（Unicode の値）の部分の番号：128 字ごと */
export const similarPart = (codepoint: number): number => codepoint >> 7;

/**
 * 和文の手本にする字：ひらがな・カタカナ（小書きの字・濁点のつく字を除く 92 字）。和文の書体の形（明朝・ゴシック・
 * 丸ゴシック）と太さは、どの文書にもあるかなで見分ける
 */
export const KANA_SAMPLE = [..."あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン"];
const KANA = new Set(KANA_SAMPLE);

/**
 * 漢字を補うときの手本にする字：よく使う漢字 100 字（新聞での使われ方の多い順）。書体の漢字は、かなと太さ・大きさの
 * 釣り合いが書体ごとに違う（丸ゴシックの漢字はかなより細い、など）ので、漢字は漢字を手本に合わせる。字の数が多く、
 * 文書ごとに違うので、文書の書体にあるこの 100 字のうちの字を使う（同梱の書体の土台にも入れる：部分を読まずに合わせる）
 */
export const KANJI_SAMPLE = [..."日一国会人年大十二本中長出三同時政事自行社見月分議後前民生連五発間対上部東者党地合市業内相方四定今回新場金員九入選立開手米力学問高代明実円関決子動京全目表戦経通外最言氏現理調体化田当八六約主題下首意法"];
const KANJI = new Set(KANJI_SAMPLE);

/** 分けた書体の土台に入れる字：手本の英字・数字・かな・漢字と空白 */
export const SIMILAR_BASE = [..." ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", ...KANA_SAMPLE, ...KANJI_SAMPLE];

/** 合わせ方：書体・軸の位置・縦横の倍率・傾き。difference は手本の字との形の違いの平均（em） */
export interface SimilarMatch {
  readonly font: SimilarFont;
  readonly location: Readonly<Record<string, number>> | undefined;
  readonly sx: number;
  readonly sy: number;
  readonly shear: number;
  /**
   * 縦にずらす量（em）。漢字を手本にしたときは、字の上下の真ん中の高さを手本に合わせる（字を置く枠の中の高さが書体ごとに
   * 違う：メイリオの漢字は Noto の漢字より上にある）。ほかは 0（ベースラインに載せる。かなは字ごとの上下の位置の違いが
   * 大きく、合わせても本物に近づかなかった：docs/decisions.md 2026-12-15）
   */
  readonly dy: number;
  readonly difference: number;
  /** 和文の書体：全角の字（漢字・全角の記号。かなが等幅ならかなも）の送り幅（em）と、かなが等幅か。分からなければ null */
  readonly fullWidth: number | null;
  readonly kanaFixed: boolean;
}

/** 手本にする字（英字・数字） */
export const isSampleCharacter = (ch: string) => /^[A-Za-z0-9]$/.test(ch);
/** 和文の書体の手本にする字（かな） */
export const isKanaSample = (ch: string) => KANA.has(ch);
/** 漢字を補うときの手本にする字 */
export const isKanjiSample = (ch: string) => KANJI.has(ch);

/**
 * 似た書体で補う字の書き方：漢字は "ideograph"（文書の書体の漢字を手本に和文の書体から。足りなければ "kana" と同じ）、
 * ほかの和文の字（かな・和文の記号・全角と半角の形）は "kana"（かなを手本に和文の書体から）、ほかは "latin"
 */
export type SimilarScript = "latin" | "kana" | "ideograph";
export const similarScript = (ch: string): SimilarScript =>
  isIdeograph(ch) ? "ideograph" : /^[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\u{20000}-\u{3134f}]$/u.test(ch) ? "kana" : "latin";

const SAMPLE = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", ...KANA_SAMPLE];

/** 候補を安く絞るための目録：字ごとの [送り幅, 高さ]（em。既定の位置） */
export interface SimilarSignature {
  readonly id: string;
  readonly name: string;
  readonly glyphs: Readonly<Record<string, readonly number[]>>;
}

export function similarSignature(font: SimilarFont): SimilarSignature {
  const glyphs: Record<string, readonly [number, number]> = {};
  for (const ch of SAMPLE) {
    const g = font.glyph(ch);
    if (!g) continue;
    const box = bounds(polylines(g, 1, 1, 0));
    glyphs[ch] = [round4(g.advance / g.em), round4(box ? box[3] - box[1] : 0)];
  }
  return { id: font.id, name: font.name, glyphs };
}

const round4 = (v: number) => Math.round(v * 10000) / 10000;

/** 手本の字：送り幅・高さ（em）・輪郭の折れ線と、元の書体の名前（分かれば）。kana は、かなを手本にしたか（和文の書体） */
export interface SimilarSamples {
  readonly chars: readonly string[];
  readonly glyphs: ReadonlyMap<string, SimilarSample>;
  readonly name?: string;
  /** かなを手本にしたか（和文の書体）と、名前から読んだ和文の書体の系統（分からなければ null） */
  readonly kana: boolean;
  /** 漢字を手本にしたか */
  readonly ideograph: boolean;
  /** 候補を絞るのに使う手本（漢字を手本にしたとき：かな。目録に漢字はない。かなもなければ空：系統だけで絞る）。なければ glyphs */
  readonly rank?: ReadonlyMap<string, SimilarSample>;
  readonly style: JapaneseStyle | null;
  /** 和文の書体の、全角の字の送り幅（em。漢字の送り幅の中央値。漢字がなく、かなが等幅なら、かなの送り幅）と、かなが等幅か */
  readonly fullWidth: number | null;
  readonly kanaFixed: boolean;
}

const MAX_SEGMENTS = 400;

/**
 * 手本の字（元の書体の字形）をまとめる（24 字まで、字の並びから等間隔に）。script は補う字の書き方（similarScript）：
 * "kana" はかなを手本に（和文の書体の英字・数字は、和文の形を表さない）、"ideograph" は手本の漢字（KANJI_SAMPLE）を
 * 手本に（4字に満たなければ "kana" と同じ）、"latin" は英字・数字を手本に（和文の書体の英字は、和文の同梱の書体の
 * 英字より、欧文の書体に近い）。"latin" で英字・数字が足りず、かなが足りれば、かなを手本にする（和文の同梱の書体の
 * 英字を使う）。"kana" でかなが足りず、英字・数字が足りれば（欧文の書体に和文の字）、英字・数字を手本に和文の同梱から
 * （kana は true のまま）。script を渡さなければ、かなが4字以上あればかな、なければ英字・数字。
 * name は元の書体の名前（同じ形・同じ系統の書体だけを候補にする書体があるので）。4字に満たなければ null
 */
export function similarSamples(glyphs: ReadonlyMap<string, GlyphOutline>, name?: string, script?: SimilarScript): SimilarSamples | null {
  // 区切りの極端に多い字形（画像をなぞった字など）は、比べるのに時間がかかるので手本にしない
  const usable = (want: (ch: string) => boolean) => [...glyphs.keys()].filter((ch) => want(ch) && glyphs.get(ch)!.path.length <= MAX_SEGMENTS).sort();
  const kanaChars = usable(isKanaSample);
  const latinChars = usable(isSampleCharacter);
  const ideographChars = script === "ideograph" ? usable(isKanjiSample) : [];
  const ideograph = ideographChars.length >= 4;
  const kana = script === "kana" || script === "ideograph" || (kanaChars.length >= 4 && (script === undefined || latinChars.length < 4));
  // かながない欧文の書体に和文の字を補う：英字・数字を手本に、和文の同梱の英字・数字と比べて和文の書体を選ぶ（和文の
  // 同梱の書体は、英字とかなの大きさ・太さの釣り合いを持つ）。手本がなくて何も入らないより、近い和文の書体で入れる
  const latinForKana = kana && !ideograph && kanaChars.length < 4 && latinChars.length >= 4;
  const all = ideograph ? ideographChars : latinForKana ? latinChars : kana ? kanaChars : latinChars;
  if (all.length < 4) return null;
  const chars = all.filter((_, i) => i % Math.ceil(all.length / 24) === 0);
  // 全角の送り幅：漢字（glyphs にあれば）の中央値。なければ、かなが等幅なら、かなの送り幅
  const em = (ch: string) => glyphs.get(ch)!.advance / glyphs.get(ch)!.em;
  const kanaAdvances = kanaChars.map(em);
  const kanaFixed = kana && kanaAdvances.length > 0 && kanaAdvances.every((a) => Math.abs(a - kanaAdvances[0]!) <= 0.01 * Math.max(a, 1e-9));
  const ideographs = [...glyphs.keys()].filter(isIdeograph).map(em).filter((a) => a > 0);
  const fullWidth = !kana ? null : (median(ideographs) ?? (kanaFixed ? kanaAdvances[0]! : null));
  const style = kana && name !== undefined ? japaneseStyle(name) : null;
  // 漢字を手本にしたとき、候補はかなで絞る（目録にあるのは英字・数字・かな）
  const rankChars = kanaChars.length >= 4 ? kanaChars.filter((_, i) => i % Math.ceil(kanaChars.length / 24) === 0) : [];
  const rank = ideograph ? { rank: new Map(rankChars.map((ch) => [ch, prepare(glyphs.get(ch)!)])) } : {};
  return { chars, glyphs: new Map(chars.map((ch) => [ch, prepare(glyphs.get(ch)!)])), ...rank, ...(name !== undefined ? { name } : {}), kana, ideograph, style, fullWidth, kanaFixed };
}

/** 漢字（CJK 統合漢字とその拡張・互換漢字） */
export const isIdeograph = (ch: string): boolean => /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{3134f}]$/u.test(ch);

/** 和文の書体で、全角の送り幅で置く字：漢字・和文の記号（U+3000〜U+303F）・全角の英数字と記号。かなが等幅ならかなも */
const isFullWidth = (ch: string, kanaFixed: boolean): boolean => isIdeograph(ch) || /^[\u3000-\u303f\uff01-\uff60\uffe0-\uffe6]$/.test(ch) || (kanaFixed && /^[\u3041-\u309f\u30a0-\u30ff]$/.test(ch));

/** 和文の書体の系統：明朝・ゴシック・丸ゴシック */
export type JapaneseStyle = "mincho" | "gothic" | "maru";

/**
 * 書体の名前（PDF の名前。バイト列を1字1バイトで持つ）を読む：部分集合の印（ABCDEF+）を除き、UTF-8 か Shift_JIS として
 * 読めればそれで（Word などは、和文の書体の名前を Shift_JIS のまま書く：ＭＳ明朝）
 */
export function decodeFontName(name: string): string {
  const base = name.replace(/^[A-Z]{6}\+/, "");
  if (!/[\u0080-\u00ff]/.test(base) || [...base].some((c) => c.charCodeAt(0) > 0xff)) return base;
  const bytes = Uint8Array.from([...base].map((c) => c.charCodeAt(0)));
  const utf8 = decodeStrict("utf-8", bytes);
  if (utf8 !== null) {
    // Shift_JIS のバイト列を Windows-1252 として読み、UTF-8 で書いた名前（‚l‚r–¾’© ＝ ＭＳ明朝）は、戻して読む
    const again = windows1252Bytes(utf8);
    const sjis = again && decodeStrict("shift_jis", again);
    return sjis && /[\u3000-\u9fff\uff00-\uffef]/.test(sjis) ? sjis : utf8;
  }
  return decodeStrict("shift_jis", bytes) ?? base;
}

function decodeStrict(encoding: string, bytes: Uint8Array): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Windows-1252 の 0x80〜0x9F の字 → バイト（ほかの 0x00〜0xFF は Latin-1 と同じ） */
const CP1252 = new Map([..."€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ"].map((c, i) => [c, 0x80 + i]));
/** 文字列を Windows-1252 のバイト列に戻す（戻せない字があれば null） */
function windows1252Bytes(text: string): Uint8Array | null {
  const out: number[] = [];
  for (const c of text) {
    const code = c.charCodeAt(0);
    const b = CP1252.get(c) ?? (code < 0x80 || (code >= 0xa0 && code <= 0xff) ? code : undefined);
    if (b === undefined) return null;
    out.push(b);
  }
  return Uint8Array.from(out);
}

/**
 * 和文の書体の名前から、系統を読む（分からなければ null）。画素の違いでは、漢字の明朝とゴシックを見分けきれない
 * （細い明朝の字が、ゴシックの字に画素で近いことが多い。docs/decisions.md 2026-12-08）ので、名前が言っていれば従う。
 * 丸ゴシックはゴシックより先に見る（HG丸ｺﾞｼｯｸ）。教科書体・楷書体・ポップ体などは、どれでもない
 */
export function japaneseStyle(name: string): JapaneseStyle | null {
  const n = decodeFontName(name);
  if (/丸|Maru|Round/i.test(n)) return "maru";
  if (/教科書|Kyokasho|楷書|Kaisho|ﾎﾟｯﾌﾟ|ポップ|Pop/i.test(n)) return null;
  if (/明朝|Mincho|Ming|Song|宋|Serif|Batang|Ryumin|Min(Pro|Std|Pr6)/i.test(n)) return "mincho";
  if (/ゴシック|ｺﾞｼｯｸ|Gothic|Goth|Sans|Kaku|角|Meiryo|メイリオ|Hei|黒体|Gulim|Dotum|KozGo|ShinGo|UDP?Go/i.test(n)) return "gothic";
  return null;
}

/**
 * TeX の本文の書体の名前（Computer Modern：CMR10・CMBX12… と、その広げた版 EC・TC・cm-super の SF…、Latin Modern、CMU）。
 * 数式の書体（CMMI・CMSY・CMEX など。数式の斜体は、本文の斜体と字の形が違う）は除く。部分集合の印（ABCDEF+）は除いて見る
 */
export const isTeXFontName = (name: string): boolean => {
  const base = name.replace(/^[A-Z]{6}\+/, "");
  return /^(CM[A-Z]{1,5}\d+|EC[A-Z]{2}\d{3,4}|TC[A-Z]{2}\d{3,4}|SF[A-Z]{2}\d{3,4}|LM(Roman|Sans|Mono|Typewriter)|CMU)/.test(base) && !/^(CM(MI|MIB|SY|BSY|EX)\d|LMMath)/.test(base);
};

/**
 * 同じ形の書体にだけ使う同梱の書体（置き場所が cmu…/ のもの）：CMU（Computer Modern Unicode）は TeX の書体と同じ形。ほかの書体の候補にすると、
 * 合わせた残り（手本の字）では選ばれるのに、隠した字では本物から遠いことが多かった（コーパスで、TeX でない書体の
 * 21 字の選び方が変わり、14 字が悪くなった。docs/decisions.md 2026-12-08）
 */
const sameDesignOnly = (signature: SimilarSignature, samples: SimilarSamples) => !/^cmu[a-z]*\//.test(signature.id) || (samples.name !== undefined && isTeXFontName(samples.name));

/**
 * 和文の書体（目録にかながある）は、和文の書体（かなを手本にしたもの）にだけ使う。和文の書体の英字・数字は和文に合わせた
 * 形なので、欧文の書体の候補にしない（欧文の書体は、かながないので、和文の書体の候補にならない）
 */
const sameScript = (signature: SimilarSignature, samples: SimilarSamples) => KANA_SAMPLE.some((ch) => ch in signature.glyphs) === samples.kana;

/**
 * 目録で絞る候補の数（そのぶんの書体のファイルを読んで合わせる）。安い比べ方は太さを見ないので、少なすぎると、合わせれば
 * 最もよく合う書体を落とす（コーパスで、4 から 8 にすると本物との違いの平均が 11.3 から 11.1/1000 em に）
 */
export const SIMILAR_CANDIDATES = 8;

/** 目録で候補を安く絞る：骨組みの近い順に count 個の id */
export function rankSimilar(samples: SimilarSamples, signatures: readonly SimilarSignature[], count = SIMILAR_CANDIDATES): string[] {
  return signatures
    .filter((s) => sameDesignOnly(s, samples) && sameScript(s, samples) && (samples.style === null || japaneseStyle(s.name) === samples.style))
    .map((s) => ({ id: s.id, score: proportionScore(samples, s.glyphs) }))
    .filter((r) => Number.isFinite(r.score))
    .sort((a, b) => a.score - b.score)
    .slice(0, count)
    .map((r) => r.id);
}

/** 書体を手本に合わせ、形の違いの平均が最も小さいものを選ぶ。どれも合わせられなければ null */
export function matchSimilar(samples: SimilarSamples, fonts: readonly SimilarFont[]): SimilarMatch | null {
  return bestFit(fonts.map((font) => fit(samples, font)));
}

/** 候補ごとの合わせ方（候補の順）から、形の違いの平均が最も小さいもの（同じなら前のもの）。どれもなければ null */
export function bestFit<T extends { readonly difference: number }>(fits: readonly (T | null)[]): T | null {
  let best: T | null = null;
  for (const m of fits) if (m && (!best || m.difference < best.difference)) best = m;
  return best;
}

/** 同梱の書体のファイル data から似た書体を作る（DocumentEditor.addSimilarFont と同じ）。読めなければ null */
export function similarFontFrom(id: string, name: string, data: Uint8Array, parts: readonly number[] = []): SimilarFont | null {
  try {
    return new SimilarFont(id, name, parseSfnt(data), parts);
  } catch (e) {
    if (e instanceof PdfError) return null;
    throw e;
  }
}

/** 同梱の書体のファイル（DocumentEditor.addSimilarFont に渡すものと同じ：目録の id・知らせに出す名前・土台・部分の番号） */
export interface SimilarFontFile {
  readonly id: string;
  readonly name: string;
  readonly data: Uint8Array;
  readonly parts: readonly number[];
}

/** 合わせ方を、書体の代わりにその id で表したもの（別の流れで求めて渡す：structured clone できる） */
export type SimilarFit = Omit<SimilarMatch, "font"> & { readonly id: string };

/**
 * 書体のファイルから、手本に最もよく合う書体と合わせ方を求める（matchSimilar を、書体を持たない別の流れで行う：画面の
 * worker が、書体にない字を打つ前に求めておく。候補ごとに求めて bestFit で選んでも、同じ結果）。書体はどれも、編集器に
 * 渡したときと同じファイル・部分の番号で作る。読めない書体があれば undefined（編集器では、その書体は候補に揃わないので、
 * 求めない）
 */
export function fitSimilar(samples: SimilarSamples, fonts: readonly SimilarFontFile[]): SimilarFit | null | undefined {
  const built: SimilarFont[] = [];
  for (const f of fonts) {
    const font = similarFontFrom(f.id, f.name, f.data, f.parts);
    if (!font) return undefined;
    built.push(font);
  }
  const match = matchSimilar(samples, built);
  if (!match) return null;
  const { font, ...rest } = match;
  return { ...rest, id: font.id };
}

/** 合わせ方で作った字 ch の字形（書体の単位。送り幅も合わせたもの）。書体にその字がなければ null */
export function similarGlyph(match: SimilarMatch, ch: string): GlyphOutline | null {
  const g = match.font.glyph(ch, match.location);
  if (!g) return null;
  const { sx, sy, shear } = match;
  const lift = match.dy * g.em;
  const map = (x: number, y: number): Pt => [sx * x + shear * sy * y, sy * y + lift];
  const path = g.path.map((s) => {
    if (s.op === "curve") {
      const [x1, y1] = map(s.x1, s.y1);
      const [x2, y2] = map(s.x2, s.y2);
      const [x, y] = map(s.x, s.y);
      return { op: "curve" as const, x1, y1, x2, y2, x, y };
    }
    if (s.op === "quad") {
      const [x1, y1] = map(s.x1, s.y1);
      const [x, y] = map(s.x, s.y);
      return { op: "quad" as const, x1, y1, x, y };
    }
    const [x, y] = map(s.x, s.y);
    return { op: s.op, x, y };
  });
  // 倍率が負になることはない（比の中央値）ので、輪郭の向きは変わらない
  const advance = g.advance * sx;
  if (match.fullWidth === null || !isFullWidth(ch, match.kanaFixed)) return { path, advance, em: g.em, clockwise: g.clockwise };
  // 和文の全角の字：元の書体の全角の送り幅で、字を真ん中に置く（かなの字幅から求めた倍率を、漢字の送り幅に掛けない：
  // かなの詰まったプロポーショナルの書体では、漢字が細くなる）
  const width = match.fullWidth * g.em;
  const dx = (width - advance) / 2;
  const moved = dx === 0 ? path : path.map((p) => (p.op === "curve" ? { ...p, x1: p.x1 + dx, x2: p.x2 + dx, x: p.x + dx } : p.op === "quad" ? { ...p, x1: p.x1 + dx, x: p.x + dx } : { ...p, x: p.x + dx }));
  return { path: moved, advance: width, em: g.em, clockwise: g.clockwise };
}

// ---- 形の比べ方 ---------------------------------------------------------------------

/** 手本の字：送り幅・高さ（em）・輪郭の折れ線（em を 1 とする座標） */
export interface SimilarSample {
  readonly advance: number;
  readonly height: number;
  /** 字の上下の真ん中の高さ（em） */
  readonly middle: number;
  readonly polys: Pt[][];
}

function prepare(g: GlyphOutline): SimilarSample {
  const polys = polylines(g, 1, 1, 0);
  const box = bounds(polys);
  return { advance: g.advance / g.em, height: box ? box[3] - box[1] : 0, middle: box ? (box[1] + box[3]) / 2 : 0, polys };
}

/**
 * 安い比べ方：送り幅の比・高さの比の対数のばらつき（小さいほど骨組みが同じ）。共通の字が半分に満たなければ Infinity。
 * 絞る手本がなければ（漢字だけの書体）0：どれも同じに扱い、合わせて選ぶ
 */
function proportionScore(samples: SimilarSamples, glyphs: Readonly<Record<string, readonly number[]>>): number {
  const adv: number[] = [];
  const hgt: number[] = [];
  const of = samples.rank ?? samples.glyphs;
  if (of.size === 0) return 0;
  for (const [ch, t] of of) {
    const g = glyphs[ch];
    if (!g) continue;
    const [advance = 0, height = 0] = g;
    if (t.advance > 0 && advance > 0) adv.push(Math.log(t.advance / advance));
    if (t.height > 0.05 && height > 0.05) hgt.push(Math.log(t.height / height));
  }
  if (adv.length < of.size / 2) return Infinity;
  return spread(adv) + spread(hgt);
}

/**
 * 候補を手本に合わせる。和文の書体（かな・漢字が手本）は、縦横を同じ倍率（高さの比の中央値）にし、傾けない：和文の
 * 書体は傾かず、かなの送り幅は等幅とプロポーショナルで違う（送り幅の比で横を縮めると、字の形が変わる）。漢字が手本なら、
 * 字の上下の真ん中の高さも合わせる（字を置く枠の中の高さは書体ごとに違う）
 */
function fit(samples: SimilarSamples, font: SimilarFont): SimilarMatch | null {
  const target = samples.glyphs;
  const chars = [...target.keys()].filter((ch) => font.glyph(ch));
  if (chars.length < 4) return null;
  const sample = chars.filter((_, i) => i % Math.ceil(chars.length / 8) === 0);
  const ratios = (location: Record<string, number> | undefined) => {
    const adv: number[] = [];
    const hgt: number[] = [];
    for (const ch of chars) {
      const t = target.get(ch)!;
      const g = font.glyph(ch, location)!;
      if (g.advance > 0 && t.advance > 0) adv.push(t.advance / (g.advance / g.em));
      const box = bounds(polylines(g, 1, 1, 0));
      if (box && t.height > 0.05 && box[3] - box[1] > 0.05) hgt.push(t.height / (box[3] - box[1]));
    }
    const sy = median(hgt) ?? 1;
    return { sx: samples.kana ? sy : (median(adv) ?? 1), sy };
  };
  const ink = (polys: Pt[][]) => area(raster(polys, FIT_RESOLUTION));
  const targetInk = sample.reduce((s, ch) => s + ink(target.get(ch)!.polys), 0);
  let location: Record<string, number> | undefined;
  if (font.axes.length > 0) {
    location = Object.fromEntries(font.axes.map((a) => [a.tag, a.default]));
    const solve = (axis: VariationAxis, f: (v: number) => number) => {
      let [lo, hi] = [axis.min, axis.max];
      for (let k = 0; k < 6; k++) {
        const mid = (lo + hi) / 2;
        if (f(mid) > 0) hi = mid;
        else lo = mid;
      }
      return (lo + hi) / 2;
    };
    const wdth = font.axes.find((a) => a.tag === "wdth");
    const wght = font.axes.find((a) => a.tag === "wght");
    for (let round = 0; round < 2; round++) {
      // 幅：送り幅の比が 1 になる位置（幅を増やすと比は小さくなる）
      if (wdth) location.wdth = solve(wdth, (v) => 1 - ratios({ ...location, wdth: v }).sx);
      // 太さ：縦横を合わせたときのインクの面積が、手本と同じになる位置
      if (wght) {
        location.wght = solve(wght, (v) => {
          const at = { ...location, wght: v };
          const { sx, sy } = ratios(at);
          return sample.reduce((s, ch) => s + ink(polylines(font.glyph(ch, at)!, sx, sy, 0)), 0) - targetInk;
        });
      }
    }
  }
  const { sx, sy } = ratios(location);
  // 縦のずれ（漢字が手本）：倍率を掛けた字の、上下の真ん中の高さの差の中央値
  const middles: number[] = [];
  if (samples.ideograph) {
    for (const ch of chars) {
      const t = target.get(ch)!;
      const box = bounds(polylines(font.glyph(ch, location)!, 1, 1, 0));
      if (box && t.height > 0.05 && box[3] - box[1] > 0.05) middles.push(t.middle - (sy * (box[1] + box[3])) / 2);
    }
  }
  const dy = median(middles) ?? 0;
  // 傾き：いくつかの字の形の違いの和が最も小さい k（0 から刻みを細かくして探す）
  const cost = (k: number) => sample.reduce((s, ch) => s + outlineDifference(target.get(ch)!.polys, polylines(font.glyph(ch, location)!, sx, sy, k, dy), FIT_RESOLUTION), 0);
  let shear = 0;
  let best = cost(0);
  for (const step of samples.kana ? [] : [0.1, 0.04, 0.015]) {
    for (const dir of [-1, 1]) {
      for (let k = shear + dir * step, c = cost(k); c < best && Math.abs(k) <= 0.6; k += dir * step, c = cost(k)) {
        best = c;
        shear = k;
      }
    }
  }
  const difference = chars.reduce((s, ch) => s + outlineDifference(target.get(ch)!.polys, polylines(font.glyph(ch, location)!, sx, sy, shear, dy), RESOLUTION), 0) / chars.length;
  return { font, location, sx, sy, shear, dy, difference, fullWidth: samples.fullWidth, kanaFixed: samples.kanaFixed };
}

const RESOLUTION = 64;
const FIT_RESOLUTION = 40;

/** 輪郭を折れ線に（em を 1 とする座標に、x' = sx·x + k·sy·y・y' = sy·y + dy で写す。曲線は 8 に分ける） */
function polylines(g: GlyphOutline, sx: number, sy: number, k: number, dy = 0): Pt[][] {
  const out: Pt[][] = [];
  let c: Pt[] = [];
  let [x, y] = [0, 0];
  const e = 1 / g.em;
  const t = (px: number, py: number): Pt => [(sx * px + k * sy * py) * e, sy * py * e + dy];
  for (const s of g.path) {
    if (s.op === "move") {
      if (c.length > 1) out.push(c);
      c = [t(s.x, s.y)];
    } else if (s.op === "line") c.push(t(s.x, s.y));
    else {
      const [c1x, c1y, c2x, c2y] = s.op === "curve" ? [s.x1, s.y1, s.x2, s.y2] : [x + (2 / 3) * (s.x1 - x), y + (2 / 3) * (s.y1 - y), s.x + (2 / 3) * (s.x1 - s.x), s.y + (2 / 3) * (s.y1 - s.y)];
      for (let i = 1; i <= 8; i++) {
        const u = i / 8;
        const v = 1 - u;
        const [a, b, cc, d] = [v * v * v, 3 * v * v * u, 3 * v * u * u, u * u * u];
        c.push(t(a * x + b * c1x + cc * c2x + d * s.x, a * y + b * c1y + cc * c2y + d * s.y));
      }
    }
    [x, y] = [s.x, s.y];
  }
  if (c.length > 1) out.push(c);
  return out;
}

function bounds(polys: Pt[][]): [number, number, number, number] | null {
  let box: [number, number, number, number] | null = null;
  for (const c of polys) for (const [x, y] of c) box = box ? [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)] : [x, y, x, y];
  return box;
}

/** 塗った画素（非ゼロの規則）。範囲は em で x -0.5〜1.7、y -0.5〜1.3、resolution 画素 / em */
/**
 * 行ごとの、輪郭が横切る所（x・向き・辺の番号）を集める入れ物と、辺の表（使い回す：配列を字ごと・行ごとに作ると、
 * 合わせるのに時間がかかった）
 */
let crossX = new Float64Array(64);
let crossDir = new Int8Array(64);
let crossEdge = new Int32Array(64);
let edgeFirst = new Int32Array(256);
let edgeLast = new Int32Array(256);
let edgeOrder = new Int32Array(256);
let edgeAx = new Float64Array(256);
let edgeAy = new Float64Array(256);
let edgeBx = new Float64Array(256);
let edgeBy = new Float64Array(256);

/**
 * 輪郭を塗った画。辺ごとに、横切りうる行の範囲だけを見る（走査線の辺の表）：行ごとにすべての辺を見ていた形
 * （1字で行 115 × 辺 数百）と、画素は同じ。横切るかの判定・横切る x の式・行の y は前のまま。同じ x の横切りは、
 * 輪郭の順（前の形で入れた順）に並べる
 */
function raster(polys: Pt[][], resolution: number): Uint8Array {
  const [x0, x1, y0, y1] = [-0.5, 1.7, -0.5, 1.3];
  const w = Math.round((x1 - x0) * resolution);
  const h = Math.round((y1 - y0) * resolution);
  const img = new Uint8Array(w * h);
  // 辺の表：輪郭の順の番号と、横切りうる行（前後に1行の余裕。最後は、行ごとに前と同じ判定で決める）
  let edges = 0;
  for (const c of polys) edges += c.length;
  if (edges > edgeFirst.length) {
    const size = Math.max(edges, edgeFirst.length * 2);
    [edgeFirst, edgeLast, edgeOrder] = [new Int32Array(size), new Int32Array(size), new Int32Array(size)];
    [edgeAx, edgeAy, edgeBx, edgeBy] = [new Float64Array(size), new Float64Array(size), new Float64Array(size), new Float64Array(size)];
  }
  let m = 0;
  for (const c of polys) {
    for (let i = 0; i < c.length; i++) {
      const [ax, ay] = c[i]!;
      const [bx, by] = c[(i + 1) % c.length]!;
      if (!(ay !== by)) continue; // 水平な辺（と NaN）は、どの行も横切らない
      const [lo, hi] = ay < by ? [ay, by] : [by, ay];
      // 行の y は y1 − (row + 0.5) / resolution：lo ≤ y < hi の行
      const first = Math.max(0, Math.floor((y1 - hi) * resolution - 0.5) - 1);
      const last = Math.min(h - 1, Math.ceil((y1 - lo) * resolution - 0.5) + 1);
      if (first > last) continue;
      edgeAx[m] = ax;
      edgeAy[m] = ay;
      edgeBx[m] = bx;
      edgeBy[m] = by;
      edgeFirst[m] = first;
      edgeLast[m] = last;
      edgeOrder[m] = m;
      m++;
    }
  }
  // 始まりの行の順に（同じなら輪郭の順）
  const order = edgeOrder.subarray(0, m).sort((a, b) => edgeFirst[a]! - edgeFirst[b]! || a - b);
  let next = 0;
  /** 今の行に掛かりうる辺（輪郭の順の番号） */
  const active: number[] = [];
  for (let row = 0; row < h; row++) {
    const yy = y1 - (row + 0.5) / resolution;
    while (next < m && edgeFirst[order[next]!]! <= row) active.push(order[next++]!);
    let n = 0;
    for (let j = 0; j < active.length; ) {
      const e = active[j]!;
      if (edgeLast[e]! < row) {
        active[j] = active[active.length - 1]!;
        active.pop();
        continue;
      }
      j++;
      const [ax, ay, bx, by] = [edgeAx[e]!, edgeAy[e]!, edgeBx[e]!, edgeBy[e]!];
      if ((ay <= yy && by > yy) || (by <= yy && ay > yy)) {
        if (n === crossX.length) {
          const [xs, ds, es] = [new Float64Array(n * 2), new Int8Array(n * 2), new Int32Array(n * 2)];
          xs.set(crossX);
          ds.set(crossDir);
          es.set(crossEdge);
          [crossX, crossDir, crossEdge] = [xs, ds, es];
        }
        // x の順に入れる（1行の横切りは少ないので、挿入で並べる）。同じ x なら、輪郭の順
        const x = ax + ((yy - ay) / (by - ay)) * (bx - ax);
        const dir = by > ay ? 1 : -1;
        let k = n++;
        while (k > 0 && (crossX[k - 1]! > x || (crossX[k - 1]! === x && crossEdge[k - 1]! > e))) {
          crossX[k] = crossX[k - 1]!;
          crossDir[k] = crossDir[k - 1]!;
          crossEdge[k] = crossEdge[k - 1]!;
          k--;
        }
        crossX[k] = x;
        crossDir[k] = dir;
        crossEdge[k] = e;
      }
    }
    let wind = 0;
    for (let i = 0; i < n; i++) {
      const before = wind;
      wind += crossDir[i]!;
      if (before === 0 || i === 0) continue;
      const from = Math.max(0, Math.ceil((crossX[i - 1]! - x0) * resolution - 0.5));
      const to = Math.min(w - 1, Math.floor((crossX[i]! - x0) * resolution - 0.5));
      for (let x = from; x <= to; x++) img[row * w + x] = 1;
    }
  }
  return img;
}

/** テストのため：raster（塗った画素）。範囲と解像度は raster と同じ */
export const similarRaster = (polys: Pt[][], resolution: number): Uint8Array => raster(polys, resolution);

/** 塗った画素の数（reduce で数えると、手本に合わせる時間の1〜2割を使った） */
const area = (img: Uint8Array) => {
  let n = 0;
  for (let i = 0; i < img.length; i++) n += img[i]!;
  return n;
};

const perimeter = (polys: Pt[][]) => polys.reduce((s, c) => s + c.reduce((t, p, i) => t + Math.hypot(c[(i + 1) % c.length]![0] - p[0], c[(i + 1) % c.length]![1] - p[1]), 0), 0);

/**
 * 手本の字（a に渡す、同じ配列）の画と輪郭の長さの覚え：合わせる間、手本の字は変わらないので、描き直さない（傾きを
 * 探すたびに、手本の字を描き直していた）
 */
const drawn = new WeakMap<Pt[][], Map<number, { readonly img: Uint8Array; readonly length: number }>>();
const drawnOf = (polys: Pt[][], resolution: number) => {
  const byResolution = drawn.get(polys) ?? (drawn.set(polys, new Map()), drawn.get(polys)!);
  let known = byResolution.get(resolution);
  if (!known) byResolution.set(resolution, (known = { img: raster(polys, resolution), length: perimeter(polys) }));
  return known;
};

/** 形の違い：違う画素の面積 / 輪郭の長さ（em あたりの、輪郭の平均のずれ）。a は手本の字（描いた画を覚える） */
function outlineDifference(a: Pt[][], b: Pt[][], resolution: number): number {
  const { img: ra, length: la } = drawnOf(a, resolution);
  const rb = raster(b, resolution);
  let d = 0;
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) d++;
  const length = (la + perimeter(b)) / 2;
  return length > 0 ? d / (resolution * resolution) / length : 0;
}

function median(v: number[]): number | null {
  if (v.length === 0) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function spread(v: number[]): number {
  if (v.length === 0) return 0;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
}

/** 2つの字形の形の違い（em あたりの、輪郭の平均のずれ。描かれる位置で比べる） */
export function glyphDifference(a: GlyphOutline, b: GlyphOutline): number {
  return outlineDifference(polylines(a, 1, 1, 0), polylines(b, 1, 1, 0), RESOLUTION);
}

