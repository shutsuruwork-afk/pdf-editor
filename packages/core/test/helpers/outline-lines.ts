// 字形の輪郭を、fontTools（test/tools/font_dump.py の --outlines・--tt-outlines）と同じ形の行にする（gate の突き合わせ用）。
import { PdfError, runType1, runType2, trueTypeRawPath, type Cff, type Sfnt, type Type1Program } from "../../src";

/** 1000 倍して、ちょうど半分なら偶数へ丸めた整数（Python の round と同じ。同じ double から同じ値になる） */
const num = (v: number) => {
  const s = v * 1000;
  const f = Math.floor(s);
  const d = s - f;
  const r = d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1;
  return String(r === 0 ? 0 : r);
};

/** fontTools と同じ形の行：gid:幅:輪郭 */
export function outlineLines(cff: Cff): string[] {
  const names = cff.glyphNames;
  return cff.charStrings.map((cs, gid) => {
    try {
      const p = cff.privates[cff.fdOf(gid)] ?? { localSubrs: [], defaultWidthX: 0, nominalWidthX: 0 };
      const g = runType2(cs, { localSubrs: p.localSubrs, globalSubrs: cff.globalSubrs, nominalWidthX: p.nominalWidthX, defaultWidthX: p.defaultWidthX });
      // 展開した charstring（サブルーチンなし・幅の数なし）を実行し直すと、同じ輪郭（字形を別のフォントに写すのに使う）
      const again = runType2(g.flat, { localSubrs: [], globalSubrs: [], nominalWidthX: 0, defaultWidthX: g.width });
      if (JSON.stringify(again.path) !== JSON.stringify(g.path) || again.width !== g.width) return `${gid}:flat differs`;
      const ops = g.path.map((s) => (s.op === "move" ? `M ${num(s.x)} ${num(s.y)}` : s.op === "line" ? `L ${num(s.x)} ${num(s.y)}` : `C ${[s.x1, s.y1, s.x2, s.y2, s.x, s.y].map(num).join(" ")}`));
      return `${gid}:${num(g.width)}:${ops.join(" ")}`;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      void names;
      return `${gid}:error`;
    }
  });
}

export function trueTypeLines(sfnt: Sfnt): string[] {
  const lines: string[] = [];
  for (let gid = 0; gid < sfnt.numGlyphs; gid++) {
    try {
      const ops = trueTypeRawPath(sfnt, gid).map((s) =>
        s.op === "move" ? `M ${num(s.x)} ${num(s.y)}` : s.op === "line" ? `L ${num(s.x)} ${num(s.y)}` : s.op === "quad" ? `Q ${[s.x1, s.y1, s.x, s.y].map(num).join(" ")}` : `C ${[s.x1, s.y1, s.x2, s.y2, s.x, s.y].map(num).join(" ")}`,
      );
      lines.push(`${gid}:${ops.join(" ")}`);
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      lines.push(`${gid}:error`);
    }
  }
  return lines;
}

/** Type 1：グリフ名の順に「名前:幅:輪郭」（fontTools と同じ形。読めない字は「名前:error」） */
export function type1Lines(program: Type1Program): string[] {
  return [...program.charStrings.keys()].sort().map((name) => {
    try {
      const g = runType1(program, name);
      const ops = g.path.map((s) => (s.op === "move" ? `M ${num(s.x)} ${num(s.y)}` : s.op === "line" ? `L ${num(s.x)} ${num(s.y)}` : `C ${[s.x1, s.y1, s.x2, s.y2, s.x, s.y].map(num).join(" ")}`));
      return `${name}:${num(g.width)}:${ops.join(" ")}`;
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      return `${name}:error`;
    }
  });
}
