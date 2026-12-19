import type { ImageCache, Raster } from "../add/image";
import { jpeg } from "../add/jpeg";
import { png } from "../add/png";
import { name, stream } from "../add/primitives";
import type { PdfDocument } from "../document";
import { deflate, inflate } from "../filters";
import { PdfName, PdfStream, type PdfObject } from "../objects";
import type { AuthorAssets } from "./types";
import { context, id, integer, keys, need, plain } from "./validate";

export interface MediaIndex { asset: string; number: number; orientation: number }
export interface Library { fonts: Map<string, Uint8Array>; pictures: Map<string, Raster> }
const maxBytes = 128 * 1024 * 1024;

function visiblePixels(p: Raster): Raster {
  const { alpha, samples } = p;
  if (alpha) {
    const channels = p.color === "DeviceRGB" ? 3 : 1, step = p.bits / 8;
    // Fully invisible colours are not a place to keep private data.
    for (let i = 0; i < alpha.length; i += step) {
      if (!alpha[i] && (step === 1 || !alpha[i+1])) samples.fill(0, i * channels, (i + step) * channels);
    }
  }
  return p;
}

function stored(doc: PdfDocument, entry: MediaIndex, budget: number): Raster {
  const bad = "原稿に対応する画像が壊れています。";
  integer(entry.number, 1, 2_147_483_647, "画像番号");
  integer(entry.orientation, 1, 8, "画像の向き");
  const s = doc.getObject(entry.number, 0);
  need(s instanceof PdfStream && s.raw.length <= budget, bad, "image");
  const filter = s.dict.get("Filter");
  need(filter instanceof PdfName, bad, "image");
  if (filter.name === "DCTDecode") {
    need(s.raw[0] === 255 && s.raw[1] === 216, bad, "image");
    return { ...jpeg(s.raw), orientation: entry.orientation };
  }
  const width = s.dict.get("Width"), height = s.dict.get("Height"), bits = s.dict.get("BitsPerComponent");
  const space = s.dict.get("ColorSpace");
  need(filter.name === "FlateDecode" && space instanceof PdfName &&
    (space.name === "DeviceGray" || space.name === "DeviceRGB") && (bits === 8 || bits === 16) && entry.orientation === 1, bad, "image");
  integer(width, 1, 24_000_000, "画像幅");
  integer(height, 1, 24_000_000, "画像の高さ");
  const plane = width * height * bits / 8;
  const len = plane * (space.name === "DeviceRGB" ? 3 : 1);
  const mask = doc.resolve(s.dict.get("SMask"));
  need(width * height <= 24_000_000 && len + (mask ? plane : 0) <= budget, bad, "limit");
  const samples = inflate(s.raw, len);
  need(samples.length === len, bad, "image");
  let alpha: Uint8Array | undefined;
  if (mask) {
    need(mask instanceof PdfStream, bad, "image");
    alpha = inflate(mask.raw, plane);
    need(alpha.length === plane && alpha.some(c => c !== 0), bad, "image");
  }
  return visiblePixels({ width, height, bits, color: space.name, samples, alpha });
}

/** Only explicit local byte arrays are accepted. An asset name from a PDF is never a path. */
export function library(assets: AuthorAssets, previous?: { doc: PdfDocument; index: MediaIndex[] }): Library {
  const fonts = new Map<string, Uint8Array>(), pictures = new Map<string, Raster>();
  keys(assets, "fonts images");
  let budget = maxBytes;
  function register(key: string, p: Raster) {
    need(!pictures.has(key), "画像名が重複しています: " + key, "duplicate", "置き換える素材には新しい名前を指定してください。");
    budget -= p.samples.length + (p.alpha?.length ?? 0);
    need(budget >= 0, "展開後の画像が多すぎます。", "limit");
    pictures.set(key, p);
  }
  if (previous) {
    need(Array.isArray(previous.index) && previous.index.length <= 512, "画像の参照が多すぎます。", "limit");
    for (const item of previous.index) {
      keys(item, "asset number orientation"); id(item.asset);
      register(item.asset, stored(previous.doc, item, budget));
    }
  }
  for (const [kind, record] of [["images", assets.images], ["fonts", assets.fonts]] as const) {
    if (record === undefined) continue;
    plain(record);
    need(Object.keys(record).length <= (kind === "fonts" ? 64 : 512), "素材が多すぎます。", "limit");
    for (const [key, value] of Object.entries(record)) context({ id: key }, () => {
      id(key);
      need(value instanceof Uint8Array && value.length > 0 && value.length <= budget, "素材が大きすぎるか空です。", "asset");
      const bytes = new Uint8Array(value);
      if (kind === "fonts") {
        budget -= bytes.length;
        fonts.set(key, bytes);
      } else {
        const image = bytes[0] === 255 && bytes[1] === 216 ? jpeg(bytes) : png(bytes);
        register(key, visiblePixels(image));
      }
    });
  }
  need(pictures.size <= 512, "画像が多すぎます。", "limit");
  return { fonts, pictures };
}

/** A separate, bounded table for a not-yet-accepted edit. Only retain assets
 * reachable from the current document or one of its possible undo/redo states.
 * No file names or original image bytes need to be persisted outside this tab. */
export function withPictures(lib: Library, inputs: NonNullable<AuthorAssets["images"]>, keep: Set<string>): Library {
  const pictures = new Map([...lib.pictures].filter(([name]) => keep.has(name)));
  const additions = library({images: inputs});
  for (const [name, image] of additions.pictures) {
    need(!pictures.has(name), "同名の画像が履歴にあります。", "duplicate", "別の画像名を使ってください。");
    pictures.set(name, image);
  }
  let budget = maxBytes;
  for (const font of lib.fonts.values()) budget -= font.length;
  for (const image of pictures.values()) budget -= image.samples.length + (image.alpha?.length ?? 0);
  need(budget >= 0 && pictures.size <= 512, "画像と履歴が大きすぎます。", "limit", "編集用PDFを保存して開き直してください。");
  return { fonts: lib.fonts, pictures };
}

interface PackedPlanes {
  readonly samples: Uint8Array;
  readonly alpha?: Uint8Array;
  readonly bytes: number;
}

/**
 * 素材集が持つ正規化済みの画素から作った、圧縮された画素だけを覚える。オブジェクト番号や配置には依存しない。
 * 画像追加のため分けた素材集や、別の文書・開き直しには引き継がない。
 */
const prepared = new WeakMap<Library, { entries: Map<Raster, PackedPlanes>; bytes: number }>();
const PREPARED_BYTES = 8 * 1024 * 1024;
const PREPARED_PICTURES = 4;
function packed(lib: Library, p: Raster): PackedPlanes {
  let state = prepared.get(lib);
  if (!state) prepared.set(lib, state = { entries: new Map(), bytes: 0 });
  const before = state.entries.get(p);
  if (before) {
    state.entries.delete(p);
    state.entries.set(p, before);
    return before;
  }
  const alpha = p.alpha && deflate(p.alpha);
  const samples = deflate(p.samples);
  const bytes = samples.byteLength + (alpha?.byteLength ?? 0);
  const made = { samples, ...(alpha && { alpha }), bytes };
  if (bytes > PREPARED_BYTES) return made;
  state.entries.set(p, made);
  state.bytes += bytes;
  while (state.entries.size > PREPARED_PICTURES || state.bytes > PREPARED_BYTES) {
    const oldest = state.entries.keys().next().value!;
    state.bytes -= state.entries.get(oldest)!.bytes;
    state.entries.delete(oldest);
  }
  return made;
}

/** §8.9, §11.6.5. Recreate a closed Image XObject from pixels, never graft an
 * arbitrary object graph or untrusted dictionary from the input document. */
export function paintAsset(doc: PdfDocument, p: Raster, cache: ImageCache, lib: Library): void {
  if (cache.has(p.samples)) return;
  const properties = {
    Type: name("XObject"), Subtype: name("Image"), Width: p.width, Height: p.height, BitsPerComponent: p.bits,
  };
  const d: Record<string, PdfObject> = { ...properties, ColorSpace: name(p.color) };
  const planes = p.dct ? undefined : packed(lib, p);
  if (p.alpha) {
    const mask = { ...properties, ColorSpace: name("DeviceGray") };
    d.SMask = planes?.alpha
      ? stream(doc, { ...mask, Filter: name("FlateDecode") }, planes.alpha)
      : stream(doc, mask, p.alpha, true);
  }
  if (p.invert) d.Decode = [1, 0, 1, 0, 1, 0, 1, 0];
  d.Filter = name(p.dct ? "DCTDecode" : "FlateDecode");
  const ref = stream(doc, d, planes?.samples ?? p.samples);
  cache.set(p.samples, { ref, orientation: p.orientation ?? 1 });
}
