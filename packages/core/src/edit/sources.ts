// 足す字形の取り寄せ元（Phase 3）：同じ文書の中の同じ書体の別の埋め込み（兄弟）と、外から渡されたフォント
// （パソコンに入っているフォント。画面がブラウザの許可を得て読み、addFont で渡す）。
//
// 同じ書体（同じ版）とみなす条件は、プログラムの形式で違う：
// - TrueType どうし：字形の単位（unitsPerEm）と版（head の版・作った日時・直した日時）がすべて同じで、どちらにもある字の
//   字形（輪郭）と送り幅がすべて同じ。名前が同じでも版が違えば字形・字幅が違い（docs/decisions.md）、同じ名前で太さ・傾きの
//   違うものを埋め込む文書もある（コーパスでは、作った日時が違う）。部分集合を作るソフトは head を残すので、どちらにも
//   ある字がなくても、版の一致で同じ書体と分かる。外のフォントは、名前によらず版で探す。
// - CFF どうし：FontMatrix と Top DICT の version が同じで、どちらにもある字の輪郭と送り幅がすべて同じ。そういう字が
//   なければ、版の手がかり（Cff.fingerprint）が同じもの（CFF には head の版・日時がない）。外のフォント（OpenType の
//   CFF）は、名前か版の手がかりが同じもの。
// - 形式が違う（TrueType と CFF。ある形式で作られた書体を別の形式に写して埋め込むソフトがある。コーパスでは Arial・
//   Calibri・Times New Roman の CFF）：名前が同じで、どちらにもある字が1つ以上あり、そのすべてで形の違い
//   （outlineDistance）が 8/1000 em 以内、送り幅の違いが 0.6/1000 em 以内。コーパスの調べ（同じ名前の TrueType と CFF の
//   組 292）では、写すときの丸め（座標・送り幅を整数に）で 1/1000 em・0.5/1000 em まで、曲線を近づけて写すソフトで
//   5.3/1000 em まで違い、同じ名前の別の作りの書体（Times-Roman・Arial を名乗るもの）は 13/1000 em 以上違う。
//   5/1000 em は、12pt の字で 0.06 画素：読む大きさでは見分けられない。
// 字形は、表示するソフトがその字のコードで描くグリフ（PdfFont.trueType・PdfFont.cff）から取る：cmap の Unicode や
// グリフ名を持たない部分集合（記号のフォント・CID のフォント）でも同じに引ける。形式の違う字形は、足すときに輪郭を
// 写しかえる（font/outline.ts）。
// 同じ書体に字がなくても、アクセントの付いた字は、同じ書体の元の字とアクセントから組み立てられる（compose。
// font/compose.ts）。同じ書体がどこにもなければ、同梱の似た書体から、書体の字を手本に形を合わせて作れる
// （findSimilar。font/similar.ts）。

import type { PdfDocument } from "../document";
import { sha256 } from "../crypto";
import { PdfError } from "../errors";
import { parseCff, type Cff } from "../font/cff";
import { accentsOf, composeAccented, letterParts } from "../font/compose";
import type { FontGlyph, FontLoader, PdfFont } from "../font/font";
import { glyphNameOf } from "../font/glyphs";
import { forbidsEditing, programPermission } from "../font/license";
import { cffGlyphOutline, leftSideBearing, outlineDistance, trueTypeGlyphOutline, type GlyphOutline } from "../font/outline";
import { cffPresence, glyfPresence, type1Presence } from "../font/presence";
import type { Type1Program } from "../font/type1";
import { type1GlyphOutline } from "../font/type1-charstring";
import { SIMILAR_CANDIDATES, isIdeograph, isKanaSample, isSampleCharacter, matchSimilar, similarScript, rankSimilar, similarGlyph, similarSamples, similarSignature, type SimilarFont, type SimilarMatch, type SimilarSamples, type SimilarScript, type SimilarSignature } from "../font/similar";
import { parseSfnt, sfntFontCount, sfntNames, type Sfnt } from "../font/sfnt";
import { glyphData, trueTypeOutline, type FixedTrueTypeGlyph } from "../font/truetype-write";
import { fitOriginalVariable, type OriginalVariableFit } from "../font/variable-original";
import { runType2 } from "../font/type2";
import { PdfDict, PdfName, PdfRef, type PdfObject } from "../objects";
import type { FontEncoders } from "./encode";
import { glyphOutline, type SourceGlyph } from "./supplement";

/**
 * 字形の取り寄せ元：グリフ（TrueType か CFF、または形を合わせた字形）と、どこから取ったか（同じ文書の同じ書体・
 * パソコンに入っている同じ書体・同梱の似た書体）。似た書体なら、その名前と、手本の字との形の違い（em）
 */
export type GlyphSource = SourceGlyph & {
  readonly kind: "document" | "installed" | "original" | "composed" | "similar";
  readonly typeface?: string;
  readonly difference?: number;
  /** 似た書体から取ったのはアクセントだけ（字は元の書体のもの） */
  readonly accentOnly?: boolean;
};

/** 字の高さ（x の高さ・大文字の高さ）を測る、平らな字（font/compose.ts） */
const HEIGHT_LETTERS = "xzvwyuHIETLFNKMZ";

/** フォントの参照（"番号 世代 書き方"）ごとの、似た書体の手本と、候補（key）と合わせ方 */
export type SimilarMemory = Map<string, { readonly samples: SimilarSamples | null; key: string; match: SimilarMatch | null }>;
/** 取り寄せ元を作り直しても使い続ける覚え：似た書体の合わせ方と、文書のフォントの辞書（間接オブジェクト）の一覧 */
export interface SourcesMemory {
  readonly similar: SimilarMemory;
  fonts: PdfRef[] | null;
  readonly originals: Map<string, OriginalSource>;
}

/** 形式の違う書体どうしの、形の違い・送り幅の違いの許容（1 em あたり） */
const ACROSS_SHAPE = 8 / 1000;
const ACROSS_ADVANCE = 0.6 / 1000;
/** 形式の違う書体どうしで、形を比べる字の数の上限 */
const ACROSS_COMPARED = 64;

/**
 * 字形を取れるプログラム（TrueType・CFF・Type 1）と、字を描くグリフ番号（なければ・描かなければ 0）。Type 1 の番号は、
 * CharStrings の並びでの番号 + 1（0 を「ない」にするため）
 */
interface Face {
  /** 同じプログラムかを見分ける */
  readonly program: Sfnt | Cff | Type1Program;
  readonly format: "TrueType" | "CFF" | "Type1";
  /** TrueType のプログラム、または OpenType の CFF を包むもの（head・cmap・name）。文書の CFF では null */
  readonly sfnt: Sfnt | null;
  readonly cff: Cff | null;
  readonly type1: { readonly program: Type1Program; readonly names: readonly string[] } | null;
  glyph(ch: string): number;
}

/** 外から渡されたフォント */
interface External {
  readonly face: Face;
  readonly kind: "installed";
  /** 名前（PostScript・ファミリー・書体の名前を、英数字だけの小文字にしたもの） */
  readonly names: ReadonlySet<string>;
}

/** 出所を確認して明示された原本。元の埋め込みと、その後に字を足した版にだけ使える。 */
interface OriginalSource {
  readonly master: Sfnt;
  readonly initial: Sfnt;
  readonly name: string;
  readonly originalGlyf: Uint8Array;
  readonly fit: OriginalVariableFit;
  readonly checked: WeakMap<Sfnt, boolean>;
  readonly glyphs: Map<number, FixedTrueTypeGlyph | null>;
}

const fontKey = (ref: PdfRef) => `${ref.num} ${ref.gen}`;

/** 外から渡された TrueType のフォントの、版の印（head の版・作った日時・直した日時と unitsPerEm） */
const fingerprint = (s: Sfnt): string | null => {
  const h = s.table("head");
  return h && h.length >= 36 ? `${s.unitsPerEm}:${[...h.subarray(4, 8), ...h.subarray(20, 36)].join(",")}` : null;
};

/** 書体の名前：部分集合の印と、合成フォントの名前に付くエンコーディングを除く */
export const familyOf = (name: string) => name.replace(/^[A-Z]{6}\+/, "").replace(/-Identity-[HV]$/, "");

/** 名前を比べる形：英数字だけの小文字（"Times New Roman" と Word の書く "TimesNewRoman" が同じになる） */
const nameKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

const asDict = (o: PdfObject | undefined | null): PdfDict | null => (o instanceof PdfDict ? o : null);

const present = (face: Face, gid: number): boolean => {
  if (gid <= 0) return false;
  if (face.format === "TrueType") return glyfPresence(face.sfnt!)?.(gid) === "present";
  if (face.format === "CFF") return cffPresence(face.cff!)(gid) === "present";
  const t = face.type1!;
  return type1Presence(t.program)(t.names[gid - 1] ?? "") === "present";
};

const sourceOf = (face: Face, gid: number, kind: "document" | "installed", own = false): GlyphSource => {
  const mine = own ? { own } : {};
  const glyph: SourceGlyph =
    face.format === "TrueType"
      ? { format: "TrueType", sfnt: face.sfnt!, gid, ...mine }
      : face.format === "CFF"
        ? { format: "CFF", cff: face.cff!, gid, ...mine }
        : { format: "Type1", program: face.type1!.program, gid: gid - 1, name: face.type1!.names[gid - 1]!, ...mine };
  return { ...glyph, kind };
};

const outlineOf = (face: Face, gid: number): GlyphOutline =>
  face.format === "TrueType" ? trueTypeGlyphOutline(face.sfnt!, gid) : face.format === "CFF" ? cffGlyphOutline(face.cff!, gid) : type1GlyphOutline(face.type1!.program, face.type1!.names[gid - 1] ?? "");

export class GlyphSources {
  private refs: PdfRef[] | null = null;
  private similarIndex: SimilarSignature[] = [];
  private readonly similarFonts = new Map<string, SimilarFont>();
  /** 書体と、補う字の書き方（英字・和文）ごとの手本と合わせ方 */
  private readonly samples = new WeakMap<PdfFont, Map<SimilarScript, SimilarSamples | null>>();
  /**
   * フォントの参照（"番号 世代"）と書き方ごとの、手本（元の書体の字）と、似た書体の合わせ方。字形を足すとフォントの辞書が
   * 替わり、読み直したフォントは別のものになるが、同じ参照のフォントは同じ書体：合わせ直さない（1つの書体に足す
   * 2字目からも、合わせるのに 1 秒あまりかかっていた）。手本も、字形を足す前の元の書体の字のまま（足した字を手本にしない）
   */
  private readonly matches: SimilarMemory;
  private readonly memory: SourcesMemory;
  private readonly verdicts = new Map<Sfnt | Cff | Type1Program, Map<Sfnt | Cff | Type1Program, boolean>>();
  private readonly faces = new WeakMap<PdfFont, Face | null>();
  private readonly dictionaries = new Map<string, { readonly name: string; readonly program: string | null }>();
  private readonly externals: External[] = [];

  /**
   * memory：似た書体の手本と合わせ方と、文書のフォントの辞書の一覧の覚え。字形を足すと、編集器はフォントを読み直して
   * 取り寄せ元を作り直すが、同じ書体の合わせ方は変わらず、字形を足してもフォントの辞書は増えないので、前の取り寄せ元の
   * 覚えを渡して使い続ける
   */
  constructor(
    private readonly doc: PdfDocument,
    private readonly loader: FontLoader,
    private readonly encoders: FontEncoders,
    memory: SourcesMemory = { similar: new Map(), fonts: null, originals: new Map() },
  ) {
    this.memory = memory;
    this.matches = memory.similar;
  }

  /** 取り寄せ元の覚え（作り直す取り寄せ元に渡す） */
  get memories(): SourcesMemory {
    return this.memory;
  }

  /**
   * 外のフォント（TrueType・OpenType・TrueType Collection のファイル）を取り寄せ元に加える。使えるのは、TrueType か
   * CFF の輪郭を持ち、ライセンスの印が埋め込みと編集を許すもの（制限なし・編集可。部分の埋め込み禁止・画像のみは除く）。
   * 加えたフォントの数を返す。どの書体の代わりになるかは、版の印・名前と字形で確かめる（find）。
   */
  addFont(data: Uint8Array, kind: "installed"): number {
    let added = 0;
    let count: number;
    try {
      count = sfntFontCount(data);
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return 0;
    }
    for (let i = 0; i < Math.min(count, 64); i++) {
      try {
        const sfnt = parseSfnt(data, i);
        const table = sfnt.table("CFF ");
        const cff = table ? parseCff(table) : null;
        if (!cff && (!sfnt.table("glyf") || !glyfPresence(sfnt))) continue;
        const permission = programPermission({ format: "TrueType", sfnt, cff });
        if (permission && ((permission.usage !== "installable" && permission.usage !== "editable") || permission.noSubsetting || permission.bitmapOnly)) continue;
        const face: Face = cff
          ? { program: cff, format: "CFF", sfnt, cff, type1: null, glyph: (ch) => (present(face, unicodeGlyph(sfnt, ch)) ? unicodeGlyph(sfnt, ch) : 0) }
          : { program: sfnt, format: "TrueType", sfnt, cff: null, type1: null, glyph: (ch) => (present(face, unicodeGlyph(sfnt, ch)) ? unicodeGlyph(sfnt, ch) : 0) };
        const n = sfntNames(sfnt);
        const names = new Set([n.postScript, n.family, n.full, cff?.name].filter((x): x is string => !!x).map(nameKey));
        this.externals.push({ face, kind, names });
        added++;
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
    }
    return added;
  }

  /** 正規の原本を明示する入口。照合値の出所を、PDF の名前やメタデータではなく呼び出し側が確かめる。 */
  addOriginalFont(fontRef: PdfRef, data: Uint8Array, trustedDigest: Uint8Array, trustedWeight?: number): boolean {
    if (trustedDigest.length !== 32 || data.length > 16 * 1024 * 1024) return false;
    const bytes = data.slice();
    if (!sha256(bytes).every((x, i) => x === trustedDigest[i])) return false;
    try {
      if (sfntFontCount(bytes) !== 1 || this.dictionaryOf(fontRef).program === null) return false;
      const font = this.loader.load(fontRef);
      const target = this.faceOf(font);
      if (!target || target.format !== "TrueType" || font.vertical || forbidsEditing(font.permission) || font.permission?.noSubsetting ||
          font.permission?.bitmapOnly || target.sfnt!.numGlyphs > 4096 || !target.sfnt!.numGlyphs) return false;
      const original = target.sfnt!;
      const master = parseSfnt(bytes);
      const permission = programPermission({ format: "TrueType", sfnt: master, cff: null });
      if (forbidsEditing(permission) || permission?.noSubsetting || permission?.bitmapOnly) return false;
      const checkedPairs = new Map<number, number>();
      let examined = 0;
      for (const ch of this.encoders.of(font).characters()) {
        if (++examined > 1024) return false;
        const targetGid = target.glyph(ch);
        if (targetGid <= 0) continue;
        const scalar = ch.codePointAt(0);
        if (scalar === undefined || ch.length !== (scalar > 0xffff ? 2 : 1)) continue;
        const originalGid = unicodeGlyph(master, ch);
        if (!originalGid) return false;
        const from = trueTypeOutline(master, originalGid), seen = trueTypeOutline(original, targetGid);
        if (seen.kind === "composite" && from.kind === "composite") continue;
        if (seen.kind !== "simple" || from.kind !== "simple") return false;
        const found = checkedPairs.get(targetGid);
        if (found !== undefined && found !== originalGid) return false;
        checkedPairs.set(targetGid, originalGid);
        if (checkedPairs.size > 64) return false;
      }
      const fit = fitOriginalVariable(master, original, [...checkedPairs].map(([t, s]) => [s, t]), trustedWeight);
      const glyf = original.table("glyf");
      if (!fit || !glyf) return false;
      const last = glyphData(original, original.numGlyphs - 1);
      const originalGlyf = glyf.subarray(0, last.byteOffset + last.length - glyf.byteOffset);
      this.memory.originals.set(fontKey(fontRef), { master, initial: original, originalGlyf,
        name: font.name, fit, checked: new WeakMap([[original, true]]), glyphs: new Map() });
      return true;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return false;
    }
  }

  /** 明示した原本の使用をやめる（既に編集して書かれた字には触らない）。 */
  removeOriginalFont(fontRef: PdfRef): boolean {
    return this.memory.originals.delete(fontKey(fontRef));
  }

  private fromOriginal(source: OriginalSource, font: PdfFont, face: Face, ch: string): GlyphSource | null {
    if (font.name !== source.name || face.format !== "TrueType" || font.vertical) return null;
    const now = face.sfnt!;
    let checked = source.checked.get(now);
    if (checked === undefined) {
      const glyf = now.table("glyf"), before = source.initial;
      checked = now.unitsPerEm === before.unitsPerEm && now.numGlyphs >= before.numGlyphs && !!glyf &&
        glyf.length >= source.originalGlyf.length && source.originalGlyf.every((x, i) => x === glyf[i]);
      for (let gid = 0; checked && gid < before.numGlyphs; gid++) {
        const a = glyphData(now, gid), b = glyphData(before, gid);
        if (a.length !== b.length || a.byteOffset - glyf!.byteOffset !== b.byteOffset - source.originalGlyf.byteOffset ||
            now.advance(gid) !== before.advance(gid) || leftSideBearing(now, gid) !== leftSideBearing(before, gid)) checked = false;
      }
      source.checked.set(now, checked);
    }
    if (!checked) return null;
    const gid = unicodeGlyph(source.master, ch);
    if (!gid) return null;
    if (!source.glyphs.has(gid)) source.glyphs.set(gid, source.fit.glyph(gid));
    const instance = source.glyphs.get(gid);
    return instance ? { format: "TrueTypeInstance", instance, kind: "original" } : null;
  }

  /** フォント fontRef（の書体）の字 ch の字形を、同じ書体の別の埋め込み・外のフォントから探す。なければ null */
  find(fontRef: PdfRef, ch: string): GlyphSource | null {
    const target = this.loader.load(fontRef);
    if (target.type3) {
      // Type 3 の /Name は資源の呼び名であって、同じ書体の証拠にはならない。別の埋め込みは当てにしない。
      const outline = target.type3.byName(glyphNameOf(ch));
      return outline ? { format: "outline", outline, kind: "document" } : null;
    }
    const face = this.faceOf(target);
    if (!face) return null;
    // 自分のプログラムにある字形（辞書が字幅・コードを持たないだけ）：TrueType は Unicode の cmap か post の名前、
    // 名前で引く CFF は文字集合のグリフ名で
    const name = glyphNameOf(ch);
    const self =
      face.format === "TrueType"
        ? unicodeGlyph(face.sfnt!, ch) || Math.max(0, face.sfnt!.glyphNames?.indexOf(name) ?? 0)
        : face.format === "CFF"
          ? Math.max(0, face.cff!.glyphNames?.indexOf(name) ?? 0)
          : face.type1!.names.indexOf(name) + 1;
    if (present(face, self)) return sourceOf(face, self, "document", true);
    // OpenType 内の名前で引く CFF（§9.9）。AGL の名前ではない字形にも、Unicode の cmap で届くことがある。
    if (target.cff?.openType) {
      const gid = unicodeGlyph(target.cff.openType, ch);
      if (present(face, gid)) return sourceOf(face, gid, "document", true);
    }
    const family = familyOf(target.name);
    const characters = () => this.encoders.of(target).characters();
    const mine = this.dictionaryOf(fontRef);
    for (const ref of this.fontRefs()) {
      // 読み込む前に、辞書だけで絞る：名前の書体が違い、プログラムも共有しないフォントは、どちらの道にも合わない
      // （文書のすべてのフォントを読んで書ける字の表を作ると、1字足すのに 0.5 秒かかった）
      const info = this.dictionaryOf(ref);
      if (familyOf(info.name) !== family && (mine.program === null || info.program !== mine.program)) continue;
      const other = this.loader.load(ref);
      if (other === target) continue;
      const of = this.faceOf(other);
      const gid = of?.glyph(ch) ?? 0;
      if (!of || gid <= 0) continue;
      // 同じプログラムを使うほかのフォントの辞書が、その字を書ける：その字形
      if (of.program === face.program) return sourceOf(of, gid, "document", true);
      if (familyOf(other.name) !== family) continue;
      if (face.cff && of.cff && !face.cff.ros !== !of.cff.ros) continue;
      if (!this.same(face, characters(), of)) continue;
      return sourceOf(of, gid, "document");
    }
    // 外のフォント：TrueType どうしは版の印が同じもの、CFF どうしは名前か版の手がかりが同じもの、形式が違えば名前が同じもの
    const key = nameKey(family);
    const original = this.memory.originals.get(fontKey(fontRef));
    if (original) {
      try {
        const found = this.fromOriginal(original, target, face, ch);
        if (found) return found;
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
    }
    for (const e of this.externals) {
      // 原本の軸が決まらない字を、同じ欄に対して可変書体の既定値で同一と見なさない。
      if (original && e.face.sfnt?.table("fvar")) continue;
      const gid = e.face.glyph(ch);
      if (gid <= 0) continue;
      const tt = face.format === "TrueType" && e.face.format === "TrueType";
      const cff = face.format === "CFF" && e.face.format === "CFF";
      const mark = tt ? fingerprint(face.sfnt!) !== null && fingerprint(face.sfnt!) === fingerprint(e.face.sfnt!) : cff && face.cff!.fingerprint !== null && face.cff!.fingerprint === e.face.cff!.fingerprint;
      if (!(mark || (!tt && e.names.has(key)))) continue;
      if (!this.same(face, characters(), e.face)) continue;
      return sourceOf(e.face, gid, e.kind);
    }
    return null;
  }

  /**
   * フォント fontRef（の書体）にないアクセントの付いた字 ch（é）を、同じ書体の元の字（e）とアクセント（´、または
   * á のような同じ印の字）から組み立てる（font/compose.ts）。部品は、そのフォントが書ける字・自分のプログラムにある
   * 字・同じ書体の別の埋め込み・外のフォントから（find と同じ）。組み立てられなければ null
   */
  compose(fontRef: PdfRef, ch: string): GlyphSource | null {
    const outline = this.composeWith(fontRef, ch, () => null);
    return outline ? { format: "outline", outline, kind: "composed" } : null;
  }

  /**
   * 字 ch を、同じ書体の部品（同じ書体にない字は other から）で組み立てる。組み立てられなければ null。
   * 同じ書体の字形は、1回の組み立ての間だけ覚える
   */
  private composeWith(fontRef: PdfRef, ch: string, other: (c: string) => GlyphOutline | null): GlyphOutline | null {
    const same = this.sameTypeface(fontRef);
    if (!same) return null;
    try {
      return composeAccented(ch, { glyph: (c) => same(c) ?? other(c), ...this.describedMetrics(fontRef) });
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return null;
    }
  }

  /**
   * フォント fontRef と同じ書体の字形を引く関数：そのフォントが書ける字・自分のプログラムにある字・同じ書体の別の
   * 埋め込み・外のフォント（find と同じ）から。引いた字形は覚える。字形を取れるプログラムがなければ null
   */
  private sameTypeface(fontRef: PdfRef): ((c: string) => GlyphOutline | null) | null {
    const target = this.loader.load(fontRef);
    const type3 = target.type3;
    if (type3) return (c) => {
      const code = this.encoders.of(target).encode(c)?.glyph.code;
      return code !== undefined ? type3.outline(code) : type3.byName(glyphNameOf(c));
    };
    const face = this.faceOf(target);
    if (!face) return null;
    const known = new Map<string, GlyphOutline | null>();
    return (c) => {
      if (known.has(c)) return known.get(c)!;
      let out: GlyphOutline | null = null;
      try {
        const own = face.glyph(c);
        if (own > 0) out = outlineOf(face, own);
        else {
          const found = this.find(fontRef, c);
          if (found) out = glyphOutline(found);
        }
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
      known.set(c, out);
      return out;
    };
  }

  /**
   * アクセントの付いた字 ch を、元の書体の字と、似た書体のアクセント（形を合わせたもの）から組み立てる計画：
   * 組み立てた字形、似た書体のまだ加えていない部分が要るならその番号、元の書体に元の字がない・似た書体にアクセントが
   * なければ null
   */
  private accentFromSimilar(fontRef: PdfRef, ch: string, match: SimilarMatch): { readonly outline: GlyphOutline } | { readonly part: number } | null {
    const accents = accentsOf(ch);
    if (accents.length === 0) return null;
    // 元の書体で高さを測る字（x・H など）がなければ、似た書体の、形を合わせた字で測る
    const outline = this.composeWith(fontRef, ch, (c) => (accents.includes(c) || HEIGHT_LETTERS.includes(c) ? similarGlyph(match, c) : null));
    if (outline) return { outline };
    const parts = letterParts(ch)!;
    const same = this.sameTypeface(fontRef);
    if (!same || !(same(parts.base) || (parts.base === "i" && same("\u0131")))) return null;
    for (const a of accents) {
      const part = match.font.wantedPart(a);
      if (part !== null) return { part };
      if (match.font.glyph(a)) return null;
    }
    return null;
  }

  /** フォントの記述（FontDescriptor。合成フォントは子孫の）の x の高さ・大文字の高さ（1 em = 1000）と傾き */
  private describedMetrics(fontRef: PdfRef): { xHeight: number | null; capHeight: number | null; slant: number } {
    const dict = asDict(this.doc.resolve(fontRef));
    const kids = dict ? this.doc.resolve(dict.get("DescendantFonts")) : null;
    const owner = Array.isArray(kids) ? asDict(this.doc.resolve(kids[0])) : dict;
    const descriptor = owner ? asDict(this.doc.resolve(owner.get("FontDescriptor"))) : null;
    const value = (key: string): number | null => {
      const v = descriptor ? this.doc.resolve(descriptor.get(key)) : null;
      return typeof v === "number" && Number.isFinite(v) ? v : null;
    };
    const angle = value("ItalicAngle") ?? 0;
    // 傾きは ±45° まで（それより大きい値は、読み違いか、傾けた字ではない）
    const slant = Math.abs(angle) < 45 ? Math.tan((-angle * Math.PI) / 180) : 0;
    return { xHeight: value("XHeight"), capHeight: value("CapHeight"), slant };
  }

  /** 似た書体の目録（同梱の書体の、絞るための値。書体のファイルを読まずに候補を絞る） */
  setSimilarIndex(index: readonly SimilarSignature[]): void {
    this.similarIndex = [...index];
  }

  /** 似た書体を加える（目録になければ、目録にも） */
  addSimilarFont(font: SimilarFont): void {
    this.similarFonts.set(font.id, font);
    if (!this.similarIndex.some((s) => s.id === font.id)) this.similarIndex.push(similarSignature(font));
  }

  /** フォント fontRef の字 ch に似た書体の候補（絞ったもの）のうち、まだ加えられていないものの id。手本の字が足りなければ空 */
  similarWanted(fontRef: PdfRef, ch: string): string[] {
    const samples = this.remembered(fontRef, similarScript(ch)).samples;
    return samples ? rankSimilar(samples, this.similarIndex, SIMILAR_CANDIDATES).filter((id) => !this.similarFonts.has(id)) : [];
  }

  /**
   * フォント fontRef の字 ch の字形を、似た書体から作る（書体の英字・数字を手本に、最も近い同梱の書体を選び、太さ・幅・
   * 縦横の倍率・傾きを合わせる：font/similar.ts）。手本の字が足りない・候補がまだ加えられていない・その字がなければ null
   */
  findSimilar(fontRef: PdfRef, ch: string): GlyphSource | null {
    const match = this.similarMatch(fontRef, similarScript(ch));
    if (!match) return null;
    // アクセントの付いた字は、元の書体の字に、似た書体のアクセントだけを付ける（字の形は元の書体のまま）
    const accent = this.accentFromSimilar(fontRef, ch, match);
    if (accent && "outline" in accent) return { format: "outline", outline: accent.outline, kind: "similar", typeface: match.font.name, difference: match.difference, accentOnly: true };
    if (accent) return null;
    const outline = similarGlyph(match, ch);
    if (!outline) return null;
    return { format: "outline", outline, kind: "similar", typeface: match.font.name, difference: match.difference };
  }

  /**
   * 似た書体で字 ch を作るのに、選んだ書体の、まだ加えていない部分が要るなら、その部分（"<id>#<部分の番号>"。
   * 書体を部分に分けて配るとき：font/similar.ts の similarPart）。要らない・まだ書体を選べていなければ null
   */
  similarPartWanted(fontRef: PdfRef, ch: string): string | null {
    const match = this.similarMatch(fontRef, similarScript(ch));
    const accent = match ? this.accentFromSimilar(fontRef, ch, match) : null;
    const part = accent && "part" in accent ? accent.part : (match?.font.wantedPart(ch) ?? null);
    return match && part !== null ? `${match.font.id}#${part}` : null;
  }

  /** フォント fontRef に、書き方 script の字で最もよく合う似た書体と合わせ方（候補がそろっていなければ null） */
  private similarMatch(fontRef: PdfRef, script: SimilarScript): SimilarMatch | null {
    const known = this.remembered(fontRef, script);
    const samples = known.samples;
    if (!samples) return null;
    const ids = rankSimilar(samples, this.similarIndex, SIMILAR_CANDIDATES);
    if (ids.length === 0 || ids.some((id) => !this.similarFonts.has(id))) return null;
    const key = ids.join("\n");
    if (known.key !== key) {
      known.match = matchSimilar(samples, ids.map((id) => this.similarFonts.get(id)!));
      known.key = key;
    }
    return known.match;
  }

  /** フォント fontRef の、書き方 script の手本と合わせ方の覚え（初めて引くときに、今の書体の字から手本を作る） */
  private remembered(fontRef: PdfRef, script: SimilarScript): { readonly samples: SimilarSamples | null; key: string; match: SimilarMatch | null } {
    const at = `${fontRef.num} ${fontRef.gen} ${script}`;
    let known = this.matches.get(at);
    if (!known) {
      known = { samples: this.samplesOf(this.loader.load(fontRef), script), key: "", match: null };
      this.matches.set(at, known);
    }
    return known;
  }

  /** 書き方 script の字を補う手本：書体の英字・数字・かなの字形と、全角の送り幅を測る漢字（16 字まで） */
  private samplesOf(font: PdfFont, script: SimilarScript): SimilarSamples | null {
    const byScript = this.samples.get(font) ?? (this.samples.set(font, new Map()), this.samples.get(font)!);
    const known = byScript.get(script);
    if (known !== undefined) return known;
    const face = this.faceOf(font);
    const glyphs = new Map<string, GlyphOutline>();
    if (face || font.type3) {
      let ideographs = 0;
      for (const ch of this.encoders.of(font).characters()) {
        if (isIdeograph(ch) && ideographs < 16) ideographs++;
        else if (!isSampleCharacter(ch) && !isKanaSample(ch)) continue;
        if (!face) {
          const code = this.encoders.of(font).encode(ch)!.glyph.code;
          const shape = font.type3!.outline(code, true);
          if (shape) glyphs.set(ch, shape);
          continue;
        }
        const gid = face.glyph(ch);
        if (gid <= 0) continue;
        try {
          glyphs.set(ch, outlineOf(face, gid));
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
        }
      }
    }
    const samples = similarSamples(glyphs, font.name, script);
    byScript.set(script, samples);
    return samples;
  }

  /** 文書のフォントの、字形を取れるプログラム（TrueType か CFF を埋め込んだもの）。なければ null */
  private faceOf(font: PdfFont): Face | null {
    const known = this.faces.get(font);
    if (known !== undefined) return known;
    let face: Face | null = null;
    const tt = font.trueType;
    const cff = font.cff;
    const glyph = (of: (glyph: FontGlyph) => number) => (ch: string) => {
      const encoded = this.encoders.of(font).encode(ch);
      const gid = encoded ? of(encoded.glyph) : 0;
      return present(face!, gid) ? gid : 0;
    };
    const t1 = font.type1;
    if (tt) face = { program: tt.sfnt, format: "TrueType", sfnt: tt.sfnt, cff: null, type1: null, glyph: glyph((g) => tt.glyph(g)) };
    else if (cff) face = { program: cff.cff, format: "CFF", sfnt: null, cff: cff.cff, type1: null, glyph: glyph((g) => cff.glyph(g)) };
    else if (t1) {
      const names = [...t1.program.charStrings.keys()];
      const index = new Map(names.map((n, i) => [n, i + 1] as const));
      face = { program: t1.program, format: "Type1", sfnt: null, cff: null, type1: { program: t1.program, names }, glyph: glyph((g) => index.get(t1.glyph(g) ?? "") ?? 0) };
    }
    this.faces.set(font, face);
    return face;
  }

  /** 同じ版の書体か（a の字で比べる。形式ごとの条件は、このファイルの初め） */
  private same(a: Face, characters: Iterable<string>, b: Face): boolean {
    const known = this.verdicts.get(a.program)?.get(b.program);
    if (known !== undefined) return known;
    let verdict: boolean;
    try {
      verdict =
        a.format === "TrueType" && b.format === "TrueType"
          ? sameTrueType(a, b, characters)
          : a.format === "CFF" && b.format === "CFF"
            ? sameCff(a, b, characters)
            : a.format === "Type1" && b.format === "Type1"
              ? sameType1(a, b, characters)
              : sameAcross(a, b, characters);
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      verdict = false;
    }
    for (const [x, y] of [[a, b], [b, a]] as const) (this.verdicts.get(x.program) ?? this.verdicts.set(x.program, new Map()).get(x.program)!).set(y.program, verdict);
    return verdict;
  }

  /** 文書から辿れるフォントの辞書（間接オブジェクト） */
  /** フォントの辞書の名前（BaseFont）と、プログラムのストリーム（合成フォントは子孫の記述子の。"番号 世代"）：読み込まずに */
  private dictionaryOf(ref: PdfRef): { readonly name: string; readonly program: string | null } {
    const key = `${ref.num} ${ref.gen}`;
    const known = this.dictionaries.get(key);
    if (known) return known;
    const dict = asDict(this.doc.resolve(ref));
    const name = dict ? this.doc.resolve(dict.get("BaseFont")) : null;
    const kids = dict ? this.doc.resolve(dict.get("DescendantFonts")) : null;
    const owner = Array.isArray(kids) ? asDict(this.doc.resolve(kids[0])) : dict;
    const descriptor = owner ? asDict(this.doc.resolve(owner.get("FontDescriptor"))) : null;
    const file = descriptor ? (["FontFile", "FontFile2", "FontFile3"].map((k) => descriptor.get(k)).find((v) => v !== undefined) ?? null) : null;
    const out = { name: name instanceof PdfName ? name.name : "", program: file instanceof PdfRef ? `${file.num} ${file.gen}` : null };
    this.dictionaries.set(key, out);
    return out;
  }

  private fontRefs(): PdfRef[] {
    if (this.refs) return this.refs;
    if (this.memory.fonts) return (this.refs = this.memory.fonts);
    const out: PdfRef[] = [];
    for (const [num, gen] of this.doc.reachableObjects()) {
      const dict = asDict(this.doc.getObject(num, gen));
      const type = dict ? this.doc.resolve(dict.get("Type")) : null;
      // CIDFont の辞書（Type0 から辿る）は除く
      const subtype = dict ? this.doc.resolve(dict.get("Subtype")) : null;
      if (type instanceof PdfName && type.name === "Font" && !(subtype instanceof PdfName && subtype.name.startsWith("CIDFontType"))) out.push(new PdfRef(num, gen));
    }
    this.refs = out;
    this.memory.fonts = out;
    return out;
  }
}

/** TrueType どうし：単位・版の印が同じで、どちらにもある字の輪郭と送り幅がすべて同じ */
function sameTrueType(a: Face, b: Face, characters: Iterable<string>): boolean {
  const [sa, sb] = [a.sfnt!, b.sfnt!];
  // 版：head の fontRevision（4〜8）・created・modified（20〜36）
  const ha = sa.table("head");
  const hb = sb.table("head");
  if (sa.unitsPerEm !== sb.unitsPerEm || !ha || !hb || ha.length < 36 || hb.length < 36) return false;
  for (const [from, to] of [[4, 8], [20, 36]] as const) for (let i = from; i < to; i++) if (ha[i] !== hb[i]) return false;
  for (const ch of characters) {
    const ga = a.glyph(ch);
    const gb = b.glyph(ch);
    if (ga <= 0 || gb <= 0) continue;
    if (sa.advance(ga) !== sb.advance(gb) || !sameOutline(sa, ga, sb, gb)) return false;
  }
  return true;
}

/** CFF どうし：FontMatrix・version が同じで、どちらにもある字の輪郭と送り幅がすべて同じ。そういう字がなければ版の手がかり */
function sameCff(a: Face, b: Face, characters: Iterable<string>): boolean {
  const [ca, cb] = [a.cff!, b.cff!];
  if (ca.version !== cb.version || ca.fontMatrix.length !== cb.fontMatrix.length || !ca.fontMatrix.every((v, i) => v === cb.fontMatrix[i])) return false;
  let common = 0;
  for (const ch of characters) {
    const ga = a.glyph(ch);
    const gb = b.glyph(ch);
    if (ga <= 0 || gb <= 0) continue;
    const oa = cffOutline(ca, ga);
    if (oa === null || oa !== cffOutline(cb, gb)) return false;
    common++;
  }
  // どちらにもある字がなければ、版の手がかり（Top DICT の数・Private DICT のヒントの値）が同じなら同じ版
  return common > 0 || (ca.fingerprint !== null && ca.fingerprint === cb.fingerprint);
}

/** Type 1 どうし：どちらにもある字が1つ以上あり、そのすべてで輪郭と送り幅が同じ（Type 1 には版の印がない） */
function sameType1(a: Face, b: Face, characters: Iterable<string>): boolean {
  let common = 0;
  for (const ch of characters) {
    const ga = a.glyph(ch);
    const gb = b.glyph(ch);
    if (ga <= 0 || gb <= 0) continue;
    const [x, y] = [outlineOf(a, ga), outlineOf(b, gb)];
    if (x.em !== y.em || x.advance !== y.advance || JSON.stringify(x.path) !== JSON.stringify(y.path)) return false;
    common++;
  }
  return common > 0;
}

/** 形式が違う：どちらにもある字が1つ以上あり、そのすべてで形と送り幅の違いが許容の内 */
function sameAcross(a: Face, b: Face, characters: Iterable<string>): boolean {
  let common = 0;
  for (const ch of characters) {
    if (common >= ACROSS_COMPARED) break;
    const ga = a.glyph(ch);
    const gb = b.glyph(ch);
    if (ga <= 0 || gb <= 0) continue;
    const x = outlineOf(a, ga);
    const y = outlineOf(b, gb);
    if (Math.abs(x.advance / x.em - y.advance / y.em) > ACROSS_ADVANCE) return false;
    if (!(outlineDistance(x, y, ACROSS_SHAPE) <= ACROSS_SHAPE)) return false;
    common++;
  }
  return common > 0;
}

/** 輪郭が同じか（合成グリフは部品の輪郭まで） */
function sameOutline(a: Sfnt, ga: number, b: Sfnt, gb: number, depth = 0): boolean {
  if (depth > 8) return false;
  const oa = trueTypeOutline(a, ga);
  const ob = trueTypeOutline(b, gb);
  if (oa.kind !== ob.kind) return false;
  if (oa.kind === "empty" || ob.kind === "empty") return true;
  if (oa.kind === "simple" && ob.kind === "simple") return JSON.stringify(oa.contours) === JSON.stringify(ob.contours);
  if (oa.kind === "composite" && ob.kind === "composite") {
    if (oa.components.length !== ob.components.length) return false;
    return oa.components.every((c, i) => {
      const d = ob.components[i]!;
      return (
        c.arg1 === d.arg1 &&
        c.arg2 === d.arg2 &&
        (c.flags & ~0x0121) === (d.flags & ~0x0121) &&
        JSON.stringify(c.transform) === JSON.stringify(d.transform) &&
        sameOutline(a, c.glyph, b, d.glyph, depth + 1)
      );
    });
  }
  return false;
}

/** 字のグリフ番号を、フォントの Unicode の cmap（3,10・3,1・0,*）で引く。なければ 0 */
function unicodeGlyph(sfnt: Sfnt, ch: string): number {
  const point = ch.codePointAt(0)!;
  for (const c of sfnt.cmaps) {
    if (c.platform === 0 || (c.platform === 3 && (c.encoding === 1 || c.encoding === 10))) {
      const g = c.glyph(point);
      if (g > 0 && g < sfnt.numGlyphs) return g;
    }
  }
  return 0;
}

/** CFF のグリフの輪郭と送り幅（比べるための文字列）。読めなければ null */
function cffOutline(cff: Cff, gid: number): string | null {
  const p = cff.privates[cff.fdOf(gid)];
  const cs = cff.charStrings[gid];
  if (!p || !cs) return null;
  try {
    const g = runType2(cs, { localSubrs: p.localSubrs, globalSubrs: cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX });
    return `${g.width}|${JSON.stringify(g.path)}`;
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    return null;
  }
}
