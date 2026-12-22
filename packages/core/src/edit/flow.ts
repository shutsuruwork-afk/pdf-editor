// 後ろに続くもの（流れ）の推定：段落の行が増えた・減ったとき、段落の下の何が一緒に動き、何が動かず、どこで止まるか。
//
// 見ている人には、ページは上から下へ読む「流れ」の集まりに見える（段・欄・囲み）。行が増えれば、同じ流れの後ろに
// 続くものが、互いの間隔を保ったまま下がる。別の流れ（隣の段）と、ページに付いたもの（柱・ページ番号）は動かない。
// PDF には流れが書かれていないので、見えているものの位置から決める：
//
//   段落の最後の行の下で、ページを横に切る。切れ目の下の、段落の「列」の中にあるものが、まとまって動く。
//
//   - もの：字は段落（の、同じ列に続く行）ごと、注釈は1つずつ、見える図形・画像は、まとめて動かす単位ごと
//     （graphics.ts の運び手：塗る命令の1回・切り抜きを共にする q…Q のまとまり・フォームの描いたもの全部）。
//     1つのものを、動く部分と動かない部分に分けない。
//   - 列は、段落の行の範囲から始める。下のものが列に掛かるたびに、それを含む幅に広げる。掛かったものと、その横に
//     並ぶ項目（下の「行」）は、まとまり（房）：全部が動くか、全部が動かない。動くのは、列と切れ目で囲んだ中の
//     すべて：その辺は、何もない所を通る。
//   - 同じ高さから始まる、横に並んだ項目（見出しと値・線のない表の行）は1つの行で、一緒に動く。項目のどの行の
//     高さから始まっていてもよい。段落の横の項目は、段落と同じ行：最初の層の床は、その行のいちばん下。
//   - 広げる先の動かないもの（段落の横に並ぶ段・切れ目より下で、列の外と決まったもの）が、掛かるものの横まで
//     続いていれば、広げない：それは、別の流れにも属する。流れは、その手前で止まる。
//   - 広げる先の動かないものが、掛かるものより上で終わっていれば、掛かるもの（段をまたぐ見出しなど）は、上にある
//     ものの「いちばん下」に支えられている。そこで、流れを「層」に分ける：層は、その上の動かないものの下の端（床）を
//     持ち、上の層の下の端が床より下へ出た分だけ動く。段落の段がいちばん低ければ、段落と同じだけ動き、隣の段の
//     ほうが低ければ、段落がそこまで伸びる間は動かない。縮むときも同じ式：床より上へは上がらない。床に支えられて
//     いないものは、下に空きがあっても、段落が伸びた分だけ動く（間隔を詰めて吸収しない）。
//     送る量は、元の配置と、段落の下の端の位置だけで決まる（1字ずつ打っても、まとめて入れても、同じ。打って
//     消せば、元に戻る）。送った後の配置から決め直すと答えが変わる規則は、置かない。送った後の編集では、
//     送ってあるものを元の位置に戻した配置で読む（FlowHome。覚えるのは paragraph.ts の FlowMemory）。
//   - 段落を囲む図形・画像は、段落を入れている枠・面：動かず、その下の端より先へは送らない。伸ばせる図形は別
//     （下の「伸ばす」）。
//   - どのページにも同じ所にあるもの（柱・ページ番号・その罫線や印。呼ぶ側が渡す）は、動かない。
//   - 図形・画像（下線・罫線・図）も、流れのもの：字と同じだけ動く。切り抜きの窓・パターン・マスクに縛られて
//     動かせないものは、流れを止める。触れ合う図形・画像（表の罫線・枠の辺）は1つのもの：列の外にあっても、
//     片方だけを動かさない。段落の最後の行の飾り（その行の字の範囲に収まる下線）は、行のもの：送らない。段落を
//     囲む入れ物の中の辺（1つの経路で描いた表の罫線）が、段落の脇から切れ目の下へ続いていれば、その先へは
//     送らない。
//   - 伸ばす：切れ目をまたぐ罫線・枠・地の色（表の欄の縦の罫線・段落を囲む枠・欄の地の色・列の帯）は、切れ目より
//     下の部分だけが、流れのもの：切れ目より下の頂点が、層と一緒に動く（縦の辺が長くなる。上の部分は動かない）。
//     切れ目をまたぐ辺が、どれも行送りの向きの直線であること（曲線・斜めの辺がまたぐ図は、伸ばすと形が変わる）。
//     またぐ辺のない図形（1つの経路に描いた、ばらばらの線）は、罫線だけ（縦横の直線だけ）なら、同じに扱う。
//     下の部分は、その辺に触れ合うものと1つのまとまり。上の端と下の端のそろった箱（同じ行の欄）も、1つのまとまり。
//     伸ばす図形のあるまとまり（欄・枠の底）は、中のものが底に近づくまでは動かない：段落の上の空き（上の縁から
//     最初の字まで）より、下の空きが広ければ、その差の分は、欄の中で吸収する（層の床）。
//   - 注釈（リンクの範囲・記入欄・書き込み）も、流れのもの。場所を表す項目をずらせる注釈は、字と一緒に動く
//     （外観は /Rect に合わせて描かれるので、外観ごと動く）。
//   - 見えないもの（描かない字・画面に出ない注釈）は、流れを決めない：動くものの範囲の中にあれば、一緒に動く。
//   - 動かせないもの（縛られた図形・画像・動かせない注釈・編集できない行・別のコンテンツの字と図形）は、流れを止める。
//
// 流れが止まる所（限り）より先へは、送らない。迷う所では、送らない側に倒す：送らなければ、足した行が下に重なって
// 見え、知らせも出る。間違って送ると、見ていない所が黙って変わる。

import { textSpacePath } from "../font/draw";
import type { FontGlyph, PdfFont } from "../font/font";
import type { PdfRef } from "../objects";
import type { Box, PageText, TextChar } from "../text/extract";
import type { Vector } from "../text/layout";
import { drawingKey } from "./picture";
import { pathOutline, stretchPath, type PageGraphics } from "./graphics";
import type { EditableLine } from "./line";

/** 流れを止めたもの */
export type FlowStop =
  | "page" // ページの下の端
  | "container" // 段落を入れている枠・面（段落を囲む図形・画像）の下の端・送る行を切り抜いている窓の端
  | "pinned" // どのページにも同じ所にあるもの（柱・ページ番号）
  | "split" // 続きのページへ分けて送れない（分ける所に、送れないもの・次の欄が並ぶ。ページを分けてあるページで）
  | "held" // 動かないものにも支えられているもの（別の流れにも属する）
  | "annotation" // 送れない注釈：段落の行から下のものにまたがるもの（複数行の蛍光ペンなど）・場所を動かせない種類のもの
  | "fixed"; // 動かせないもの（切り抜き・パターン・マスクに縛られた図形と画像・切れ目をまたぐ図形と画像・編集できない行・別のコンテンツのもの）

/** ページの注釈（edit/annotations の PlacedAnnotation） */
export interface FlowAnnotation {
  readonly ref: PdfRef | null;
  readonly box: Box;
  readonly movable: boolean;
  readonly visible: boolean;
  readonly drawn: boolean;
  /** 種類（/Subtype）・範囲の四角（/QuadPoints）・見た目を見分ける文字列（annotations.ts の PlacedAnnotation と同じ） */
  readonly subtype?: string;
  readonly quads?: readonly (readonly number[])[] | null;
  readonly style?: string;
  /** 線だけを描く種類の線と太さ（annotations.ts の PlacedAnnotation と同じ） */
  readonly strokes?: { readonly paths: readonly (readonly number[])[]; readonly width: number } | null;
}

export interface FlowPage {
  readonly text: PageText;
  readonly lines: readonly EditableLine[];
  readonly paragraphs: readonly (readonly number[])[];
  readonly bounds: readonly [number, number, number, number];
  /** ページの注釈（なければ、注釈のないページとして扱う） */
  annotations?(): readonly FlowAnnotation[];
  /** 実行 execution の、動かせる図形・画像（graphics.ts。なければ、図形・画像は動かせないものとして扱う） */
  graphics?(execution: number): PageGraphics | null;
  /**
   * ページを分けてあるページ（edit/pages.ts）の、縦に続く1枚の読み取り：字 char の載るページのずれ − その字の命令の
   * 切り抜き（run.clip）を移してあるずれ（ユーザー空間のベクトル）。切り抜きは、命令の最初の字のページのずれだけ
   * 移してある：命令の字が、いくつかのページに分かれていれば、ほかのページの字とは、切り抜きをこの長さだけ移して
   * 比べる。移さなくてよければ null
   */
  clipLift?(char: number): Vector | null;
}

/** 流れの始まり：行の増えた・減った段落 */
export interface FlowOrigin {
  /** 組み直す範囲の行（lines の番号）。流れに入らず、流れを止めもしない */
  readonly own: ReadonlySet<number>;
  /** 行の向きと、行送りの向き（単位ベクトル）。下の座標は、行の向き s・行送りの向き t */
  readonly direction: Vector;
  readonly normal: Vector;
  /** 字の大きさ */
  readonly size: number;
  /** 段落の字を描いているコンテンツの実行 */
  readonly execution: number;
  /** 切れ目のすぐ上に続く、段落の行の範囲：行の向きの始まりと終わり・上の端・下の端（＝切れ目） */
  readonly start: number;
  readonly end: number;
  readonly top: number;
  readonly bottom: number;
  /** 段落の最初の行：ベースラインと、行の向きの範囲（横に並ぶ項目を探す）。その段落が切れ目の上に続いていなければ null */
  readonly first: { readonly baseline: number; readonly start: number; readonly end: number } | null;
  /** 切れ目のすぐ上の行（段落の最後の行）：ベースラインと、字のある範囲（その行の下線を見分ける）。なければ null */
  readonly last?: { readonly baseline: number; readonly start: number; readonly end: number } | null;
}

/**
 * 前の編集までに送ってあるものの、元の位置から今の位置までの動き（行送りの向き。下へが正）。流れは、これを引いた
 * 元の位置の配置で読む：送った後の配置から読み直すと、別の読み方になる（送った行が、隣の段の行と同じ高さに並ぶ。
 * 下にあった字が送られて、段落が横の欄と1つの行に見える…）。行は lines の番号、図形・画像は PageText の番号、
 * 注釈は FlowPage.annotations の番号。送ってある長さの違う行は、別の字のまとまり（送った行が、動かない行のすぐ
 * 上に来ても、1つにしない）
 */
export interface FlowHome {
  readonly lines: ReadonlyMap<number, number>;
  readonly shapes: ReadonlyMap<number, number>;
  readonly images: ReadonlyMap<number, number>;
  readonly annotations: ReadonlyMap<number, number>;
  /**
   * 伸ばしてある図形（PageText の番号）→ 境目（元の位置での、行送りの向きの位置：これより下の頂点が動いている）と、
   * 下の部分の、元の位置からの動き。運び手ごと送ってもあれば（shapes にもある）、上の部分は、その分だけ動いている
   */
  readonly stretched?: ReadonlyMap<number, { readonly level: number; readonly by: number }>;
  /**
   * 伸び縮みしている、ほかの段落（流れの始まり）：その行（lines の番号）と、元の位置での、最後の列の範囲（行の
   * 向きの始まりと終わり）・下の端。元の配置では、段落は元の範囲にある：足した行は場所を持たず、減った行の
   * 場所は残る
   */
  readonly extents?: readonly { readonly lines: ReadonlySet<number>; readonly start: number; readonly end: number; readonly bottom: number }[];
  /**
   * ページを分けてあるページ（edit/pages.ts）：続きのページにあるものの、そのページのずれ（行・図形・画像の番号 →
   * 縦に続く1枚の上の位置 − そのページでの位置）。切り抜きの窓は、ページに付いている：窓の中で動かせる長さは、
   * ページでの動き（送ってある長さ − ずれ）から戻す
   */
  readonly sheets?: { readonly lines: ReadonlyMap<number, number>; readonly shapes: ReadonlyMap<number, number>; readonly images: ReadonlyMap<number, number> };
}

/**
 * ものの名前（ほかの段落の流れに送られているかを引く）：行（lines の番号）・図形と画像（PageText の番号）・注釈
 * （FlowPage.annotations の番号）・伸ばす図形の下の部分（PageText の shapes の番号）
 */
export interface FlowRef {
  readonly kind: "line" | "shape" | "image" | "annotation" | "stretched";
  readonly index: number;
}

/** 層の床を作るもの：元の位置の下の端と、名前（どの流れにも動かされないものは null） */
export interface FlowProp {
  readonly bottom: number;
  readonly ref: FlowRef | null;
}

/** 流れの層：同じだけ動くもののまとまり */
export interface FlowTier {
  /** この層の上にある動かないものの、いちばん下（床。なければ -Infinity）。上の層の下の端が、ここより下へ出た分だけ動く */
  readonly floor: number;
  /**
   * 床を作るもの（床は、その下の端のいちばん下）と、欄の中で吸収する分の床（slack。伸ばす図形のあるまとまり：
   * なければ -Infinity）。床を作るものが、ほかの段落の流れに送られれば、床も動く。slack は、段落と一緒に動く
   */
  readonly props: readonly FlowProp[];
  readonly slack: number;
  /** 送る行（lines の番号）。層の中の、見えない字だけの行も含む */
  readonly lines: readonly number[];
  /** 送る注釈（FlowPage.annotations の番号） */
  readonly annotations: readonly number[];
  /** 送る図形・画像（FlowPage.graphics の運び手の番号）と、それが運ぶ行（フォームの中の字の行。lines の番号） */
  readonly graphics: readonly number[];
  readonly borne: readonly number[];
  /**
   * 伸ばす図形（PageText の shapes の番号）と、境目（行送りの向きの位置）：境目より下の頂点が、この層と一緒に動く。
   * 境目は、動かない頂点のすぐ下：上へ動かせる長さ（up）の中では、送った後も、動く頂点はすべて境目より下にある
   */
  readonly stretched: readonly { readonly shape: number; readonly level: number }[];
  /** この層のもののいちばん下（元の位置。ものがなければ -Infinity） */
  readonly bottom: number;
  /**
   * この層の、まとまって動くかたまり（房）ごとの、見えるものを囲む矩形（今の位置。行の向き s・行送りの向き t）。
   * 矩形の中に見えるものは、すべてこの層と一緒に動く（ページの画の、その矩形を移せば、送った後の画になる）
   */
  readonly cells: readonly FlowCell[];
  /** 切り抜きの窓の中で、下へ・上へ動かせる長さ（窓がなければ Infinity） */
  readonly down: number;
  readonly up: number;
}

export interface FlowCell {
  readonly s0: number;
  readonly s1: number;
  readonly t0: number;
  readonly t1: number;
  /**
   * 伸ばす図形の下の部分を含むかたまり：かたまりを下へ送った跡（元の上の端から、送った先の上の端まで）に続く画の、
   * 元にする帯（今の位置。かたまりの幅を、端から端まで、行の向きにすき間なく分ける）。帯の中には、伸ばす図形の、
   * 切れ目をまたぐ辺・地の色のほかに何も見えず、帯からかたまりの上の端までの間で、またぐ辺・地の色が始まりも
   * 終わりもしない：帯を行の向きに横切る画の1行は、かたまりのすぐ上を横切る画（またぐ辺・地の色）と同じで、
   * 跡には、その画が続く。帯を取れない幅があれば null（跡の画は、ここからは分からない）
   */
  readonly bands?: () => readonly FlowBand[] | null;
}

/** 帯（行の向き s・行送りの向き t） */
export interface FlowBand {
  readonly s0: number;
  readonly s1: number;
  readonly t0: number;
  readonly t1: number;
}

export interface Flow {
  /** 段落の下の端（切れ目のすぐ上の行の下の端） */
  readonly cut: number;
  /** 層（上から）。最初の層の床は、段落の横に並ぶ項目のいちばん下 */
  readonly tiers: readonly FlowTier[];
  /** 列（行の向きの範囲） */
  readonly column: readonly [number, number];
  /** 下の限りと、それを決めたもの */
  readonly limit: number;
  readonly stop: FlowStop;
  /** 限りを決めたものの名前（ほかの段落の流れに送られれば、限りも動く）。"origin" は段落と一緒に動く。動かなければ null */
  readonly limitOf: FlowRef | "origin" | null;
}

/**
 * ページの、伸び縮みしている段落の流れの1つ（元の配置で読んだもの）。ページの配置は、これらの流れと、それぞれの
 * 段落の下の端だけで決まる（jointShifts）：どの段落を先に直したかに、よらない
 */
export interface JointFlow {
  /** 元の位置での切れ目（段落の下の端）と、今の下の端（元の位置の座標：上の流れに送られた分は含まない） */
  readonly cut: number;
  readonly bottom: number;
  /**
   * 段落の行（lines の番号）のうち、流れの始まりの欄にあるもの（段をまたぐ段落の、前の欄の行は入れない：
   * paragraph.ts の flowTail）：上にある段落の流れの層に入っていれば、段落ごと送られている
   */
  readonly own: readonly number[];
  readonly tiers: readonly JointTier[];
  readonly limit: number;
  readonly stop: FlowStop;
  readonly limitOf: FlowRef | "origin" | null;
}

/** 流れの層の、送る長さを決めるもの（元の位置での値）と、層のもの */
export interface JointTier {
  readonly floor: number;
  readonly props: readonly FlowProp[];
  readonly slack: number;
  readonly bottom: number;
  readonly up: number;
  readonly down: number;
  readonly lines: readonly number[];
  readonly shapes: readonly number[];
  readonly images: readonly number[];
  readonly annotations: readonly number[];
  readonly stretched: readonly { readonly shape: number; readonly level: number }[];
}

export interface JointShifts {
  /** 流れごとの、層ごとの送る長さ（その流れから見た、層のものの、元の位置からの動き）と、段落そのものの動き */
  readonly by: readonly (readonly number[])[];
  readonly frames: readonly number[];
  /** ものごとの、元の位置からの動き（行送りの向き。下へが正）。動かないものは入らない */
  readonly lines: ReadonlyMap<number, number>;
  readonly shapes: ReadonlyMap<number, number>;
  readonly images: ReadonlyMap<number, number>;
  readonly annotations: ReadonlyMap<number, number>;
  /**
   * 伸ばす図形：境目（元の位置）より下の部分の、元の位置からの動き。同じ図形が shapes にもあれば、ほかの流れが
   * 運び手ごと送っている：上の部分は shapes の長さだけ動き、伸びた長さは、その差（下の部分が動かなければ 0 も入る）
   */
  readonly stretched: ReadonlyMap<number, { readonly level: number; readonly by: number }>;
}

const jointTierEmpty = (t: JointTier) => t.lines.length + t.annotations.length + t.shapes.length + t.images.length + t.stretched.length === 0;

/**
 * ページの流れ flows をまとめて、ものごとの送る長さを決める（下へが正）。流れが1つなら、層を上から順にたどる式：
 * 上の層の下の端（元の位置 before と、送った後 after。最初は、段落の切れ目 cut と下の端 bottom）と層の床 floor から、
 * press = max(before, floor)、by = max(after, floor) − press（上へは、切り抜きの窓の中に収まる −up まで）、
 * 次の層へ before = max(press, 層の下の端)、after = before + by。
 *
 * - 段落が、上にある段落の流れの層に入っていれば、段落ごと送られる（frames）：その流れの切れ目・床の slack・
 *   "origin" の限りは、その分だけ動く。
 * - 層の床を作るものが、ほかの流れに送られていれば、床も動く（隣の段が伸びれば、段をまたぐ見出しは、そちらに
 *   押される）。
 * - 1つのものが、いくつかの流れの層に入るとき：いちばん近い段落（ほかの段落の流れの中にある段落）の流れが決める
 *   （上の段落が伸びても、間の段落が縮んでいれば、その分は下に伝わらない）。互いに上下でない段落（並んだ段）の
 *   流れなら、長いほう（どちらも、相手の段を床に持つ：読みがそろっていれば、同じ長さになる）。
 *
 * 元の位置と、段落の下の端だけで決まる：直した順によらない。決まらなければ（流れが互いを床にして、落ち着かない）null
 */
export function jointShifts(flows: readonly JointFlow[]): JointShifts | null {
  const n = flows.length;
  // 上にある流れ：段落の行を層に持つ流れ（その先も）
  const holds = flows.map((f) => new Set(f.tiers.flatMap((t) => t.lines)));
  const above: Set<number>[] = flows.map(() => new Set<number>());
  for (let i = 0; i < n; i++) for (let h = 0; h < n; h++) if (h !== i && flows[i]!.own.some((l) => holds[h]!.has(l))) above[i]!.add(h);
  for (let round = 0; round < n; round++) for (let i = 0; i < n; i++) for (const h of [...above[i]!]) for (const g of above[h]!) if (g !== i) above[i]!.add(g);
  // 流れが1本なら、同じ物が複数の層に現れても最大値だけで決まる。
  // 複数の流れでは従来どおり、近いほうの流れを選ぶまで全候補を残す。
  const collection = () => ({ single: new Map<number, number>(), many: new Map<number, { flow: number; by: number }[]>() });
  type Views = ReturnType<typeof collection>;
  /** いくつかの流れの見立てから、1つに決める。still は、動かないもの（0）も入れる */
  const settle = (views: Views, still = false): Map<number, number> => {
    const out = views.single;
    if (n === 1) {
      if (!still) for (const [key, by] of out) if (by === 0) out.delete(key);
      return out;
    }
    for (const [key, list] of views.many) {
      const near = list.length > 1 ? list.filter((v) => !list.some((w) => w.flow !== v.flow && above[w.flow]!.has(v.flow))) : list;
      let by = -Infinity;
      for (const v of near.length > 0 ? near : list) by = Math.max(by, v.by);
      if (by !== 0 || still) out.set(key, by);
    }
    return out;
  };
  let now: JointShifts = { by: flows.map((f) => f.tiers.map(() => 0)), frames: flows.map(() => 0), lines: new Map(), shapes: new Map(), images: new Map(), annotations: new Map(), stretched: new Map() };
  const moved = (ref: FlowRef | null, at: JointShifts): number =>
    !ref ? 0 : ref.kind === "line" ? (at.lines.get(ref.index) ?? 0) : ref.kind === "shape" ? (at.shapes.get(ref.index) ?? at.stretched.get(ref.index)?.by ?? 0) : ref.kind === "image" ? (at.images.get(ref.index) ?? 0) : ref.kind === "annotation" ? (at.annotations.get(ref.index) ?? 0) : (at.stretched.get(ref.index)?.by ?? at.shapes.get(ref.index) ?? 0);
  for (let round = 0; round <= n + 1; round++) {
    const frames = flows.map((f) => {
      // 段落の行の動き（行によって違えば、多いほう）
      const counts = new Map<number, number>();
      for (const l of f.own) {
        const v = now.lines.get(l);
        if (v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      let [best, count] = [0, 0];
      for (const [v, c] of counts) if (c > count) [best, count] = [v, c];
      return best;
    });
    const by = flows.map((f, i) => {
      const out: number[] = [];
      const frame = frames[i]!;
      let [before, after] = [f.cut, f.bottom + frame];
      for (const tier of f.tiers) {
        const press = Math.max(before, tier.floor);
        // 床：動いていなければ、元の値そのもの
        let floor = tier.floor;
        if (frame !== 0 || tier.props.some((p) => moved(p.ref, now) !== 0)) floor = Math.max(tier.slack + frame, ...tier.props.map((p) => p.bottom + moved(p.ref, now)));
        let shift = Math.max(after, floor) - press;
        if (shift < 0 && !jointTierEmpty(tier)) shift = Math.max(shift, -tier.up);
        out.push(shift);
        before = Math.max(press, tier.bottom);
        after = before + shift;
      }
      return out;
    });
    // 物ごとの動きは、層の動き by と変わらない所属・上下関係だけで一意に決まる。
    // 前の回と全層が一致すれば、図形や行を数え直す必要はない（第0回：すべて0なら空の表）。
    if (by.every((list, i) => list.every((v, k) => v === now.by[i]![k]))) {
      const steady = frames.every((v, i) => v === now.frames[i]);
      now = { ...now, frames, by };
      if (steady) return now;
      continue;
    }
    const views = { lines: collection(), shapes: collection(), images: collection(), annotations: collection(), stretched: collection() };
    const levels = new Map<number, number>();
    const add = (to: Views, key: number, flow: number, shift: number) => {
      if (n === 1) {
        to.single.set(key, Math.max(to.single.get(key) ?? -Infinity, shift));
        return;
      }
      const list = to.many.get(key);
      if (list) list.push({ flow, by: shift });
      else to.many.set(key, [{ flow, by: shift }]);
    };
    flows.forEach((f, i) =>
      f.tiers.forEach((tier, k) => {
        const shift = by[i]![k]!;
        for (const l of tier.lines) add(views.lines, l, i, shift);
        for (const x of tier.shapes) add(views.shapes, x, i, shift);
        for (const x of tier.images) add(views.images, x, i, shift);
        for (const x of tier.annotations) add(views.annotations, x, i, shift);
        for (const x of tier.stretched) {
          add(views.stretched, x.shape, i, shift);
          if (!levels.has(x.shape)) levels.set(x.shape, x.level);
        }
      }),
    );
    const stretched = new Map<number, { level: number; by: number }>();
    const shapes = settle(views.shapes);
    // 伸ばす図形は、運び手ごと動いていれば（shapes）、下の部分が動いていなくても入れる：上の部分だけが動いて、縮んでいる
    for (const [shape, shift] of settle(views.stretched, true)) if (shift !== 0 || shapes.has(shape)) stretched.set(shape, { level: levels.get(shape)!, by: shift });
    now = { by, frames, lines: settle(views.lines), shapes, images: settle(views.images), annotations: settle(views.annotations), stretched };
  }
  return null;
}

/**
 * まとめて決めた送り shifts が、どれかの流れの限り・切り抜きの窓を越えるなら、越えたものの種類。収まれば null。
 * open は、ページを分けて送るとき（edit/pages.ts）：open(流れの番号) が true の流れ（ページの下で止まる流れ）の
 * 限りは、見ない（越えた分は、続きのページへ行く）。切り抜きの窓は、どの流れのものも、ここでは見ない（ページを分けた
 * 後の、そのページでの位置で、呼ぶ側が確かめる）
 */
export function jointExceeds(flows: readonly JointFlow[], shifts: JointShifts, tolerance: number, open?: (flow: number) => boolean): FlowStop | null {
  const moved = (ref: FlowRef): number =>
    ref.kind === "line" ? (shifts.lines.get(ref.index) ?? 0) : ref.kind === "shape" ? (shifts.shapes.get(ref.index) ?? shifts.stretched.get(ref.index)?.by ?? 0) : ref.kind === "image" ? (shifts.images.get(ref.index) ?? 0) : ref.kind === "annotation" ? (shifts.annotations.get(ref.index) ?? 0) : (shifts.stretched.get(ref.index)?.by ?? shifts.shapes.get(ref.index) ?? 0);
  for (let i = 0; i < flows.length; i++) {
    const f = flows[i]!;
    const frame = shifts.frames[i]!;
    const limit = open?.(i) ? Infinity : f.limit + (f.limitOf === "origin" ? frame : f.limitOf ? moved(f.limitOf) : 0);
    if (f.bottom + frame > limit + tolerance) return f.stop;
    for (let k = 0; k < f.tiers.length; k++) {
      const tier = f.tiers[k]!;
      if (jointTierEmpty(tier)) continue;
      const shift = shifts.by[i]![k]!;
      // 層のものは、もっと近い段落の流れに、この流れの見立てより長く送られていることがある
      let reach = shift;
      for (const l of tier.lines) reach = Math.max(reach, shifts.lines.get(l) ?? 0);
      for (const x of tier.shapes) reach = Math.max(reach, shifts.shapes.get(x) ?? 0);
      for (const x of tier.images) reach = Math.max(reach, shifts.images.get(x) ?? 0);
      for (const x of tier.annotations) reach = Math.max(reach, shifts.annotations.get(x) ?? 0);
      for (const x of tier.stretched) reach = Math.max(reach, shifts.stretched.get(x.shape)?.by ?? 0);
      if (tier.bottom + reach > limit + tolerance) return f.stop;
      if (!open && shift > tier.down + tolerance) return "container";
    }
  }
  return null;
}

/**
 * 行 l（範囲 box：行の向き d・行送りの向き n）を、コンテンツの実行 execution の中で、字の並びを変えずに動かせるか。
 * 切り抜きの中で、下へ・上へ動かせる長さも（今の位置から）
 */
function carryOf(page: FlowPage, l: EditableLine, box: Span, execution: number, d: Vector, n: Vector): { movable: boolean; down: number; up: number } {
  const upright = Math.abs(n[0]) < 1e-9 || Math.abs(n[1]) < 1e-9;
  const still = { movable: false, down: 0, up: 0 };
  let [down, up] = [Infinity, Infinity];
  if (l.locked !== null && l.locked !== "invisible") return still;
  for (const e of l.elements) {
    if (e.kind !== "cell") continue;
    for (const i of e.chars) {
      const c = page.text.chars[i]!;
      const r = c.run;
      const unit = r.font.vertical ? r.fontSize : r.fontSize * r.hScale;
      const det = r.matrix[0] * r.matrix[3] - r.matrix[1] * r.matrix[2];
      if (r.execution !== execution || c.source.fromAnnotation || !(Math.abs(unit) > 0) || !Number.isFinite(unit) || !(Math.abs(det) > 0) || !Number.isFinite(det)) return still;
      // ソフトマスク・パターンの塗りは、字を動かしても動かない（graphics.ts）：字の見え方が変わる
      if (r.mask !== null || r.fill.space === "Pattern" || r.stroke.space === "Pattern") return still;
      if (r.clip) {
        if (!r.clipExact || !upright) return still;
        const v = page.clipLift?.(i) ?? null;
        const lift = v ? v[0] * n[0] + v[1] * n[1] : 0;
        const ts = [r.clip[0] * n[0] + r.clip[1] * n[1], r.clip[2] * n[0] + r.clip[1] * n[1], r.clip[0] * n[0] + r.clip[3] * n[1], r.clip[2] * n[0] + r.clip[3] * n[1]];
        down = Math.min(down, Math.max(0, Math.max(...ts) + lift - box.t1));
        up = Math.min(up, Math.max(0, box.t0 - (Math.min(...ts) + lift)));
      }
    }
  }
  return { movable: true, down, up };
}

/** 行 l の範囲（行の向き d・行送りの向き n）と、実行 execution の中で動かせるか・切り抜きの中で動かせる長さ */
export function lineCarry(page: FlowPage, l: EditableLine, execution: number, d: Vector, n: Vector): { readonly s0: number; readonly s1: number; readonly t0: number; readonly t1: number; readonly movable: boolean; readonly down: number; readonly up: number } {
  const box = lineSpan(page, l, d, (x, y) => [x * d[0] + y * d[1], x * n[0] + y * n[1]]);
  return { ...box, ...carryOf(page, l, box, execution, d, n) };
}

interface Thing {
  readonly kind: "text" | "shape" | "image" | "annotation";
  /** 図形（page.text.shapes の番号）。入れ物の中の辺を見るのに使う */
  readonly shapes?: readonly number[];
  readonly s0: number;
  readonly s1: number;
  readonly t0: number;
  readonly t1: number;
  /** 字：行（lines の番号）と、最初の行（ベースライン・範囲・大きさ） */
  readonly lines: readonly number[];
  /** 注釈：FlowPage.annotations の番号 */
  readonly annotations: readonly number[];
  /** 図形・画像：運び手の番号と、それが運ぶ行 */
  readonly graphics: readonly number[];
  readonly borne: readonly number[];
  readonly first: { readonly baseline: number; readonly start: number; readonly end: number; readonly size: number } | null;
  /** 字：それぞれの行（first と同じ形。段落の向きの行だけ） */
  readonly heads: readonly NonNullable<Thing["first"]>[];
  /** 動かせるか・どのページにも同じ所にあるか・見えるか（見えない字だけの行は、流れを決めない） */
  readonly movable: boolean;
  readonly pinned: boolean;
  readonly visible: boolean;
  /** 何かを描くか（下のものを支える床になる）。外観のない注釈の範囲は、字の周りに余白を取った場所：床にしない */
  readonly ink: boolean;
  /** 切り抜きの中で、下へ・上へ動かせる長さ */
  readonly clipDown: number;
  readonly clipUp: number;
  /** 元の位置から今の位置までの動き（FlowHome。範囲・ベースライン・動かせる長さは、元の位置のもの） */
  readonly at?: number;
  /**
   * 伸ばす図形の、切れ目より下の部分：図形（PageText の番号）・境目・図形の全体の上の端。範囲は、動く頂点を囲む
   * もの。parts は、触れ合いを見る部分（切れ目より下の辺の1つずつ）
   */
  readonly stretch?: { readonly shape: number; readonly level: number; readonly top: number };
  readonly parts?: readonly Span[];
  /** 伸ばす図形の、切れ目より上の部分：動かない。流れを決めない */
  readonly upper?: boolean;
}

// 絵が変わらなくても、切れ目・段の幅・床は毎回変わりうる。合流の結果を覚えるのでなく、
// その手前の、変わらない経路を同じ方向へ射影した結果（運び手と頂点の上下端）だけを覚える。
interface Projected {
  readonly d: Vector;
  readonly n: Vector;
  readonly things: readonly Thing[];
  readonly edges: (readonly [number, number])[];
}
const projected = new WeakMap<object, Projected>();

/**
 * 段落の後ろに続くもの。pinned は、動かさない行（lines の番号：どのページにも同じ所にあるもの）、pinnedGraphics は、
 * 動かさない図形・画像（運び手の番号）。home があれば、送ってあるものを元の位置に戻した配置で読む（origin も、
 * そのときのもの）：層の床・下の端・限りは元の位置、送る長さ（jointShifts）は元の位置からの長さになる
 */
export function flowBelow(
  page: FlowPage,
  origin: FlowOrigin,
  pinned: ReadonlySet<number> = new Set(),
  pinnedGraphics: ReadonlySet<number> = new Set(),
  home?: FlowHome,
  /**
   * 段落の字に付いた飾り（decor.ts。図形の運び手と、注釈の番号）：字と一緒に動く。流れのものでも、流れを止める
   * ものでもない（地の色が切れ目をまたいでいても、伸ばさない）
   */
  attached: { readonly carriers: ReadonlySet<number>; readonly annotations: ReadonlySet<number> } = { carriers: new Set(), annotations: new Set() },
): Flow {
  const d = origin.direction;
  const n = origin.normal;
  const size = origin.size;
  const tol = 0.1 * size;
  const proj = (x: number, y: number): [number, number] => [x * d[0] + y * d[1], x * n[0] + y * n[1]];
  const spanOf = (b: readonly [number, number, number, number]) => {
    const p00 = proj(b[0], b[1]), p10 = proj(b[2], b[1]), p01 = proj(b[0], b[3]), p11 = proj(b[2], b[3]);
    return {
      s0: Math.min(p00[0], p10[0], p01[0], p11[0]),
      s1: Math.max(p00[0], p10[0], p01[0], p11[0]),
      t0: Math.min(p00[1], p10[1], p01[1], p11[1]),
      t1: Math.max(p00[1], p10[1], p01[1], p11[1]),
    };
  };
  /** 切り抜きの範囲を行送りの向きで測れるか（行送りの向きが、ページの縦か横） */
  const upright = Math.abs(n[0]) < 1e-9 || Math.abs(n[1]) < 1e-9;

  // 行の枠
  const boxes = page.lines.map((l) => lineSpan(page, l, d, proj));
  const charsOf = (l: EditableLine): TextChar[] => l.elements.flatMap((e) => (e.kind === "cell" ? e.chars.map((c) => page.text.chars[c]!) : []));
  /** 行を、この段落と同じコンテンツの中で、字の並びを変えずに動かせるか。切り抜きの中で動かせる長さも */
  const carry = (l: EditableLine, box: Span) => carryOf(page, l, box, origin.execution, d, n);

  // 注釈：場所の分かっている注釈の外観の字・図形・画像は、その注釈が表す（注釈が動けば、外観ごと動く）
  const annotations = page.annotations?.() ?? [];
  const keyOf = (r: PdfRef | null) => (r ? `${r.num} ${r.gen}` : "");
  const placed = new Set(annotations.map((a) => keyOf(a.ref)).filter((k) => k !== ""));
  const ofAnnotation = (l: EditableLine): boolean => {
    const cs = charsOf(l);
    return cs.length > 0 && cs.every((c) => c.source.fromAnnotation && placed.has(keyOf(c.source.annotation)));
  };

  // 図形・画像の運び手と、それが運ぶ行（中のフォームが描いた字だけの行）。字の一部だけが運び手のものである行は、
  // 動かない字とつながっている：その運び手は、動かせない
  const graphics = page.graphics?.(origin.execution) ?? null;
  const borneBy = new Map<number, number>();
  const tangled = new Set<number>();
  if (graphics && graphics.ofExecution.size > 0) {
    page.lines.forEach((l, i) => {
      const owners = new Set(charsOf(l).map((c) => graphics.ofExecution.get(c.run.execution) ?? -1));
      if (owners.size === 1 && !owners.has(-1)) borneBy.set(i, [...owners][0]!);
      else for (const k of owners) if (k >= 0) tangled.add(k);
    });
  }

  // 字のまとまり：段落の、同じ列に続く行。送ってある長さの違う行は、別のまとまり（元の位置では、別々に読んだ
  // もの。送った先で、動かない行のすぐ上に来ても、1つにしない：同じ長さだけ送ってある行どうしの間は、元の
  // 位置でも今の位置でも同じ）
  const sentBy = (i: number) => home?.lines.get(i) ?? 0;
  const things: Thing[] = [];
  for (const paragraph of page.paragraphs) {
    let run: number[] = [];
    const flush = () => {
      if (run.length === 0) return;
      const spans = run.map((i) => boxes[i]!);
      const carried = run.map((i) => carry(page.lines[i]!, boxes[i]!));
      const heads = run.flatMap((i, k) => {
        const l = page.lines[i]!;
        return l.direction[0] * d[0] + l.direction[1] * d[1] > 0.9999 ? [{ line: k, baseline: l.baseline, start: spans[k]!.s0, end: spans[k]!.s1, size: l.line.size }] : [];
      });
      things.push({
        kind: "text",
        s0: Math.min(...spans.map((b) => b.s0)),
        s1: Math.max(...spans.map((b) => b.s1)),
        t0: Math.min(...spans.map((b) => b.t0)),
        t1: Math.max(...spans.map((b) => b.t1)),
        lines: run,
        annotations: [],
        graphics: [],
        borne: [],
        first: heads[0]?.line === 0 ? heads[0] : null,
        heads,
        movable: carried.every((c) => c.movable),
        pinned: run.some((i) => pinned.has(i)),
        visible: run.some((i) => page.lines[i]!.locked !== "invisible"),
        ink: true,
        clipDown: Math.min(...carried.map((c) => c.down)),
        clipUp: Math.min(...carried.map((c) => c.up)),
      });
      run = [];
    };
    for (const i of paragraph) {
      if (origin.own.has(i) || borneBy.has(i) || ofAnnotation(page.lines[i]!)) {
        flush();
        continue;
      }
      const prev = run.length > 0 ? run[run.length - 1]! : null;
      if (prev !== null) {
        const [a, b] = [page.lines[prev]!, page.lines[i]!];
        const [p, q] = [boxes[prev]!, boxes[i]!];
        const pitch = 1.2 * Math.max(a.line.size, b.line.size);
        const parallel = a.direction[0] * b.direction[0] + a.direction[1] * b.direction[1] > 0.9999;
        const down = q.t0 - p.t0;
        if (!parallel || down <= 0 || down > 3 * pitch || q.s0 > p.s1 + pitch || q.s1 < p.s0 - pitch || sentBy(prev) !== sentBy(i)) flush();
      }
      run.push(i);
    }
    flush();
  }
  // 図形と画像：運び手ごと。範囲は、切り抜きの中に見える部分（線の太さを含む）と、運ぶ行。見えるものがなければ、
  // 見えないもの（流れを決めない。動くものの範囲の中にあれば、一緒に動く）
  const union = (a: Span | null, b: Span | null): Span | null => (!a ? b : !b ? a : { s0: Math.min(a.s0, b.s0), s1: Math.max(a.s1, b.s1), t0: Math.min(a.t0, b.t0), t1: Math.max(a.t1, b.t1) });
  const carried = new Map<number, number[]>();
  for (const [i, k] of borneBy) {
    const list = carried.get(k);
    if (list) list.push(i);
    else carried.set(k, [i]);
  }
  const none: readonly never[] = [];
  // 字を運ぶもの、ほかの流れにまたがるもの、固定するもの、ページの範囲で
  // 箱が決まるものは、射影の入力にページや行があるので毎回作り直す。
  const key = graphics && !carried.size && !tangled.size && !pinnedGraphics.size &&
    drawingKey(graphics, page.text.shapes);
  const equal = (a: Vector, b: Vector) => Object.is(a[0], b[0]) && Object.is(a[1], b[1]);
  let saved = key ? projected.get(key) : undefined;
  if (saved && equal(saved.d, d) && equal(saved.n, n)) {
    for (const thing of saved.things) things.push(thing);
  } else {
    saved = undefined;
    const start = things.length;
    graphics?.carriers.forEach((c, k) => {
      const borne = carried.get(k) ?? none;
      // あるのは多くが絵だけ。見えるものがあるとき、見えない部分の範囲は使わない。
      let visible: Span | null = c.unbounded ? spanOf(page.bounds) : c.box ? spanOf(c.box) : null;
      for (const i of borne) if (page.lines[i]!.locked !== "invisible") visible = union(visible, boxes[i]!);
      let span = visible;
      if (!span) {
        span = c.extent ? spanOf(c.extent) : null;
        for (const i of borne) span = union(span, boxes[i]!);
      }
      if (!span) return;
      // 窓（動かす範囲の外の切り抜き）の中で、動かせる長さ
      const window = c.window ? spanOf(c.window) : null;
      things.push({
        kind: c.images.length > 0 || borne.length > 0 ? "image" : "shape",
        s0: span.s0, s1: span.s1, t0: span.t0, t1: span.t1,
        shapes: c.shapes,
        lines: none,
        annotations: none,
        graphics: [k],
        borne,
        first: null,
        heads: none,
        movable: c.movable && !tangled.has(k) && (window === null || upright),
        pinned: pinnedGraphics.has(k) || borne.some((i) => pinned.has(i)),
        visible: visible !== null,
        ink: true,
        clipDown: window ? Math.max(0, window.t1 - span.t1) : Infinity,
        clipUp: window ? Math.max(0, span.t0 - window.t0) : Infinity,
      });
    });
    if (key && graphics && !graphics.carriers.some((c) => c.unbounded)) {
      saved = { d: [d[0], d[1]], n: [n[0], n[1]], things: things.slice(start), edges: [] };
      projected.set(key, saved);
    }
  }
  // ほかの実行（段落のコンテンツの外・ページに置かれた注釈でない外観）の図形と画像：動かせない。見えるものだけ。
  // 範囲は、切り抜きの中に見える部分（切り抜きのないシェーディングは、ページの全体）
  const still = (box: Box): Thing => ({ kind: "shape", ...spanOf(box), lines: [], annotations: [], graphics: [], borne: [], first: null, heads: [], movable: false, pinned: false, visible: true, ink: true, clipDown: 0, clipUp: 0 });
  page.text.shapes.forEach((shape, i) => {
    if (graphics?.ofShape.has(i)) return;
    if (shape.hidden || !((shape.fill !== null && shape.fill.alpha > 0) || (shape.stroke !== null && shape.stroke.alpha > 0))) return;
    if (shape.fromAnnotation && placed.has(keyOf(shape.annotation))) return;
    const seenBox = clipped(shape.box, shape.clip);
    if (seenBox) things.push({ ...still(seenBox), shapes: [i] });
  });
  page.text.images.forEach((image, i) => {
    if (graphics?.ofImage.has(i)) return;
    if (image.hidden || !(image.alpha > 0)) return;
    if (image.fromAnnotation && placed.has(keyOf(image.annotation))) return;
    const seenBox = clipped(image.box ?? page.bounds, image.clip);
    if (seenBox) things.push({ ...still(seenBox), kind: "image" });
  });
  annotations.forEach((a, i) => {
    things.push({ kind: "annotation", ...spanOf(a.box), lines: [], annotations: [i], graphics: [], borne: [], first: null, heads: [], movable: a.movable, pinned: false, visible: a.visible, ink: a.drawn, clipDown: Infinity, clipUp: Infinity });
  });
  // 送ってあるものを、元の位置に戻す
  if (home) {
    const most = (values: readonly (number | undefined)[]): number => {
      const counts = new Map<number, number>();
      for (const v of values) if (v !== undefined) counts.set(v, (counts.get(v) ?? 0) + 1);
      let [best, n] = [0, 0];
      for (const [v, c] of counts) if (c > n) [best, n] = [v, c];
      return best;
    };
    things.forEach((x, k) => {
      const by =
        x.kind === "text"
          ? most(x.lines.map((i) => home.lines.get(i)))
          : x.kind === "annotation"
            ? (home.annotations.get(x.annotations[0]!) ?? 0)
            : x.graphics.length > 0
              ? most([...graphics!.carriers[x.graphics[0]!]!.shapes.map((i) => home.shapes.get(i)), ...graphics!.carriers[x.graphics[0]!]!.images.map((i) => home.images.get(i)), ...x.borne.map((i) => home.lines.get(i))])
              : 0;
      // 伸ばしてある図形：下の端は、伸ばした分だけ動いている。上の端は、運び手ごと送ってあれば、その分だけ
      // （上の段落の流れが送り、中の段落が伸ばした枠）。at は、運び手ごとの動き
      const stretched = x.graphics.length === 1 ? graphics!.carriers[x.graphics[0]!]!.shapes.map((i) => home.stretched?.get(i)).find((v) => v !== undefined) : undefined;
      if (stretched && (stretched.by !== 0 || by !== 0)) {
        things[k] = { ...x, t0: x.t0 - by, t1: x.t1 - stretched.by, clipDown: x.clipDown + stretched.by, ...(by !== 0 ? { at: by } : {}) };
        return;
      }
      if (by === 0) return;
      // そのページでの動き（切り抜きの窓の中で動かせる長さを、元の位置のものに戻す）
      const carrier = x.graphics.length > 0 ? graphics!.carriers[x.graphics[0]!]! : null;
      const lifted = !home.sheets
        ? 0
        : x.kind === "text"
          ? (home.sheets.lines.get(x.lines[0]!) ?? 0)
          : carrier
            ? carrier.shapes.length > 0
              ? (home.sheets.shapes.get(carrier.shapes[0]!) ?? 0)
              : carrier.images.length > 0
                ? (home.sheets.images.get(carrier.images[0]!) ?? 0)
                : x.borne.length > 0
                  ? (home.sheets.lines.get(x.borne[0]!) ?? 0)
                  : 0
            : 0;
      things[k] = {
        ...x,
        t0: x.t0 - by,
        t1: x.t1 - by,
        first: x.first ? { ...x.first, baseline: x.first.baseline - by } : null,
        heads: x.heads.map((h) => ({ ...h, baseline: h.baseline - by })),
        clipDown: x.clipDown + by - lifted,
        clipUp: Math.max(0, x.clipUp - (by - lifted)),
        at: by,
      };
    });
  }
  // 伸び縮みしている、ほかの段落：元の範囲にあるものとして読む。下の端より先の行（足した行）は、場所を持たない
  // （段落のもの：一緒に動く）。最後の列の、いちばん下の字のまとまりは、元の下の端まで（減った行の場所を残す）
  for (const e of home?.extents ?? []) {
    let last = -1;
    things.forEach((x, k) => {
      if (x.kind !== "text" || x.lines.length === 0 || !x.lines.every((i) => e.lines.has(i))) return;
      if (x.t0 >= e.bottom - tol) {
        things[k] = { ...x, t0: e.bottom, t1: e.bottom, first: null, heads: [] };
        return;
      }
      const heads = x.heads.filter((h) => h.baseline <= e.bottom + tol);
      things[k] = { ...x, t1: Math.min(x.t1, e.bottom), heads, first: x.first && heads.includes(x.first) ? x.first : null };
      if (x.s1 > e.start - tol && x.s0 < e.end + tol && (last < 0 || x.t1 > things[last]!.t1)) last = k;
    });
    if (last >= 0) things[last] = { ...things[last]!, t1: e.bottom };
  }
  const decorating = (x: Thing): boolean => (x.kind === "annotation" ? attached.annotations.has(x.annotations[0]!) : x.kind === "shape" && x.graphics.length === 1 && attached.carriers.has(x.graphics[0]!));
  /** ものの名前（ほかの段落の流れに送られているかを引く）。どの流れにも動かされないものは null */
  const refOf = (x: Thing): FlowRef | null => {
    if (x.upper) return null;
    if (x.stretch) return { kind: "stretched", index: x.stretch.shape };
    if (x.kind === "text") return x.lines.length > 0 ? { kind: "line", index: x.lines[0]! } : null;
    if (x.kind === "annotation") return { kind: "annotation", index: x.annotations[0]! };
    const carrier = x.graphics.length > 0 ? graphics?.carriers[x.graphics[0]!] : undefined;
    if (!carrier) return null;
    if (carrier.shapes.length > 0) return { kind: "shape", index: carrier.shapes[0]! };
    if (carrier.images.length > 0) return { kind: "image", index: carrier.images[0]! };
    return x.borne.length > 0 ? { kind: "line", index: x.borne[0]! } : null;
  };
  /** 床を作るもの：名前のないもの（動かない）は、いちばん下の1つにまとめる */
  const propsOf = (list: readonly Thing[]): FlowProp[] => {
    const out: FlowProp[] = [];
    let still = -Infinity;
    for (const x of list) {
      const ref = refOf(x);
      if (ref) out.push({ bottom: x.t1, ref });
      else still = Math.max(still, x.t1);
    }
    if (still > -Infinity) out.push({ bottom: still, ref: null });
    return out;
  };
  /** 段落の字に付いた飾り（見えるもの）：流れには入れない。伸ばしたかたまりの帯は、避ける */
  const decor = things.filter((x) => x.visible && decorating(x));
  const seen = things.filter((x) => x.visible && !decorating(x));
  const texts = seen.filter((x) => x.kind === "text");

  /** 横に並んだ項目か：最初の行が同じ高さ（0.3em 以内）で、重ならず、どちらかが短い（10em 未満。行の推定の「並ぶ行」と同じ） */
  type Head = NonNullable<Thing["first"]>;
  const level = (a: Head, b: Head): boolean => {
    if (Math.abs(a.baseline - b.baseline) > 0.3 * Math.max(a.size, b.size)) return false;
    if (Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0) return false;
    return a.end - a.start < 10 * a.size || b.end - b.start < 10 * b.size;
  };
  /** 2つの項目が1つの行をなすか：行の帯（2つの上の端から下の端まで）の、それぞれの幅の中に、ほかの字がない */
  const row = (a: Span, b: Thing, except: ReadonlySet<Thing>): boolean => {
    const [t0, t1] = [Math.min(a.t0, b.t0), Math.max(a.t1, b.t1)];
    return !texts.some((x) => x !== b && !except.has(x) && x.t1 > t0 + tol && x.t0 < t1 - tol && ((x.s1 > a.s0 + tol && x.s0 < a.s1 - tol) || (x.s1 > b.s0 + tol && x.s0 < b.s1 - tol)));
  };

  /**
   * 図形 x の、縁でない辺（行の向き・行送りの向きの [s0, t0, s1, t1]。s0 ≤ s1、t0 ≤ t1）：x の範囲の四辺のどれにも
   * 沿っていない線分。縁からの隔たりは、線の太さまで。曲線は見ない（角の丸い枠）
   */
  const innerEdges = (x: Thing): [number, number, number, number][] => {
    const out: [number, number, number, number][] = [];
    for (const i of x.shapes ?? []) {
      const shape = page.text.shapes[i]!;
      const edge = (shape.stroke?.width ?? 0) + near;
      for (let k = 0; k + 3 < shape.lines.length; k += 4) {
        const [p, q] = [proj(shape.lines[k]!, shape.lines[k + 1]!), proj(shape.lines[k + 2]!, shape.lines[k + 3]!)];
        const [sa, sb, ta, tb] = [Math.min(p[0], q[0]), Math.max(p[0], q[0]), Math.min(p[1], q[1]) - (x.at ?? 0), Math.max(p[1], q[1]) - (x.at ?? 0)];
        if (sb <= x.s0 + edge || sa >= x.s1 - edge || tb <= x.t0 + edge || ta >= x.t1 - edge) continue;
        out.push([sa, ta, sb, tb]);
      }
    }
    return out;
  };

  // 段落の行：段落と、その横に並ぶ項目
  const self: Span = { s0: origin.start, s1: origin.end, t0: origin.top, t1: origin.bottom };
  const mates = new Set<Thing>();
  if (origin.first) {
    const head: Head = { ...origin.first, size };
    for (const x of texts) if (x.first && level(head, x.first) && row(self, x, mates)) mates.add(x);
  }
  const floor = Math.max(-Infinity, ...[...mates].map((x) => x.t1));
  // 切れ目：段落の行（段落と、横に並ぶ項目）のいちばん下
  const cut = Math.max(origin.bottom, floor);
  let hull: [number, number] = [Math.min(origin.start, ...[...mates].map((x) => x.s0)), Math.max(origin.end, ...[...mates].map((x) => x.s1))];
  /**
   * 範囲 [a0, a1] と [b0, b1] が重なるか。字の枠は、上下・左右に余白を持つ：tol までの重なりは、重なりと見ない。
   * 細いもの（罫線・枠の辺。太さが tol の2倍まで）は、余白を持たない：半分より多く入っていれば、重なる（太さの
   * ない線は、範囲の中か、その端にあれば）。tol で測ると、細いものは何とも重ならず、表の縁だけが残される
   */
  const meets = (a0: number, a1: number, b0: number, b1: number): boolean => {
    const over = Math.min(a1, b1) - Math.max(a0, b0);
    const least = Math.min(a1 - a0, b1 - b0);
    return least > 2 * tol ? over > tol : over >= 0 && over >= 0.5 * least;
  };
  const overlapsRange = (x: Span, a: number, b: number) => meets(x.s0, x.s1, a, b);
  /** 図形・画像か */
  const drawn = (x: Thing) => x.kind === "shape" || x.kind === "image";
  /**
   * 2つの図形・画像が触れ合っているか（範囲が重なるか、隙間が字の大きさの 0.05 倍まで）：表の罫線・枠の辺・図の
   * 部品。触れ合うものは1つのもの：片方だけを動かすと、ちぎれる
   */
  const near = 0.05 * size;
  const touchesSpan = (a: Span, b: Span) => a.s0 <= b.s1 + near && a.s1 >= b.s0 - near && a.t0 <= b.t1 + near && a.t1 >= b.t0 - near;
  const partsOf = (x: Thing): readonly Span[] => x.parts ?? [x];
  const touches = (a: Thing, b: Thing) => !a.parts && !b.parts ? touchesSpan(a, b) : partsOf(a).some((p) => partsOf(b).some((q) => touchesSpan(p, q)));
  /**
   * 上の端と下の端のそろった箱（太さのある図形・画像どうし）：同じ行の欄（欄ごとに描いた地の色・枠）。間が空いて
   * いても、1つの行：片方だけを動かす・伸ばすと、行がちぎれる
   */
  const topOf = (x: Thing) => x.stretch?.top ?? x.t0;
  const boxed = (x: Thing) => drawn(x) && x.t1 - topOf(x) > 2 * tol;
  const levelBoxes = (a: Thing, b: Thing) => boxed(a) && boxed(b) && Math.abs(topOf(a) - topOf(b)) <= near && Math.abs(a.t1 - b.t1) <= near;

  // 限り：ページの下の端と、段落を入れている枠・面の下の端
  let limit = spanOf(page.bounds).t1;
  let stop: FlowStop = "page";
  let limitOf: FlowRef | "origin" | null = null;
  /**
   * 伸ばす図形：切れ目をまたぐ、伸ばせる経路（graphics.paths）の図形を、切れ目より上の部分（動かない）と、下の部分
   * （流れのもの）に分ける。頂点は、切れ目（字の枠の余白 tol だけ上）より下にあれば、下の部分。upperEdges は、
   * 上の部分の横の辺（段落の上の縁を探すのに使う）
   */
  const level0 = cut - tol;
  const upperEdges: { t: number; s0: number; s1: number }[] = [];
  const split = (x: Thing): Thing[] | null => {
    if (x.kind !== "shape" || x.graphics.length !== 1 || x.borne.length > 0 || !x.movable || !upright || !graphics) return null;
    const carrier = graphics.carriers[x.graphics[0]!]!;
    if (carrier.shapes.length !== 1 || carrier.images.length > 0 || carrier.executions.length > 0) return null;
    const index = carrier.shapes[0]!;
    const shape = page.text.shapes[index]!;
    // 伸ばしてあるもの・送ってあるものは、元の位置に戻す：運び手ごと送ってあれば（sent）、境目も一緒に動いている。
    // 境目より下の頂点は、伸ばした分（back.by：元の位置からの動き）だけ戻す
    const back = home?.stretched?.get(index);
    const sent = x.at ?? 0;
    const edge = saved?.edges[index];
    // 前回伸ばした経路は頂点ごとに戻す長さが異なる。範囲での判定はしない。
    if (!back && edge && (edge[0] - sent >= level0 || edge[1] - sent < level0)) return null;
    const outline = pathOutline(graphics, index, shape.fill !== null);
    if (!outline) return null;
    let above = false, under = false;
    let min = Infinity, max = -Infinity;
    for (let k = 0; k + 1 < outline.points.length; k += 2) {
      const v = outline.points[k]! * n[0] + outline.points[k + 1]! * n[1];
      if ((back && v - sent >= back.level ? v - back.by : v - sent) >= level0) under = true;
      else above = true;
      if (above && under) break;
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
    if (!above || !under) {
      if (saved) saved.edges[index] = [min, max];
      return null;
    }
    const s: number[] = [];
    const t: number[] = [];
    for (let k = 0; k + 1 < outline.points.length; k += 2) {
      const p = proj(outline.points[k]!, outline.points[k + 1]!);
      s.push(p[0]);
      t.push(back && p[1] - sent >= back.level ? p[1] - back.by : p[1] - sent);
    }
    const lower = t.map((v) => v >= level0);
    // またぐ曲線・斜めにまたぐ辺があれば、伸ばせない。またぐ辺がなければ、罫線だけ（縦横の直線だけ）であること
    if (outline.curves.some((c) => c.some((i) => lower[i] !== lower[c[0]]))) return null;
    const straight = (a: number, b: number) => Math.abs(s[a]! - s[b]!) <= 1e-4 * Math.max(1, Math.abs(t[a]! - t[b]!));
    const flat = (a: number, b: number) => Math.abs(t[a]! - t[b]!) <= 1e-4 * Math.max(1, Math.abs(s[a]! - s[b]!));
    const crossing = outline.segments.filter(([a, b]) => lower[a] !== lower[b]);
    if (crossing.some(([a, b]) => !straight(a, b))) return null;
    if (crossing.length === 0 && (outline.curves.length > 0 || outline.segments.some(([a, b]) => !straight(a, b) && !flat(a, b)))) return null;
    const upperMost = Math.max(...t.filter((_, i) => !lower[i]));
    const lowerMost = Math.min(...t.filter((_, i) => lower[i]));
    const level = upperMost + Math.min(near / 2, (lowerMost - upperMost) / 2);
    // 書き戻せること（re の四隅が、矩形のまま動かせる）。経路は今の位置：境目も、運び手ごと動いている
    if (!stretchPath(graphics, index, { normal: n, level: level + sent, by: 1 })) return null;
    const half = shape.stroke !== null && shape.stroke.alpha > 0 ? shape.stroke.width / 2 : 0;
    const parts: Span[] = [];
    for (const [a, b] of outline.segments) {
      if (!lower[a] && !lower[b]) {
        if (flat(a, b)) upperEdges.push({ t: Math.max(t[a]!, t[b]!) + half, s0: Math.min(s[a]!, s[b]!), s1: Math.max(s[a]!, s[b]!) });
        continue;
      }
      parts.push({ s0: Math.min(s[a]!, s[b]!) - half, s1: Math.max(s[a]!, s[b]!) + half, t0: Math.max(level0, Math.min(t[a]!, t[b]!)) - half, t1: Math.max(t[a]!, t[b]!) + half });
    }
    for (const c of outline.curves) {
      if (!lower[c[0]]) continue;
      parts.push({ s0: Math.min(...c.map((i) => s[i]!)) - half, s1: Math.max(...c.map((i) => s[i]!)) + half, t0: Math.min(...c.map((i) => t[i]!)) - half, t1: Math.max(...c.map((i) => t[i]!)) + half });
    }
    const moving = s.filter((_, i) => lower[i]);
    return [
      { ...x, t1: upperMost + half, graphics: [], upper: true },
      {
        ...x,
        s0: Math.min(...moving) - half,
        s1: Math.max(...moving) + half,
        t0: lowerMost - half,
        graphics: [],
        stretch: { shape: index, level, top: x.t0 },
        parts,
        // 伸ばしてある長さ（下の部分の、元の位置から今の位置までの動き）
        ...(back ? { at: back.by } : {}),
        // 上へは、動かない頂点の手前まで（図形の中に収まる：窓の中で見える範囲は、増えない）
        clipUp: Math.max(0, lowerMost - upperMost - near),
      },
    ];
  };
  const others: Thing[] = [];
  for (const x of seen) if (!mates.has(x)) {
    const parts = split(x);
    if (parts) for (const part of parts) others.push(part);
    else others.push(x);
  }
  /**
   * 切れ目より下のもの（上から）と、切れ目より下にないもの（段落の横に並ぶもの・切れ目をまたぐもの）。
   * 注釈の範囲は、字の周りに余白を持つ（次の行のリンクの範囲が、切れ目に少し掛かる）：余白の分（字の大きさの半分）
   * までは、切れ目より上に出ていても、下のもの。それより上から始まる注釈（段落の行にも掛かる、複数行の蛍光ペン
   * など）は、切れ目をまたぐ：下のものとして送ると、段落の行から外れる
   */
  const margin = (x: Thing) => (x.kind === "annotation" ? 0.5 * size : tol);
  /**
   * 段落の最後の行の飾り（下線・取り消し線）：細い図形で、その行の字のある範囲に収まり、行の下の端（ベースラインから
   * 字の大きさの 0.25 倍まで）より上から始まる。行のもの：下のものとして送ると、字から離れる（行より広い罫線
   * ＝見出しの下の線・表の罫線は、下のもの）
   */
  const last = origin.last ?? null;
  const decorates = (x: Thing): boolean =>
    last !== null && x.kind === "shape" && x.t1 - x.t0 <= 0.2 * size && x.t0 < last.baseline + Math.max(origin.bottom - last.baseline, 0.25 * size) && x.s0 >= last.start - tol && x.s1 <= last.end + tol;
  const low = (x: Thing) => x.stretch !== undefined || (!x.upper && !decorates(x) && x.t0 >= cut - margin(x));
  const beside = others.filter((x) => !low(x) && x.t1 > origin.top + tol);
  const sideways = new Set(beside);
  const below = others.filter(low).sort((a, b) => a.t0 - b.t0 || a.s0 - b.s0);
  /**
   * 流れのものではないもの：
   * - 段落のもの（apart）：入れ物（段落を囲む図形・画像。その中で、ものが動く）と、段落の列の中で切れ目までで
   *   終わる図形・画像・注釈（段落の中の下線・地の色・リンクの範囲）。流れを決めない
   * - 切れ目までで終わる字（ended）：同じ行の別の欄・隣の段の、切れ目より上の部分。動かないが、下のものを支える
   *   （床になる）
   */
  const apart = new Set<Thing>();
  const ended = new Set<Thing>();
  /** 最初の層の床：段落の横に並ぶ項目と、段落の行の横にある字の、いちばん下 */
  let rest = floor;
  const resting: Thing[] = [...mates];
  for (const x of beside) {
    if (decorates(x) || x.upper) {
      apart.add(x);
      continue;
    }
    const inColumn = overlapsRange(x, hull[0], hull[1]);
    // 入れ物：段落（切れ目のすぐ上に続く行）を囲む図形・画像。その下の端まで（下の端が切れ目より上でも）
    const encloses = inColumn && (x.kind === "shape" || x.kind === "image") && x.s0 <= origin.start + tol && x.s1 >= origin.end - tol && x.t0 <= origin.top + tol && x.t1 >= origin.bottom - tol;
    if (encloses) {
      apart.add(x);
      if (x.t1 < limit) [limit, stop, limitOf] = [x.t1, "container", refOf(x)];
      // 入れ物の中の辺（1つの経路で描いた表の罫線・二重の枠の内側）：切れ目より下へ届き、列に掛かる辺の先へは
      // 送らない（切れ目をまたぐ辺なら、何も送らない）。入れ物の縁（外側の辺）は、下の端が限り
      for (const [sa, ta, sb, tb] of innerEdges(x)) {
        if (tb <= cut + tol || !meets(sa, sb, hull[0], hull[1])) continue;
        const at = Math.max(cut, ta);
        if (at < limit) [limit, stop, limitOf] = [at, "fixed", refOf(x)];
      }
    } else if (x.t1 <= cut + margin(x)) {
      // 切れ目までで終わる（注釈の範囲は、字の周りの余白の分だけ、切れ目より下へ出る）：段落の行のもの。
      // 同じ行の別の欄の字は、行が減っても、その下の端より上へは上げない
      if (inColumn && x.kind !== "text") apart.add(x);
      else ended.add(x);
      if (inColumn && x.kind === "text") {
        rest = Math.max(rest, x.t1);
        resting.push(x);
      }
    } else if (inColumn) {
      // 切れ目をまたいで、段落の列に掛かる、別のもの：その先へは送らない（1つのものを、動く部分と動かない部分に
      // 分けない）
      if (cut < limit) [limit, stop, limitOf] = [cut, x.kind === "text" ? "held" : x.kind === "annotation" ? "annotation" : "fixed", "origin"];
    }
  }

  /**
   * 段落の上の空き：段落の上の、いちばん近い横の縁（段落の上の端までで終わる図形・画像の下の端と、伸ばす図形の、
   * 切れ目より上の横の辺。段落の列に掛かるもの）から、その下の最初の字の上の端まで。縁がなければ null
   */
  let gapAbove: number | null | undefined;
  const cellGap = (): number | null => {
    if (gapAbove !== undefined) return gapAbove;
    let edge = -Infinity;
    for (const x of others) if (drawn(x) && !x.upper && !x.stretch && x.t1 <= origin.top + tol && overlapsRange(x, origin.start, origin.end)) edge = Math.max(edge, x.t1);
    for (const e of upperEdges) if (e.t <= origin.top + tol && meets(e.s0, e.s1, origin.start, origin.end)) edge = Math.max(edge, e.t);
    if (edge === -Infinity) return (gapAbove = null);
    let top = origin.top;
    for (const x of texts) if (x.t0 >= edge - tol && x.t1 <= origin.top + tol && overlapsRange(x, origin.start, origin.end)) top = Math.min(top, x.t0);
    return (gapAbove = Math.max(0, top - edge));
  };

  /**
   * 行のインクの範囲（今の位置）：字形の輪郭を囲む矩形から（行の枠＝書体の上の端・下の端は、組みの寸法：インクは、
   * その中の一部にしかなく、外へ出ることもある）。輪郭の分からない字（埋め込まれていない書体・Type 3）・塗りの
   * ほかの描き方の字があれば、行の枠を、字の大きさの 0.25 倍だけ広げたものも含める。何も描かない行は null
   */
  const inks = new Map<number, Span | null>();
  const inkOf = (i: number): Span | null => {
    const known = inks.get(i);
    if (known !== undefined) return known;
    const l = page.lines[i]!;
    let [s0, s1, t0, t1] = [Infinity, -Infinity, Infinity, -Infinity];
    const add = (p: readonly [number, number]) => {
      [s0, s1, t0, t1] = [Math.min(s0, p[0]), Math.max(s1, p[0]), Math.min(t0, p[1]), Math.max(t1, p[1])];
    };
    let unsure = false;
    if (l.locked !== "invisible") {
      for (const ci of l.line.chars) {
        const c = page.text.chars[ci]!;
        if (c.hidden) continue;
        const box = glyphBox(c.font, c.glyph);
        if (box === null) continue;
        if (box === undefined || c.renderMode !== 0) {
          if (box !== undefined || c.text.trim() !== "") unsure = true;
          continue;
        }
        const m = c.matrix;
        for (const [x, y] of [[box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]]) add(proj(m[0] * x! + m[2] * y! + m[4], m[1] * x! + m[3] * y! + m[5]));
      }
      if (unsure) {
        const [b, pad] = [boxes[i]!, 0.25 * l.line.size];
        add([b.s0 - pad, b.t0 - pad]);
        add([b.s1 + pad, b.t1 + pad]);
      }
    }
    const ink = s0 <= s1 ? { s0, s1, t0, t1 } : null;
    inks.set(i, ink);
    return ink;
  };
  /**
   * かたまり cell（今の位置）を下へ送った跡に続く画の、元にする帯（FlowCell.bands）。かたまりの幅を、上にあるもの
   * （かたまりの外の、見えるもの。今の位置）の左右の端で分け、分けた幅ごとに、かたまりの上の端より上で、何も
   * 見えない所を選ぶ：
   * - 字のインクと、図形・画像・描かれる注釈（段落の中の下線など、それだけで完結するもの）に掛からない所。伸ばす
   *   図形の、切れ目をまたぐ辺は、ものの範囲に入っていない（上の部分は動かない頂点まで、下の部分は動く頂点から）：
   *   帯を通り、かたまりの上の端まで続く
   * - 伸ばす図形の部分（切れ目より上の部分・ほかのかたまりの下の部分）より下。その上では、横切る画が違う（またぐ
   *   辺・地の色は、そこで始まる・終わる）
   * - かたまりの上の端をまたぐ、字のほかのものがあれば、取れない（跡に続くのは、その画）
   * - かたまりに近い所から、字の大きさの半分より高い所。なければ、いちばん高い所（字の大きさの 12 倍より上は、見ない）
   */
  const bandsAbove = (cell: Span, unit: ReadonlySet<Thing>): readonly FlowBand[] | null => {
    const top = cell.t0;
    const reach = 12 * size;
    const want = 0.5 * size;
    /** 上にあるもの：字（text）・それだけで完結するもの（thing）・伸ばす図形の部分（edge） */
    const above: (Span & { kind: "text" | "thing" | "edge" })[] = [];
    const add = (x: Span, kind: "text" | "thing" | "edge", pad: number) => {
      if (x.s1 + pad <= cell.s0 || x.s0 - pad >= cell.s1 || x.t0 >= top) return;
      above.push({ s0: x.s0 - pad, s1: x.s1 + pad, t0: x.t0, t1: x.t1, kind });
    };
    const lines = [...origin.own];
    for (const x of [...others, ...mates, ...decor]) {
      if (!x.ink || unit.has(x)) continue;
      if (x.kind === "text") lines.push(...x.lines);
      else add({ s0: x.s0, s1: x.s1, t0: x.t0 + (x.at ?? 0), t1: x.t1 + (x.at ?? 0) }, x.upper || x.stretch ? "edge" : "thing", 0);
    }
    for (const i of lines) {
      const b = boxes[i]!;
      const pad = page.lines[i]!.line.size;
      if (b.s1 + pad <= cell.s0 || b.s0 - pad >= cell.s1 || b.t0 - pad >= top || b.t1 + pad <= top - reach) continue;
      const ink = inkOf(i);
      if (ink) add(ink, "text", near);
    }
    const edges = [...new Set([cell.s0, cell.s1, ...above.flatMap((o) => [o.s0, o.s1]).filter((v) => v > cell.s0 && v < cell.s1)])].sort((p, q) => p - q);
    const bands: FlowBand[] = [];
    for (let k = 0; k + 1 < edges.length; k++) {
      const [a, b] = [edges[k]!, edges[k + 1]!];
      const over = above.filter((o) => o.s0 < b && o.s1 > a);
      let from = top - reach;
      for (const o of over) {
        if (o.kind === "text") continue;
        if (o.t1 > top) return null;
        if (o.kind === "edge") from = Math.max(from, o.t1);
      }
      let best: [number, number] | null = null;
      const offer = (t0: number, t1: number) => {
        if (!(t1 > t0)) return;
        if (t1 - t0 >= want || !best || (best[1] - best[0] < want && t1 - t0 >= best[1] - best[0])) best = [t0, t1];
      };
      for (const o of over.filter((o) => o.kind !== "edge").sort((p, q) => p.t0 - q.t0)) {
        offer(from, Math.min(o.t0, top));
        from = Math.max(from, o.t1);
      }
      offer(from, top);
      if (!best) return null;
      // かたまりに近い側の、字の大きさ1つぶんまで（画面が写しを持つ範囲を、広げすぎない）
      const [t0, t1]: [number, number] = [Math.max(best[0], best[1] - size), best[1]];
      // 隣の幅と同じ所を使えるなら、1つの帯にする
      const last = bands[bands.length - 1];
      const [c0, c1] = last ? [Math.max(last.t0, t0), Math.min(last.t1, t1)] : [0, 0];
      if (last && c1 - c0 >= Math.min(want, last.t1 - last.t0, t1 - t0) - 1e-9) bands[bands.length - 1] = { s0: last.s0, s1: b, t0: c0, t1: c1 };
      else bands.push({ s0: a, s1: b, t0, t1 });
    }
    return bands;
  };

  const moved = new Set<Thing>();
  const skipped = new Set<Thing>();
  /** 層：床と、送るもの。riders は、一緒に送る見えないもの（層の下の端を決めない） */
  const tiers: { floor: number; props: FlowProp[]; slack: number; things: Thing[]; riders: Thing[]; cells: FlowCell[] }[] = [{ floor: rest, props: propsOf(resting), slack: -Infinity, things: [], riders: [], cells: [] }];
  /** まとまりに入りうるもの：切れ目より下のものと、切れ目をまたぐもの（段落の横から続く段） */
  const around = [...below, ...beside.filter((x) => !apart.has(x) && !ended.has(x))];
  // 下に並ぶものの末尾から、上の端の順で、範囲で接続を判断できる所まで。
  // 字はベースライン、伸ばす辺は部分の範囲でつながるので、ここには含めない。
  let tail = below.length;
  while (tail > 0 && tol >= 0) {
    const x = below[tail - 1]!;
    if (x.kind === "text" || x.parts || !(x.t0 <= x.t1) || (tail < below.length && !(x.t0 <= below[tail]!.t0))) break;
    tail--;
  }
  let first = 0;
  for (const o of below) {
    if (moved.has(o)) continue;
    if (o.t0 >= limit - tol) break;
    if (!overlapsRange(o, hull[0], hull[1])) {
      skipped.add(o);
      continue;
    }
    // 列に掛かる。まとまりを作る：横に並ぶ項目（同じ行）と、広げた列の中で縦に重なるもの（横に並ぶ段。間を横に
    // 切れない）。まとまりは、列を横切る何もない帯で、上下のものから分かれている：分けずに、動くか、流れを止めるか
    const unit = new Set<Thing>([o]);
    const grown: [number, number] = [Math.min(hull[0], o.s0), Math.max(hull[1], o.s1)];
    let [u0, u1] = [o.t0, o.t1];
    const members = [o];
    let hasParts = !!o.parts;
    /** members の先頭から indexed 個までの、図形・画像の範囲と、箱の上下の端（図の線が何千もあるまとまりで、全員とは比べない） */
    const placed = new Nearby<Span>(size);
    const heights = new Nearby<Span & { readonly of: Thing }>(size);
    let indexed = 0;
    const connected = (x: Thing) => {
      // つながるには、範囲が触れ合うか、箱の上下がそろう必要がある。
      // どちらもありえないときだけ、1つずつの照合を省く。伸ばす辺は
      // 本体の範囲をはみ出しうる（parts）。この場合は範囲で省かない。
      if (!hasParts && !x.parts) {
        if ((u0 > x.t1 + near && u0 - x.t1 > near) || (u1 < x.t0 - near && x.t1 - u1 > near)) return false;
        if (!boxed(x) && (grown[0] > x.s1 + near || grown[1] < x.s0 - near)) return false;
      }
      // 上、左の順に見ているため、直近のものが隣にいることが多い。多くなれば、残りは近くのものだけを引く
      const recent = Math.max(0, members.length - MANY_MEMBERS);
      for (let i = members.length - 1; i >= recent; i--) {
        const u = members[i]!;
        if (drawn(u) && (touches(u, x) || levelBoxes(u, x))) return true;
      }
      if (recent === 0) return false;
      for (; indexed < recent; indexed++) {
        const u = members[indexed]!;
        if (!drawn(u)) continue;
        for (const part of partsOf(u)) placed.add(part);
        if (boxed(u)) heights.add({ s0: topOf(u), s1: topOf(u), t0: u.t1, t1: u.t1, of: u });
      }
      return (
        partsOf(x).some((q) => placed.near(q, near, (part) => touchesSpan(part, q))) ||
        (boxed(x) && heights.near({ s0: topOf(x), s1: topOf(x), t0: x.t1, t1: x.t1 }, 2 * near, (h) => levelBoxes(h.of, x)))
      );
    };
    while (first < below.length && moved.has(around[first]!)) first++;
    for (let more = true; more; ) {
      more = false;
      for (let i = first; i < around.length; i++) {
        const x = around[i]!;
        // 残りがすべて下に離れていれば、この周回では重なるものもつながるものもない。
        // 横から続くものは元の順に調べ、広がったらもう 1 周する。
        if (i >= tail && i < below.length && !hasParts && x.t0 > u1 && u1 < x.t0 - near && x.t0 - u1 > near) {
          i = below.length - 1;
          continue;
        }
        if (unit.has(x) || moved.has(x)) continue;
        const within = overlapsRange(x, grown[0], grown[1]) && meets(x.t0, x.t1, u0, u1);
        // 横に並ぶ項目：どちらかの最初の行が、相手のどれかの行と同じ高さ（表の行の見出しが、上の段落の最後の行と
        // 読まれた欄の横にある、など）
        const mate =
          !within && x.kind === "text" && x.t0 >= cut - tol &&
          members.some((u) => ((x.first !== null && u.heads.some((h) => level(h, x.first!))) || (u.first !== null && x.heads.some((h) => level(u.first!, h)))) && row(u, x, unit));
        // つながった図形：まとまりの図形・画像に触れている図形・画像。列の外にあっても、切れ目の上から続いていても
        const joined = !within && !mate && drawn(x) && connected(x);
        if (!within && !mate && !joined) continue;
        unit.add(x);
        members.push(x);
        if (x.parts) hasParts = true;
        grown[0] = Math.min(grown[0], x.s0);
        grown[1] = Math.max(grown[1], x.s1);
        u0 = Math.min(u0, x.t0);
        u1 = Math.max(u1, x.t1);
        more = true;
      }
    }
    // 広げる先の、まとまりの外のもの：どれも、まとまりより上で終わっている（縦に重なれば、まとまりに入っている）
    const reaches = (x: Span) => (grown[0] < hull[0] - tol && overlapsRange(x, grown[0], hull[0])) || (grown[1] > hull[1] + tol && overlapsRange(x, hull[1], grown[1]));
    const adjacent = [...beside, ...skipped];
    const fresh = adjacent.filter((x) => x.ink && !unit.has(x) && !apart.has(x) && reaches(x));
    // 列に掛からずに入ったもの（横に並ぶ項目・横に並ぶ段）が、動かない字のすぐ下に続いている（1em より近い）：
    // その字の段の続きとも読める
    const stacked = (u: Thing) =>
      !overlapsRange(u, hull[0], hull[1]) &&
      adjacent.some((y) => y.kind === "text" && !unit.has(y) && y.s0 < u.s1 - tol && y.s1 > u.s0 + tol && u.t0 - y.t1 > -tol && u.t0 - y.t1 < (u.first?.size ?? size));
    let reason: FlowStop | null = null;
    if (members.some((u) => u.pinned)) reason = "pinned";
    else if (members.some((u) => !u.movable)) reason = members.every((u) => u.movable || u.kind === "annotation") ? "annotation" : "fixed";
    // 切れ目より下にないもの（段落の横から続く段・切れ目をまたぐ罫線や枠）と一緒のまとまり・別の段の続きとも
    // 読めるもの
    else if (members.some((u) => sideways.has(u))) reason = members.some((u) => sideways.has(u) && u.kind === "text") ? "held" : members.some((u) => sideways.has(u) && drawn(u)) ? "fixed" : "annotation";
    else if (adjacent.some((y) => y.kind === "text") && members.some(stacked)) reason = "held";
    if (reason) {
      // 流れのものは、列に掛かる o の上の端より先へ行けない
      [limit, stop, limitOf] = [o.t0, reason, refOf(o)];
      break;
    }
    // 伸ばす図形のあるまとまり（欄・枠の底）：中のものが底に近づくまでは、動かない。段落の上の空きより、下の空きが
    // 広ければ、その差の分は、欄の中で吸収する（床：底から、上の空きの分だけ上）
    let held = -Infinity;
    if (members.some((u) => u.stretch)) {
      const top = Math.min(...members.map((u) => u.t0));
      const before = Math.max(cut, ...tiers.flatMap((tier) => [tier.floor, ...tier.things.map((x) => x.t1)]));
      const gap = cellGap();
      if (gap !== null && top - before > gap + tol) held = top - gap;
    }
    // 広げた先に、上で終わる動かないものがある：ここからは、その下の端にも支えられた、新しい層
    if (fresh.length > 0 || held > -Infinity) tiers.push({ floor: Math.max(held, ...fresh.map((x) => x.t1)), props: propsOf(fresh), slack: held, things: [], riders: [], cells: [] });
    const cell = { s0: Infinity, s1: -Infinity, t0: Infinity, t1: -Infinity };
    for (const u of members) {
      moved.add(u);
      skipped.delete(u);
      tiers[tiers.length - 1]!.things.push(u);
      cell.s0 = Math.min(cell.s0, u.s0);
      cell.s1 = Math.max(cell.s1, u.s1);
      cell.t0 = Math.min(cell.t0, u.t0 + (u.at ?? 0));
      cell.t1 = Math.max(cell.t1, u.t1 + (u.at ?? 0));
    }
    let bands: readonly FlowBand[] | null | undefined;
    tiers[tiers.length - 1]!.cells.push(members.some((u) => u.stretch) ? { ...cell, bands: () => (bands === undefined ? (bands = bandsAbove(cell, unit)) : bands) } : cell);
    hull = grown;
  }
  // 層の中の、見えないもの（読み取りの層・隠した字だけの行、画面に出ない注釈）は、一緒に送る。動かせなければ、
  // 置いていく。行は、送るものの範囲に収まっていれば。注釈の範囲は、下のものより大きいことがある（付箋の印）：
  // 中央が、送るものの範囲にあれば
  for (const x of things) {
    if (x.visible || !x.movable) continue;
    const [cs, ct] = [(x.s0 + x.s1) / 2, (x.t0 + x.t1) / 2];
    const inside = (t: Thing) =>
      x.kind === "annotation" ? cs >= t.s0 && cs <= t.s1 && ct >= t.t0 && ct <= t.t1 : x.t0 >= t.t0 - tol && x.t1 <= t.t1 + tol && x.s0 >= t.s0 - tol && x.s1 <= t.s1 + tol;
    if (x.kind !== "annotation" && x.t0 < cut - tol) continue;
    tiers.find((tier) => tier.things.some(inside))?.riders.push(x);
  }
  return {
    cut: origin.bottom,
    tiers: tiers.map(({ floor, props, slack, things, riders, cells }) => {
      // 層は絵の数だけ大きくなりうる。一覧ごとに全員を並べ直さず、同じ順で一度に集める。
      // 一緒に動く、見えないもの（riders）は、層の下端には数えない。
      const lines: number[] = [], annotations: number[] = [], graphics: number[] = [], borne: number[] = [];
      const stretched: { shape: number; level: number }[] = [];
      let bottom = -Infinity, down = Infinity, up = Infinity;
      const carry = (x: Thing) => {
        for (const i of x.lines) lines.push(i);
        for (const i of x.annotations) annotations.push(i);
        for (const i of x.graphics) graphics.push(i);
        for (const i of x.borne) borne.push(i);
        down = Math.min(down, x.clipDown);
        up = Math.min(up, x.clipUp);
      };
      for (const x of things) {
        carry(x);
        bottom = Math.max(bottom, x.t1);
        if (x.stretch) stretched.push({ shape: x.stretch.shape, level: x.stretch.level });
      }
      for (const x of riders) carry(x);
      return { floor, props, slack, lines, annotations, graphics, borne, stretched, bottom, cells, down, up };
    }),
    column: hull,
    limit,
    stop,
    limitOf,
  };
}

/** 行の場所と文（隣のページの行と比べるために、ページごとに覚える） */
export interface LineMark {
  /** 数（とローマ数字だけの行）を "0" に置き換えた文 */
  readonly text: string;
  readonly size: number;
  readonly direction: Vector;
  readonly baseline: number;
  readonly start: number;
  readonly end: number;
}

const ROMAN = /^[ivxlcdm]+$/i;

/** 行の文の印：数（とローマ数字だけの行）を "0" に置き換えた文 */
export function markText(l: EditableLine): string {
  const t = l.line.text.trim();
  return ROMAN.test(t) ? "0" : t.replace(/\d+/g, "0");
}

export function lineMarks(lines: readonly EditableLine[]): LineMark[] {
  return lines.map((l) => ({ text: markText(l), size: l.line.size, direction: l.direction, baseline: l.baseline, start: l.stops[0] ?? 0, end: l.stops[l.stops.length - 1] ?? 0 }));
}

/**
 * どのページにも同じ所にある行（柱・ページ番号）：隣のページの同じ場所（同じ向き・同じ大きさ・同じベースラインで、
 * 行の始まり・中央・終わりのどれかがそろう）に、数のほかは同じ文の行がある。ページの全体が隣と同じ文書（同じ書式の
 * 繰り返し）では、すべての行がそうなる：どれも動かさない
 */
export function pinnedLines(lines: readonly EditableLine[], others: readonly (readonly LineMark[])[], sent: (line: number) => number = () => 0): Set<number> {
  const out = new Set<number>();
  lineMarks(lines).forEach((mark, i) => {
    // 送ってある行は、元の位置で比べる（送った先が、隣のページの同じ文の行の所に当たることがある）
    const l = sent(i) !== 0 ? { ...mark, baseline: mark.baseline - sent(i) } : mark;
    if (l.text === "") return;
    const near = 0.05 * l.size;
    const same = (m: LineMark) =>
      m.text === l.text &&
      Math.abs(m.size - l.size) <= 0.01 * l.size &&
      m.direction[0] * l.direction[0] + m.direction[1] * l.direction[1] >= 0.9999 &&
      Math.abs(m.baseline - l.baseline) <= near &&
      (Math.abs(m.start - l.start) <= near || Math.abs(m.end - l.end) <= near || Math.abs((m.start + m.end) / 2 - (l.start + l.end) / 2) <= near);
    if (others.some((list) => list.some(same))) out.add(i);
  });
  return out;
}

/** 見える図形・画像の場所（隣のページのものと比べるために、ページごとに覚える） */
export interface GraphicMark {
  readonly image: boolean;
  readonly box: Box;
}

/** ページの、隣のページと比べるもの：行と、見える図形・画像 */
export interface PageMarks {
  readonly lines: readonly LineMark[];
  readonly graphics: readonly GraphicMark[];
}

const visibleShape = (s: PageText["shapes"][number]) => !s.hidden && !s.fromAnnotation && ((s.fill !== null && s.fill.alpha > 0) || (s.stroke !== null && s.stroke.alpha > 0));
const visibleImage = (s: PageText["images"][number]) => !s.hidden && !s.fromAnnotation && s.alpha > 0 && s.box !== null;

export function graphicMarks(text: PageText): GraphicMark[] {
  const out: GraphicMark[] = [];
  for (const s of text.shapes) {
    const box = visibleShape(s) ? clipped(s.box, s.clip) : null;
    if (box) out.push({ image: false, box });
  }
  for (const s of text.images) {
    const box = visibleImage(s) ? clipped(s.box!, s.clip) : null;
    if (box) out.push({ image: true, box });
  }
  return out;
}

/**
 * どのページにも同じ所にある図形・画像（柱の下の罫線・ロゴ・書式の枠）を含む運び手（graphics.carriers の番号）：
 * 隣のページ（others）の同じ場所（見える範囲の四隅が 0.1 以内）に、同じ種類のものがある
 */
export function pinnedGraphics(
  text: PageText,
  graphics: PageGraphics,
  others: readonly (readonly GraphicMark[])[],
  sentShape: (shape: number) => readonly [number, number] | undefined = () => undefined,
  sentImage: (image: number) => readonly [number, number] | undefined = () => undefined,
): Set<number> {
  const out = new Set<number>();
  /** 送ってあるものは、元の位置で比べる */
  const back = (box: Box | null, by: readonly [number, number] | undefined): Box | null => (box && by ? [box[0] - by[0], box[1] - by[1], box[2] - by[0], box[3] - by[1]] : box);
  if (others.every((list) => list.length === 0)) return out;
  const near = 0.1;
  // 左下の角を 1 刻みの升に入れて、近くの升だけを比べる
  const cells = new Map<string, GraphicMark[]>();
  const key = (image: boolean, x: number, y: number) => `${image ? 1 : 0} ${x} ${y}`;
  for (const list of others) {
    for (const m of list) {
      const k = key(m.image, Math.round(m.box[0]), Math.round(m.box[1]));
      const cell = cells.get(k);
      if (cell) cell.push(m);
      else cells.set(k, [m]);
    }
  }
  const repeated = (image: boolean, box: Box): boolean => {
    const [cx, cy] = [Math.round(box[0]), Math.round(box[1])];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (cells.get(key(image, cx + dx, cy + dy))?.some((m) => m.box.every((v, i) => Math.abs(v - box[i]!) <= near))) return true;
      }
    }
    return false;
  };
  text.shapes.forEach((s, i) => {
    const k = graphics.ofShape.get(i);
    if (k === undefined || out.has(k)) return;
    const box = back(visibleShape(s) ? clipped(s.box, s.clip) : null, sentShape(i));
    if (box && repeated(false, box)) out.add(k);
  });
  text.images.forEach((s, i) => {
    const k = graphics.ofImage.get(i);
    if (k === undefined || out.has(k)) return;
    const box = back(visibleImage(s) ? clipped(s.box!, s.clip) : null, sentImage(i));
    if (box && repeated(true, box)) out.add(k);
  });
  return out;
}

/** 矩形 box の、切り抜き clip の中に見える部分（見えなければ null） */
export function clipped(box: Box, clip: Box | null): Box | null {
  if (!clip) return box;
  const b: Box = [Math.max(box[0], clip[0]), Math.max(box[1], clip[1]), Math.min(box[2], clip[2]), Math.min(box[3], clip[3])];
  // 太さのない線（幅か高さが 0）は残す
  return b[0] <= b[2] && b[1] <= b[3] ? b : null;
}

interface Span {
  readonly s0: number;
  readonly s1: number;
  readonly t0: number;
  readonly t1: number;
}

/** まとまりに入ったもののうち、新しい順に直に比べる数。それより前に入ったものは、索引（Nearby）で近くだけを引く */
const MANY_MEMBERS = 32;

/** 1つずつ足しながら、近くにある範囲を引く索引（1辺 cell の升目）。升目の多くにまたがる範囲は、別に持つ */
class Nearby<T extends Span> {
  private readonly cells = new Map<number, T[]>();
  private readonly wide: T[] = [];
  private readonly all: T[] = [];
  constructor(private readonly cell: number) {}

  /** 範囲の掛かる升目の番号 [i0, i1, j0, j1]。多すぎる・数えられない（範囲が逆・有限でない）なら null */
  private span(s0: number, s1: number, t0: number, t1: number): [number, number, number, number] | null {
    const [i0, i1, j0, j1] = [Math.floor(s0 / this.cell), Math.floor(s1 / this.cell), Math.floor(t0 / this.cell), Math.floor(t1 / this.cell)];
    const fits = i0 <= i1 && j0 <= j1 && i0 > -SIDE && i1 < SIDE && j0 > -SIDE && j1 < SIDE && (i1 - i0 + 1) * (j1 - j0 + 1) <= 256;
    return fits ? [i0, i1, j0, j1] : null;
  }

  add(x: T): void {
    this.all.push(x);
    const at = this.span(x.s0, x.s1, x.t0, x.t1);
    if (!at) {
      this.wide.push(x);
      return;
    }
    for (let i = at[0]; i <= at[1]; i++)
      for (let j = at[2]; j <= at[3]; j++) {
        const list = this.cells.get(i * 2 * SIDE + j);
        if (list) list.push(x);
        else this.cells.set(i * 2 * SIDE + j, [x]);
      }
  }

  /** q から pad までの所にあるもののうち、test に合うものがあるか（pad より離れたものは、test に渡らないことがある） */
  near(q: Span, pad: number, test: (x: T) => boolean): boolean {
    const at = this.span(q.s0 - pad, q.s1 + pad, q.t0 - pad, q.t1 + pad);
    if (!at) return this.all.some(test);
    if (this.wide.some(test)) return true;
    for (let i = at[0]; i <= at[1]; i++) for (let j = at[2]; j <= at[3]; j++) if (this.cells.get(i * 2 * SIDE + j)?.some(test)) return true;
    return false;
  }
}
/** 升目の番号の限り（2つの番号を1つの整数にする） */
const SIDE = 1 << 24;

/**
 * 字形の輪郭を囲む矩形（文字空間の [x0, y0, x1, y1]。曲線は、制御点ごと囲む）。画面のページの画（pdf.js）と同じ
 * 置き方の輪郭から。輪郭に何もない字形（空白）は null、輪郭の分からない字形は undefined
 */
const glyphBoxes = new WeakMap<PdfFont, Map<number, readonly [number, number, number, number] | null | undefined>>();
export function glyphBox(font: PdfFont, glyph: FontGlyph): readonly [number, number, number, number] | null | undefined {
  let boxes = glyphBoxes.get(font);
  if (!boxes) glyphBoxes.set(font, (boxes = new Map()));
  if (boxes.has(glyph.code)) return boxes.get(glyph.code);
  const path = textSpacePath(font, glyph, "glyf");
  let box: readonly [number, number, number, number] | null | undefined;
  if (path) {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    const add = (x: number, y: number) => {
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
    };
    for (const s of path) {
      if (s.op === "curve") {
        add(s.x1, s.y1);
        add(s.x2, s.y2);
      }
      add(s.x, s.y);
    }
    box = x0 <= x1 && y0 <= y1 ? [x0, y0, x1, y1] : null;
  }
  boxes.set(glyph.code, box);
  return box;
}

/** 行の枠（字のある範囲 × 上の端から下の端）を、与えた向きの座標で */
function lineSpan(page: FlowPage, l: EditableLine, d: Vector, proj: (x: number, y: number) => [number, number]): Span {
  const cos = l.direction[0] * d[0] + l.direction[1] * d[1];
  if (Math.abs(cos) > 0.9999) {
    // 平行な行：字（何も描かない字を除く）の範囲。逆向きの行は、上下も逆
    let [a, b] = [Infinity, -Infinity];
    for (const e of l.elements) {
      if (e.kind !== "cell" || e.blank) continue;
      a = Math.min(a, e.start, e.start + e.advance);
      b = Math.max(b, e.start, e.start + e.advance);
    }
    if (!(a <= b)) [a, b] = [l.stops[0] ?? 0, l.stops[l.stops.length - 1] ?? 0];
    const [s0, s1] = [a * cos, b * cos].sort((x, y) => x - y) as [number, number];
    const base = l.baseline * cos;
    return cos > 0 ? { s0, s1, t0: base - l.ascent, t1: base + l.descent } : { s0, s1, t0: base - l.descent, t1: base + l.ascent };
  }
  // 向きの違う行：字の枠の角
  let [s0, s1, t0, t1] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const i of l.line.chars) {
    const c = page.text.chars[i]!;
    const m = c.matrix;
    for (const [x, y] of c.font.vertical ? [[-0.5, 0], [0.5, 0]] : [[0, c.font.descent], [0, c.font.ascent]]) {
      const px = x! * m[0] + y! * m[2] + m[4];
      const py = x! * m[1] + y! * m[3] + m[5];
      for (const [qx, qy] of [[px, py], [px + c.advance[0], py + c.advance[1]]]) {
        const [s, t] = proj(qx!, qy!);
        [s0, s1, t0, t1] = [Math.min(s0, s), Math.max(s1, s), Math.min(t0, t), Math.max(t1, t)];
      }
    }
  }
  return { s0, s1, t0, t1 };
}
