/** 回転をかける前の、ページの既定の利用者空間。箱は [左, 下, 右, 上]。 */
export type AddPoint = readonly [number, number];
export type AddBox = readonly [number, number, number, number];
/** DeviceRGB。各成分は 0〜1。 */
export type AddColor = readonly [number, number, number];

/** ページのインク。ペンを離したところで配列を分ける。手書き署名も線であり電子署名ではない。 */
export interface AddedStroke {
  kind: "stroke";
  paths: readonly (readonly AddPoint[])[];
  width: number;
  color?: AddColor;
}

/** x,y は先頭行の基線の始点。font は TrueType の輪郭を持つ書体のファイル。 */
export interface AddedText {
  kind: "text";
  x: number;
  y: number;
  text: string;
  size: number;
  font: Uint8Array;
  /** TTC での番号。先頭は 0。 */
  faceIndex?: number;
  /** 改行ごとに基線を下げる幅（既定は size の 1.2 倍）。 */
  lineHeight?: number;
  color?: AddColor;
}

/** PNG・JPEG。向きを反映した画像を、左下 (x, y) の指定した幅・高さに置く。 */
export interface AddedImage {
  kind: "image";
  /** Retain original proportions inside the declared rectangle. */
  fit?: "contain";
  bytes: Uint8Array;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 保存後もページの本文とは独立した注釈。付箋の x, y はアイコンの左下。 */
export type AddedAnnotation = {
  color?: AddColor;
  contents?: string;
  author?: string;
} & (
  | { kind: "note"; x: number; y: number; size?: number; contents: string }
  | { kind: "highlight"; rect: AddBox; opacity?: number }
  | { kind: "square"; rect: AddBox; width?: number }
  | { kind: "line"; from: AddPoint; to: AddPoint; width?: number }
  | { kind: "ink"; paths: readonly (readonly AddPoint[])[]; width?: number }
);

export type PageAddition = AddedStroke | AddedText | AddedImage | AddedAnnotation;

export interface PageAdditions {
  /** 先頭は 0。 */
  page: number;
  items: readonly PageAddition[];
}

export interface AddedArea {
  page: number;
  kind: PageAddition["kind"];
  /** インクの入る範囲。元の図形や字を消すマスクではない。 */
  bounds: AddBox;
  /** 本文は注釈より下に描かれる。外観が透明かはわからないので、矩形の重なりとして知らせる。 */
  warning?: { reason: "annotation-overlap"; coverage: "partial" | "full"; message: string };
}

export type AdditionFailure = {
  ok: false;
  reason: "locked" | "signed" | "permission" | "page" | "bounds" | "input" | "content" | "image" | "font" | "glyph" | "license" | "rewrite";
  message: string;
};
export type AdditionResult = AdditionFailure | { ok: true; areas: AddedArea[] };
export type AdditionOutput = AdditionFailure | { ok: true; areas: AddedArea[]; bytes: Uint8Array };
