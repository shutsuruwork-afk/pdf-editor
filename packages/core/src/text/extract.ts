// 文字の抽出（§8.4・§9.3・§9.4）。コンテンツストリームを順に実行し、グラフィックス状態・テキスト状態を追って、
// 1字ごとに位置・大きさ・書体・色・描画モードと、元の命令・文字列の中のバイトへの対応を出す。
// フォーム XObject の中（呼んだ時点のグラフィックス状態を受け継ぐ）と、注釈の外観ストリーム
// （§12.5.5。ページの内容の後に、初期の状態から描かれる）も辿る。
// 壊れた入力は寛容に読み、読めなかったことは problems に残す。

import type { PdfDocument } from "../document";
import { PdfError } from "../errors";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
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
  readonly source: TextSource;
  /** 字を囲む印（外側から順に。フォームを呼んだ側の印も含む） */
  readonly marks: readonly MarkedContent[];
}

export interface PageText {
  readonly chars: TextChar[];
  readonly problems: string[];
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
}

/** 初期のグラフィックス状態（§8.4.1）のうち、文字に関わるもの */
function initialState(ctm: Matrix): State {
  return { ctm, font: null, fontSize: 0, charSpacing: 0, wordSpacing: 0, hScale: 1, leading: 0, rise: 0, renderMode: 0, fill: BLACK, stroke: BLACK };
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
  private readonly forms = new Map<string, ContentOp[] | string>();

  readonly maxOperations: number;

  constructor(
    private readonly doc: PdfDocument,
    options: TextExtractorOptions = {},
  ) {
    this.fonts = new FontLoader(doc);
    this.maxOperations = options.maxOperations ?? MAX_OPS;
  }

  /** ページ（getPages の辞書）の文字。 */
  page(page: PdfDict): PageText {
    const run = new Run(this.doc, this);
    const content = pageContent(this.doc, page);
    for (const part of content.parts) if (part.error) run.problems.push(`content stream cannot be decoded: ${part.error}`);
    const resources = asDict(this.doc.resolve(inherited(this.doc, page, "Resources")));
    run.execute(parseContent(content.data), resources, null, 0, initialState(IDENTITY), []);
    this.annotations(run, page);
    return { chars: run.chars, problems: run.problems };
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
      run.drawForm(appearance instanceof PdfRef ? appearance : null, resolved, defaults, initialState(a), 0, "annotation appearance", []);
      run.annotation = null;
      run.inAnnotation = false;
    }
  }

  /** フォーム XObject の命令の列（同じフォームは一度だけ読む）。読めなければ理由。 */
  formOps(ref: PdfRef | null, stream: PdfStream): ContentOp[] | string {
    const key = ref ? `${ref.num} ${ref.gen}` : null;
    const cached = key ? this.forms.get(key) : undefined;
    if (cached) return cached;
    let ops: ContentOp[] | string;
    try {
      ops = parseContent(this.doc.decodeStream(stream));
    } catch (e) {
      if (!(e instanceof PdfError)) throw e;
      ops = e.message;
    }
    if (key) this.forms.set(key, ops);
    return ops;
  }
}

class Run {
  readonly chars: TextChar[] = [];
  readonly problems: string[] = [];
  /** 今描いている注釈 */
  annotation: PdfRef | null = null;
  inAnnotation = false;
  private ops = 0;
  private stopped = false;
  private readonly active = new Set<string>();

  constructor(
    private readonly doc: PdfDocument,
    private readonly extractor: TextExtractor,
  ) {}

  /**
   * 命令の列を、与えた状態から実行する（状態は写して使い、呼んだ側のものは変えない）。marks は呼んだ側の印で、
   * この列の EMC はそれを閉じない（印の入れ子はコンテンツごとに閉じる。§14.6）。
   */
  execute(ops: ContentOp[], resources: PdfDict | null, form: PdfRef | null, depth: number, initial: State, outer: readonly MarkedContent[]): void {
    const stack: State[] = [];
    let marks = outer;
    let s: State = { ...initial };
    let tm: Matrix = IDENTITY;
    let tlm: Matrix = IDENTITY;
    const fonts = asDict(this.doc.resolve(resources?.get("Font")));

    const show = (bytes: Uint8Array, op: number, element: number) => {
      const font = s.font ?? this.missingFont("text shown before any font is set");
      const fs = s.fontSize;
      const vertical = font.vertical;
      let at = 0;
      for (const g of font.decode(bytes)) {
        const trm = multiply([fs * s.hScale, 0, 0, fs, 0, s.rise], multiply(tm, s.ctm));
        const spacing = s.charSpacing + (g.space ? s.wordSpacing : 0);
        let tx = 0;
        let ty = 0;
        if (vertical) ty = ((g.vertical?.w1 ?? -1000) / 1000) * fs + spacing;
        else tx = (g.width * font.fontMatrix[0]! * fs + spacing) * s.hScale;
        const m = multiply(tm, s.ctm);
        const advance: [number, number] = [tx * m[0] + ty * m[2], tx * m[1] + ty * m[3]];
        if (this.chars.length < MAX_CHARS) {
          this.chars.push({
            text: g.unicode,
            glyph: g,
            font,
            fontSize: fs,
            matrix: trm,
            advance,
            renderMode: s.renderMode,
            fill: s.fill,
            stroke: s.stroke,
            source: { form, annotation: this.annotation, fromAnnotation: this.inAnnotation, op, element, start: at, end: at + g.length },
            marks,
          });
        } else if (!this.stopped) {
          this.stopped = true;
          this.problems.push(`more than ${MAX_CHARS} characters; the rest is not read`);
        }
        at += g.length;
        tm = multiply([1, 0, 0, 1, tx, ty], tm);
      }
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
          tm = tlm = IDENTITY;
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
          tlm = tm = multiply([1, 0, 0, 1, tx, ty], tlm);
          break;
        }
        case "Tm": {
          const m = matrix(a);
          if (m) tlm = tm = m;
          break;
        }
        case "T*":
          tlm = tm = multiply([1, 0, 0, 1, 0, -s.leading], tlm);
          break;
        case "Tj":
          if (a[0] instanceof PdfString) show(a[0].bytes, i, 0);
          break;
        case "'":
        case '"': {
          if (operator === '"') {
            s.wordSpacing = number(a[0], s.wordSpacing);
            s.charSpacing = number(a[1], s.charSpacing);
          }
          tlm = tm = multiply([1, 0, 0, 1, 0, -s.leading], tlm);
          const str = a[operator === "'" ? 0 : 2];
          if (str instanceof PdfString) show(str.bytes, i, 0);
          break;
        }
        case "TJ": {
          const items = Array.isArray(a[0]) ? a[0] : [];
          items.forEach((item, element) => {
            if (item instanceof PdfString) show(item.bytes, i, element);
            else if (typeof item === "number") {
              const adjust = (-item / 1000) * s.fontSize;
              tm = (s.font?.vertical ?? false) ? multiply([1, 0, 0, 1, 0, adjust], tm) : multiply([1, 0, 0, 1, adjust * s.hScale, 0], tm);
            }
          });
          break;
        }
        case "gs": {
          const gs = asDict(this.doc.resolve(asDict(this.doc.resolve(resources?.get("ExtGState")))?.get(nameOf(a[0]) ?? "")));
          const f = gs ? this.doc.resolve(gs.get("Font")) : null;
          if (Array.isArray(f) && f.length >= 2) {
            s.font = this.extractor.fonts.load(f[0]!);
            s.fontSize = number(this.doc.resolve(f[1]!), s.fontSize);
          }
          break;
        }
        case "Do":
          this.form(nameOf(a[0]), resources, s, depth, marks);
          break;
        case "BMC":
        case "BDC": {
          let properties: PdfDict | null = null;
          if (operator === "BDC") {
            const p = a[1] instanceof PdfName ? asDict(this.doc.resolve(asDict(this.doc.resolve(resources?.get("Properties")))?.get(a[1].name))) : null;
            properties = a[1] instanceof PdfDict ? a[1] : p;
          }
          const mcid = properties ? this.doc.resolve(properties.get("MCID")) : undefined;
          const mark = { tag: nameOf(a[0]) ?? "", properties, mcid: typeof mcid === "number" && Number.isInteger(mcid) ? mcid : null, form };
          marks = [...marks, mark];
          break;
        }
        case "EMC":
          if (marks.length > outer.length) marks = marks.slice(0, -1);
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

  private form(name: string | null, resources: PdfDict | null, state: State, depth: number, marks: readonly MarkedContent[]): void {
    if (name === null) return;
    const entry = asDict(this.doc.resolve(resources?.get("XObject")))?.get(name);
    const stream = this.doc.resolve(entry);
    if (!(stream instanceof PdfStream)) return;
    const subtype = this.doc.resolve(stream.dict.get("Subtype"));
    if (!(subtype instanceof PdfName) || subtype.name !== "Form") return;
    this.drawForm(entry instanceof PdfRef ? entry : null, stream, resources, state, depth, `form XObject ${name}`, marks);
  }

  /** フォーム（XObject・注釈の外観）を、与えた状態から、その /Matrix を CTM に重ねて描く。 */
  drawForm(ref: PdfRef | null, stream: PdfStream, resources: PdfDict | null, state: State, depth: number, what: string, marks: readonly MarkedContent[]): void {
    const key = ref ? `${ref.num} ${ref.gen}` : null;
    if (depth >= MAX_DEPTH || (key && this.active.has(key))) {
      this.problems.push(`${what} ${depth >= MAX_DEPTH ? "nested too deeply" : "draws itself"}; not read`);
      return;
    }
    const ops = this.extractor.formOps(ref, stream);
    if (typeof ops === "string") {
      this.problems.push(`${what} cannot be decoded: ${ops}`);
      return;
    }
    // フォームの空間（§8.10.1）：/Matrix × CTM。資源がなければ、呼んだ側のものを使う（PDF 1.1 までの書き方）
    const declared = this.doc.resolve(stream.dict.get("Matrix"));
    const m = (Array.isArray(declared) ? matrix(declared.map((x) => this.doc.resolve(x))) : null) ?? IDENTITY;
    const own = asDict(this.doc.resolve(stream.dict.get("Resources")));
    if (key) this.active.add(key);
    this.execute(ops, own ?? resources, ref, depth + 1, { ...state, ctm: multiply(m, state.ctm) }, marks);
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
