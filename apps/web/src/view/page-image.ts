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

interface PageImage {
  readonly width: number;
  readonly height: number;
  readonly png: string;
}

// 同じ版・ページ・切り抜き・幅を続けて見るなら、出来上がったPNGも、まだ描いている頼みもそのまま使う。
// 版を替えたり閉じたりした文書は覚えない。今の版にも直近の頼み1つだけ（写真では数MB）を持つ。
const recent = new WeakMap<ShownDocument, { readonly key: string; readonly result: Promise<PageImage> }>();

export async function pageImage(shown: ShownDocument, index: number, region: Region, width: number): Promise<PageImage | null> {
  const at = shown.pages[index]?.index;
  if (at === null || at === undefined) return null;
  const [l, t, r, b] = region;
  const key = `${at}:${l}:${t}:${r}:${b}:${width}`;
  const before = recent.get(shown);
  if (before?.key === key) return before.result;
  const result = renderImage(shown, at, [l, t, r, b], width);
  const current = { key, result };
  recent.set(shown, current);
  const discard = () => { if (recent.get(shown) === current) recent.delete(shown); };
  void result.then((image) => {
    if (image.png.length > IMAGE_BYTES_LIMIT) discard();
  }, discard);
  return result;
}

async function renderImage(shown: ShownDocument, at: number, region: Region, width: number): Promise<PageImage> {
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
