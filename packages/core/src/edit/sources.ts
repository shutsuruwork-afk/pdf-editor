// 足す字形の取り寄せ元（Phase 3）：同じ文書の中の同じ書体の別の埋め込み（兄弟）と、外から渡されたフォント
// （パソコンに入っているフォント。画面がブラウザの許可を得て読み、addFont で渡す）。
//
// 同じ書体とみなすのは、名前（/BaseFont から部分集合の印 "ABCDEF+" と "-Identity-H" などを除いたもの）が同じで、
// 字形の単位（unitsPerEm）が同じで、同じ版（head の版・作った日時・直した日時がすべて同じ）で、どちらにもある字の
// 字形（輪郭）と送り幅がすべて同じもの。名前が同じでも版が違えば字形・字幅が違い（docs/plan.md）、同じ名前で太さ・
// 傾きの違うものを埋め込む文書もある（コーパスでは、作った日時が違う）。部分集合を作るソフトは head を残すので、
// どちらにもある字がなくても、版の一致で同じ書体と分かる。
// 字形は、表示するソフトがその字のコードで描くグリフ（PdfFont.trueType）から取る：cmap の Unicode やグリフ名を
// 持たない部分集合（記号のフォント・CID のフォント）でも同じに引ける。足す先が TrueType なので、TrueType の輪郭だけ。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import type { FontLoader, PdfFont } from "../font/font";
import { programPermission } from "../font/license";
import { glyfPresence } from "../font/presence";
import { parseSfnt, sfntFontCount, type Sfnt } from "../font/sfnt";
import { trueTypeOutline } from "../font/truetype-write";
import { glyphNameOf } from "../font/glyphs";
import { PdfDict, PdfName, PdfRef, type PdfObject } from "../objects";
import type { FontEncoders } from "./encode";
import type { SourceGlyph } from "./supplement";
import { cffPresence } from "../font/presence";
import { runType2 } from "../font/type2";
import type { Cff } from "../font/cff";

/** 字形の取り寄せ元：グリフ（TrueType か CFF）と、どこから取ったか（同じ文書の同じ書体・パソコンに入っている同じ書体） */
export type GlyphSource = SourceGlyph & { readonly kind: "document" | "installed" };

/** 外から渡されたフォントの、版の印（head の版・作った日時・直した日時と unitsPerEm） */
const fingerprint = (s: Sfnt): string | null => {
  const h = s.table("head");
  return h && h.length >= 36 ? `${s.unitsPerEm}:${[...h.subarray(4, 8), ...h.subarray(20, 36)].join(",")}` : null;
};

/** 書体の名前：部分集合の印と、合成フォントの名前に付くエンコーディングを除く */
export const familyOf = (name: string) => name.replace(/^[A-Z]{6}\+/, "").replace(/-Identity-[HV]$/, "");

const asDict = (o: PdfObject | undefined | null): PdfDict | null => (o instanceof PdfDict ? o : null);

export class GlyphSources {
  private refs: PdfRef[] | null = null;
  private readonly verdicts = new Map<Sfnt, Map<Sfnt, boolean>>();
  private readonly externals: { readonly sfnt: Sfnt; readonly kind: "installed" }[] = [];

  /**
   * 外のフォント（TrueType・OpenType・TrueType Collection のファイル）を取り寄せ元に加える。使えるのは、TrueType の
   * 輪郭を持ち、ライセンスの印が埋め込みと編集を許すもの（制限なし・編集可。部分の埋め込み禁止・画像のみは除く）。
   * 加えたフォントの数を返す。どの書体の代わりになるかは、名前でなく版の印と字形で確かめる（find）。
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
        if (sfnt.version === "OTTO" || !sfnt.table("glyf") || !glyfPresence(sfnt)) continue;
        const permission = programPermission({ format: "TrueType", sfnt, cff: null });
        if (permission && ((permission.usage !== "installable" && permission.usage !== "editable") || permission.noSubsetting || permission.bitmapOnly)) continue;
        this.externals.push({ sfnt, kind });
        added++;
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
      }
    }
    return added;
  }

  constructor(
    private readonly doc: PdfDocument,
    private readonly loader: FontLoader,
    private readonly encoders: FontEncoders,
  ) {}

  /** フォント fontRef（の書体）の字 ch の字形を、同じ書体の別の埋め込みから探す。なければ null */
  find(fontRef: PdfRef, ch: string): GlyphSource | null {
    const target = this.loader.load(fontRef);
    if (target.cff) return this.findCff(target, ch);
    if (!target.trueType) return null;
    const own = target.trueType.sfnt;
    // 自分のプログラムにある字形（辞書が字幅・コードを持たないだけ）：Unicode の cmap か post の名前で
    const self = unicodeGlyph(own, ch) || Math.max(0, own.glyphNames?.indexOf(glyphNameOf(ch)) ?? 0);
    if (self > 0 && glyfPresence(own)?.(self) === "present") return { format: "TrueType", sfnt: own, gid: self, kind: "document", own: true };
    const family = familyOf(target.name);
    for (const ref of this.fontRefs()) {
      const other = this.loader.load(ref);
      const tt = other.trueType;
      if (other === target || !tt) continue;
      // 同じプログラムを使うほかのフォントの辞書が、その字を書ける：その字形
      if (tt.sfnt === own) {
        const gid = this.codeGlyph(other, ch);
        if (gid > 0 && glyfPresence(own)?.(gid) === "present") return { format: "TrueType", sfnt: own, gid, kind: "document", own: true };
        continue;
      }
      if (familyOf(other.name) !== family) continue;
      const encoded = this.encoders.of(other).encode(ch);
      if (!encoded) continue;
      const gid = tt.glyph(encoded.glyph);
      if (gid <= 0 || glyfPresence(tt.sfnt)?.(gid) !== "present") continue;
      if (!this.sameDesign(target, tt.sfnt, (c) => this.codeGlyph(other, c))) continue;
      return { format: "TrueType", sfnt: tt.sfnt, gid, kind: "document" };
    }
    // 外のフォント：版の印が同じもの
    const mark = fingerprint(target.trueType.sfnt);
    for (const e of this.externals) {
      if (!mark || fingerprint(e.sfnt) !== mark) continue;
      const gid = unicodeGlyph(e.sfnt, ch);
      if (gid <= 0 || glyfPresence(e.sfnt)?.(gid) !== "present") continue;
      if (!this.sameDesign(target, e.sfnt, (c) => unicodeGlyph(e.sfnt, c))) continue;
      return { format: "TrueType", sfnt: e.sfnt, gid, kind: e.kind };
    }
    return null;
  }

  /**
   * CFF の書体：同じ文書の同じ書体の、CFF のプログラム。同じ版とみなすのは、FontMatrix と Top DICT の version が同じで、
   * どちらにもある字（描くもの）の輪郭と送り幅がすべて同じもの。そういう字がなければ、版の手がかり（Cff.fingerprint）が
   * 同じもの（CFF には head の版・日時がない）
   */
  private findCff(target: PdfFont, ch: string): GlyphSource | null {
    const own = target.cff!.cff;
    // 自分のプログラムにある字形（名前で引くフォント：文字集合のグリフ名）
    if (own.glyphNames) {
      const gid = own.glyphNames.indexOf(glyphNameOf(ch));
      if (gid > 0 && cffPresence(own)(gid) === "present") return { format: "CFF", cff: own, gid, kind: "document", own: true };
    }
    const family = familyOf(target.name);
    for (const ref of this.fontRefs()) {
      const other = this.loader.load(ref);
      const c = other.cff;
      if (other === target || !c) continue;
      const encoded = this.encoders.of(other).encode(ch);
      if (!encoded) continue;
      const gid = c.glyph(encoded.glyph);
      if (gid <= 0 || cffPresence(c.cff)(gid) !== "present") continue;
      // 同じプログラムを使うほかのフォントの辞書が、その字を書ける：その字形
      if (c.cff === own) return { format: "CFF", cff: own, gid, kind: "document", own: true };
      if (familyOf(other.name) !== family || !c.cff.ros !== !own.ros) continue;
      if (!this.sameCffDesign(target, other)) continue;
      return { format: "CFF", cff: c.cff, gid, kind: "document" };
    }
    return null;
  }

  private readonly cffVerdicts = new Map<Cff, Map<Cff, boolean>>();

  private sameCffDesign(a: PdfFont, b: PdfFont): boolean {
    const ca = a.cff!.cff;
    const cb = b.cff!.cff;
    const known = this.cffVerdicts.get(ca)?.get(cb);
    if (known !== undefined) return known;
    let verdict = ca.version === cb.version && ca.fontMatrix.length === cb.fontMatrix.length && ca.fontMatrix.every((v, i) => v === cb.fontMatrix[i]);
    let common = 0;
    const ea = this.encoders.of(a);
    const eb = this.encoders.of(b);
    for (const ch of verdict ? ea.characters() : []) {
      const x = ea.encode(ch);
      const y = eb.encode(ch);
      if (!x || !y) continue;
      const ga = a.cff!.glyph(x.glyph);
      const gb = b.cff!.glyph(y.glyph);
      if (cffPresence(ca)(ga) !== "present" || cffPresence(cb)(gb) !== "present") continue;
      const oa = outline(ca, ga);
      const ob = outline(cb, gb);
      if (!oa || !ob || oa !== ob) {
        verdict = false;
        break;
      }
      common++;
    }
    // どちらにもある字がなければ、版の手がかり（Top DICT の数・Private DICT のヒントの値）が同じなら同じ版
    if (common === 0) verdict = verdict && ca.fingerprint !== null && ca.fingerprint === cb.fingerprint;
    for (const [x, y] of [[ca, cb], [cb, ca]] as const) (this.cffVerdicts.get(x) ?? this.cffVerdicts.set(x, new Map()).get(x)!).set(y, verdict);
    return verdict;
  }

  /** 書体のフォントで、字を描くグリフ（書けなければ 0） */
  private codeGlyph(font: PdfFont, ch: string): number {
    const encoded = this.encoders.of(font).encode(ch);
    return encoded && font.trueType ? font.trueType.glyph(encoded.glyph) : 0;
  }

  /** 文書から辿れるフォントの辞書（間接オブジェクト） */
  private fontRefs(): PdfRef[] {
    if (this.refs) return this.refs;
    const out: PdfRef[] = [];
    for (const [num, gen] of this.doc.reachableObjects()) {
      const dict = asDict(this.doc.getObject(num, gen));
      const type = dict ? this.doc.resolve(dict.get("Type")) : null;
      // CIDFont の辞書（Type0 から辿る）は除く
      const subtype = dict ? this.doc.resolve(dict.get("Subtype")) : null;
      if (type instanceof PdfName && type.name === "Font" && !(subtype instanceof PdfName && subtype.name.startsWith("CIDFontType"))) out.push(new PdfRef(num, gen));
    }
    this.refs = out;
    return out;
  }

  /** 同じ版の書体か：単位・版の印が同じで、どちらにもある字の輪郭と送り幅がすべて同じ。glyphOf は b で字を描くグリフ */
  private sameDesign(a: PdfFont, sb: Sfnt, glyphOf: (ch: string) => number): boolean {
    const sa = a.trueType!.sfnt;
    const known = this.verdicts.get(sa)?.get(sb);
    if (known !== undefined) return known;
    // 版：head の fontRevision（4〜8）・created・modified（20〜36）
    const ha = sa.table("head");
    const hb = sb.table("head");
    let verdict = sa.unitsPerEm === sb.unitsPerEm && !!ha && !!hb && ha.length >= 36 && hb.length >= 36;
    for (const [from, to] of [[4, 8], [20, 36]] as const) for (let i = from; verdict && i < to; i++) verdict = ha![i] === hb![i];
    if (verdict) {
      const ea = this.encoders.of(a);
      const presentA = glyfPresence(sa);
      const presentB = glyfPresence(sb);
      for (const ch of ea.characters()) {
        if (!verdict) break;
        const x = ea.encode(ch);
        if (!x) continue;
        const ga = a.trueType!.glyph(x.glyph);
        const gb = glyphOf(ch);
        if (presentA?.(ga) !== "present" || presentB?.(gb) !== "present") continue;
        try {
          verdict = sa.advance(ga) === sb.advance(gb) && sameOutline(sa, ga, sb, gb);
        } catch (e) {
          if (!(e instanceof PdfError)) throw e;
          verdict = false;
        }
      }
    }
    for (const [x, y] of [[sa, sb], [sb, sa]] as const) (this.verdicts.get(x) ?? this.verdicts.set(x, new Map()).get(x)!).set(y, verdict);
    return verdict;
  }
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
function outline(cff: Cff, gid: number): string | null {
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
