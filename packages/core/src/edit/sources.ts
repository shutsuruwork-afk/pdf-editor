// 足す字形の取り寄せ元（Phase 3）。今は、同じ文書の中の同じ書体の別の埋め込み（兄弟）。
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
import { glyfPresence } from "../font/presence";
import type { Sfnt } from "../font/sfnt";
import { trueTypeOutline } from "../font/truetype-write";
import { PdfDict, PdfName, PdfRef, type PdfObject } from "../objects";
import type { FontEncoders } from "./encode";

/** 字形の取り寄せ元 */
export interface GlyphSource {
  readonly sfnt: Sfnt;
  readonly gid: number;
  /** どこから：同じ文書の同じ書体 */
  readonly kind: "document";
}

/** 書体の名前：部分集合の印と、合成フォントの名前に付くエンコーディングを除く */
export const familyOf = (name: string) => name.replace(/^[A-Z]{6}\+/, "").replace(/-Identity-[HV]$/, "");

const asDict = (o: PdfObject | undefined | null): PdfDict | null => (o instanceof PdfDict ? o : null);

export class GlyphSources {
  private refs: PdfRef[] | null = null;
  private readonly verdicts = new Map<Sfnt, Map<Sfnt, boolean>>();

  constructor(
    private readonly doc: PdfDocument,
    private readonly loader: FontLoader,
    private readonly encoders: FontEncoders,
  ) {}

  /** フォント fontRef（の書体）の字 ch の字形を、同じ書体の別の埋め込みから探す。なければ null */
  find(fontRef: PdfRef, ch: string): GlyphSource | null {
    const target = this.loader.load(fontRef);
    if (!target.trueType) return null;
    const family = familyOf(target.name);
    for (const ref of this.fontRefs()) {
      const other = this.loader.load(ref);
      const tt = other.trueType;
      if (other === target || !tt || tt.sfnt === target.trueType.sfnt || familyOf(other.name) !== family) continue;
      const encoded = this.encoders.of(other).encode(ch);
      if (!encoded) continue;
      const gid = tt.glyph(encoded.glyph);
      if (gid <= 0 || glyfPresence(tt.sfnt)?.(gid) !== "present") continue;
      if (!this.sameDesign(target, other)) continue;
      return { sfnt: tt.sfnt, gid, kind: "document" };
    }
    return null;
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

  /** 同じ版の書体か：単位が同じで、どちらにもある字の輪郭と送り幅がすべて同じ（そういう字が1つ以上ある） */
  private sameDesign(a: PdfFont, b: PdfFont): boolean {
    const sa = a.trueType!.sfnt;
    const sb = b.trueType!.sfnt;
    const known = this.verdicts.get(sa)?.get(sb);
    if (known !== undefined) return known;
    // 版：head の fontRevision（4〜8）・created・modified（20〜36）
    const ha = sa.table("head");
    const hb = sb.table("head");
    let verdict = sa.unitsPerEm === sb.unitsPerEm && !!ha && !!hb && ha.length >= 36 && hb.length >= 36;
    for (const [from, to] of [[4, 8], [20, 36]] as const) for (let i = from; verdict && i < to; i++) verdict = ha![i] === hb![i];
    if (verdict) {
      const ea = this.encoders.of(a);
      const eb = this.encoders.of(b);
      const presentA = glyfPresence(sa);
      const presentB = glyfPresence(sb);
      for (const ch of ea.characters()) {
        if (!verdict) break;
        const x = ea.encode(ch);
        const y = eb.encode(ch);
        if (!x || !y) continue;
        const ga = a.trueType!.glyph(x.glyph);
        const gb = b.trueType!.glyph(y.glyph);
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
