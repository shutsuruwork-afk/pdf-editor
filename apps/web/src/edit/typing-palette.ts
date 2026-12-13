// 図の多いページで、行内の打鍵の見本を作るために、折り返して図を送る仮の編集まで
// 毎回試すと、次の本物の編集を長く待たせる。組むのは core のまま。図から離れた
// 1 行段落では、まず行内の幅と寄せ方だけを使い、折り返す字は本編集の答えを待つ。
import { attachedDecor, caretPalette, type FontEncoders, type OutlineTable, type PageEditor, type ParagraphPage, type ViewSource } from "@pdf-editor/core";
import type { TypingPalette } from "./protocol";

// 目安は計算量だけの切り替え。境目で編集の結果も、予測する行の幅も変えない。
const MANY_PATHS = 1024;

function inlineSource(page: PageEditor, line: number): (ParagraphPage & ViewSource) | null {
  const { text, layout, index, bounds, lines, paragraphs } = page;
  if (text.shapes.length < MANY_PATHS || text.images.length) return null;
  const row = lines[line];
  if (!row || row.locked || row.direction[0] !== 1 || row.direction[1] !== 0 || row.normal[0] !== 0 || row.normal[1] !== -1) return null;
  const paragraph = paragraphs.findIndex((p) => p.includes(line));
  if (paragraph < 0 || paragraphs[paragraph]!.length !== 1 || page.flows().length || page.waiting().length || page.annotations().length) return null;

  // ページの端から端まで、字と上下の余白の帯に図が1本でもあれば、飾りかもしれない。
  // 順序や切り抜きで見えなくても省かない。前の編集で覚えた飾りも同様。
  const pad = row.line.size / 2;
  const bottom = -row.baseline - row.descent - pad;
  const top = -row.baseline + row.ascent + pad;
  if (page.decorMemory(paragraph)?.shapes.length || text.shapes.some(({ box, stroke }) => {
    const r = (stroke?.width ?? 0) / 2;
    return !(box[3] + r < bottom || box[1] - r > top);
  })) return null;

  // 余白より離れた下線なども、core が字の飾りと判断するなら外さない。
  const first = text.chars[row.line.chars[0] ?? -1];
  if (!first || attachedDecor(page, [line], first.run.execution, row.direction, row.normal).decorations.length) return null;

  // 実際の字・命令・図を考慮した組版・段落の覚えを保つ。後ろへ送る図だけを省いた
  // 読み取り専用の写し。折り返した先を置けるかどうかは、この写しからは決めない。
  return { index, bounds, layout, lines, paragraphs, text: { ...text, shapes: [] }, vocabulary: () => page.vocabulary(), composition: (p) => page.composition(p) };
}

export function typingPalette(page: PageEditor, line: number, index: number, outlines: OutlineTable, encoders: FontEncoders): TypingPalette | null {
  const source = inlineSource(page, line);
  const palette = caretPalette(source ?? page, line, index, outlines, encoders);
  if (!source || !palette?.room) return palette;
  const { limit, anchor } = palette.room;
  // full は折り返した先が置けないという判断。図を送る計算を省いた見本からは伝えない。
  return { ...palette, room: { limit, anchor }, inlineOnly: true };
}
