// 紙と同じ版の、小さな写し。元の canvas は移譲したり書き換えたりしない。
export const THUMB_WIDTH = 104;
export function thumbnailScale(width: number, height: number) {
  return Math.min(THUMB_WIDTH * Math.min(window.devicePixelRatio || 1, 2) / width, 248 / height, 1);
}

/** 大きな紙の縮小は、紙や次の入力が待つ描画の機会に持ち越さずに頼む。
 * 古い依頼は、同じ番号でも次の版や開き直した文書に反映しない。 */
export async function thumbnail(from: HTMLCanvasElement, to: HTMLCanvasElement, current: () => boolean) {
  if (!from.width || !from.height) return false;
  const k = thumbnailScale(from.width, from.height);
  const width = Math.max(1, Math.round(k * from.width));
  const height = Math.max(1, Math.round(k * from.height));
  const put = (source: HTMLCanvasElement | ImageBitmap) => {
    to.width = width;
    to.height = height;
    const g = to.getContext("2d");
    if (!g) return false;
    g.imageSmoothingQuality = "high";
    g.fillStyle = "#fff";
    g.fillRect(0, 0, width, height);
    g.drawImage(source, 0, 0, width, height);
    return true;
  };
  if ((width < from.width || height < from.height) && typeof createImageBitmap === "function") {
    let small: ImageBitmap | undefined;
    try {
      small = await createImageBitmap(from, { resizeWidth: width, resizeHeight: height, resizeQuality: "high" });
      if (!current()) return false;
      if (small.width === width && small.height === height) return put(small);
    } catch { /* この環境で縮小に失敗した場合は、直接紙から写す。 */ }
    finally { small?.close(); }
  }
  return current() && !!from.width && !!from.height && put(from);
}
