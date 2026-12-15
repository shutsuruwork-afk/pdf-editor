// 行・段落を組んだ後の、編集できる要素への変換。編集器の直近1ページ分だけ。
// 間隔の記録・ライセンス・権限は、この結果に対して毎回あらためて適用する。
import type { Matrix, PageText, TextChar } from "../text/extract";
import type { TextLayout, TextLine } from "../text/layout";
import { editableLine, invisibleForEditing, type EditableLine } from "./line";

interface Sample {
  readonly chars: readonly TextChar[];
  readonly lines: Map<Matrix, EditableLine>;
}
const previous = new WeakMap<object, Sample>();

/** ページ直下の、同じ向き・同じ並び・同じ空き・同じ字の行。添字の移動だけを許す。 */
function still(line: TextLine, chars: readonly TextChar[], last: Sample, first: number): EditableLine | null {
  const found = last.lines.get(chars[first]!.matrix);
  if (!found) return null;
  const old = found.line;
  if (old.chars.length !== line.chars.length || old.gaps.length !== line.gaps.length || old.rtl !== line.rtl ||
      !Object.is(line.direction[0], old.direction[0]) || !Object.is(line.direction[1], old.direction[1])) return null;
  const delta = first - old.chars[0]!;
  for (let k = 0; k < old.gaps.length; k++) if (old.gaps[k]! + delta !== line.gaps[k]) return null;
  for (let k = 0; k < old.chars.length; k++) {
    const j = old.chars[k]!, i = line.chars[k]!;
    if (i !== j + delta) return null;
    const x = last.chars[j]!, y = chars[i]!;
    // 文字行列と送りが共有されるのは同一の字形・ペン軸で計算したときだけ（text/repeat.ts）。
    if (x.matrix !== y.matrix || x.advance !== y.advance || x.glyph !== y.glyph || x.font !== y.font || x.text !== y.text ||
        x.run.execution !== 0 || y.run.execution !== 0 || x.source.fromAnnotation || y.source.fromAnnotation ||
        invisibleForEditing(x) !== invisibleForEditing(y)) return null;
  }
  // 重ね書きはないので 1 セル 1 字。
  const elements = delta === 0 ? found.elements : found.elements.map((e) => e.kind === "gap" ? e : {
    kind: e.kind, chars: [e.chars[0]! + delta], text: e.text, start: e.start, advance: e.advance, lead: e.lead, blank: e.blank,
  });
  return { ...found, line, elements, direction: line.direction };
}

export function measuredLines(owner: object, text: PageText, layout: TextLayout): EditableLine[] {
  const last = previous.get(owner);
  previous.delete(owner);
  const { chars } = text;
  if (chars.length > 32_768 || !text.complete || text.executions[0]?.guessed !== null || layout.duplicates.size > 0) {
    return layout.lines.map((l) => editableLine(text, layout, l));
  }
  const lines = new Map<Matrix, EditableLine>();
  const result = layout.lines.map((line) => {
    const first = line.chars[0];
    const known = first !== undefined && last ? still(line, chars, last, first) : null;
    const value = known ?? editableLine(text, layout, line);
    if (first !== undefined) lines.set(chars[first]!.matrix, value);
    return value;
  });
  previous.set(owner, { chars: chars.slice(), lines });
  return result;
}
