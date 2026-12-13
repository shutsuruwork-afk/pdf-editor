import type { AuthorBlock, AuthorDraft, AuthorModel, AuthorRow, AuthorOperation, NamedBlock, Paper, TypeStyle } from "./types";
import { align, color, context, copy, id, integer, keys, need, number, plain, text } from "./validate";

export interface State { model: AuthorModel; next: number }
const maxBlocks = 4000;
// A deleted ID must not silently start referring to a new element. The
// high-water mark survives saving, reopening, undo and branching, not a list
// of deleted names. Reserve explicit names in the generated namespace too.
function serial(name: string): number {
  return /^part-[1-9][0-9]*$/.test(name) ? Number(name.slice(5)) : 0;
}
function reserve(state: State, name: string): void {
  state.next = Math.max(state.next, serial(name) + 1);
}

function checkStyle(s: TypeStyle): void {
  keys(s, "font size leading color align before after padding fill accent");
  if (s.font !== undefined) id(s.font);
  if (s.size !== undefined) number(s.size, 4, 300, "文字サイズ");
  if (s.leading !== undefined) number(s.leading, 1, 5, "行高の倍率");
  if (s.align !== undefined) align(s.align);
  for (const c of [s.color, s.fill, s.accent]) if (c !== undefined) color(c);
  for (const v of [s.before, s.after, s.padding]) if (v !== undefined) number(v, 0, 800, "空き");
}

export function sheet(p: Paper = {}) {
  keys(p, "width height margin header footer maxPages minScale");
  const { width = 595.28, height = 841.89, margin = 48, maxPages = 512, minScale = 1 } = p;
  number(width, 72, 4000, "用紙幅");
  number(height, 72, 4000, "用紙の高さ");
  integer(maxPages, 1, 512, "ページ数");
  number(minScale, 0.6, 1, "最小倍率");
  const m: [number, number, number, number] = typeof margin === "number" ? [margin, margin, margin, margin] : margin;
  need(Array.isArray(m) && m.length === 4, "余白は数値か、上・右・下・左の4つです。");
  for (const v of m) number(v, 0, 4000, "余白");
  need(width - m[1] - m[3] >= 24 && height - m[0] - m[2] >= 24, "余白を引くと本文の場所がありません。", "outside");
  for (const v of [p.header, p.footer]) if (v !== undefined) {
    text(v, 240);
    need(!v.includes("\n"), "ヘッダー・フッターは1行で指定してください。");
  }
  return { width, height, margin: m };
}

function checkRow(row: AuthorRow, columns: Set<string>, ids: Set<string>): void {
  keys(row, "id cells");
  id(row.id);
  need(!ids.has(row.id), "表の行名が重複しています: " + row.id, "duplicate");
  ids.add(row.id);
  plain(row.cells);
  need(Object.keys(row.cells).length === columns.size, "列ごとに値を1つ指定してください。");
  for (const [k, c] of Object.entries(row.cells)) {
    need(columns.has(k), "列がありません: " + k);
    if (typeof c === "number") need(Number.isFinite(c), "数が不正です。");
    else text(c, 4096, true);
  }
}

function validateBlock(b: NamedBlock): void {
  id(b.id);
  if (b.style !== undefined) id(b.style);
  if (b.at !== undefined) {
    keys(b.at, "page x y width");
    integer(b.at.page, 1, 512, "ページ");
    number(b.at.x, 0, 4000, "x");
    number(b.at.y, 0, 4000, "y");
    number(b.at.width, 1, 4000, "固定枠の幅");
  }
  const allow = (props: string) => keys(b, "id kind style at " + props);
  switch (b.kind) {
    case "break": keys(b, "id kind"); break;
    case "paragraph": allow("text"); text(b.text); break;
    case "heading":
      allow("text level"); text(b.text, 2048);
      if (b.level !== undefined) integer(b.level, 1, 3, "見出しの深さ");
      break;
    case "list":
      allow("items ordered");
      need(Array.isArray(b.items) && b.items.length && b.items.length <= 2000, "箇条書きの項目を1〜2,000件指定してください。");
      if (b.ordered !== undefined) need(typeof b.ordered === "boolean", "ordered は真偽値です。");
      for (const item of b.items) text(item, 8192);
      break;
    case "table": {
      allow("columns rows");
      need(Array.isArray(b.columns) && b.columns.length >= 1 && b.columns.length <= 48, "表は1〜48列です。");
      need(Array.isArray(b.rows) && b.rows.length >= 1 && b.rows.length <= 5000, "表は1〜5,000行です。");
      const cols = new Set<string>(), rows = new Set<string>();
      for (const c of b.columns) {
        keys(c, "id label weight align");
        id(c.id); text(c.label, 256);
        need(!cols.has(c.id), "表の列名が重複しています: " + c.id, "duplicate");
        cols.add(c.id);
        if (c.weight !== undefined) number(c.weight, 0.01, 1000, "列幅の比");
        if (c.align !== undefined) align(c.align);
      }
      for (const row of b.rows) checkRow(row, cols, rows);
      break;
    }
    case "image":
    case "shape": {
      if (b.width !== undefined) number(b.width, 1, 4000, "幅");
      if (b.kind === "image") {
        allow("asset alt width height"); id(b.asset); text(b.alt, 1024);
        if (b.height !== undefined) number(b.height, 1, 4000, "高さ");
      } else {
        allow("shape width height fill stroke thickness label");
        need(["rectangle", "ellipse", "line"].includes(b.shape), "図形は rectangle・ellipse・line から選んでください。");
        number(b.height, 0.1, 4000, "高さ");
        if (b.fill !== undefined) color(b.fill);
        if (b.stroke !== undefined) color(b.stroke);
        if (b.thickness !== undefined) number(b.thickness, 0.05, 240, "線幅");
        if (b.label !== undefined) text(b.label, 1024);
      }
      break;
    }
    case "equation": allow("latex"); text(b.latex, 2048); break;
    case "contents":
      allow("depth");
      if (b.depth !== undefined) integer(b.depth, 1, 3, "目次の深さ");
      break;
    default: need(false, "未知の要素です。", "kind");
  }
}

function validate(state: State): State {
  const { model } = state;
  keys(model, "title language paper styles blocks");
  if (model.title !== undefined) text(model.title, 256);
  if (model.language !== undefined) need(typeof model.language === "string" && /^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8}){0,5}$/.test(model.language), "言語タグを確認してください。");
  sheet(model.paper);
  if (model.styles !== undefined) {
    plain(model.styles);
    need(Object.keys(model.styles).length <= 128, "スタイルは128個以内です。", "limit");
    for (const [k, s] of Object.entries(model.styles)) { id(k); checkStyle(s); }
  }
  need(Array.isArray(model.blocks) && model.blocks.length <= maxBlocks, "要素の配列を4,000件以内で指定してください。", "limit");
  const ids = new Set<string>();
  need(model.blocks.filter(b => b?.kind === "contents").length <= 1, "目次は1か所に置いてください。");
  for (const b of model.blocks) {
    plain(b);
    context({ id: typeof b.id === "string" ? b.id : "?" }, () => {
      validateBlock(b);
      need(!ids.has(b.id), "名前が重複しています: " + b.id, "duplicate");
      if (b.style) need(model.styles && Object.hasOwn(model.styles, b.style), "スタイルがありません: " + b.style, "style", "名前付きのスタイルを先に定義してください。");
    });
    need(serial(b.id) < state.next, "識別番号が原稿に追いついていません。", "version");
    ids.add(b.id);
  }
  integer(state.next, 1, 1_000_000_000, "次の識別番号");
  return copy(state);
}

export function initialize(input: AuthorDraft, next = 1, restoring = false): State {
  const model = copy(input) as AuthorModel;
  plain(model);
  need(Array.isArray(model.blocks) && model.blocks.length <= maxBlocks, "blocks に要素を並べてください。");
  const state = { model, next };
  for (const b of model.blocks) plain(b);
  if (!restoring) {
    for (const b of model.blocks) if (typeof b.id === "string") reserve(state, b.id);
    for (const b of model.blocks) if (b.id === undefined) b.id = "part-" + state.next++;
  }
  return validate(state);
}

export function lookup(model: AuthorModel, key: string): NamedBlock {
  id(key);
  const b = model.blocks.find(b => b.id === key);
  need(b, "要素がありません: " + key, "missing", "現在版の部品の一覧と名前を確認してください。", { id: key });
  return b;
}

function place(m: AuthorModel, block: NamedBlock, after: string | null | undefined): void {
  const i = after === undefined ? m.blocks.length : after === null ? 0 : m.blocks.indexOf(lookup(m, after)) + 1;
  m.blocks.splice(i, 0, block);
}

function replace(m: AuthorModel, op: Extract<AuthorOperation, { op: "replace" }>): void {
  keys(op, "op id find with all");
  text(op.find, 8192); text(op.with, 8192, true);
  if (op.all !== undefined) need(typeof op.all === "boolean", "all は真偽値です。");
  const scope = op.id === undefined ? m.blocks : [lookup(m, op.id)];
  let count = 0, added = 0;
  const change = (s: string) => {
    const parts = s.split(op.find);
    const n = parts.length - 1;
    count += n;
    added += n * op.with.length;
    need(added <= 1_000_000, "置き換え後の文が長すぎます。", "limit");
    return parts.join(op.with);
  };
  for (const b of scope) {
    if (b.kind === "heading" || b.kind === "paragraph") b.text = change(b.text);
    if (b.kind === "list") b.items = b.items.map(change);
    if (b.kind === "table") for (const r of b.rows) {
      for (const [c,v] of Object.entries(r.cells)) if (typeof v === "string") r.cells[c] = change(v);
    }
  }
  need(count, "置き換える語がありません。", "missing", "表記と対象の名前を確認してください。");
  need(count === 1 || op.all, count + "か所が該当します。", "ambiguous", "名前で対象を絞るか、全件なら all: true を付けてください。");
}

export function edited(state: State, ops: AuthorOperation[]): State {
  need(Array.isArray(ops) && ops.length > 0 && ops.length <= 512, "操作は1〜512件です。");
  const draft = copy(state), m = draft.model;
  const used = new Set(m.blocks.map(b => b.id));
  for (const [i,op] of copy(ops).entries()) context({ operation: i }, () => {
    plain(op);
    switch (op.op) {
      case "insert": {
        keys(op, "op block after"); plain(op.block);
        const block = op.block as NamedBlock;
        if (block.id === undefined) block.id = "part-" + draft.next++;
        else {
          id(block.id);
          const n = serial(block.id);
          need(!n || n >= draft.next, "発行済みの番号は再使用できません。", "duplicate",
            "自動で名前を振るか、part-番号 以外の未使用の名前を指定してください。");
          reserve(draft, block.id);
        }
        validateBlock(block);
        need(!used.has(block.id), "同じ操作の中で部品名は再使用できません。", "duplicate");
        used.add(block.id);
        place(m, block, op.after);
        break;
      }
      case "update": {
        keys(op, "op id fields"); plain(op.fields);
        const b = lookup(m, op.id);
        for (const [k,v] of Object.entries(op.fields)) {
          need(k !== "id" && k !== "kind", "名前や種類は変更できません。");
          if (v === null) {
            need(Object.hasOwn(b, k), "外そうとした項目がありません: " + k);
            Reflect.deleteProperty(b, k);
          } else Reflect.set(b, k, v);
        }
        validateBlock(b);
        break;
      }
      case "move":
      case "remove": {
        keys(op, op.op === "move" ? "op id after" : "op id");
        const b = lookup(m, op.id);
        m.blocks.splice(m.blocks.indexOf(b), 1);
        if (op.op === "move") {
          need(op.after !== undefined && op.after !== op.id, "移動先を指定してください。先頭は null です。");
          place(m, b, op.after);
        }
        break;
      }
      case "replace": replace(m, op); break;
      case "cell":
      case "rows": {
        const t = lookup(m, op.id);
        need(t.kind === "table", "表ではありません。");
        if (op.op === "cell") {
          keys(op, "op id row column value");
          id(op.row); id(op.column);
          const row = t.rows.find(r => r.id === op.row);
          need(row && t.columns.some(c => c.id === op.column), "表の行か列がありません。", "missing");
          row.cells[op.column] = op.value;
        } else {
          keys(op, "op id rows append");
          need(op.append === undefined || typeof op.append === "boolean", "append は真偽値です。");
          need(Array.isArray(op.rows), "rows に配列を指定してください。");
          t.rows = op.append ? t.rows.concat(op.rows) : op.rows;
        }
        validateBlock(t);
        break;
      }
      case "style":
        keys(op, "op name fields"); id(op.name); checkStyle(op.fields);
        m.styles ??= {};
        m.styles[op.name] = { ...m.styles[op.name], ...op.fields };
        break;
      case "paper":
        keys(op, "op fields"); plain(op.fields);
        m.paper = { ...m.paper, ...op.fields };
        break;
      case "title": keys(op, "op text"); text(op.text, 256); m.title = op.text; break;
      default: need(false, "未知の操作です。", "operation");
    }
  });
  return validate(draft);
}
