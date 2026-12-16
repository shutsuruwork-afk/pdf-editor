// 写真に重なる行を、一色で塗って消してはいけない。紙面そのものを描いたページから、行だけを
// 省いた画を別に受け取る。小さい用紙・行の周り以外の全画素が元と一致したときだけ使う。
import type { Vector } from "@pdf-editor/core";
import type { PageGeometry } from "./PdfView";

export const MAX_PROOF_PIXELS = 1_200_000;

type Band = readonly [number, number, number, number];
interface Layer {
  start?: (text: string) => { promise: Promise<HTMLCanvasElement | null>; cancel: () => void };
  cancel?: () => void;
  done?: { canvas: HTMLCanvasElement; quad: readonly Vector[]; view: PageGeometry["toView"] };
}

const layers = new WeakMap<HTMLCanvasElement, Layer>();

export function offerGround(source: HTMLCanvasElement, start: NonNullable<Layer["start"]>): () => void {
  const layer: Layer = { start };
  layers.set(source, layer);
  return () => {
    layer.start = undefined;
    layer.cancel?.();
    layer.cancel = undefined;
  };
}

function limits(quad: readonly Vector[], view: PageGeometry["toView"], ratio: number): Band {
  const [a, b, c, d, e, f] = view;
  const xs = quad.map(([x, y]) => (a * x + c * y + e) * ratio);
  const ys = quad.map(([x, y]) => (b * x + d * y + f) * ratio);
  const x0 = Math.floor(Math.min(...xs)), x1 = Math.ceil(Math.max(...xs));
  const y0 = Math.floor(Math.min(...ys)), y1 = Math.ceil(Math.max(...ys));
  return [x0, y0, x1, y1];
}

function isolated(source: HTMLCanvasElement, under: HTMLCanvasElement, [x0, y0, x1, y1]: Band) {
  const { width, height } = source;
  if (width !== under.width || height !== under.height) return false;
  const pixels = (canvas: HTMLCanvasElement) => new Uint32Array(canvas.getContext("2d")!.getImageData(0, 0, width, height).data.buffer);
  const original = pixels(source), next = pixels(under);
  let changed = false;
  for (let i = 0; i < original.length; i++) {
    if (original[i] === next[i]) continue;
    const x = i % width, y = Math.floor(i / width);
    if (x < x0 || x >= x1 || y < y0 || y >= y1) return false;
    changed = true;
  }
  return changed;
}

export async function prepareGround(geometry: PageGeometry, text: string, quad: readonly Vector[]): Promise<void> {
  const source = geometry.canvas();
  if (!source || !text || source.width * source.height > MAX_PROOF_PIXELS) return;
  const layer = layers.get(source);
  if (!layer?.start || layer.done || layer.cancel) return;
  const ratio = window.devicePixelRatio || 1;
  try {
    const box = limits(quad, geometry.toView, ratio);
    if (!box.every(Number.isFinite)) return;
    const task = layer.start(text);
    layer.cancel = task.cancel;
    const canvas = await task.promise;
    if (canvas && layer.cancel === task.cancel && source === geometry.canvas() && isolated(source, canvas, box)) {
      layer.done = { canvas, quad, view: geometry.toView };
    }
  } catch {
    // 途中で版が替わったときも、画を照合できないときも、通常の描き直しだけで進む。
  } finally {
    layer.cancel = undefined;
    layer.start = undefined;
  }
}

export function groundFor(source: HTMLCanvasElement, quad: readonly Vector[], view: PageGeometry["toView"]): HTMLCanvasElement | null {
  const done = layers.get(source)?.done;
  return done && done.view.every((v, i) => v === view[i]) && quad.length === done.quad.length &&
    quad.every(([x, y], i) => x === done.quad[i]![0] && y === done.quad[i]![1]) ? done.canvas : null;
}
