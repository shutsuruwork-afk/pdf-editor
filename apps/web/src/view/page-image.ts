// ページの上の場所を、画像と同じ測り方（ページの左上 0・右下 1）で表す（tab_parts・tab_fields の box）。
// ページ（の一部）を画像にする：画面に描いている版（PdfView の ShownDocument。保存されるものと同じバイト列）を、
// 画面とは別の大きさで描き、PNG にする。つないだ AI が、直した結果を目で確かめるため（tab_shot、docs/tab-bridge.md）。
// pdf.js を使うのは、この view/ の中だけ
import type { ShownDocument } from "./PdfView";

/** 描く範囲：ページの左上を 0、右下を 1 とした [左, 上, 右, 下] */
export type Region = readonly [number, number, number, number];

/** 返す画像の幅（px）の上限と、画素の数の上限 */
export const IMAGE_WIDTH_LIMIT = 2000;
const PIXEL_LIMIT = 2000 * 2000;
/** 橋渡しが受け取る答えは 4 MiB まで（packages/core/scripts/bridge/tab.mjs）。base64 がこれを越えたら小さく描き直す */
const IMAGE_BYTES_LIMIT = 3 * 1024 * 1024;

export async function pageImage(shown: ShownDocument, index: number, region: Region, width: number): Promise<{ width: number; height: number; png: string } | null> {
  const at = shown.pages[index]?.index;
  if (at === null || at === undefined) return null;
  const page = await shown.pdf.getPage(at + 1);
  const whole = page.getViewport({ scale: 1 });
  const [l, t, r, b] = region;
  const scale0 = Math.min(width, IMAGE_WIDTH_LIMIT) / ((r - l) * whole.width);
  // 高い範囲は、画素の上限に収まるまで小さく描く
  let scale = Math.min(scale0, Math.sqrt(PIXEL_LIMIT / ((r - l) * whole.width * (b - t) * whole.height)));
  for (;;) {
    const shot = await draw(page, whole, region, scale);
    if (shot.png.length <= IMAGE_BYTES_LIMIT || shot.width <= 100) return shot;
    // 写真の多いページは PNG が大きい：収まる見込みの大きさまで縮める
    scale *= Math.max(0.3, Math.min(0.8, Math.sqrt(IMAGE_BYTES_LIMIT / shot.png.length) * 0.9));
  }
}

type Page = Awaited<ReturnType<ShownDocument["pdf"]["getPage"]>>;
async function draw(page: Page, whole: { width: number; height: number }, [l, t, r, b]: Region, scale: number) {
  const viewport = page.getViewport({ scale, offsetX: -l * whole.width * scale, offsetY: -t * whole.height * scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round((r - l) * whole.width * scale));
  canvas.height = Math.max(1, Math.round((b - t) * whole.height * scale));
  // 紙は白（透明のままだと、白い紙の字が黒い地に見えることがある）
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, viewport, background: "#fff" }).promise;
  const png = canvas.toDataURL("image/png").slice("data:image/png;base64,".length);
  return { width: canvas.width, height: canvas.height, png };
}

/**
 * ユーザー空間の矩形（[x0, y0, x1, y1]）を、pageImage の region と同じ測り方（回転・切り抜きの後のページの左上を 0、
 * 右下を 1 とした [左, 上, 右, 下]、小数 4 桁）に。描けないページは null
 */
export async function pageRegions(shown: ShownDocument, index: number, rects: readonly (readonly [number, number, number, number])[]): Promise<Region[] | null> {
  const at = shown.pages[index]?.index;
  if (at === null || at === undefined) return null;
  const view = (await shown.pdf.getPage(at + 1)).getViewport({ scale: 1 });
  const part = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;
  return rects.map(([x0, y0, x1, y1]) => {
    const corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => view.convertToViewportPoint(x!, y!) as [number, number]);
    const xs = corners.map((c) => c[0] / view.width), ys = corners.map((c) => c[1] / view.height);
    return [part(Math.min(...xs)), part(Math.min(...ys)), part(Math.max(...xs)), part(Math.max(...ys))] as const;
  });
}
