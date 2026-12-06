// 字形を自分で描くための輪郭（打った字をすぐ画面に見せる：apps/web の即時の映し）。描画の正は pdf.js のままで、
// これは描き直しが届くまでのあいだに見せるもの。

import type { FontGlyph, PdfFont } from "./font";
import { cffGlyphOutline, toCubic, trueTypeGlyphOutline, trueTypeRawPath } from "./outline";
import { type1GlyphOutline } from "./type1-charstring";
import type { PathSegment } from "./type2";
import { PdfError } from "../errors";

const transform = (path: readonly PathSegment[], m: readonly number[]): PathSegment[] => {
  const [a, b, c, d, e, f] = m as [number, number, number, number, number, number];
  const at = (x: number, y: number) => ({ x: a * x + c * y + e, y: b * x + d * y + f });
  return path.map((s) => {
    if (s.op === "curve") {
      const p1 = at(s.x1, s.y1);
      const p2 = at(s.x2, s.y2);
      return { op: "curve", x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, ...at(s.x, s.y) };
    }
    return { op: s.op, ...at(s.x, s.y) };
  });
};

/**
 * グリフの輪郭を、文字空間（グリフ空間を FontMatrix で移したもの。字の大きさ 1 の単位。§9.2.4）の3次の曲線で。
 * ページに置くには、字の描画行列（TextChar.matrix）でユーザー空間に移す。埋め込まれた TrueType・CFF・Type 1 の
 * プログラムがなければ（埋め込まれていない書体・Type 3）、また読めなければ null。
 * TrueType の字の置き方はソフトで違う：FreeType・poppler・Acrobat は左の余白に左端を合わせ（"drawn"）、pdf.js は
 * glyf の座標のまま描く（"glyf"）。描いたものを並べて見せる相手に合わせる
 */
export function textSpacePath(font: PdfFont, glyph: FontGlyph, trueTypeAt: "drawn" | "glyf" = "drawn"): PathSegment[] | null {
  try {
    if (font.trueType) {
      const sfnt = font.trueType.sfnt;
      const gid = font.trueType.glyph(glyph);
      if (gid <= 0) return null;
      const path = trueTypeAt === "glyf" ? trueTypeRawPath(sfnt, gid) : trueTypeGlyphOutline(sfnt, gid).path;
      return transform(toCubic(path), [1 / sfnt.unitsPerEm, 0, 0, 1 / sfnt.unitsPerEm, 0, 0]);
    }
    if (font.cff) {
      const cff = font.cff.cff;
      const gid = font.cff.glyph(glyph);
      if (gid <= 0) return null;
      return transform(toCubic(cffGlyphOutline(cff, gid).path), cff.fontMatrices[cff.fdOf(gid)] ?? cff.fontMatrix);
    }
    if (font.type1) {
      const name = font.type1.glyph(glyph);
      if (!name || name === ".notdef") return null;
      const program = font.type1.program;
      return transform(toCubic(type1GlyphOutline(program, name).path), program.fontMatrix ?? [0.001, 0, 0, 0.001, 0, 0]);
    }
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
  }
  return null;
}
