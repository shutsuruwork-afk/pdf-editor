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

export type PageAddition = AddedStroke;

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
}

export type AdditionFailure = {
  ok: false;
  reason: "locked" | "signed" | "permission" | "page" | "bounds" | "input" | "content" | "rewrite";
  message: string;
};
export type AdditionResult = AdditionFailure | { ok: true; areas: AddedArea[] };
export type AdditionOutput = AdditionFailure | { ok: true; areas: AddedArea[]; bytes: Uint8Array };
