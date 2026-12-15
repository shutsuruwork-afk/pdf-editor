import type { Box, TextChar, TextRun } from "../text/extract";
import { glyphBox } from "./flow";
import { textSpacePath } from "../font/draw";
import type { RunPatches } from "./patch";

type Pen = readonly [number, number];
// 0.01pt: the last thousandth of a 10pt glyph is not a visibly cut letter
// (hinting and viewer rounding differ by more). It is not an allowed
// overflow for the whole writing column or a replacement for glyph bounds.
const edgeEpsilon = 0.01;

// Only the page edge is tested here. The existing paragraph planner accounts
// for text, image, and annotation collisions and the existing rewrite verifier
// must still check the final operators. No clipping is inferred from a font's
// ascent, descent, character spacing, or word spacing.
function inkBox(run: TextRun, glyph: TextChar["glyph"]) {
  if (run.font.vertical || /^(?:\s|\p{Cf})+$/u.test(glyph.unicode)) return null;
  const known = glyphBox(run.font, glyph);
  if (known !== undefined) return known;
  // An unembedded standard face has no authoritative outline. Its nominal
  // writing cell is still available, but may include side bearings.
  // Use the interior of that cell, not the spacing after the character.
  const font = run.font;
  if (font.kind !== "Type1" || font.embedded || font.standard14 !== font.name || font.problems.length > 0 ||
      glyph.length !== 1 || !glyph.unicode || !(glyph.width > 0)) return null;
  const w = glyph.width / 1000;
  return [0.12 * w, 0, 0.82 * w, 0.62] as const;
}

function losses(box: Box, run: TextRun, placement: TextRun, pen: Pen, glyph: TextChar["glyph"], outline?: Box) {
  const b = outline ?? inkBox(run, glyph);
  if (!b) return null;
  const [a,b0,c,d] = run.matrix;
  const [pa,pb,pc,pd,pe,pf] = placement.matrix;
  const x = pa * pen[0] + pc * pen[1] + pe + c * run.rise;
  const y = pb * pen[0] + pd * pen[1] + pf + d * run.rise;
  const ax = a * run.fontSize * run.hScale, ay = b0 * run.fontSize * run.hScale;
  const bx = c * run.fontSize, by = d * run.fontSize;
  const dx0 = Math.min(b[0] * ax, b[2] * ax) + Math.min(b[1] * bx, b[3] * bx);
  const dx1 = Math.max(b[0] * ax, b[2] * ax) + Math.max(b[1] * bx, b[3] * bx);
  const dy0 = Math.min(b[0] * ay, b[2] * ay) + Math.min(b[1] * by, b[3] * by);
  const dy1 = Math.max(b[0] * ay, b[2] * ay) + Math.max(b[1] * by, b[3] * by);
  return [box[0] - (x + dx0), box[1] - (y + dy0), x + dx1 - box[2], y + dy1 - box[3]];
}

/** Does the planned edit push the supported ink farther out of the page? */
export function crossesPageEdge(box: Box, chars: readonly TextChar[], patches: RunPatches): boolean {
  for (const [run, glyphs] of patches) for (const placed of glyphs) {
    if (!placed.edited && !placed.carried) continue;
    const style = placed.style ?? run;
    const painted = style.renderMode & 3;
    const fill = (painted === 0 || painted === 2) && style.fillAlpha > 0;
    const stroke = (painted === 1 || painted === 2) && style.strokeAlpha > 0;
    if ((!fill && !stroke) || chars[run.first]?.hidden) continue;
    const before = placed.source === undefined ? undefined : chars[placed.source];
    if (before && before.run === style && style === run && before.glyph.code === placed.glyph.code &&
        before.pen[0] === placed.pen[0] && before.pen[1] === placed.pen[1]) continue;
    const proposed = losses(box, style, run, placed.pen, placed.glyph);
    if (!proposed?.some(n => n > edgeEpsilon)) continue;
    const previous = before ? losses(box, before.run, before.run, before.pen, before.glyph) : null;
    // A received PDF can already hang punctuation over an edge. Allow the
    // original glyph to remain, but don't deepen its loss or hide new ink.
    if (proposed.some((n, i) => n > Math.max(0, previous?.[i] ?? 0) + edgeEpsilon)) return true;
  }
  return false;
}

type ContentClip = { readonly box: Box; readonly rectangular: boolean };

const drawnBounds = new WeakMap<TextRun["font"], Map<number, Box | null>>();
/** The two renderers can place a TrueType outline at different bearings. */
function renderedInk(run: TextRun, glyph: TextChar["glyph"]): Box | null {
  let cache = drawnBounds.get(run.font);
  if (!cache) drawnBounds.set(run.font, cache = new Map());
  if (cache.has(glyph.code)) return cache.get(glyph.code)!;
  const path = textSpacePath(run.font, glyph, "drawn");
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const at = (x: number, y: number) => {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  };
  if (path) for (const step of path) {
    at(step.x, step.y);
    if (step.op === "curve") { at(step.x1, step.y1); at(step.x2, step.y2); }
  }
  const b: Box | null = x0 <= x1 && y0 <= y1 ? [x0, y0, x1, y1] : null;
  cache.set(glyph.code, b);
  return b;
}


/**
 * A clip's bounding rectangle cannot prove that ink inside it is visible,
 * but ink outside its envelope cannot be visible. Do not count original
 * characters that were already outside, or nondrawing input such as spaces.
 */
export function hiddenByContentClip(chars: readonly TextChar[], patches: RunPatches, proveWrap = false): ContentClip | null {
  const fullyOut = (clip: Box, style: TextRun, run: TextRun, pen: Pen, glyph: TextChar["glyph"]) => {
    const w = clip[2] - clip[0], h = clip[3] - clip[1];
    const out = (outline?: Box) => {
      const d = losses(clip, style, run, pen, glyph, outline);
      if (d === null) return false;
      if (d[0]! < -w - edgeEpsilon || d[1]! < -h - edgeEpsilon || d[2]! < -w - edgeEpsilon || d[3]! < -h - edgeEpsilon) return true;
      return run.clipEnvelope?.some(([nx, ny, upper]) => {
        const x = nx >= 0 ? clip[0] - d[0]! : clip[2] + d[2]!;
        const y = ny >= 0 ? clip[1] - d[1]! : clip[3] + d[3]!;
        return nx * x + ny * y > upper + edgeEpsilon;
      }) ?? false;
    };
    if (!inkBox(style, glyph)) return false;
    if (!style.font.embedded) {
      // Substitute faces differ. Require clearance even around the writing
      // cell rather than treating its theoretical interior as the whole ink.
      return out([-0.15, -0.25, glyph.width / 1000 + 0.15, 1.05]);
    }
    if (!out()) return false;
    if (!style.font.trueType) return true;
    const byRenderer = renderedInk(style, glyph);
    return byRenderer !== null && out(byRenderer);
  };
  for (const [run, glyphs] of patches) {
    const clip = run.clip;
    if (!clip || chars[run.first]?.hidden) continue;
    for (const p of glyphs) {
      if (!p.edited && !p.carried) continue;
      const style = p.style ?? run;
      const painted = style.renderMode & 3;
      const fill = (painted === 0 || painted === 2) && style.fillAlpha > 0;
      const stroke = (painted === 1 || painted === 2) && style.strokeAlpha > 0;
      // Strokes may extend past the outline; their width is not in TextRun.
      if (!fill || stroke) continue;
      const before = p.source === undefined ? undefined : chars[p.source];
      if (before?.run === style && style === run && before.glyph.code === p.glyph.code &&
          before.pen[0] === p.pen[0] && before.pen[1] === p.pen[1]) continue;
      if (proveWrap && run.clipExact) {
        const proposed = losses(clip, style, run, p.pen, p.glyph);
        const previous = before?.run.clip && before.run.clipExact ? losses(before.run.clip, before.run, before.run, before.pen, before.glyph) : null;
        if (!proposed?.some((n, i) => n > Math.max(0, previous?.[i] ?? 0) + edgeEpsilon)) continue;
      } else {
        if (!fullyOut(clip, style, run, p.pen, p.glyph)) continue;
        if (before?.run.clip && fullyOut(before.run.clip, before.run, before.run, before.pen, before.glyph)) continue;
      }
      return { box: clip, rectangular: run.clipExact };
    }
  }
  return null;
}
