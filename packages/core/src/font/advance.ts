// 埋め込まれたプログラム（TrueType・CFF・Type 1）の、字形の本当の送り幅。辞書の字幅（/Widths・/W）とは別に読む。

import { PdfError } from "../errors";
import type { FontGlyph, PdfFont } from "./font";
import { type1GlyphOutline } from "./type1-charstring";
import { runType2 } from "./type2";

/** 字形の本当の送り幅（字の大きさ 1000 あたり）。プログラムがない・読めなければ null */
export function programAdvance(font: PdfFont, g: FontGlyph): number | null {
  if (font.trueType) {
    const a = font.trueType.sfnt.advance(font.trueType.glyph(g));
    return a === null ? null : (a * 1000) / font.trueType.sfnt.unitsPerEm;
  }
  if (font.cff) {
    const cff = font.cff.cff;
    const gid = font.cff.glyph(g);
    const p = cff.privates[cff.fdOf(gid)];
    const cs = cff.charStrings[gid];
    if (!p || !cs) return null;
    try {
      return runType2(cs, { localSubrs: p.localSubrs, globalSubrs: cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX }).width * (cff.fontMatrices[cff.fdOf(gid)] ?? cff.fontMatrix)[0]! * 1000;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return null;
    }
  }
  if (font.type1) {
    const name = font.type1.glyph(g);
    if (!name) return null;
    try {
      return type1GlyphOutline(font.type1.program, name).advance * (font.type1.program.fontMatrix ?? [0.001])[0]! * 1000;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return null;
    }
  }
  return null;
}
