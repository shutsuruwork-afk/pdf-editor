import type { ContentOp } from "../content/parse";
import { PAINT, PATH, tracked } from "../content/program";
import type { PageText } from "../text/extract";
import { readGraphics, type PageGraphics } from "./graphics";

// 先に経路を描き切り、その後ろは文字だけのページ。コンテンツの位置も、
// 読み取った経路の全要素も同じときだけ運び手を共有する。後続にグループ、
// 画像、フォーム等がある場合は、前にさかのぼる判断があるので必ず読み直す。
const textOnly = new Set(["BT", "ET", "Tc", "Tw", "Tz", "TL", "Tf", "Tr", "Ts", "Td", "TD", "Tm", "T*", "Tj", "TJ", "'", '"']);
const same = new WeakMap<PageGraphics, PageText["shapes"]>();

/** 経路と運び手が同じだと確認できる場合に限った、射影の鍵。 */
export function drawingKey(graphics: PageGraphics, shapes: PageText["shapes"]): object | undefined {
  if (same.get(graphics) === shapes) return graphics.carriers;
  return undefined;
}

const pictures = new WeakMap<object, { shapes: PageText["shapes"]; result: PageGraphics }>();

export function pageGraphics(owner: object, text: PageText, ops: readonly ContentOp[]): PageGraphics {
  const shapes = text.shapes;
  const end = shapes.at(-1)?.op ?? -1;
  const last = pictures.get(owner);
  pictures.delete(owner);
  let only = tracked(owner) && text.complete && text.executions.length === 1 && shapes.length >= 32 && shapes.length <= 32_768 &&
    !text.images.length && !text.clips.length && end >= 0 && end < ops.length;
  for (let i = end + 1; only && i < ops.length; i++) if (!textOnly.has(ops[i]!.operator)) only = false;
  if (only && last && last.result.ops[end] === ops[end] && shapes.length === last.shapes.length &&
      shapes.every((s, i) => s === last.shapes[i])) {
    const result = { ...last.result, ops };
    same.set(result, shapes);
    pictures.set(owner, { shapes: last.shapes, result });
    return result;
  }
  const result = readGraphics(text, ops, 0);
  if (only) {
    let size = 0;
    for (const shape of shapes) if ((size += shape.lines.length) > 262_144) return result;
    for (let i = 0; i <= end; i++) if (!PATH.has(ops[i]!.operator) && !PAINT.has(ops[i]!.operator)) return result;
    same.set(result, shapes);
    pictures.set(owner, { shapes: shapes.slice(), result });
  }
  return result;
}
