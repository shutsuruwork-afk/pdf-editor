// 文書の色を、画面の色（CSS）に。ページの画は pdf.js が描く：同じ色になる色空間だけを扱う。

/** 字の塗りの色（デバイスの色空間と、成分の数で同じに読める ICC・Cal の色空間）。ほかは null（ページの画から拾う） */
export function cssColor(color: { readonly space: string; readonly values: readonly number[] }): string | null {
  const v = color.values.map((x) => Math.min(1, Math.max(0, x)));
  const rgb = (r: number, g: number, b: number) => `rgb(${[r, g, b].map((x) => Math.round(x * 255)).join(",")})`;
  const gray = ["DeviceGray", "CalGray"].includes(color.space) || (color.space === "ICCBased" && v.length === 1);
  const rgbSpace = ["DeviceRGB", "CalRGB"].includes(color.space) || (color.space === "ICCBased" && v.length === 3);
  const cmyk = color.space === "DeviceCMYK" || (color.space === "ICCBased" && v.length === 4);
  if (gray && v.length === 1) return rgb(v[0]!, v[0]!, v[0]!);
  if (rgbSpace && v.length === 3) return rgb(v[0]!, v[1]!, v[2]!);
  if (cmyk && v.length === 4) return rgb((1 - v[0]!) * (1 - v[3]!), (1 - v[1]!) * (1 - v[3]!), (1 - v[2]!) * (1 - v[3]!));
  return null;
}

/**
 * 図形の色（面で塗る飾りに使う）：pdf.js が、成分をそのまま画面の色にする色空間（DeviceGray・DeviceRGB）だけ。
 * ほかの色空間（CMYK・ICC・Cal…）は、pdf.js の変換と同じ色になるとは限らない（字の細い線では見分けがつかなくても、
 * 面では違いが見える）：null
 */
export function exactColor(color: { readonly space: string; readonly values: readonly number[] }): string | null {
  return (color.space === "DeviceGray" && color.values.length === 1) || (color.space === "DeviceRGB" && color.values.length === 3) ? cssColor(color) : null;
}
