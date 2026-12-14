// §8.9、§11.6.5。画像はページの描画命令、半透明の署名に白い地を焼き込まない。
import type { PdfDocument } from "../document";
import { PdfStream,type PdfObject,type PdfRef } from "../objects";
import { check, dict, name, numbers, point, positive, stream, type Mark } from "./primitives";
import { jpeg } from "./jpeg";
import { png } from "./png";
import type { AddedImage } from "./types";

export interface Raster {
  width: number;
  height: number;
  bits: number;
  color: "DeviceGray" | "DeviceRGB" | "DeviceCMYK";
  samples: Uint8Array;
  alpha?: Uint8Array;
  dct?: boolean;
  invert?: boolean;
  orientation?: number;
}

function embed(doc: PdfDocument, bytes: Uint8Array) {
  check(bytes instanceof Uint8Array && bytes.length <= 128 * 1024 * 1024, "画像は 128 MiB 以内のバイト列を指定してください。", "image");
  const data = bytes[0] === 255 && bytes[1] === 216 ? jpeg(bytes) : png(bytes);
  const common = {
    Type: name("XObject"), Subtype: name("Image"), Width: data.width, Height: data.height, BitsPerComponent: data.bits,
  };
  const props: Record<string, PdfObject> = { ...common, ColorSpace: name(data.color) };
  if (data.alpha) props.SMask = stream(doc, { ...common, ColorSpace: name("DeviceGray") }, data.alpha, true);
  if (data.invert) props.Decode = [1, 0, 1, 0, 1, 0, 1, 0];
  if (data.dct) props.Filter = name("DCTDecode");
  return { ref: stream(doc, props, data.samples, !data.dct), orientation: data.orientation ?? 1 };
}

// Exif の向き（左上原点）を PDF の単位正方形（左下原点）に直したもの。
const matrices = [
  [1, 0, 0, 1, 0, 0], [-1, 0, 0, 1, 1, 0], [-1, 0, 0, -1, 1, 1], [1, 0, 0, -1, 0, 1],
  [0, -1, -1, 0, 1, 1], [0, -1, 1, 0, 0, 1], [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, 1, 0],
] as const;
export type ImageCache = Map<Uint8Array, { ref: PdfRef; orientation: number }>;

export function imageMark(doc: PdfDocument, item: AddedImage, cache: ImageCache): Mark {
  const { bytes }=item;
  let {x,y,width:w,height:h}=item;
  point([x, y]);
  positive(w);
  positive(h);
  if (!cache.has(bytes)) cache.set(bytes, embed(doc, bytes));
  const { ref, orientation } = cache.get(bytes)!;
  check(item.fit===undefined||item.fit==="contain","画像の収め方を指定し直してください。");
  if(item.fit==="contain") {
    const object=doc.resolve(ref);
    check(object instanceof PdfStream,"画像を読み直せません。","image");
    const width=doc.resolve(object.dict.get("Width")),height=doc.resolve(object.dict.get("Height"));
    check(typeof width==="number"&&width>0&&typeof height==="number"&&height>0,"画像の寸法を確かめられません。","image");
    const [a,b]=orientation>=5?[height,width]:[width,height];
    const scale=Math.min(w/a,h/b);
    x+=(w-a*scale)/2;y+=(h-b*scale)/2;
    w=a*scale;h=b*scale;
  }
  const [a, b, c, d, e, f] = matrices[orientation - 1]!;
  return {
    bounds: [x, y, x + w, y + h],
    commands: numbers([a * w, b * h, c * w, d * h, e * w + x, f * h + y]) + " cm\n/Im Do",
    resources: dict({ XObject: dict({ Im: ref }) }),
  };
}
