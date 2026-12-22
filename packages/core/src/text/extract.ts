// 文字の抽出（§8.4・§9.3・§9.4）。コンテンツストリームを順に実行し、グラフィックス状態・テキスト状態を追って、
// 1字ごとに位置・大きさ・書体・色・描画モードと、元の命令・文字列の中のバイトへの対応を出す。
// フォーム XObject の中（呼んだ時点のグラフィックス状態を受け継ぐ）と、注釈の外観ストリーム
// （§12.5.5。ページの内容の後に、初期の状態から描かれる）も辿る。
// 同じ実行で、描いた図形（§8.5 の経路を塗る・線を引く命令）も出す：罫線・枠・塗りは、行と段落の推定の手がかり
// （src/text/rules.ts）。
// 壊れた入力は寛容に読み、読めなかったことは problems に残す。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
import { cutoutOf, type Cutout } from "./cutout";
import { OptionalContent } from "../content/optional";
import { pageContent } from "../content/page";
import { pageProgram, tracked } from "../content/program";
import { Repetition, type ShowItems } from "./repeat";
import { parseContent, type ContentOp } from "../content/parse";
import { FontLoader, fallbackFont, type FontGlyph, type PdfFont } from "../font/font";
import { BLACK, deviceColor, selectColorSpace, setColor, type Color } from "./color";

export type Matrix = readonly [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** 数のない実行の TextRun.adjustments（共有する空の並び。足すときは、新しい並びに替える） */
const NO_ADJUSTMENTS: readonly (readonly [number, number])[] = Object.freeze([]);

/** m × n（PDF の行ベクトルの約束：点 p は p × m × n と移る） */
export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

/** 文字が、どの命令の、どの文字列の、どのバイトから来たか */
export interface TextSource {
  /** 命令のあるコンテンツ：null はページのコンテンツ（/Contents をつないだもの）、それ以外はフォーム XObject */
  readonly form: PdfRef | null;
  /** 注釈の外観から来た字なら、その注釈（直接置かれた注釈は null のまま、fromAnnotation で分かる） */
  readonly annotation: PdfRef | null;
  readonly fromAnnotation: boolean;
  /** そのコンテンツの命令の列（parseContent）での番号 */
  readonly op: number;
  /** TJ の配列の要素の番号（ほかの命令では 0） */
  readonly element: number;
  /** 文字列（PdfString の bytes）の中のバイトの範囲 */
  readonly start: number;
  readonly end: number;
}

/** 印をつけたコンテンツ（§14.6）。構造（§14.7）とは /MCID で結ばれる。 */
export interface MarkedContent {
  /** 印の名前（BMC・BDC の最初の被演算子） */
  readonly tag: string;
  /** BDC の属性（その場の辞書か、資源の /Properties から引いたもの） */
  readonly properties: PdfDict | null;
  /** 構造の要素と結ぶ番号（§14.7.5.2）。なければ null */
  readonly mcid: number | null;
  /** 印のあるコンテンツ（TextSource.form と同じ約束）。MCID はこのコンテンツの中の番号 */
  readonly form: PdfRef | null;
}

/**
 * 文字を描く命令（Tj・TJ・'・"）の1回の実行と、そのときのテキスト状態（§9.3）。書き戻し（src/edit）は、これを元に
 * 命令をその場で書き換える。字のない実行（空の文字列・数だけの TJ）もペンを動かすので、PageText.runs には入る。
 */
export interface TextRun {
  /** コンテンツの1回の実行（ページの内容・フォームの1回の描画・注釈の外観の1回）の番号。同じフォームを2度描けば別 */
  readonly execution: number;
  /** 命令のあるコンテンツと、命令の番号（TextSource と同じ約束） */
  readonly form: PdfRef | null;
  readonly annotation: PdfRef | null;
  readonly fromAnnotation: boolean;
  readonly op: number;
  /**
   * 同じ行の行列（Tlm）を共有する、続きの実行の組の番号（ページの中で一意）。BT・Td・TD・Tm・T*・'・" で改まる。
   * 組の中では、ペンは前の実行の終わりから続く。
   */
  readonly segment: number;
  readonly font: PdfFont;
  readonly fontSize: number;
  readonly charSpacing: number;
  readonly wordSpacing: number;
  /** Tz / 100 */
  readonly hScale: number;
  readonly rise: number;
  readonly renderMode: number;
  readonly fill: Color;
  readonly stroke: Color;
  /** 塗りと線の不透明度（TextChar と同じ） */
  readonly fillAlpha: number;
  readonly strokeAlpha: number;
  /** 行の行列 × CTM。ペンの座標（テキスト空間）をユーザー空間へ移す */
  readonly matrix: Matrix;
  /** 行の行列（Tlm。テキスト空間。Tm・Td の数のまま）と、その時点の CTM。matrix は、この2つの積 */
  readonly line: Matrix;
  readonly ctm: Matrix;
  /** Tz の値（命令に書かれた数のまま。hScale はこれ ÷ 100） */
  readonly scaling: number;
  /**
   * 書体の資源の名前：このコンテンツの Tf が設定したもの。呼んだ側から受け継いだ書体・ExtGState が設定した書体は null
   * （このコンテンツの命令では、同じ書体に設定し直せない）
   */
  readonly fontName: string | null;
  /**
   * 塗り・線の色を、このコンテンツの命令で設定し直せるか：このコンテンツの命令が設定した色か、資源の名前を
   * 使わない色（装置の色空間。ページの初期の黒も）。呼んだ側から受け継いだ色は、名前がこのコンテンツの資源を指さない
   */
  readonly fillLocal: boolean;
  readonly strokeLocal: boolean;
  /**
   * 文脈の印：命令で設定して元に戻すことのできない状態（切り抜き・ExtGState・線の属性・レンダリングの意図・平滑度）
   * が同じ値で積み重なっていれば、同じ数。同じ実行の中で比べる。座標系（CTM）と、設定して戻せる状態（書体・大きさ・
   * 字間・語間・横の倍率・立ち上がり・描画モード・色・行の行列）は入らない。
   */
  readonly context: number;
  /** 切り抜きの範囲（PageShape.clip と同じ：囲む矩形の重なり。切り抜いていなければ null） */
  readonly clip: Box | null;
  /**
   * 切り抜きが、ちょうど clip の矩形か（切り抜きの経路がどれも軸に平行な矩形1つ・字の形での切り抜きなし）。
   * そうなら、矩形の中に置いた字は切り抜かれない。そうでなければ、矩形の中でも見えないことがある
   */
  readonly clipExact: boolean;
  /**
   * 重ねた切り抜きのうち、矩形でなく、直線だけで囲んだもの（回したフォームの枠も）。どれか1つの外にある所は、必ず
   * 見えない。どれの中にあっても、見えるとは限らない（曲線のある経路・字の形での切り抜きは、ここに入らない）
   */
  readonly clipAreas: readonly ClipArea[];
  /** ソフトマスク（PageShape.mask と同じ） */
  readonly mask: MaskSource | null;
  /** 通常（Normal・Compatible）でない重ね方で描く（PageShape.blended と同じ。読むだけ：抽出と書き直しには使わない） */
  readonly blended: boolean;
  /**
   * 行の行列を、命令の数のまま2つに分けたもの（読むだけ。書き直しと抽出の計算には使わない）：テキストオブジェクトの中で
   * 最後の Tm の行列（BT の後に Tm がなければ null）と、そこからの Td・TD・T*・'・" の移しを、書かれた順に足した和。
   * line はこの2つの積（Tlm = 移し × Tm）。表示するソフトには、積を求めずに、Tm で移してから和だけ移して字を置くもの
   * がある（pdf.js）：その置き方を写す画面のためのもの
   */
  readonly textMatrix: Matrix | null;
  readonly lineOffset: readonly [number, number];
  /**
   * 命令の中で、字の前に書かれた TJ の数（書かれた数のまま、順に）：[その数の後に描く字の、この実行の中の番号, 数]。
   * 番号が count なら、最後の字の後の数。TJ でない命令・数のない TJ は空
   */
  readonly adjustments: readonly (readonly [number, number])[];
  /** 実行の始まりと終わりのペンの座標（行の行列からの変位。横書きは x、縦書きは y に進む） */
  readonly start: readonly [number, number];
  readonly end: readonly [number, number];
  /** この実行の字：PageText.chars の first から count 個 */
  readonly first: number;
  readonly count: number;
}

export interface TextChar {
  /** Unicode。分からなければ "" */
  readonly text: string;
  readonly glyph: FontGlyph;
  readonly font: PdfFont;
  readonly fontSize: number;
  /** 文字の描画行列（§9.4.4 の Trm）。グリフ空間を FontMatrix で移した文字空間から、ユーザー空間へ */
  readonly matrix: Matrix;
  /** 送り（ユーザー空間のベクトル）。文字間・語間・水平の倍率を含む */
  readonly advance: readonly [number, number];
  /** 描画モード（Tr。3 は見えない） */
  readonly renderMode: number;
  /** 塗りの色（描画モード 0・2・4・6 で字の色）と線の色（1・2・5・6） */
  readonly fill: Color;
  readonly stroke: Color;
  /**
   * 塗りと線の不透明度（§11.6.4.4 の ca・CA。0 なら描いても見えない：画像の上に重ねた文字認識の層など）。
   * 透明グループのフォームの中の字は、グループを描くときの不透明度も掛けたもの。
   */
  readonly fillAlpha: number;
  readonly strokeAlpha: number;
  /** 既定の構成で表示されない任意コンテンツ（レイヤー。§8.11）の中にある */
  readonly hidden: boolean;
  readonly source: TextSource;
  /** 字を囲む印（外側から順に。フォームを呼んだ側の印も含む） */
  readonly marks: readonly MarkedContent[];
  /** この字を描いた命令の実行 */
  readonly run: TextRun;
  /** この字を描く前のペンの座標（run.matrix の空間） */
  readonly pen: readonly [number, number];
}

/**
 * コンテンツの1回の実行：ページの内容（番号 0）、フォーム XObject の1回の描画、注釈の外観の1回。
 * 書き戻し（src/edit）は、これを辿って、字のあるフォームをその描画のためだけに複製する。
 */
export interface TextExecution {
  /** フォームを描いた Do：呼んだ側の実行・その命令の番号・資源の名前。ページの内容と注釈の外観は null */
  readonly caller: { readonly execution: number; readonly op: number; readonly name: string } | null;
  /** フォームのストリームと、その参照（直接置かれていれば null）。ページの内容はどちらも null */
  readonly form: PdfRef | null;
  readonly stream: PdfStream | null;
  /** この実行が名前を引く資源（フォームに /Resources がなければ、呼んだ側のもの） */
  readonly resources: PdfDict | null;
  readonly fromAnnotation: boolean;
  /** 注釈の外観（と、その中のフォーム）の実行なら、その注釈（直接置かれた注釈は null のまま、fromAnnotation で分かる） */
  readonly annotation: PdfRef | null;
  /**
   * 実行の始まりの座標系（CTM。フォームは /Matrix を重ねた後）と、切り抜き（フォームは /BBox を重ねた後。
   * PageShape.clip・TextRun.clipExact と同じ約束）。命令の q・Q・cm と PageText.clips を辿れば、どの命令の所の
   * 座標系・切り抜きも分かる（図形・画像を動かす書き戻しが使う）
   */
  readonly matrix: Matrix;
  readonly clip: Box | null;
  readonly clipExact: boolean;
  /**
   * 内容を推測で読んだときの理由：データが形式に合わない（または読めずに空として扱った）、フォームが自分自身を
   * 描く（ここでは描かずに止めた）。読み方は実装ごとに違うので、この内容を書き直すと、ほかの実装での見え方が変わりうる。
   */
  readonly guessed: string | null;
}

/** 矩形 [x0, y0, x1, y1]（ユーザー空間。x0 ≤ x1、y0 ≤ y1） */
export type Box = readonly [number, number, number, number];

/**
 * ソフトマスク（§11.6.5.1）を設定した命令：コンテンツの実行と、gs の番号。マスクの座標系は、設定した時点の CTM で
 * 決まる：その後で座標系を動かしても、マスクは動かない
 */
export interface MaskSource {
  readonly execution: number;
  readonly op: number;
}

/** 直線で囲んだ範囲：辺（x0 y0 x1 y1 の並び。どの部分も閉じている）と、中の決め方（§8.5.3.3） */
export interface ClipArea {
  readonly edges: readonly number[];
  readonly evenOdd: boolean;
}

/** 切り抜きの経路（§8.5.4。W・W* の付いた経路）の1つと、それを重ねた後の切り抜き */
export interface PageClip {
  /** 命令のあるコンテンツの実行と、経路を終える命令（n・f・S…）の番号 */
  readonly execution: number;
  readonly op: number;
  /** 重ねた後の切り抜きの範囲と、ちょうどその矩形か（PageShape.clip・TextRun.clipExact と同じ約束） */
  readonly clip: Box | null;
  readonly exact: boolean;
}

/**
 * 描いた図形：経路（§8.5.2）を塗る・線を引く命令（§8.5.3）の1回。座標はページのユーザー空間（字の matrix と同じ）。
 * 見えるかどうか（色・不透明度・切り抜き・上に描かれたもの）は、使う側が決める。
 */
export interface PageShape {
  /** 命令のあるコンテンツの実行（PageText.executions の番号）と、塗る・線を引く命令の番号 */
  readonly execution: number;
  readonly op: number;
  /** 注釈の外観の中の図形なら、その注釈（TextSource と同じ約束。字と同じく、注釈ごとに別の層） */
  readonly annotation: PdfRef | null;
  readonly fromAnnotation: boolean;
  /**
   * 記入欄（Widget。§12.5.6.19）の外観の中の図形：欄の枠・地の色は書式の一部で、ページの字と一緒に見る。
   * ほかの注釈（校正の印・書き込み）の図形は、ページの上に重ねたもの
   */
  readonly widget: boolean;
  /**
   * 直線の辺：x0, y0, x1, y1 の並び（経路を作った順）。塗る経路では、閉じていない部分を閉じる辺も、終わりに含む
   * （塗りは開いた部分を閉じて塗る。§8.5.3.3）。
   */
  readonly lines: readonly number[];
  /** 曲線の辺の数（lines には入らない） */
  readonly curves: number;
  /** 経路を囲む矩形（曲線は制御点も含む） */
  readonly box: Box;
  /** 塗り（f・F・f*・B・B*・b・b*）。塗らなければ null */
  readonly fill: { readonly color: Color; readonly alpha: number; readonly evenOdd: boolean } | null;
  /** 線（S・s・B・B*・b・b*）。width はユーザー空間での太さ（0 は装置の最も細い線）、dashed は破線（§8.4.3.6） */
  readonly stroke: { readonly color: Color; readonly alpha: number; readonly width: number; readonly dashed: boolean } | null;
  /**
   * 切り抜き（§8.5.4）の範囲。切り抜きの経路（と、フォームの /BBox）を囲む矩形の重なりで持つ
   * （矩形でない切り抜きでは、実際より広い）。切り抜いていなければ null
   */
  readonly clip: Box | null;
  /** 切り抜きが、ちょうど clip の矩形か（TextRun.clipExact と同じ約束。そうでなければ、矩形の中でも見えないことがある） */
  readonly clipExact: boolean;
  /**
   * 字の形で切り抜かれている（描画モード 4〜7 の字を描いた後。§9.4.3）：図形は、その字の中にだけ見える
   * （字の色・模様であって、線や面としては見えない）。
   */
  readonly throughText: boolean;
  /** ソフトマスクを通して描いているなら、それを設定した命令（マスクなしは null） */
  readonly mask: MaskSource | null;
  /** 下にあるものと色を混ぜる重ね方（ExtGState の /BM が Normal でない。§11.3.5）で描いている */
  readonly blended: boolean;
  /** 既定の構成で表示されない任意コンテンツの中にある */
  readonly hidden: boolean;
  /** この図形より前に描かれた字の数（PageText.chars の添字。字との前後が分かる） */
  readonly before: number;
}

/**
 * 描いた画像：画像の XObject（Do。§8.9.5）・インライン画像（BI。§8.9.7）・シェーディングの塗り（sh。§8.7.4.2）。
 * 経路の図形（PageShape）と同じく、見えるかどうかは使う側が決める。
 */
export interface PageImage {
  /** 命令のあるコンテンツの実行（PageText.executions の番号）と、命令の番号 */
  readonly execution: number;
  readonly op: number;
  readonly kind: "image" | "inline" | "shading";
  /** 注釈の外観の中のものなら、その注釈（PageShape と同じ約束） */
  readonly annotation: PdfRef | null;
  readonly fromAnnotation: boolean;
  readonly widget: boolean;
  /**
   * 描く範囲を囲む矩形（ユーザー空間）。画像は、単位の正方形を CTM で移した四辺形。シェーディングは切り抜きの範囲の
   * 全体を塗るので、切り抜きの範囲（切り抜いていなければ null：ページの全体）
   */
  readonly box: Box | null;
  /** 不透明度（塗りの不透明度。画像のマスクや透明の画素は見ない：cutout） */
  readonly alpha: number;
  /** 画像の /SMask・/Mask（抜いてある所には、何も描かない）。なければ null */
  readonly cutout?: Cutout | null;
  /** 切り抜きの範囲（PageShape.clip と同じ） */
  readonly clip: Box | null;
  /** 切り抜きが、ちょうど clip の矩形か（PageShape.clipExact と同じ） */
  readonly clipExact: boolean;
  /**
   * 描く範囲が、ちょうど box か：画像は、単位の正方形を移した四辺形が、軸に平行（回した・傾けた画像の box は、
   * 描く範囲より広い）。シェーディングは、切り抜きの範囲の全体を塗る：いつも true
   */
  readonly upright: boolean;
  /** 字の形で切り抜かれている（PageShape.throughText と同じ） */
  readonly throughText: boolean;
  /** ソフトマスク（PageShape.mask と同じ） */
  readonly mask: MaskSource | null;
  /** 既定の構成で表示されない任意コンテンツの中にある（XObject の /OC も） */
  readonly hidden: boolean;
  /** これより前に描かれた字の数（PageShape.before と同じ） */
  readonly before: number;
}

export interface PageText {
  readonly chars: TextChar[];
  /** 描いた図形（描いた順） */
  readonly shapes: PageShape[];
  /** 描いた画像（描いた順） */
  readonly images: PageImage[];
  /** 切り抜きの経路（重ねた順） */
  readonly clips: PageClip[];
  /** 文字を描く命令の実行（実行した順。字のないものも含む） */
  readonly runs: TextRun[];
  /** コンテンツの実行（TextRun.execution が指す） */
  readonly executions: TextExecution[];
  /** 上限（命令・字の数）で打ち切らずに、最後まで読めたか */
  readonly complete: boolean;
  readonly problems: string[];
}

/**
 * 1字の送り（テキスト空間。§9.4.4）：横書きは (w0 × Tfs + Tc + Tw) × Th、縦書きは w1 × Tfs + Tc + Tw。
 * 抽出と書き戻しが同じ式で計算する（書き換えていない字の位置が、1ビットも変わらないように）。
 */
export function glyphAdvance(g: FontGlyph, font: PdfFont, fontSize: number, charSpacing: number, wordSpacing: number, hScale: number): [number, number] {
  const spacing = charSpacing + (g.space ? wordSpacing : 0);
  if (font.vertical) return [0, ((g.vertical?.w1 ?? -1000) / 1000) * fontSize + spacing];
  return [(g.width * font.fontMatrix[0]! * fontSize + spacing) * hScale, 0];
}

/** TJ の数による送り（テキスト空間）：横書きは −n/1000 × Tfs × Th、縦書きは −n/1000 × Tfs */
export function adjustAdvance(n: number, vertical: boolean, fontSize: number, hScale: number): [number, number] {
  const adjust = (-n / 1000) * fontSize;
  return vertical ? [0, adjust] : [adjust * hScale, 0];
}

interface State {
  ctm: Matrix;
  font: PdfFont | null;
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  /** Tz / 100 */
  hScale: number;
  /** Tz の値そのもの */
  scaling: number;
  /** 書体の資源の名前（TextRun.fontName） */
  fontName: string | null;
  /** 色を、このコンテンツの命令で設定し直せるか（TextRun.fillLocal） */
  fillLocal: boolean;
  strokeLocal: boolean;
  /** 文脈の印（TextRun.context） */
  context: number;
  leading: number;
  rise: number;
  renderMode: number;
  fill: Color;
  stroke: Color;
  /** 塗り・線の不透明度（ExtGState の ca・CA） */
  fillAlpha: number;
  strokeAlpha: number;
  /** 外側の透明グループを描くときの不透明度（の積） */
  opacity: number;
  /** 色を混ぜる重ね方（ExtGState の /BM が Normal でない）。透明グループの中のものにも、外の重ね方が掛かる */
  blended: boolean;
  /** 線の太さ（w。その時点の座標系で）と、破線か（d） */
  lineWidth: number;
  dashed: boolean;
  /** 切り抜きの範囲（PageShape.clip） */
  clip: Box | null;
  /** 切り抜きが、ちょうど clip の矩形か（TextRun.clipExact） */
  clipExact: boolean;
  /** 矩形でない、直線で囲んだ切り抜き（TextRun.clipAreas） */
  clipAreas: readonly ClipArea[];
  /** 字の形で切り抜いている（PageShape.throughText） */
  textClip: boolean;
  /** ソフトマスク（PageShape.mask） */
  mask: MaskSource | null;
}

/** 初期のグラフィックス状態（§8.4.1）のうち、文字に関わるもの */
function initialState(ctm: Matrix): State {
  return { ctm, font: null, fontSize: 0, charSpacing: 0, wordSpacing: 0, hScale: 1, scaling: 100, fontName: null, fillLocal: true, strokeLocal: true, context: 0, leading: 0, rise: 0, renderMode: 0, fill: BLACK, stroke: BLACK, fillAlpha: 1, strokeAlpha: 1, blended: false, opacity: 1, lineWidth: 1, dashed: false, clip: null, clipExact: true, clipAreas: [], textClip: false, mask: null };
}

/** 1ページで実行する命令の上限の既定値（入れ子のフォームで指数的に増える入力を止める） */
const MAX_OPS = 5_000_000;

export interface TextExtractorOptions {
  /** 1ページで実行する命令の上限（既定 500 万） */
  readonly maxOperations?: number;
}
/** 1ページで取り出す文字の上限 */
const MAX_CHARS = 2_000_000;
/** フォーム XObject の入れ子の上限 */
const MAX_DEPTH = 32;
/** 1ページで取り出す図形の辺の上限 */
const MAX_EDGES = 1_000_000;

export class TextExtractor {
  readonly fonts: FontLoader;
  readonly optional: OptionalContent;
  /** フォームの命令の列。ストリームのオブジェクトごと（編集で置き換われば読み直す） */
  private readonly forms = new WeakMap<PdfStream, FormContent | string>();

  readonly maxOperations: number;

  constructor(
    private readonly doc: PdfDocument,
    options: TextExtractorOptions = {},
  ) {
    this.fonts = new FontLoader(doc);
    this.optional = new OptionalContent(doc);
    this.maxOperations = options.maxOperations ?? MAX_OPS;
  }

  /** ページ（getPages の辞書）の文字。 */
  page(page: PdfDict): PageText {
    const content = pageContent(this.doc, page);
    const ops = pageProgram(this, content.data);
    const repeat = tracked(this) && !this.doc.recovered ? new Repetition(this, ops) : undefined;
    const run = new Run(this.doc, this, repeat);
    for (const part of content.parts) if (part.error) run.problems.push(`content stream cannot be decoded: ${part.error}`);
    const doubt = content.parts.find((part) => part.error ?? part.guessed);
    const resources = asDict(this.doc.resolve(inherited(this.doc, page, "Resources")));
    run.execute(ops, resources, null, 0, initialState(IDENTITY), [], null, null, doubt?.error ?? doubt?.guessed ?? null);
    this.annotations(run, page);
    if (!run.stopped) repeat?.finish(run.chars);
    return { chars: run.chars, shapes: run.shapes, images: run.images, clips: run.clips, runs: run.runs, executions: run.executions, complete: !run.stopped, problems: run.problems };
  }

  /**
   * 注釈の外観（§12.5.5）：/AP の /N（状態ごとの辞書なら /AS の状態）を、BBox を Matrix で移した範囲が /Rect に
   * 重なるように描く。隠す（Hidden）・画面に出さない（NoView）注釈は飛ばす。
   */
  private annotations(run: Run, page: PdfDict): void {
    const annots = this.doc.resolve(page.get("Annots"));
    if (!Array.isArray(annots)) return;
    const acroForm = asDict(this.doc.resolve(this.doc.catalog?.get("AcroForm")));
    const defaults = asDict(this.doc.resolve(acroForm?.get("DR")));
    for (const item of annots) {
      const annot = this.doc.resolve(item);
      if (!(annot instanceof PdfDict)) continue;
      const flags = this.doc.resolve(annot.get("F"));
      if (typeof flags === "number" && (flags & (2 | 32)) !== 0) continue;
      let appearance = asDict(this.doc.resolve(annot.get("AP")))?.get("N");
      let resolved = this.doc.resolve(appearance);
      if (resolved instanceof PdfDict) {
        const state = this.doc.resolve(annot.get("AS"));
        appearance = state instanceof PdfName ? resolved.get(state.name) : undefined;
        resolved = this.doc.resolve(appearance);
      }
      if (!(resolved instanceof PdfStream)) continue;
      const rect = box(this.doc, annot.get("Rect"));
      const bbox = box(this.doc, resolved.dict.get("BBox"));
      if (!rect || !bbox) continue;
      const declared = this.doc.resolve(resolved.dict.get("Matrix"));
      const m = (Array.isArray(declared) ? operandMatrix(declared.map((x) => this.doc.resolve(x))) : null) ?? IDENTITY;
      const corners = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[0], bbox[3]], [bbox[2], bbox[3]]].map(([x, y]) => [
        x! * m[0] + y! * m[2] + m[4],
        x! * m[1] + y! * m[3] + m[5],
      ]);
      const xs = corners.map((c) => c[0]!);
      const ys = corners.map((c) => c[1]!);
      const [x0, y0, x1, y1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const sx = x1 > x0 ? (rect[2] - rect[0]) / (x1 - x0) : 1;
      const sy = y1 > y0 ? (rect[3] - rect[1]) / (y1 - y0) : 1;
      const a: Matrix = [sx, 0, 0, sy, rect[0] - x0 * sx, rect[1] - y0 * sy];
      const subtype = this.doc.resolve(annot.get("Subtype"));
      run.annotation = item instanceof PdfRef ? item : null;
      run.inAnnotation = true;
      run.widget = subtype instanceof PdfName && subtype.name === "Widget";
      run.drawForm(appearance instanceof PdfRef ? appearance : null, resolved, defaults, initialState(a), 0, "annotation appearance", [], null);
      run.annotation = null;
      run.inAnnotation = false;
      run.widget = false;
    }
  }

  /** フォーム XObject の命令の列（同じフォームは一度だけ読む）。読めなければ理由。 */
  formOps(stream: PdfStream): FormContent | string {
    const cached = this.forms.get(stream);
    if (cached !== undefined) return cached;
    let content: FormContent | string;
    try {
      const notes: string[] = [];
      const ops = parseContent(this.doc.decodeStream(stream, notes));
      content = { ops, guessed: notes[0] ?? null };
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      content = e.message;
    }
    this.forms.set(stream, content);
    return content;
  }
}

interface FormContent {
  readonly ops: ContentOp[];
  /** データを推測で読んだときの理由（TextExecution.guessed） */
  readonly guessed: string | null;
}

class Run {
  readonly chars: TextChar[] = [];
  readonly shapes: PageShape[] = [];
  readonly images: PageImage[] = [];
  readonly clips: PageClip[] = [];
  /** 取り出した図形の辺の数 */
  private edges = 0;
  readonly runs: TextRun[] = [];
  readonly executions: { -readonly [K in keyof TextExecution]: TextExecution[K] }[] = [];
  readonly problems: string[] = [];
  /** 今描いている注釈 */
  annotation: PdfRef | null = null;
  inAnnotation = false;
  /** 記入欄（Widget）の外観を描いている */
  widget = false;
  /** 上限で打ち切った */
  stopped = false;
  private ops = 0;
  private segments = 0;
  /** 文脈の印：これまでの印と、状態を変えた命令 → 番号。同じ命令を同じ順に重ねた状態は、同じ番号 */
  private readonly contexts = new Map<string, number>();
  private context(from: number, change: string): number {
    const key = `${from} ${change}`;
    let id = this.contexts.get(key);
    if (id === undefined) this.contexts.set(key, (id = this.contexts.size + 1));
    return id;
  }
  /** 表示されない任意コンテンツの印 */
  private readonly concealed = new WeakSet<MarkedContent>();
  /** 実行中のフォーム（"番号 世代"）→ その実行の番号 */
  private readonly active = new Map<string, number>();

  constructor(
    private readonly doc: PdfDocument,
    private readonly extractor: TextExtractor,
    private readonly repeat: Repetition | undefined,
  ) {}

  /**
   * 命令の列を、与えた状態から実行する（状態は写して使い、呼んだ側のものは変えない）。marks は呼んだ側の印で、
   * この列の EMC はそれを閉じない（印の入れ子はコンテンツごとに閉じる。§14.6）。
   */
  execute(
    ops: ContentOp[],
    resources: PdfDict | null,
    form: PdfRef | null,
    depth: number,
    initial: State,
    outer: readonly MarkedContent[],
    stream: PdfStream | null,
    caller: TextExecution["caller"],
    guessed: string | null,
  ): void {
    const stack: State[] = [];
    let marks = outer;
    let hidden = outer.some((m) => this.concealed.has(m));
    let s: State = { ...initial };
    if (caller !== null || this.inAnnotation) {
      // 呼んだ側から受け継いだ状態のうち、資源の名前で決まるもの（書体・装置の色空間でない色・パターン）は、
      // このコンテンツの命令では同じ値に設定し直せない
      s.fontName = null;
      s.fillLocal = nameless(s.fill);
      s.strokeLocal = nameless(s.stroke);
    }
    const execution = this.executions.length;
    this.executions.push({ caller, form, stream, resources, fromAnnotation: this.inAnnotation, annotation: this.annotation, matrix: initial.ctm, clip: initial.clip, clipExact: initial.clipExact && !initial.textClip, guessed });
    // 行の行列（Tlm）と、そこからのペンの変位。文字の行列 Tm は、変位 × 行の行列（§9.4.2）
    let tlm: Matrix = IDENTITY;
    let px = 0;
    let py = 0;
    let segment = this.segments++;
    // 行の行列の、命令の数のままの2つ（TextRun.textMatrix・lineOffset）。tlm の計算には使わない
    let textMatrix: Matrix | null = null;
    let lineX = 0;
    let lineY = 0;
    const moveLine = (m: Matrix) => {
      tlm = m;
      px = py = 0;
      segment = this.segments++;
    };
    const moveBy = (tx: number, ty: number) => {
      lineX += tx;
      lineY += ty;
    };
    const fonts = asDict(this.doc.resolve(resources?.get("Font")));

    // 作っている経路（§8.5.2）。グラフィックス状態には入らない（q・Q で変わらない）。点は、作った時点の CTM で
    // ページのユーザー空間へ移して持つ。closing は、閉じずに終わった部分を閉じる辺（塗るときだけ使う）
    // 経路の印を使うのは切り抜き（W・W*）だけ。ページ全体に無ければ、点ごとの印の計算をしない。
    // 繰り返し呼ばれるフォームでは先読みせず、元の命令数の上限を保つ。
    const mayClip = depth !== 0 || ops.length > this.extractor.maxOperations || ops.some(({ operator }) => operator === "W" || operator === "W*");
    let path = { lines: [] as number[], closing: [] as number[], curves: 0, box: [Infinity, Infinity, -Infinity, -Infinity], sx: 0, sy: 0, x: 0, y: 0, started: false, open: false, clip: false, evenOdd: false, hash: newHash() };
    // 今のテキストオブジェクトで、切り抜きに加わる字（描画モード 4〜7）を描いた
    let clipping = false;
    const grow = (x: number, y: number) => {
      const b = path.box;
      if (x < b[0]!) b[0] = x;
      if (y < b[1]!) b[1] = y;
      if (x > b[2]!) b[2] = x;
      if (y > b[3]!) b[3] = y;
    };
    /** 経路のユーザー空間の座標をページへ。矩形の各隅も同じ式で、被演算子の配列を作り直さずに移す。 */
    const toPage = (x: number, y: number): [number, number] => {
      const m = s.ctm;
      return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
    };
    /** 経路の命令の被演算子の点（k 番目から）を、ページのユーザー空間へ。数でなければ null */
    const point = (a: readonly PdfObject[], k: number): [number, number] | null => {
      const x = a[k];
      const y = a[k + 1];
      if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      return toPage(x, y);
    };
    /** 今の部分を終える */
    const endSubpath = () => {
      if (path.open && (path.x !== path.sx || path.y !== path.sy)) path.closing.push(path.x, path.y, path.sx, path.sy);
      path.open = false;
    };
    const moveTo = (p: readonly [number, number]) => {
      endSubpath();
      path.sx = path.x = p[0];
      path.sy = path.y = p[1];
      path.started = true;
      if (mayClip) mix(path.hash, 1, p[0], p[1]);
    };
    const lineTo = (p: readonly [number, number]) => {
      if (!path.started) return;
      if (mayClip) mix(path.hash, 2, p[0], p[1]);
      if (this.edges < MAX_EDGES) {
        path.lines.push(path.x, path.y, p[0], p[1]);
        this.edges++;
      } else if (this.edges === MAX_EDGES) {
        this.edges++;
        this.problems.push(`more than ${MAX_EDGES} path segments; the rest of the shapes is not read`);
      }
      grow(path.x, path.y);
      grow(p[0], p[1]);
      path.x = p[0];
      path.y = p[1];
      path.open = true;
    };
    const curveTo = (...points: (readonly [number, number] | null)[]) => {
      const end = points[points.length - 1];
      if (!path.started || !end || points.some((p) => !p)) return;
      if (mayClip) for (const p of points) mix(path.hash, 3, p![0], p![1]);
      path.curves++;
      grow(path.x, path.y);
      for (const p of points) grow(p![0], p![1]);
      [path.x, path.y] = end;
      path.open = true;
    };
    const closePath = () => {
      if (mayClip) mix(path.hash, 4, 0, 0);
      if (!path.open) return;
      if (path.x !== path.sx || path.y !== path.sy) lineTo([path.sx, path.sy]);
      path.open = false;
    };
    /** 経路を塗る・線を引く（どちらもしなければ、切り抜きのためだけの経路）。経路はここで終わる */
    const paint = (op: number, fill: "nonzero" | "evenodd" | null, stroke: boolean) => {
      endSubpath();
      const lines = fill && path.closing.length > 0 ? path.lines.concat(path.closing) : path.lines;
      const box = path.box as unknown as Box;
      if ((fill || stroke) && (lines.length > 0 || path.curves > 0)) {
        const m = s.ctm;
        this.shapes.push({
          execution,
          op,
          annotation: this.annotation,
          fromAnnotation: this.inAnnotation,
          widget: this.widget,
          lines,
          curves: path.curves,
          box,
          fill: fill ? { color: s.fill, alpha: s.opacity * s.fillAlpha, evenOdd: fill === "evenodd" } : null,
          stroke: stroke ? { color: s.stroke, alpha: s.opacity * s.strokeAlpha, width: s.lineWidth * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])), dashed: s.dashed } : null,
          clip: s.clip,
          clipExact: s.clipExact && !s.textClip,
          throughText: s.textClip,
          mask: s.mask,
          blended: s.blended,
          hidden,
          before: this.chars.length,
        });
      }
      // W・W*（§8.5.4）：切り抜きは、この経路を描いた後から効く
      if (path.clip && box[0] <= box[2]) s.clip = intersect(s.clip, box);
      if (path.clip && !(path.curves === 0 && rectangle(path.lines, box))) {
        s.clipExact = false;
        // 途中で読むのをやめた経路は、形が分からない
        if (path.curves === 0 && path.lines.length > 0 && this.edges <= MAX_EDGES) s.clipAreas = overlaid(s.clipAreas, { edges: path.lines.concat(path.closing), evenOdd: path.evenOdd });
      }
      if (path.clip) s.context = this.context(s.context, `${path.evenOdd ? "W*" : "W"} ${path.hash[0]} ${path.hash[1]} ${box.join(" ")}`);
      if (path.clip) this.clips.push({ execution, op, clip: s.clip, exact: s.clipExact && !s.textClip });
      path = { lines: [], closing: [], curves: 0, box: [Infinity, Infinity, -Infinity, -Infinity], sx: 0, sy: 0, x: 0, y: 0, started: false, open: false, clip: false, evenOdd: false, hash: newHash() };
    };

    /** 画像・シェーディングを描く */
    const image = (op: number, kind: PageImage["kind"], concealed = false, dict: PdfDict | null = null) => {
      let box: Box | null = s.clip;
      let upright = true;
      if (kind !== "shading") {
        const m = s.ctm;
        upright = (m[1] === 0 && m[2] === 0) || (m[0] === 0 && m[3] === 0);
        const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
        const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
        if (![...xs, ...ys].every(Number.isFinite)) return;
        box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      }
      this.images.push({ execution, op, kind, annotation: this.annotation, fromAnnotation: this.inAnnotation, widget: this.widget, box, alpha: s.opacity * s.fillAlpha, cutout: dict && cutoutOf(this.doc, dict, s.ctm), clip: s.clip, clipExact: s.clipExact && !s.textClip, upright, throughText: s.textClip, mask: s.mask, hidden: hidden || concealed, before: this.chars.length });
    };

    // 字形の座標が同じでも、色・印・隠す指定・実行は新しく読んだもの。
    const emit = (run: TextRun, glyph: FontGlyph, matrix: Matrix, advance: TextChar["advance"], source: TextSource, pen: TextChar["pen"]) => {
      this.chars.push({
        text: glyph.unicode, glyph, font: run.font, fontSize: run.fontSize, matrix, advance,
        renderMode: run.renderMode, fill: run.fill, stroke: run.stroke, fillAlpha: run.fillAlpha, strokeAlpha: run.strokeAlpha,
        hidden, source, marks, run, pen,
      });
    };
    const repeat = execution === 0 ? this.repeat : undefined;
    /** 文字を描く命令の1回の実行。items は文字列（element は TJ の配列の中の番号）と、TJ の数 */
    const show = (op: number, items: ShowItems) => {
      // 書体を決める前に字を描いた（数だけの TJ は、書体がなくても意味が決まるので問題にしない）
      const unset = "text shown before any font is set";
      const font = s.font ?? (items.some((item) => typeof item !== "number") ? this.missingFont(unset) : fallbackFont(unset));
      const fs = s.fontSize;
      const base = multiply(tlm, s.ctm);
      const first = this.chars.length;
      const run = {
        execution,
        form,
        annotation: this.annotation,
        fromAnnotation: this.inAnnotation,
        op,
        segment,
        font,
        fontSize: fs,
        charSpacing: s.charSpacing,
        wordSpacing: s.wordSpacing,
        hScale: s.hScale,
        rise: s.rise,
        renderMode: s.renderMode,
        fill: s.fill,
        stroke: s.stroke,
        fillAlpha: s.opacity * s.fillAlpha,
        strokeAlpha: s.opacity * s.strokeAlpha,
        matrix: base,
        line: tlm,
        ctm: s.ctm,
        scaling: s.scaling,
        fontName: s.fontName,
        fillLocal: s.fillLocal,
        strokeLocal: s.strokeLocal,
        context: s.context,
        clip: s.clip,
        clipExact: s.clipExact && !s.textClip,
        clipAreas: s.clipAreas,
        mask: s.mask,
        blended: s.blended,
        textMatrix,
        lineOffset: [lineX, lineY] as const,
        adjustments: NO_ADJUSTMENTS,
        start: [px, py] as const,
        end: [px, py] as readonly [number, number],
        first,
        count: 0,
      };
      const known = repeat?.shown(run, items);
      if (known && first + known.run.count <= MAX_CHARS) {
        const prior = known.run;
        if (s.renderMode >= 4 && s.renderMode <= 7 && prior.count > 0) clipping = true;
        for (let k = prior.first; k < prior.first + prior.count; k++) {
          const c = known.chars[k]!;
          emit(run, c.glyph, c.matrix, c.advance, prior.op === op ? c.source : { ...c.source, op }, c.pen);
        }
        [px, py] = run.end = prior.end;
        run.count = prior.count;
        run.adjustments = prior.adjustments;
        this.runs.push(run);
        return;
      }
      let adjustments: [number, number][] | null = null;
      for (const item of items) {
        if (typeof item === "number") {
          const [tx, ty] = adjustAdvance(item, font.vertical, fs, s.hScale);
          px += tx;
          py += ty;
          (adjustments ??= []).push([this.chars.length - first, item]);
          continue;
        }
        const [bytes, element] = item;
        let at = 0;
        for (const g of font.decode(bytes)) {
          const [tx, ty] = glyphAdvance(g, font, fs, s.charSpacing, s.wordSpacing, s.hScale);
          if (s.renderMode >= 4 && s.renderMode <= 7) clipping = true;
          if (this.chars.length < MAX_CHARS) {
            emit(
              run, g,
              multiply([fs * s.hScale, 0, 0, fs, px, py + s.rise], base),
              [tx * base[0] + ty * base[2], tx * base[1] + ty * base[3]],
              { form, annotation: this.annotation, fromAnnotation: this.inAnnotation, op, element, start: at, end: at + g.length },
              [px, py],
            );
          } else if (!this.stopped) {
            this.stopped = true;
            this.problems.push(`more than ${MAX_CHARS} characters; the rest is not read`);
          }
          at += g.length;
          px += tx;
          py += ty;
        }
      }
      run.end = [px, py];
      run.count = this.chars.length - first;
      if (adjustments) run.adjustments = adjustments;
      this.runs.push(run);
    };

    let firstOp = 0;
    const drawing = repeat?.drawing();
    if (drawing && drawing.count <= this.extractor.maxOperations) {
      for (const shape of drawing.shapes) this.shapes.push(shape);
      firstOp = drawing.count;
      this.ops += firstOp;
      this.edges = drawing.edges;
    }
    for (let i = firstOp; i < ops.length && !this.stopped; i++) {
      if (i > 0 && i === repeat?.drawingEnd) repeat.painted(this.shapes, this.edges);
      if (++this.ops > this.extractor.maxOperations) {
        this.stopped = true;
        this.problems.push(`more than ${this.extractor.maxOperations} operations; the rest is not read`);
        break;
      }
      const { operator, operands: a } = ops[i]!;
      switch (operator) {
        case "q":
          stack.push({ ...s });
          break;
        case "Q":
          s = stack.pop() ?? s;
          break;
        case "cm": {
          const m = operandMatrix(a);
          if (m) s.ctm = multiply(m, s.ctm);
          break;
        }
        case "w":
          s.lineWidth = Math.abs(number(a[0], s.lineWidth));
          s.context = this.context(s.context, `w ${operandKey(a)}`);
          break;
        case "d":
          s.dashed = dashed(this.doc, a[0]);
          s.context = this.context(s.context, `d ${operandKey(a)}`);
          break;
        // 線の端・角・角の限り、レンダリングの意図、平滑度（§8.4.4）：描画には使わないが、設定して戻せない状態
        case "J":
        case "j":
        case "M":
        case "ri":
        case "i":
          s.context = this.context(s.context, `${operator} ${operandKey(a)}`);
          break;
        case "m": {
          const p = point(a, 0);
          if (p) moveTo(p);
          break;
        }
        case "l": {
          const p = point(a, 0);
          if (p) lineTo(p);
          break;
        }
        case "c":
          curveTo(point(a, 0), point(a, 2), point(a, 4));
          break;
        case "v":
        case "y":
          curveTo(point(a, 0), point(a, 2));
          break;
        case "h":
          closePath();
          break;
        case "re": {
          // §8.5.2.1：x y m、(x+w) y l、(x+w) (y+h) l、x (y+h) l、h
          const x = a[0], y = a[1], w = a[2], h = a[3];
          if (typeof x !== "number" || typeof y !== "number" || typeof w !== "number" || typeof h !== "number") break;
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) break;
          const right = x + w, top = y + h;
          if (!Number.isFinite(right) || !Number.isFinite(top)) {
            this.problems.push("rectangle corner is out of range");
            this.stopped = true;
            break;
          }
          moveTo(toPage(x, y));
          lineTo(toPage(right, y));
          lineTo(toPage(right, top));
          lineTo(toPage(x, top));
          lineTo([path.sx, path.sy]);
          path.open = false;
          break;
        }
        case "W":
        case "W*":
          path.clip = true;
          path.evenOdd = operator === "W*";
          break;
        case "n":
          paint(i, null, false);
          break;
        case "S":
          paint(i, null, true);
          break;
        case "s":
          closePath();
          paint(i, null, true);
          break;
        case "f":
        case "F":
          paint(i, "nonzero", false);
          break;
        case "f*":
          paint(i, "evenodd", false);
          break;
        case "B":
          paint(i, "nonzero", true);
          break;
        case "B*":
          paint(i, "evenodd", true);
          break;
        case "b":
          closePath();
          paint(i, "nonzero", true);
          break;
        case "b*":
          closePath();
          paint(i, "evenodd", true);
          break;
        case "BT":
          moveLine(IDENTITY);
          textMatrix = null;
          lineX = lineY = 0;
          clipping = false;
          break;
        case "ET":
          // 描画モード 4〜7 の字の形は、テキストオブジェクトの終わりで切り抜きに加わる（§9.4.3）
          if (clipping) {
            s.textClip = true;
            s.context = this.context(s.context, `text clip ${this.chars.length} ${i}`);
          }
          clipping = false;
          break;
        case "Tc": s.charSpacing = number(a[0], s.charSpacing); break;
        case "Tw": s.wordSpacing = number(a[0], s.wordSpacing); break;
        case "Tz":
          s.scaling = number(a[0], s.scaling);
          s.hScale = s.scaling / 100;
          break;
        case "TL": s.leading = number(a[0], s.leading); break;
        case "Ts": s.rise = number(a[0], s.rise); break;
        case "Tr": s.renderMode = number(a[0], s.renderMode); break;
        case "Tf": {
          const fontName = a[0] instanceof PdfName ? a[0].name : null;
          s.fontSize = number(a[1], s.fontSize);
          s.fontName = fontName;
          const entry = fontName !== null ? fonts?.get(fontName) : undefined;
          s.font = entry !== undefined ? this.extractor.fonts.load(entry) : this.missingFont(`font ${fontName ?? "(no name)"} is not in the resources`);
          break;
        }
        case "Td":
        case "TD": {
          const tx = number(a[0], 0);
          const ty = number(a[1], 0);
          if (operator === "TD") s.leading = -ty;
          moveLine(multiply([1, 0, 0, 1, tx, ty], tlm));
          moveBy(tx, ty);
          break;
        }
        case "Tm": {
          const m = operandMatrix(a);
          if (m) {
            moveLine(m);
            textMatrix = m;
            lineX = lineY = 0;
          }
          break;
        }
        case "T*":
          moveLine(multiply([1, 0, 0, 1, 0, -s.leading], tlm));
          moveBy(0, -s.leading);
          break;
        case "Tj":
          if (a[0] instanceof PdfString) show(i, [[a[0].bytes, 0]]);
          break;
        case "'":
        case '"': {
          if (operator === '"') {
            s.wordSpacing = number(a[0], s.wordSpacing);
            s.charSpacing = number(a[1], s.charSpacing);
          }
          moveLine(multiply([1, 0, 0, 1, 0, -s.leading], tlm));
          moveBy(0, -s.leading);
          const str = a[operator === "'" ? 0 : 2];
          if (str instanceof PdfString) show(i, [[str.bytes, 0]]);
          break;
        }
        case "TJ": {
          const items: ([Uint8Array, number] | number)[] = [];
          (Array.isArray(a[0]) ? a[0] : []).forEach((item, element) => {
            if (item instanceof PdfString) items.push([item.bytes, element]);
            else if (typeof item === "number") items.push(item);
          });
          show(i, items);
          break;
        }
        case "gs": {
          const named = asDict(this.doc.resolve(resources?.get("ExtGState")))?.get(nameOf(a[0]) ?? "");
          const gs = asDict(this.doc.resolve(named));
          // どの辞書か（参照なら、その番号。その場の辞書なら、この実行の中の名前）
          s.context = this.context(s.context, named instanceof PdfRef ? `gs ${named.num} ${named.gen}` : `gs ${execution} ${nameOf(a[0]) ?? ""}`);
          const f = gs ? this.doc.resolve(gs.get("Font")) : null;
          if (Array.isArray(f) && f.length >= 2) {
            s.font = this.extractor.fonts.load(f[0]!);
            s.fontSize = number(this.doc.resolve(f[1]!), s.fontSize);
            s.fontName = null;
          }
          if (gs) {
            const alpha = (v: PdfObject | undefined, current: number) => {
              const n = this.doc.resolve(v);
              return typeof n === "number" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : current;
            };
            s.fillAlpha = alpha(gs.get("ca"), s.fillAlpha);
            s.strokeAlpha = alpha(gs.get("CA"), s.strokeAlpha);
            // 重ね方（§11.3.5）：名前か、名前の配列（最初の、分かる名前を使う。ここでは、最初の名前で見る）
            const blend = this.doc.resolve(gs.get("BM"));
            const mode = Array.isArray(blend) ? this.doc.resolve(blend[0]) : blend;
            if (mode instanceof PdfName) s.blended = mode.name !== "Normal" && mode.name !== "Compatible";
            s.lineWidth = Math.abs(number(this.doc.resolve(gs.get("LW")), s.lineWidth));
            const dash = this.doc.resolve(gs.get("D"));
            if (Array.isArray(dash)) s.dashed = dashed(this.doc, dash[0]);
            // ソフトマスク（§11.6.5.1）：辞書なら設定、/None なら外す。ほかの値・項目なしは、今のまま
            const soft = this.doc.resolve(gs.get("SMask"));
            if (soft instanceof PdfDict) s.mask = { execution, op: i };
            else if (soft instanceof PdfName && soft.name === "None") s.mask = null;
          }
          break;
        }
        case "Do": {
          const drawn = this.form(nameOf(a[0]), resources, s, depth, marks, execution, i);
          if (drawn !== null) image(i, "image", drawn.hidden, drawn.dict);
          break;
        }
        case "BI":
          image(i, "inline");
          break;
        case "sh":
          image(i, "shading");
          break;
        case "BMC":
        case "BDC": {
          let properties: PdfDict | null = null;
          /** 属性の、解決する前の値（任意コンテンツのグループは参照で見分ける） */
          let named: PdfObject | undefined;
          if (operator === "BDC") {
            named = a[1] instanceof PdfName ? asDict(this.doc.resolve(resources?.get("Properties")))?.get(a[1].name) : a[1];
            properties = asDict(this.doc.resolve(named));
          }
          const mcid = properties ? this.doc.resolve(properties.get("MCID")) : undefined;
          const mark = { tag: nameOf(a[0]) ?? "", properties, mcid: typeof mcid === "number" && Number.isInteger(mcid) ? mcid : null, form };
          // 任意コンテンツ（§8.11.3.2）：/OC の印の中は、属性のグループが表示されないなら見えない
          if (mark.tag === "OC" && !this.extractor.optional.visible(named)) {
            this.concealed.add(mark);
            hidden = true;
          }
          marks = [...marks, mark];
          break;
        }
        case "EMC":
          if (marks.length > outer.length) {
            marks = marks.slice(0, -1);
            hidden = marks.some((m) => this.concealed.has(m));
          }
          break;
        case "g":
        case "rg":
        case "k":
          s.fill = deviceColor(operator, a);
          s.fillLocal = true;
          break;
        case "G":
        case "RG":
        case "K":
          s.stroke = deviceColor(operator, a);
          s.strokeLocal = true;
          break;
        case "cs":
        case "CS": {
          const name = nameOf(a[0]);
          const color = name !== null ? selectColorSpace(this.doc, resources, name) : null;
          if (!color) {
            const problem = `color space ${name ?? "(no name)"} is not in the resources`;
            if (!this.problems.includes(problem)) this.problems.push(problem);
          } else if (operator === "cs") {
            s.fill = color;
            s.fillLocal = true;
          } else {
            s.stroke = color;
            s.strokeLocal = true;
          }
          break;
        }
        case "sc":
        case "scn":
          s.fill = setColor(s.fill, a);
          break;
        case "SC":
        case "SCN":
          s.stroke = setColor(s.stroke, a);
          break;
      }
    }
  }

  /** Do：フォームなら中を描いて null。画像なら、その辞書と、見えないか（XObject の /OC）を返す（描くのは呼んだ側） */
  private form(name: string | null, resources: PdfDict | null, state: State, depth: number, marks: readonly MarkedContent[], execution: number, op: number): { dict: PdfDict; hidden: boolean } | null {
    if (name === null) return null;
    const entry = asDict(this.doc.resolve(resources?.get("XObject")))?.get(name);
    const stream = this.doc.resolve(entry);
    if (!(stream instanceof PdfStream)) return null;
    const subtype = this.doc.resolve(stream.dict.get("Subtype"));
    if (subtype instanceof PdfName && subtype.name === "Image") {
      const oc = stream.dict.get("OC");
      return { dict: stream.dict, hidden: oc !== undefined && !this.extractor.optional.visible(oc) };
    }
    if (!(subtype instanceof PdfName) || subtype.name !== "Form") return null;
    // XObject の /OC（§8.11.3.3）：/OC の印で囲んだのと同じ
    const oc = stream.dict.get("OC");
    if (oc !== undefined && !this.extractor.optional.visible(oc)) {
      const mark: MarkedContent = { tag: "OC", properties: asDict(this.doc.resolve(oc)), mcid: null, form: this.executions[execution]!.form };
      this.concealed.add(mark);
      marks = [...marks, mark];
    }
    this.drawForm(entry instanceof PdfRef ? entry : null, stream, resources, state, depth, `form XObject ${name}`, marks, { execution, op, name });
    return null;
  }

  /** フォーム（XObject・注釈の外観）を、与えた状態から、その /Matrix を CTM に重ねて描く。 */
  drawForm(
    ref: PdfRef | null,
    stream: PdfStream,
    resources: PdfDict | null,
    state: State,
    depth: number,
    what: string,
    marks: readonly MarkedContent[],
    caller: TextExecution["caller"],
  ): void {
    const key = ref ? `${ref.num} ${ref.gen}` : null;
    const running = key ? this.active.get(key) : undefined;
    if (depth >= MAX_DEPTH || running !== undefined) {
      this.problems.push(`${what} ${depth >= MAX_DEPTH ? "nested too deeply" : "draws itself"}; not read`);
      // 自分自身を描くフォーム：輪になっている実行（そのフォームから、ここまで）は、どこで止めるかが推測
      if (running !== undefined) {
        for (let e = caller?.execution; e !== undefined && e >= running; e = this.executions[e]!.caller?.execution) this.executions[e]!.guessed ??= "a form draws itself";
      }
      return;
    }
    const content = this.extractor.formOps(stream);
    if (typeof content === "string") {
      this.problems.push(`${what} cannot be decoded: ${content}`);
      return;
    }
    // フォームの空間（§8.10.1）：/Matrix × CTM。資源がなければ、呼んだ側のものを使う（PDF 1.1 までの書き方）
    const declared = this.doc.resolve(stream.dict.get("Matrix"));
    const m = (Array.isArray(declared) ? operandMatrix(declared.map((x) => this.doc.resolve(x))) : null) ?? IDENTITY;
    const own = asDict(this.doc.resolve(stream.dict.get("Resources")));
    if (key) this.active.set(key, this.executions.length);
    const inner: State = { ...state, ctm: multiply(m, state.ctm) };
    // 中は /BBox で切り抜かれる（§8.10.1）
    const bbox = box(this.doc, stream.dict.get("BBox"));
    if (bbox) {
      const c = inner.ctm;
      const xs = [bbox[0], bbox[2]].flatMap((x) => [bbox[1], bbox[3]].map((y) => x * c[0] + y * c[2] + c[4]));
      const ys = [bbox[0], bbox[2]].flatMap((x) => [bbox[1], bbox[3]].map((y) => x * c[1] + y * c[3] + c[5]));
      if ([...xs, ...ys].every(Number.isFinite)) inner.clip = intersect(state.clip, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
      // 回した・傾けたフォームの枠は、軸に平行な矩形ではない
      if (!((c[1] === 0 && c[2] === 0) || (c[0] === 0 && c[3] === 0))) {
        inner.clipExact = false;
        const ring = [0, 1, 3, 2].map((k) => [xs[k]!, ys[k]!] as const);
        if (ring.flat().every(Number.isFinite)) inner.clipAreas = overlaid(state.clipAreas, { edges: ring.flatMap((p, k) => [...p, ...ring[(k + 1) % 4]!]), evenOdd: false });
      }
    }
    // 透明グループ（§11.6.6）：中は不透明度 1 から始まり、描いた全体に、呼んだ時点の（塗りの）不透明度が掛かる
    const group = asDict(this.doc.resolve(stream.dict.get("Group")));
    const kind = group ? this.doc.resolve(group.get("S")) : null;
    if (kind instanceof PdfName && kind.name === "Transparency") {
      inner.opacity = state.opacity * state.fillAlpha;
      inner.fillAlpha = inner.strokeAlpha = 1;
    }
    this.execute(content.ops, own ?? resources, ref, depth + 1, inner, marks, stream, caller, content.guessed);
    if (key) this.active.delete(key);
  }

  private missingFont(problem: string): PdfFont {
    if (!this.problems.includes(problem)) this.problems.push(problem);
    return fallbackFont(problem);
  }
}

/** 資源の名前を使わない色（装置の色空間）か */
function nameless(c: Color): boolean {
  return c.resource === null && c.pattern === undefined && (c.space === "DeviceGray" || c.space === "DeviceRGB" || c.space === "DeviceCMYK");
}

/** 命令の被演算子を、比べるための文字列にする（数・名前・配列） */
function operandKey(operands: readonly PdfObject[]): string {
  const one = (o: PdfObject): string => (typeof o === "number" ? String(o) : o instanceof PdfName ? `/${o.name}` : Array.isArray(o) ? `[${o.map(one).join(" ")}]` : "?");
  return operands.map(one).join(" ");
}

const HASH_BITS = new Float64Array(1);
const HASH_WORDS = new Uint32Array(HASH_BITS.buffer);
/** 経路の形の要約（2つの 32 ビットの値） */
function newHash(): [number, number] {
  return [0x811c9dc5, 0x01000193];
}
/** 経路の1点（種類と座標）を、要約に混ぜる */
function mix(h: [number, number], kind: number, x: number, y: number): void {
  for (const v of [kind, x, y]) {
    HASH_BITS[0] = v;
    h[0] = Math.imul(h[0] ^ HASH_WORDS[0]!, 0x01000193) >>> 0;
    h[0] = Math.imul(h[0] ^ HASH_WORDS[1]!, 0x01000193) >>> 0;
    h[1] = (Math.imul(h[1] + HASH_WORDS[1]!, 0x9e3779b1) ^ (HASH_WORDS[0]! >>> 3)) >>> 0;
  }
}

/** 矩形（§7.9.5）。左下・右上の順にそろえる。 */
function box(doc: PdfDocument, o: PdfObject | undefined): [number, number, number, number] | null {
  const v = doc.resolve(o);
  if (!Array.isArray(v) || v.length < 4) return null;
  const n = v.slice(0, 4).map((x) => doc.resolve(x));
  if (!n.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
  const [a, b, c, d] = n as number[];
  return [Math.min(a!, c!), Math.min(b!, d!), Math.max(a!, c!), Math.max(b!, d!)];
}

/** 覚えておく切り抜きの形の数の上限（切り抜きを何万回も重ねる入力で、増え続けない）。越えた分は忘れる：知っている形だけで確かめる */
const MAX_CLIP_AREAS = 32;

function overlaid(areas: readonly ClipArea[], area: ClipArea): readonly ClipArea[] {
  return areas.length < MAX_CLIP_AREAS ? [...areas, area] : areas;
}

/** 2つの切り抜きの範囲の重なり（null は切り抜きなし） */
/** 辺（x0 y0 x1 y1 の並び）が、ちょうど box の4辺（軸に平行な矩形1つ）か */
function rectangle(lines: readonly number[], box: Box): boolean {
  if (lines.length !== 16) return false;
  const sides = [0, 0, 0, 0];
  for (let i = 0; i < 16; i += 4) {
    const [x0, y0, x1, y1] = [lines[i]!, lines[i + 1]!, lines[i + 2]!, lines[i + 3]!];
    const across = Math.min(x0, x1) === box[0] && Math.max(x0, x1) === box[2];
    const up = Math.min(y0, y1) === box[1] && Math.max(y0, y1) === box[3];
    if (y0 === y1 && across && (y0 === box[1] || y0 === box[3])) sides[y0 === box[1] ? 0 : 1]!++;
    else if (x0 === x1 && up && (x0 === box[0] || x0 === box[2])) sides[x0 === box[0] ? 2 : 3]!++;
    else return false;
  }
  // 幅か高さが 0 の矩形（何も見えない切り抜き）は、同じ側に辺が重なる
  return sides.every((n) => n >= 1) || box[0] === box[2] || box[1] === box[3];
}

function intersect(a: Box | null, b: Box): Box {
  return a ? [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])] : b;
}

/** 破線の配列（§8.4.3.6）が、実際に線を切るか（空の配列・すべて 0 は実線） */
function dashed(doc: PdfDocument, o: PdfObject | undefined): boolean {
  const v = doc.resolve(o);
  return Array.isArray(v) && v.some((x) => {
    const n = doc.resolve(x);
    return typeof n === "number" && n > 0;
  });
}

/** ページ木の親から受け継ぐ属性（§7.7.3.4）。 */
export function inherited(doc: PdfDocument, page: PdfDict, key: string): PdfObject | undefined {
  let node: PdfDict | null = page;
  for (let i = 0; i < 64 && node; i++) {
    const v = node.get(key);
    if (v !== undefined) return v;
    node = asDict(doc.resolve(node.get("Parent")));
  }
  return undefined;
}

/** cm・Tm の被演算子（6つの数）を行列に。数が足りない・数でないなら null（その命令は何もしない） */
export function operandMatrix(a: readonly PdfObject[]): Matrix | null {
  if (a.length < 6) return null;
  const m = a.slice(0, 6);
  return m.every((x) => typeof x === "number" && Number.isFinite(x)) ? (m as unknown as Matrix) : null;
}

const number = (o: PdfObject | undefined, fallback: number) => (typeof o === "number" && Number.isFinite(o) ? o : fallback);
const nameOf = (o: PdfObject | undefined) => (o instanceof PdfName ? o.name : null);
const asDict = (o: PdfObject): PdfDict | null => (o instanceof PdfDict ? o : o instanceof PdfStream ? o.dict : null);
