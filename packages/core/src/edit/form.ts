// 記入欄（ISO 32000-2 §12.7 対話フォーム）を読み、値を入れる。人の画面と AI の入口が同じ判定を使う。
// 値（/V）を入れたら、ほかのソフトでも同じに見えるよう、欄の外観（/AP）をここで作る（/NeedAppearances に頼らない）。
// 書けない字・選べない値・読み取り専用・署名欄は、文書を変えずに断る（理由を返す）。
import type { PdfDocument } from "../document";
import { parseContent, writeContent, type ContentOp } from "../content";
import { loadFont, type PdfFont } from "../font/font";
import { PdfDict, PdfName, PdfRef, PdfStream, PdfString, textStringOf, type PdfObject } from "../objects";
import { textString } from "../privacy/report";
import { FontEncoder } from "./encode";
import { writeByteUnicode } from "./composite-codes";
import { writeType3Glyph } from "../font/type3";
import type { GlyphOutline } from "../font/outline";
import { deflate } from "../filters";
import type { Change } from "./editor";
import type { TextLine } from "../text/layout";

export type FieldKind = "text" | "checkbox" | "radio" | "choice" | "button" | "signature";

/** 欄を表示する一つの場所（Widget 注釈） */
export interface FieldWidget {
  /** ページの番号（0 から）。どのページにも置かれていなければ null */
  readonly page: number | null;
  /** ユーザー空間の [x0, y0, x1, y1] */
  readonly rect: readonly [number, number, number, number];
  /** 押す欄（チェック・ラジオ）で、この場所が選ばれたときの状態の名前 */
  readonly on?: string;
}

export interface FieldOption {
  /** 値として入れるもの（選択肢の書き出し値・押す欄の状態の名前） */
  readonly value: string;
  /** 見せる名前（選択肢の表示名・押す欄の /Opt の書き出し値） */
  readonly label: string;
}

/** 入れられない理由 */
export type FillRefusal =
  | "missing" // その名前の欄がない
  | "readonly" // 読み取り専用（/Ff の ReadOnly）
  | "signature-field" // 署名欄（署名は、記入とは別の操作）
  | "button" // 押しボタン（値がない）
  | "permission" // 文書の権限で記入が許されていない
  | "xfa" // 動的な XFA フォーム（欄の中身が別の記述にあり、こちらの欄では表示が変わらない）
  | "value" // 値の型が欄に合わない（チェックに文字列以外など）
  | "option" // 選択肢・状態にない値
  | "length" // /MaxLen を超える
  | "lines" // 1行の欄に改行
  | "font" // 欄の書体で書けない字がある
  | "appearance"; // 欄の外観を作れない（書体・押す欄の状態の外観がない）

export class FillError extends Error {
  constructor(
    readonly reason: FillRefusal,
    readonly detail?: string,
    /** 書けない字（"font"）を補う書体の、まだ渡されていないもの（FormGlyphs の wanted。渡せば書ける） */
    readonly wanted?: readonly string[],
  ) {
    super(`cannot fill the field: ${reason}${detail ? ` (${detail})` : ""}`);
  }
}

/**
 * 欄の書体で書けない字を補う字形（編集器の同梱の書体：DocumentEditor.fill）。字形と書体の名前、補う書体がまだ渡されて
 * いなければ、その書体（の部分）の名前（wanted）、補えなければ null
 */
export type FormGlyphs = (ch: string) => { readonly outline: GlyphOutline; readonly typeface: string } | { readonly wanted: string } | null;

/** 補った字と、その書体（知らせる） */
export type FormFallback = ReadonlyMap<string, string>;

export interface FormField {
  /** 完全な名前（§12.7.4.2：親の部分名を "." でつないだもの）。入れるときはこの名前で指す */
  readonly name: string;
  readonly kind: FieldKind;
  /** 人に見せる名前（/TU）。なければ null */
  readonly label: string | null;
  /**
   * 今の値。文字・一つ選ぶ選択：文字列（空なら ""）。複数選べる選択：文字列の配列。チェック：入っているか。
   * ラジオ：選んだ状態の名前（なければ null）
   */
  readonly value: string | readonly string[] | boolean | null;
  /** 選べる値（選択・ラジオ・チェックの入った状態） */
  readonly options?: readonly FieldOption[];
  readonly readOnly: boolean;
  readonly required: boolean;
  /** 文字の欄：複数行を入れられる */
  readonly multiline?: boolean;
  /** 文字の欄：入れられる字数の上限 */
  readonly maxLength?: number;
  /** 選択：一覧にない文字も入れられる（編集できる組み合わせボックス） */
  readonly editable?: boolean;
  /** 選択：複数を選べる */
  readonly multiple?: boolean;
  /** 値を変えると動く書式・計算の指示（JavaScript）がある。ここでは動かさない（ほかの欄の計算は変わらない） */
  readonly scripted: boolean;
  readonly widgets: readonly FieldWidget[];
  /** 入れられないなら、その理由。入れられるなら null */
  readonly refusal: FillRefusal | null;
}

export interface FormReading {
  readonly fields: readonly FormField[];
  /** XFA：none（ない）、static（AcroForm の欄も持つ。入れたら XFA の記述を外す）、dynamic（入れられない） */
  readonly xfa: "none" | "static" | "dynamic";
}

/** 入れる値：文字の欄・一つ選ぶ選択・ラジオは文字列、チェックは真偽（または入った状態の名前）、複数選べる選択は配列 */
export type FieldValue = string | boolean | readonly string[];

// §12.7.4.1 表 227・§12.7.5.2.2 表 229・§12.7.5.3 表 231・§12.7.5.4 表 233
const READ_ONLY = 1, REQUIRED = 2;
const MULTILINE = 1 << 12, PASSWORD = 1 << 13, NO_TOGGLE_OFF = 1 << 14, RADIO = 1 << 15, PUSH = 1 << 16;
const COMBO = 1 << 17, EDIT = 1 << 18, FILE_SELECT = 1 << 20, MULTI_SELECT = 1 << 21, COMB = 1 << 24;
/** 欄の縁から字までの余白（縁の太さに足す。多くのソフトと同じ 2） */
const INSET = 2;
/** 選んだ項目の地の色（一覧の欄） */
const SELECTED: readonly number[] = [0.6, 0.75, 0.875];

interface Node {
  readonly dict: PdfDict;
  readonly ref: PdfRef | null;
  readonly parent: Node | null;
  readonly name: string;
}

interface Terminal {
  readonly node: Node;
  /** 表示の場所。node は、その場所の書体・そろえを受け継ぐ欄の辞書（同じ名前の欄を束ねると、場所ごとに違う） */
  readonly widgets: readonly { readonly dict: PdfDict; readonly ref: PdfRef | null; readonly page: number | null; readonly node: Node }[];
  /** 値を持つ辞書：node と、同じ名前のほかの欄 */
  readonly nodes: readonly Node[];
}

function resolve<T>(doc: PdfDocument, raw: PdfObject | undefined, type: new (...a: never[]) => T): T | null {
  const v = doc.resolve(raw);
  return v instanceof type ? v : null;
}

function nameOf(doc: PdfDocument, raw: PdfObject | undefined): string | null {
  return resolve(doc, raw, PdfName)?.name ?? null;
}

function textOf(doc: PdfDocument, raw: PdfObject | undefined): string | null {
  const s = resolve(doc, raw, PdfString);
  return s ? textString(s) : null;
}

function numberOf(doc: PdfDocument, raw: PdfObject | undefined): number | null {
  const v = doc.resolve(raw);
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** 親から受け継ぐ値（§12.7.4.1 表 226：FT・Ff・V・DV、§12.7.4.3：DA・Q・MaxLen） */
function inheritedOf(node: Node, key: string): PdfObject | undefined {
  for (let n: Node | null = node; n; n = n.parent) {
    const v = n.dict.get(key);
    if (v !== undefined) return v;
  }
  return undefined;
}

function rectOf(doc: PdfDocument, dict: PdfDict): [number, number, number, number] | null {
  const raw = doc.resolve(dict.get("Rect"));
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const v = raw.map((x) => doc.resolve(x));
  if (!v.every((x): x is number => typeof x === "number" && Number.isFinite(x))) return null;
  return [Math.min(v[0]!, v[2]!), Math.min(v[1]!, v[3]!), Math.max(v[0]!, v[2]!), Math.max(v[1]!, v[3]!)];
}

/** 欄の木を辿る：子に部分名（/T）があれば欄、なければ表示の場所（Widget）。参照の輪・深すぎる木は辿らない */
function terminals(doc: PdfDocument): { list: Terminal[]; form: PdfDict | null } {
  const form = resolve(doc, doc.catalog?.get("AcroForm"), PdfDict);
  const list: Terminal[] = [];
  if (!form) return { list, form };
  const pageOf = new Map<string, number>();
  doc.getPages().forEach((p, i) => {
    const annots = doc.resolve(p.dict.get("Annots"));
    for (const a of Array.isArray(annots) ? annots : []) if (a instanceof PdfRef && !pageOf.has(`${a.num} ${a.gen}`)) pageOf.set(`${a.num} ${a.gen}`, i);
  });
  const where = (ref: PdfRef | null) => (ref ? pageOf.get(`${ref.num} ${ref.gen}`) ?? null : null);
  const seen = new Set<PdfDict>();
  const visit = (raw: PdfObject | undefined, parent: Node | null, depth: number) => {
    const dict = resolve(doc, raw, PdfDict);
    if (!dict || seen.has(dict) || depth > 64) return;
    seen.add(dict);
    const ref = raw instanceof PdfRef ? raw : null;
    const part = textOf(doc, dict.get("T"));
    const name = part === null ? parent?.name ?? "" : parent?.name ? `${parent.name}.${part}` : part;
    const node: Node = { dict, ref, parent, name };
    const kids = doc.resolve(dict.get("Kids"));
    const children = (Array.isArray(kids) ? kids : []).map((k) => ({ raw: k, dict: resolve(doc, k, PdfDict) })).filter((k) => k.dict && !seen.has(k.dict));
    // 子がみな部分名を持たない（表示の場所）か、子がない：この辞書が一つの欄
    if (children.every((k) => k.dict!.get("T") === undefined)) {
      const widgets = children.length
        ? children.map((k) => ({ dict: k.dict!, ref: k.raw instanceof PdfRef ? k.raw : null, page: where(k.raw instanceof PdfRef ? k.raw : null), node }))
        : [{ dict, ref, page: where(ref), node }];
      for (const w of widgets) seen.add(w.dict);
      list.push({ node, widgets, nodes: [node] });
      return;
    }
    for (const k of children) visit(k.raw, node, depth + 1);
  };
  const fields = doc.resolve(form.get("Fields"));
  for (const f of Array.isArray(fields) ? fields : []) visit(f, null, 0);
  return { list: joined(doc, list), form };
}

/**
 * 完全な名前と種類が同じ欄は、同じ1つの欄の別の表示（§12.7.4.2：同じ値を持つ）：最初の欄に束ねる。束ねないと、記入が最初の
 * 欄にしか入らず、ほかの場所に前の値が残る。名前のない欄は、同じ欄とは言えないので束ねない
 */
function joined(doc: PdfDocument, list: readonly Terminal[]): Terminal[] {
  const out = new Map<string | Terminal, Terminal>();
  for (const t of list) {
    const kind = kindOf(doc, t);
    const shared = t.node.name !== "" && (kind === "text" || kind === "choice" || kind === "checkbox" || kind === "radio");
    const key = shared ? `${kind} ${t.node.name}` : t;
    const first = out.get(key);
    out.set(key, first ? { node: first.node, widgets: [...first.widgets, ...t.widgets], nodes: [...first.nodes, ...t.nodes] } : t);
  }
  return [...out.values()];
}

function kindOf(doc: PdfDocument, t: Terminal): FieldKind | null {
  const type = nameOf(doc, inheritedOf(t.node, "FT"));
  const ff = numberOf(doc, inheritedOf(t.node, "Ff")) ?? 0;
  switch (type) {
    case "Tx": return "text";
    case "Ch": return "choice";
    case "Sig": return "signature";
    case "Btn": return ff & PUSH ? "button" : ff & RADIO ? "radio" : "checkbox";
    default: return null;
  }
}

/** 押す欄の、この場所の「入った」状態の名前（/AP /N の Off 以外の鍵） */
function onState(doc: PdfDocument, widget: PdfDict): string | null {
  const n = resolve(doc, resolve(doc, widget.get("AP"), PdfDict)?.get("N"), PdfDict);
  if (!n) return null;
  for (const key of n.map.keys()) if (key !== "Off") return key;
  return null;
}

/** 選択の欄の /Opt：書き出し値と表示名 */
function choiceOptions(doc: PdfDocument, node: Node): FieldOption[] {
  const raw = doc.resolve(inheritedOf(node, "Opt"));
  const out: FieldOption[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const v = doc.resolve(item);
    if (Array.isArray(v) && v.length >= 2) {
      const value = textOf(doc, v[0]), label = textOf(doc, v[1]);
      if (value !== null) out.push({ value, label: label ?? value });
    } else {
      const s = textOf(doc, v);
      if (s !== null) out.push({ value: s, label: s });
    }
  }
  return out;
}

/** 欄の値：同じ名前の欄を束ねていれば、値の入っている最初のもの */
function currentValue(doc: PdfDocument, t: Terminal, kind: FieldKind): FormField["value"] {
  const values = t.nodes.map((n) => valueOf(doc, n, kind));
  return values.find((v) => (Array.isArray(v) ? v.length > 0 : !!v)) ?? values[0]!;
}

function valueOf(doc: PdfDocument, node: Node, kind: FieldKind): FormField["value"] {
  const v = doc.resolve(inheritedOf(node, "V"));
  switch (kind) {
    case "text": return v instanceof PdfString ? textString(v) ?? "" : "";
    case "choice": {
      if (Array.isArray(v)) return v.map((x) => textOf(doc, x)).filter((x): x is string => x !== null);
      return v instanceof PdfString ? textString(v) ?? "" : "";
    }
    case "checkbox": return v instanceof PdfName && v.name !== "Off";
    case "radio": return v instanceof PdfName && v.name !== "Off" ? v.name : null;
    default: return null;
  }
}

function scriptedField(doc: PdfDocument, t: Terminal): boolean {
  if (t.nodes.some((n) => inheritedOf(n, "AA") !== undefined)) return true;
  return t.widgets.some((w) => w.dict.get("AA") !== undefined || resolve(doc, w.dict.get("A"), PdfDict) !== null);
}

/** XFA の種類：AcroForm の欄を持たない、または文書が描き方を XFA に任せる（NeedsRendering）なら動的 */
function xfaOf(doc: PdfDocument, form: PdfDict | null, count: number): FormReading["xfa"] {
  if (!form || form.get("XFA") === undefined) return "none";
  return count === 0 || doc.resolve(doc.catalog?.get("NeedsRendering")) === true ? "dynamic" : "static";
}

/**
 * 文書として記入を許すか（権限：§7.6.4.2 表 22 のビット 6 か 9）。署名のある文書は、ほかの編集と同じく使う側が
 * 人に確かめる（src/signature.ts）ので、ここでは断らない
 */
function documentRefusal(doc: PdfDocument, xfa: FormReading["xfa"]): FillRefusal | null {
  if (doc.needsPassword || doc.securityError || (doc.isEncrypted && !(doc.security?.allows(6) || doc.security?.allows(9)))) return "permission";
  if (xfa === "dynamic") return "xfa";
  return null;
}

function describe(doc: PdfDocument, t: Terminal, kind: FieldKind, refusal: FillRefusal | null): FormField {
  const ff = numberOf(doc, inheritedOf(t.node, "Ff")) ?? 0;
  const widgets: FieldWidget[] = [];
  for (const w of t.widgets) {
    const rect = rectOf(doc, w.dict);
    if (!rect) continue;
    const on = kind === "checkbox" || kind === "radio" ? onState(doc, w.dict) : null;
    widgets.push({ page: w.page, rect, ...(on ? { on } : {}) });
  }
  let options: FieldOption[] | undefined;
  if (kind === "choice") options = choiceOptions(doc, t.node);
  if (kind === "checkbox" || kind === "radio") {
    const opt = doc.resolve(inheritedOf(t.node, "Opt"));
    const labels = Array.isArray(opt) ? opt.map((x) => textOf(doc, x)) : [];
    const seen = new Set<string>();
    options = [];
    t.widgets.forEach((w, i) => {
      const on = onState(doc, w.dict);
      if (!on || seen.has(on)) return;
      seen.add(on);
      options!.push({ value: on, label: labels[i] ?? on });
    });
  }
  const own: FillRefusal | null =
    kind === "signature" ? "signature-field" : kind === "button" ? "button" : ff & READ_ONLY ? "readonly" : null;
  const maxLength = kind === "text" ? numberOf(doc, inheritedOf(t.node, "MaxLen")) : null;
  return {
    name: t.node.name,
    kind,
    label: textOf(doc, inheritedOf(t.node, "TU")),
    value: currentValue(doc, t, kind),
    ...(options ? { options } : {}),
    readOnly: (ff & READ_ONLY) !== 0,
    required: (ff & REQUIRED) !== 0,
    ...(kind === "text" ? { multiline: (ff & MULTILINE) !== 0 } : {}),
    // 0 は、上限なし（閲覧ソフトと同じ読み方。0 字しか入らない欄では、入れられない）
    ...(maxLength !== null && maxLength >= 1 ? { maxLength: Math.floor(maxLength) } : {}),
    ...(kind === "choice" ? { editable: (ff & COMBO) !== 0 && (ff & EDIT) !== 0, multiple: (ff & MULTI_SELECT) !== 0 } : {}),
    scripted: scriptedField(doc, t),
    widgets,
    refusal: own ?? refusal ?? (kind === "text" && ff & FILE_SELECT ? "readonly" : null),
  };
}

/** 文書の記入欄をすべて読む（欄の木の順） */
export function readForm(doc: PdfDocument): FormReading {
  const { list, form } = terminals(doc);
  const xfa = xfaOf(doc, form, list.length);
  const refusal = documentRefusal(doc, xfa);
  const fields: FormField[] = [];
  for (const t of list) {
    const kind = kindOf(doc, t);
    if (kind) fields.push(describe(doc, t, kind, refusal));
  }
  return { fields, xfa };
}

// ---- 外観を作る ---------------------------------------------------------------

interface Appearance {
  readonly fontName: string;
  readonly fontRef: PdfObject;
  readonly font: PdfFont;
  /** 0 は自動 */
  readonly size: number;
  /** 字の色の命令（DA の g・rg・k） */
  readonly color: readonly ContentOp[];
}

/** /DA の命令。読めなければ null */
function daOps(da: string | null): ContentOp[] | null {
  if (da === null) return null;
  try {
    return parseContent(new TextEncoder().encode(da));
  } catch {
    return null;
  }
}

/** /DA の書体の名前と大きさ（Tf） */
function daFont(ops: readonly ContentOp[]): { name: string; size: number } | null {
  const tf = ops.filter((o) => o.operator === "Tf").at(-1);
  if (!(tf?.operands[0] instanceof PdfName)) return null;
  return { name: tf.operands[0].name, size: typeof tf.operands[1] === "number" ? Math.max(0, tf.operands[1]) : 0 };
}

/**
 * /DA（§12.7.4.3）を読む：書体の名前・大きさ・色。書体は欄の /DR、なければ AcroForm の /DR から。欄の /DA の書体が
 * どの /DR にもなければ（IRS の書式にある：/DR に置かれていない書体の名前）、AcroForm の /DA の書体で書く（大きさと色は
 * 欄のもの。閲覧ソフトも、ない書体は置き換えて描く）。それもなければ（書体の名前が空・/DR がない）、標準の Helvetica で書く
 */
function appearanceOf(doc: PdfDocument, node: Node, form: PdfDict, widget: PdfDict): Appearance | null {
  const ops = daOps(textOf(doc, widget.get("DA")) ?? textOf(doc, inheritedOf(node, "DA")) ?? textOf(doc, form.get("DA")));
  const own = ops && daFont(ops);
  if (!own) return null;
  const color = ops.filter((o) => ["g", "rg", "k"].includes(o.operator) && o.operands.every((x) => typeof x === "number")).slice(-1);
  const holders = [widget, node.dict, form];
  const fontIn = (fontName: string): Appearance | null | undefined => {
    for (const holder of holders) {
      const fonts = resolve(doc, resolve(doc, holder.get("DR"), PdfDict)?.get("Font"), PdfDict);
      const raw = fonts?.get(fontName);
      const dict = resolve(doc, raw, PdfDict);
      if (!raw || !dict) continue;
      try {
        return { fontName, fontRef: raw, font: loadFont(doc, dict), size: own.size, color };
      } catch {
        return null;
      }
    }
    return undefined;
  };
  const found = fontIn(own.name);
  if (found !== undefined) return found;
  const fallback = daFont(daOps(textOf(doc, form.get("DA"))) ?? []);
  const shared = fallback && fallback.name !== own.name ? fontIn(fallback.name) : undefined;
  return shared !== undefined ? shared : { fontName: "Helv", fontRef: HELVETICA, font: loadFont(doc, HELVETICA), size: own.size, color };
}

/** 標準14書体の Helvetica（埋め込まなくてよい：§9.6.2.2）。外観の /Resources に、そのまま書く */
const HELVETICA = new PdfDict(new Map<string, PdfObject>([
  ["Type", new PdfName("Font")],
  ["Subtype", new PdfName("Type1")],
  ["BaseFont", new PdfName("Helvetica")],
  ["Encoding", new PdfName("WinAnsiEncoding")],
]));

/** /MK の色（§12.5.6.19：成分の数で灰・RGB・CMYK）。なければ null */
function colorOf(doc: PdfDocument, raw: PdfObject | undefined, stroke: boolean): ContentOp | null {
  const v = doc.resolve(raw);
  if (!Array.isArray(v)) return null;
  const c = v.map((x) => doc.resolve(x));
  if (!c.every((x): x is number => typeof x === "number" && Number.isFinite(x))) return null;
  const operator = c.length === 1 ? "g" : c.length === 3 ? "rg" : c.length === 4 ? "k" : null;
  return operator ? op(stroke ? operator.toUpperCase() : operator, ...c) : null;
}

function op(operator: string, ...operands: PdfObject[]): ContentOp {
  return { operator, operands, start: 0, end: 0 };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

interface Box {
  readonly width: number;
  readonly height: number;
  /** /MK /R の回し（0・90・180・270） */
  readonly matrix: readonly number[] | null;
  /** 縁の太さ */
  readonly border: number;
}

function boxOf(doc: PdfDocument, widget: PdfDict, rect: readonly [number, number, number, number]): Box {
  const mk = resolve(doc, widget.get("MK"), PdfDict);
  const r = (((numberOf(doc, mk?.get("R")) ?? 0) % 360) + 360) % 360;
  const [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
  const turned = r === 90 || r === 270;
  const matrix = r === 90 ? [0, 1, -1, 0, 0, 0] : r === 180 ? [-1, 0, 0, -1, 0, 0] : r === 270 ? [0, -1, 1, 0, 0, 0] : null;
  const bs = resolve(doc, widget.get("BS"), PdfDict);
  const declared = numberOf(doc, bs?.get("W"));
  const style = nameOf(doc, bs?.get("S"));
  const hasBorder = mk?.get("BC") !== undefined;
  const width = declared ?? (hasBorder ? 1 : 0);
  return { width: turned ? h : w, height: turned ? w : h, matrix, border: (style === "B" || style === "I" ? 2 : 1) * Math.max(0, width) };
}

/** 地と縁（/MK の BG・BC）。§12.5.4 の線の種類のうち実線・破線・下線を描く */
function frame(doc: PdfDocument, widget: PdfDict, box: Box): ContentOp[] {
  const mk = resolve(doc, widget.get("MK"), PdfDict);
  const out: ContentOp[] = [];
  const bg = colorOf(doc, mk?.get("BG"), false);
  if (bg) out.push(bg, op("re", 0, 0, round(box.width), round(box.height)), op("f"));
  const bc = colorOf(doc, mk?.get("BC"), true);
  const bs = resolve(doc, widget.get("BS"), PdfDict);
  const w = numberOf(doc, bs?.get("W")) ?? 1;
  if (bc && w > 0) {
    const style = nameOf(doc, bs?.get("S"));
    out.push(bc, op("w", w));
    if (style === "D") {
      const dash = doc.resolve(bs?.get("D"));
      out.push(op("d", Array.isArray(dash) ? dash.map((x) => doc.resolve(x)) : [3], 0));
    }
    if (style === "U") out.push(op("m", 0, w / 2), op("l", round(box.width), w / 2), op("S"));
    else out.push(op("re", w / 2, w / 2, round(box.width - w), round(box.height - w)), op("S"));
  }
  return out;
}

interface Encoded {
  /** 書体ごとのひと続き（fallback は補う書体） */
  readonly runs: readonly { readonly fallback: boolean; readonly bytes: Uint8Array }[];
  /** 字の大きさ 1 あたりの幅 */
  readonly width: number;
}

/** 補う書体（欄の外観の中だけで使う Type 3。字ごとに1バイトのコード） */
interface Fallback {
  readonly name: string;
  readonly ref: PdfRef;
  readonly codes: ReadonlyMap<string, { readonly code: number; readonly width: number }>;
}

/** 文字列を、欄の書体（書けない字は補う書体）のコードにする。どちらでも書けない字があれば、その字を返す */
function encodeWith(font: PdfFont, encoder: FontEncoder, fallback: Fallback | null, text: string): { ok: Encoded } | { missing: string[] } {
  const runs: { fallback: boolean; bytes: number[] }[] = [];
  let width = 0;
  const missing = new Set<string>();
  for (const ch of text) {
    const g = encoder.write(ch);
    const f = g ? null : fallback?.codes.get(ch);
    if (!g && !f) {
      missing.add(ch);
      continue;
    }
    const other = !g;
    if (runs.at(-1)?.fallback !== other) runs.push({ fallback: other, bytes: [] });
    if (g) {
      runs.at(-1)!.bytes.push(...g.bytes);
      width += g.glyph.width * (font.fontMatrix[0] ?? 0.001);
    } else {
      runs.at(-1)!.bytes.push(f!.code);
      width += f!.width;
    }
  }
  if (missing.size) return { missing: [...missing] };
  return { ok: { runs: runs.map((r) => ({ fallback: r.fallback, bytes: Uint8Array.from(r.bytes) })), width } };
}

/**
 * 欄の書体で書けない字 chars を、補う字形で書く Type 3 の書体を作る（§9.6.4。字は資源も色も持たない：writeType3Glyph）。
 * 字は 1 から（32 を除く）の1バイトのコード。読む字は ToUnicode で。補えない字・まだ渡されていない書体があれば FillError
 */
function fallbackFont(doc: PdfDocument, chars: readonly string[], glyphs: FormGlyphs | undefined, taken: string, used: Map<string, string>): Fallback {
  const found: { ch: string; outline: GlyphOutline; typeface: string }[] = [];
  const wanted = new Set<string>();
  const missing: string[] = [];
  for (const ch of chars) {
    const g = /\p{Cc}/u.test(ch) ? null : (glyphs?.(ch) ?? null);
    if (g && "wanted" in g) wanted.add(g.wanted);
    else if (g) found.push({ ch, ...g });
    else missing.push(ch);
  }
  if (wanted.size) throw new FillError("font", chars.join(""), [...wanted]);
  const codes = Array.from({ length: 255 }, (_, i) => i + 1).filter((c) => c !== 32);
  if (missing.length || found.length > codes.length) throw new FillError("font", (missing.length ? missing : chars).join(""));
  const procs = new Map<string, PdfObject>();
  const differences: PdfObject[] = [];
  let next = -1;
  const widths: number[] = [];
  const unicode = new Map<number, string>();
  const map = new Map<string, { code: number; width: number }>();
  const bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [i, f] of found.entries()) {
    const code = codes[i]!;
    let written: ReturnType<typeof writeType3Glyph>;
    try {
      written = writeType3Glyph(f.outline, { em: 1000, up: 1 });
    } catch {
      throw new FillError("font", f.ch);
    }
    const name = `g${code}`;
    procs.set(name, doc.createObject(new PdfStream(new PdfDict(new Map([["Filter", new PdfName("FlateDecode")]])), deflate(written.data), 0)));
    // コードは 1 から続けて振る（32 だけ飛ばす）：飛ばした所は幅 0、Differences はつなげて書く
    while (codes[0]! + widths.length < code) widths.push(0);
    if (code !== next) differences.push(code);
    differences.push(new PdfName(name));
    next = code + 1;
    widths.push(written.width);
    unicode.set(code, f.ch);
    map.set(f.ch, { code, width: written.width / 1000 });
    used.set(f.ch, f.typeface);
    for (let k = 0; k < 4; k++) bounds[k] = (k < 2 ? Math.min : Math.max)(bounds[k]!, written.box[k]!);
  }
  const ref = doc.createObject(new PdfDict(new Map<string, PdfObject>([
    ["Type", new PdfName("Font")],
    ["Subtype", new PdfName("Type3")],
    ["FontBBox", bounds.every(Number.isFinite) ? bounds.map(round) : [0, 0, 0, 0]],
    ["FontMatrix", [0.001, 0, 0, 0.001, 0, 0]],
    ["CharProcs", new PdfDict(procs)],
    ["Encoding", new PdfDict(new Map<string, PdfObject>([["Type", new PdfName("Encoding")], ["Differences", differences]]))],
    ["FirstChar", codes[0]!],
    ["LastChar", codes[0]! + widths.length - 1],
    ["Widths", widths],
    ["Resources", new PdfDict(new Map())],
    ["ToUnicode", writeByteUnicode(doc, null, unicode)],
  ])));
  let name = "Fb";
  for (let i = 1; name === taken; i++) name = `Fb${i}`;
  return { name, ref, codes: map };
}

/** 行に分ける：改行で分け、欄の幅を超えたら語の切れ目（なければ字）で折る */
function wrap(lines: readonly string[], fits: (s: string) => boolean): string[] {
  const out: string[] = [];
  for (const line of lines) {
    let rest = line;
    while (rest.length && !fits(rest)) {
      const chars = [...rest];
      let n = 1;
      while (n < chars.length && fits(chars.slice(0, n + 1).join(""))) n++;
      const head = chars.slice(0, n).join("");
      const space = head.lastIndexOf(" ");
      const cut = space > 0 && n < chars.length ? space + 1 : head.length;
      out.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut);
    }
    out.push(rest);
  }
  return out;
}

/** 長い自由記入の欄は、試すたびに残り全文と接頭辞のバイト列を作らず、1字ずつ元と同じ順で送りを足す。
 * 負の送りなど、途中が収まらなくても全文が収まり得る場合は元の判定を用いる。 */
// 閾値より短い段落、または文字サイズ指定のある欄では、既存の折り返しに何も用意しない。
const LONG_AUTO_WRAP = 4096;

function measureWrap(lines: readonly string[], widthOf: (s: string) => number, innerW: number): (size: number) => string[] {
  const measured = lines.map((text) => {
    if (text.length < LONG_AUTO_WRAP) return null;
    const chars = [...text];
    const widths = chars.map(widthOf);
    if (widths.some((w) => !Number.isFinite(w) || w < 0)) return null;
    const offsets = [0];
    for (const c of chars) offsets.push(offsets[offsets.length - 1]! + c.length);
    return { chars, widths, offsets };
  });
  return (size) => lines.flatMap((text, i) => {
    const m = measured[i];
    if (!m || !(Number.isFinite(size) && size > 0 && Number.isFinite(innerW))) return wrap([text], (s) => widthOf(s) * size <= innerW + 1e-6);
    const out: string[] = [];
    const { chars, widths, offsets } = m;
    let first = 0;
    while (first < chars.length) {
      let next = first, space = -1, w = 0;
      while (next < chars.length) {
        w += widths[next]!;
        if (w * size > innerW + 1e-6) break;
        if (chars[next] === " ") space = next;
        next++;
      }
      if (next === chars.length) break;
      const end = space > first ? space + 1 : Math.max(first + 1, next);
      out.push(text.slice(offsets[first], offsets[end]).trimEnd());
      first = end;
    }
    out.push(text.slice(offsets[first]));
    return out;
  });
}

interface TextLook {
  readonly lines: readonly string[];
  /** 一覧の欄で、選ばれた行（地を塗る） */
  readonly selected?: ReadonlySet<number>;
  readonly multiline: boolean;
  /** 等間隔の升（/MaxLen の数） */
  readonly comb: number | null;
}

/**
 * 文字の欄・選択の欄の外観（§12.7.4.3）。作れなければ FillError。hide：欄に収まらず描かれない字（下にはみ出た行は改行で
 * つなぎ、幅からはみ出た字はその順に。一覧の欄は見ない）
 */
function textAppearance(doc: PdfDocument, node: Node, form: PdfDict, widget: PdfDict, look: TextLook, glyphs: FormGlyphs | undefined, used: Map<string, string>, hide?: (text: string) => void): PdfRef {
  const rect = rectOf(doc, widget);
  const a = appearanceOf(doc, node, form, widget);
  if (!rect || !a) throw new FillError("appearance", "font");
  const box = boxOf(doc, widget, rect);
  const encoder = new FontEncoder(a.font);
  // 欄の書体で書けない字は、補う書体で書く（補えなければ断る）
  const lacking = [...new Set(look.lines.flatMap((l) => [...l]))].filter((ch) => !encoder.write(ch));
  const fallback = lacking.length ? fallbackFont(doc, lacking, glyphs, a.fontName, used) : null;
  const encoded = new Map<string, Encoded>();
  const missing = new Set<string>();
  const encode = (s: string): Encoded => {
    const known = encoded.get(s);
    if (known) return known;
    const r = encodeWith(a.font, encoder, fallback, s);
    if ("missing" in r) {
      for (const m of r.missing) missing.add(m);
      return { runs: [], width: 0 };
    }
    encoded.set(s, r.ok);
    return r.ok;
  };
  for (const line of look.lines) encode(line);
  if (missing.size) throw new FillError("font", [...missing].join(""));
  const pad = box.border + INSET;
  const [innerW, innerH] = [Math.max(0, box.width - 2 * pad), Math.max(0, box.height - 2 * pad)];
  const extent = a.font.ascent - a.font.descent || 1;
  const leading = 1.15;
  let size = a.size;
  let lines = [...look.lines];

  const fitsAt = (s: number) => (text: string) => encode(text).width * s <= innerW + 1e-6;
  if (look.multiline && look.selected === undefined) {
    const measured = size === 0 && look.lines.some((line) => line.length >= LONG_AUTO_WRAP) ? measureWrap(look.lines, (s) => encode(s).width, innerW) : null;
    if (size === 0) {
      // 自動：12 から、折った行が欄の高さに入るまで小さくする
      size = 12;
      for (; size > 4; size -= 0.5) {
        const wrapped = measured ? measured(size) : wrap(look.lines, fitsAt(size));
        if (wrapped.length * size * leading <= innerH + 1e-6) break;
      }
    }
    lines = measured ? measured(size) : wrap(look.lines, fitsAt(size));
    for (const l of lines) encode(l);
  } else if (size === 0) {
    // 自動：高さに入る大きさ（12 まで）から、幅に入るまで小さくする
    const one = look.selected ? Math.min(12, innerH) : innerH / extent;
    size = Math.max(4, Math.min(12, one));
    if (!look.selected && look.comb === null) {
      const width = Math.max(0, ...lines.map((l) => encode(l).width));
      if (width * size > innerW && width > 0) size = Math.max(4, innerW / width);
    }
  }
  size = round(size);
  const q = numberOf(doc, inheritedOf(node, "Q")) ?? numberOf(doc, form.get("Q")) ?? 0;
  const ops: ContentOp[] = [op("BMC", new PdfName("Tx")), op("q"), ...frame(doc, widget, box)];
  ops.push(op("re", round(pad - INSET / 2), round(pad - INSET / 2), round(box.width - 2 * pad + INSET), round(box.height - 2 * pad + INSET)), op("W"), op("n"));
  const step = size * leading;
  if (look.selected) {
    const top = numberOf(doc, node.dict.get("TI")) ?? 0;
    lines = lines.slice(top);
    for (const [i] of lines.entries()) {
      if (!look.selected.has(i + top)) continue;
      const y = box.height - pad - (i + 1) * step;
      ops.push(op("rg", ...SELECTED), op("re", round(pad - INSET / 2), round(y), round(box.width - 2 * pad + INSET), round(step)), op("f"));
    }
  }
  ops.push(op("BT"), ...a.color, op("Tf", new PdfName(a.fontName), size));
  // ひと続きごとに書体を替えて書く（Td の後の字は、前の字の送りに続く）
  let current = false;
  const show = (e: Encoded) => {
    for (const r of e.runs) {
      if (r.fallback !== current) {
        ops.push(op("Tf", new PdfName(r.fallback ? fallback!.name : a.fontName), size));
        current = r.fallback;
      }
      ops.push(op("Tj", new PdfString(r.bytes, true)));
    }
  };
  const xFor = (width: number) => (q === 1 ? pad + (innerW - width) / 2 : q === 2 ? pad + innerW - width : pad);
  if (look.comb !== null && look.comb > 0) {
    const cell = box.width / look.comb;
    const y = (box.height - extent * size) / 2 - a.font.descent * size;
    let x = 0;
    for (const [i, ch] of [...(lines[0] ?? "")].entries()) {
      const e = encode(ch);
      const at = i * cell + (cell - e.width * size) / 2;
      ops.push(op("Td", round(at - x), i === 0 ? round(y) : 0));
      show(e);
      x = at;
    }
  } else if (look.multiline || look.selected) {
    let [px, py] = [0, 0];
    for (const [i, line] of lines.entries()) {
      const e = encode(line);
      const x = look.selected ? pad : xFor(e.width * size);
      const y = box.height - pad - a.font.ascent * size - i * step - (look.selected ? (step - size) / 2 : 0);
      if (y + a.font.descent * size < pad - INSET) {
        if (!look.selected) hide?.(lines.slice(i).join("\n"));
        break;
      }
      ops.push(op("Td", round(x - px), round(y - py)));
      show(e);
      [px, py] = [x, y];
    }
  } else {
    const line = lines[0] ?? "";
    const e = encode(line);
    const y = (box.height - extent * size) / 2 - a.font.descent * size;
    let x = xFor(e.width * size);
    // 幅に入らない値（大きさの決まった欄に長い値）は、そろえに関わらず頭から書き、入らない終わりの字は書かない：
    // 切り抜きで隠すと、紙面にない字を書き出しで拾える（docs/decisions.md の「見えなくなる字は入れない」。値 /V には全部入る）
    let shown = e;
    if (e.width * size > innerW + INSET + 1e-6) {
      x = pad;
      const right = box.width - pad + INSET / 2 + 0.01;
      const chars = [...line];
      let at = x, n = 0;
      for (; n < chars.length; n++) {
        at += encode(chars[n]!).width * size;
        if (at > right) break;
      }
      hide?.(chars.slice(n).join(""));
      shown = encode(chars.slice(0, n).join(""));
    }
    ops.push(op("Td", round(x), round(y)));
    show(shown);
  }
  ops.push(op("ET"), op("Q"), op("EMC"));
  const map = new Map<string, PdfObject>([
    ["Type", new PdfName("XObject")],
    ["Subtype", new PdfName("Form")],
    ["BBox", [0, 0, round(box.width), round(box.height)]],
    ["Resources", new PdfDict(new Map([["Font", new PdfDict(new Map<string, PdfObject>([[a.fontName, a.fontRef], ...(fallback ? [[fallback.name, fallback.ref] as [string, PdfObject]] : [])]))]]))],
  ]);
  if (box.matrix) map.set("Matrix", [...box.matrix]);
  return doc.createObject(new PdfStream(new PdfDict(map), writeContent(ops), 0));
}

// ---- 値を入れる ---------------------------------------------------------------

/** 置き換える辞書（同じ辞書が欄と場所を兼ねることがあるので、参照ごとに一つにまとめる） */
class Edits {
  private readonly byRef = new Map<string, { ref: PdfRef; before: PdfDict; map: Map<string, PdfObject> }>();

  constructor(private readonly doc: PdfDocument) {}

  of(ref: PdfRef | null, dict: PdfDict): Map<string, PdfObject> {
    if (!ref) throw new FillError("appearance", "direct object");
    const key = `${ref.num} ${ref.gen}`;
    let e = this.byRef.get(key);
    if (!e) {
      const before = this.doc.getObject(ref.num, ref.gen);
      if (!(before instanceof PdfDict) || before !== dict) throw new FillError("appearance", "stale object");
      e = { ref, before, map: new Map(before.map) };
      this.byRef.set(key, e);
    }
    return e.map;
  }

  changes(): Change[] {
    return [...this.byRef.values()].map((e) => ({ ref: e.ref, before: e.before, after: new PdfDict(e.map) }));
  }
}

function sameValue(a: FormField["value"], b: FormField["value"]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 欄 name に value を入れる置き換え（まだ文書には当てない。外観のストリームは作る：取り消しは編集の印で消える）。
 * 値が今と同じなら空。入れられなければ FillError（文書の変更の記録は呼ぶ側が印で戻す）
 */
export function fillChanges(doc: PdfDocument, name: string, value: FieldValue, glyphs?: FormGlyphs): { changes: Change[]; field: FormField; fallback?: FormFallback; hidden?: string } {
  const used = new Map<string, string>();
  // 欄に収まらず描かれない字（場所が複数なら、いちばん多く隠れる場所の）
  let hidden = "";
  const hide = (text: string) => {
    if (text.length > hidden.length) hidden = text;
  };
  const { list, form } = terminals(doc);
  const xfa = xfaOf(doc, form, list.length);
  const t = list.find((x) => x.node.name === name);
  const kind = t ? kindOf(doc, t) : null;
  if (!t || !kind || !form) throw new FillError("missing", name);
  const field = describe(doc, t, kind, documentRefusal(doc, xfa));
  if (field.refusal) throw new FillError(field.refusal);
  const ff = numberOf(doc, inheritedOf(t.node, "Ff")) ?? 0;
  const edits = new Edits(doc);
  const fieldMaps = () => t.nodes.map((n) => edits.of(n.ref, n.dict));
  // 書く欄（文字・選択）は、束ねた欄のどれかに違う値が残っていれば、同じ値でも入れ直す
  const settled = (v: FormField["value"]) => t.nodes.every((n) => sameValue(valueOf(doc, n, kind), v));
  let next: FormField["value"];
  switch (kind) {
    case "text": {
      if (typeof value !== "string" || /\p{Cs}/u.test(value)) throw new FillError("value", "text");
      const text = value.replace(/\r\n?/g, "\n");
      if (!field.multiline && text.includes("\n")) throw new FillError("lines");
      if (field.maxLength !== undefined && [...text].length > field.maxLength) throw new FillError("length", String(field.maxLength));
      next = text;
      if (settled(next)) return { changes: [], field };
      const comb = ff & COMB && !(ff & (MULTILINE | PASSWORD | FILE_SELECT)) && field.maxLength ? field.maxLength : null;
      const shown = ff & PASSWORD ? "*".repeat([...text].length) : text;
      for (const w of t.widgets) {
        const ap = textAppearance(doc, w.node, form, w.dict, { lines: shown.split("\n"), multiline: !!field.multiline, comb }, glyphs, used, hide);
        edits.of(w.ref, w.dict).set("AP", new PdfDict(new Map([["N", ap]])));
      }
      for (const map of fieldMaps()) map.set("V", textStringOf(text));
      break;
    }
    case "choice": {
      const options = field.options ?? [];
      const values = Array.isArray(value) ? [...value] : [value];
      if (!values.every((v): v is string => typeof v === "string") || (values.length > 1 && !field.multiple)) throw new FillError("value", "choice");
      // 書き出し値でも表示名でも選べる
      const picked = values.map((v) => options.find((o) => o.value === v) ?? options.find((o) => o.label === v) ?? null);
      if (picked.some((p) => !p) && !(field.editable && values.length === 1)) throw new FillError("option", values.join(", "));
      const exports = picked.map((p, i) => p?.value ?? values[i]!);
      next = field.multiple ? exports : exports[0] ?? "";
      if (settled(next)) return { changes: [], field };
      const combo = (ff & COMBO) !== 0;
      for (const w of t.widgets) {
        const look: TextLook = combo
          ? { lines: [picked[0]?.label ?? exports[0] ?? ""], multiline: false, comb: null }
          : { lines: options.map((o) => o.label), selected: new Set(picked.map((p) => (p ? options.indexOf(p) : -1))), multiline: true, comb: null };
        const ap = textAppearance(doc, w.node, form, w.dict, look, glyphs, used, hide);
        edits.of(w.ref, w.dict).set("AP", new PdfDict(new Map([["N", ap]])));
      }
      const indices = combo ? [] : picked.map((p) => (p ? options.indexOf(p) : -1)).filter((i) => i >= 0).sort((a, b) => a - b);
      for (const map of fieldMaps()) {
        map.set("V", field.multiple ? exports.map(textStringOf) : textStringOf(exports[0] ?? ""));
        if (indices.length) map.set("I", indices);
        else map.delete("I");
      }
      break;
    }
    case "checkbox":
    case "radio": {
      const options = field.options ?? [];
      let state: string | null;
      if (typeof value === "boolean") {
        if (kind === "radio" && value) throw new FillError("value", "radio");
        state = value ? options[0]?.value ?? null : null;
        if (value && !state) throw new FillError("appearance", "state");
      } else if (typeof value === "string") {
        state = value === "Off" || value === "" ? null : (options.find((o) => o.value === value) ?? options.find((o) => o.label === value))?.value ?? null;
        if (value !== "Off" && value !== "" && !state) throw new FillError("option", value);
      } else throw new FillError("value", kind);
      if (state === null && kind === "radio" && ff & NO_TOGGLE_OFF && field.value !== null) throw new FillError("option", "Off");
      next = kind === "checkbox" ? state !== null : state;
      if (sameValue(field.value, next)) return { changes: [], field };
      for (const w of t.widgets) {
        const on = onState(doc, w.dict);
        edits.of(w.ref, w.dict).set("AS", new PdfName(state !== null && on === state ? state : "Off"));
      }
      for (const map of fieldMaps()) map.set("V", new PdfName(state ?? "Off"));
      break;
    }
    default:
      throw new FillError("button");
  }
  // リッチテキストの値は古くなる：外す（§12.7.4.3。こちらの値と外観だけを残す）
  for (const map of fieldMaps()) map.delete("RV");
  // 静的な XFA：XFA の記述が古い値で欄を書き換えないよう外す（AcroForm の欄だけの書式になる）
  if (xfa === "static") {
    const raw = doc.catalog?.get("AcroForm");
    if (raw instanceof PdfRef) edits.of(raw, form).delete("XFA");
    else throw new FillError("xfa");
  }
  return { changes: edits.changes(), field: { ...field, value: next }, ...(used.size > 0 && { fallback: used }), ...(hidden && { hidden }) };
}

// ---- 欄の見出し ---------------------------------------------------------------

/**
 * 欄の見出し：欄の左（同じ高さ）か上に印刷された、いちばん近い行の字（推定）。チェック・ラジオ（toggle）は、右の字も
 * 見る（「☐ 字」と並ぶことが多い）。同じ高さの左右の字は、上の字よりやや遠くても先に（表の欄は、上の行の見出しが近い：
 * IRS 2848 の PTIN の上の「CAF No.」）。fields は同じページの欄の矩形（欄の中の字は見出しにしない）。字のない行（数だけの
 * 行の番号・日付・「/ /」）は見出しにしない
 */
export function captionOf(lines: readonly Pick<TextLine, "text" | "direction" | "start" | "end" | "position" | "size">[], rect: readonly [number, number, number, number], fields: readonly (readonly [number, number, number, number])[] = [rect], toggle = false): string | null {
  const [x0, y0, x1, y1] = rect;
  const inside = (x: number, y: number) => fields.some((r) => x >= r[0] - 0.5 && x <= r[2] + 0.5 && y >= r[1] - 0.5 && y <= r[3] + 0.5);
  let side: { text: string; d: number } | null = null;
  let above: { text: string; d: number } | null = null;
  for (const l of lines) {
    if (Math.abs(l.direction[0] - 1) > 1e-3 || Math.abs(l.direction[1]) > 1e-3) continue;
    // 横書き（右へ進む）では、行送りの向きは下：position は -y
    const y = -l.position;
    const row = y >= y0 - l.size * 0.3 && y <= y1 + l.size * 0.3;
    let d = Infinity;
    // 左：同じ高さ（欄の上下の中）で、欄の左の端より前に終わる。チェック・ラジオは右（欄の右の端より後に始まる）も
    if (row && l.end <= x0 + 1) d = x0 - l.end;
    else if (row && toggle && l.start >= x1 - 1) d = l.start - x1;
    // 位置が合い、今の候補より近い行だけ、字があるか・欄の中ではないかを調べる。
    // 左右の候補をとりうる行は、上の候補には使わない（元の順番と同点の扱いを保つ）。
    const beside = d <= 200;
    if (beside) {
      if (side && d >= side.d) continue;
    } else {
      // 上：欄の上の端より上で、幅が重なる（字の大きさの3つ分まで）
      if (!(y >= y1 && y - y1 <= l.size * 3 + 4 && l.start < x1 && l.end > x0)) continue;
      d = y - y1;
      if (above && d >= above.d) continue;
    }
    if (!/\p{L}/u.test(l.text) || inside((l.start + l.end) / 2, y)) continue;
    if (beside) side = { text: l.text.trim(), d };
    else above = { text: l.text.trim(), d };
  }
  const best = side && (!above || side.d <= Math.max(above.d, 4) * 2.5) ? side : above;
  return best ? (best.text.length > 120 ? best.text.slice(0, 120) + "…" : best.text) : null;
}
