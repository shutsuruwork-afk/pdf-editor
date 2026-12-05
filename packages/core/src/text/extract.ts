// 文字の抽出（§8.4・§9.3・§9.4）。コンテンツストリームを順に実行し、グラフィックス状態・テキスト状態を追って、
// 1字ごとに位置・大きさ・書体・色・描画モードと、元の命令・文字列の中のバイトへの対応を出す。
// フォーム XObject の中（呼んだ時点のグラフィックス状態を受け継ぐ）と、注釈の外観ストリーム
// （§12.5.5。ページの内容の後に、初期の状態から描かれる）も辿る。
// 壊れた入力は寛容に読み、読めなかったことは problems に残す。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
import { OptionalContent } from "../content/optional";
import { pageContent } from "../content/page";
import { parseContent, type ContentOp } from "../content/parse";
import { FontLoader, fallbackFont, type FontGlyph, type PdfFont } from "../font/font";
import { BLACK, deviceColor, selectColorSpace, setColor, type Color } from "./color";

export type Matrix = readonly [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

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
  /**
   * 内容を推測で読んだときの理由：データが形式に合わない（または読めずに空として扱った）、フォームが自分自身を
   * 描く（ここでは描かずに止めた）。読み方は実装ごとに違うので、この内容を書き直すと、ほかの実装での見え方が変わりうる。
   */
  readonly guessed: string | null;
}

export interface PageText {
  readonly chars: TextChar[];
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
}

/** 初期のグラフィックス状態（§8.4.1）のうち、文字に関わるもの */
function initialState(ctm: Matrix): State {
  return { ctm, font: null, fontSize: 0, charSpacing: 0, wordSpacing: 0, hScale: 1, leading: 0, rise: 0, renderMode: 0, fill: BLACK, stroke: BLACK, fillAlpha: 1, strokeAlpha: 1, opacity: 1 };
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
    const run = new Run(this.doc, this);
    const content = pageContent(this.doc, page);
    for (const part of content.parts) if (part.error) run.problems.push(`content stream cannot be decoded: ${part.error}`);
    const doubt = content.parts.find((part) => part.error ?? part.guessed);
    const resources = asDict(this.doc.resolve(inherited(this.doc, page, "Resources")));
    run.execute(parseContent(content.data), resources, null, 0, initialState(IDENTITY), [], null, null, doubt?.error ?? doubt?.guessed ?? null);
    this.annotations(run, page);
    return { chars: run.chars, runs: run.runs, executions: run.executions, complete: !run.stopped, problems: run.problems };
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
      const m = (Array.isArray(declared) ? matrix(declared.map((x) => this.doc.resolve(x))) : null) ?? IDENTITY;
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
      run.annotation = item instanceof PdfRef ? item : null;
      run.inAnnotation = true;
      run.drawForm(appearance instanceof PdfRef ? appearance : null, resolved, defaults, initialState(a), 0, "annotation appearance", [], null);
      run.annotation = null;
      run.inAnnotation = false;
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
  readonly runs: TextRun[] = [];
  readonly executions: { -readonly [K in keyof TextExecution]: TextExecution[K] }[] = [];
  readonly problems: string[] = [];
  /** 今描いている注釈 */
  annotation: PdfRef | null = null;
  inAnnotation = false;
  /** 上限で打ち切った */
  stopped = false;
  private ops = 0;
  private segments = 0;
  /** 表示されない任意コンテンツの印 */
  private readonly concealed = new WeakSet<MarkedContent>();
  /** 実行中のフォーム（"番号 世代"）→ その実行の番号 */
  private readonly active = new Map<string, number>();

  constructor(
    private readonly doc: PdfDocument,
    private readonly extractor: TextExtractor,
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
    const execution = this.executions.length;
    this.executions.push({ caller, form, stream, resources, fromAnnotation: this.inAnnotation, guessed });
    // 行の行列（Tlm）と、そこからのペンの変位。文字の行列 Tm は、変位 × 行の行列（§9.4.2）
    let tlm: Matrix = IDENTITY;
    let px = 0;
    let py = 0;
    let segment = this.segments++;
    const moveLine = (m: Matrix) => {
      tlm = m;
      px = py = 0;
      segment = this.segments++;
    };
    const fonts = asDict(this.doc.resolve(resources?.get("Font")));

    /** 文字を描く命令の1回の実行。items は文字列（element は TJ の配列の中の番号）と、TJ の数 */
    const show = (op: number, items: readonly (readonly [Uint8Array, number] | number)[]) => {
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
        start: [px, py] as const,
        end: [px, py] as readonly [number, number],
        first,
        count: 0,
      };
      for (const item of items) {
        if (typeof item === "number") {
          const [tx, ty] = adjustAdvance(item, font.vertical, fs, s.hScale);
          px += tx;
          py += ty;
          continue;
        }
        const [bytes, element] = item;
        let at = 0;
        for (const g of font.decode(bytes)) {
          const [tx, ty] = glyphAdvance(g, font, fs, s.charSpacing, s.wordSpacing, s.hScale);
          if (this.chars.length < MAX_CHARS) {
            this.chars.push({
              text: g.unicode,
              glyph: g,
              font,
              fontSize: fs,
              matrix: multiply([fs * s.hScale, 0, 0, fs, px, py + s.rise], base),
              advance: [tx * base[0] + ty * base[2], tx * base[1] + ty * base[3]],
              renderMode: s.renderMode,
              fill: s.fill,
              stroke: s.stroke,
              fillAlpha: run.fillAlpha,
              strokeAlpha: run.strokeAlpha,
              hidden,
              source: { form, annotation: this.annotation, fromAnnotation: this.inAnnotation, op, element, start: at, end: at + g.length },
              marks,
              run,
              pen: [px, py],
            });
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
      this.runs.push(run);
    };

    for (let i = 0; i < ops.length && !this.stopped; i++) {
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
          const m = matrix(a);
          if (m) s.ctm = multiply(m, s.ctm);
          break;
        }
        case "BT":
          moveLine(IDENTITY);
          break;
        case "Tc": s.charSpacing = number(a[0], s.charSpacing); break;
        case "Tw": s.wordSpacing = number(a[0], s.wordSpacing); break;
        case "Tz": s.hScale = number(a[0], s.hScale * 100) / 100; break;
        case "TL": s.leading = number(a[0], s.leading); break;
        case "Ts": s.rise = number(a[0], s.rise); break;
        case "Tr": s.renderMode = number(a[0], s.renderMode); break;
        case "Tf": {
          const fontName = a[0] instanceof PdfName ? a[0].name : null;
          s.fontSize = number(a[1], s.fontSize);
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
          break;
        }
        case "Tm": {
          const m = matrix(a);
          if (m) moveLine(m);
          break;
        }
        case "T*":
          moveLine(multiply([1, 0, 0, 1, 0, -s.leading], tlm));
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
          const gs = asDict(this.doc.resolve(asDict(this.doc.resolve(resources?.get("ExtGState")))?.get(nameOf(a[0]) ?? "")));
          const f = gs ? this.doc.resolve(gs.get("Font")) : null;
          if (Array.isArray(f) && f.length >= 2) {
            s.font = this.extractor.fonts.load(f[0]!);
            s.fontSize = number(this.doc.resolve(f[1]!), s.fontSize);
          }
          if (gs) {
            const alpha = (v: PdfObject | undefined, current: number) => {
              const n = this.doc.resolve(v);
              return typeof n === "number" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : current;
            };
            s.fillAlpha = alpha(gs.get("ca"), s.fillAlpha);
            s.strokeAlpha = alpha(gs.get("CA"), s.strokeAlpha);
          }
          break;
        }
        case "Do":
          this.form(nameOf(a[0]), resources, s, depth, marks, execution, i);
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
          break;
        case "G":
        case "RG":
        case "K":
          s.stroke = deviceColor(operator, a);
          break;
        case "cs":
        case "CS": {
          const name = nameOf(a[0]);
          const color = name !== null ? selectColorSpace(this.doc, resources, name) : null;
          if (!color) {
            const problem = `color space ${name ?? "(no name)"} is not in the resources`;
            if (!this.problems.includes(problem)) this.problems.push(problem);
          } else if (operator === "cs") s.fill = color;
          else s.stroke = color;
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

  private form(name: string | null, resources: PdfDict | null, state: State, depth: number, marks: readonly MarkedContent[], execution: number, op: number): void {
    if (name === null) return;
    const entry = asDict(this.doc.resolve(resources?.get("XObject")))?.get(name);
    const stream = this.doc.resolve(entry);
    if (!(stream instanceof PdfStream)) return;
    const subtype = this.doc.resolve(stream.dict.get("Subtype"));
    if (!(subtype instanceof PdfName) || subtype.name !== "Form") return;
    // XObject の /OC（§8.11.3.3）：/OC の印で囲んだのと同じ
    const oc = stream.dict.get("OC");
    if (oc !== undefined && !this.extractor.optional.visible(oc)) {
      const mark: MarkedContent = { tag: "OC", properties: asDict(this.doc.resolve(oc)), mcid: null, form: this.executions[execution]!.form };
      this.concealed.add(mark);
      marks = [...marks, mark];
    }
    this.drawForm(entry instanceof PdfRef ? entry : null, stream, resources, state, depth, `form XObject ${name}`, marks, { execution, op, name });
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
    const m = (Array.isArray(declared) ? matrix(declared.map((x) => this.doc.resolve(x))) : null) ?? IDENTITY;
    const own = asDict(this.doc.resolve(stream.dict.get("Resources")));
    if (key) this.active.set(key, this.executions.length);
    const inner: State = { ...state, ctm: multiply(m, state.ctm) };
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

/** 矩形（§7.9.5）。左下・右上の順にそろえる。 */
function box(doc: PdfDocument, o: PdfObject | undefined): [number, number, number, number] | null {
  const v = doc.resolve(o);
  if (!Array.isArray(v) || v.length < 4) return null;
  const n = v.slice(0, 4).map((x) => doc.resolve(x));
  if (!n.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
  const [a, b, c, d] = n as number[];
  return [Math.min(a!, c!), Math.min(b!, d!), Math.max(a!, c!), Math.max(b!, d!)];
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

function matrix(a: readonly PdfObject[]): Matrix | null {
  if (a.length < 6) return null;
  const m = a.slice(0, 6);
  return m.every((x) => typeof x === "number" && Number.isFinite(x)) ? (m as unknown as Matrix) : null;
}

const number = (o: PdfObject | undefined, fallback: number) => (typeof o === "number" && Number.isFinite(o) ? o : fallback);
const nameOf = (o: PdfObject | undefined) => (o instanceof PdfName ? o.name : null);
const asDict = (o: PdfObject): PdfDict | null => (o instanceof PdfDict ? o : o instanceof PdfStream ? o.dict : null);
