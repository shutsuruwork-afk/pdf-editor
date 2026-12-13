import type {
  AuthorBatch, AuthorBox, AuthorOperation, NamedBlock,
} from "@pdf-editor/core";
import { problem, type Candidate, type Snapshot } from "./protocol";

/** No external connections and no automatic authorisation. This envelope may
 * be handed to a local tool. Only these visible fields are deliberately shared.
 * Text offsets never leave the tab; the selected occurrence is bound locally. */
export const schema = "pdf-editor.proposal/1";
export type Scope =
  | {kind:"document"}
  | {kind:"selection"; ids:string[]}
  | {kind:"range"; id:string; from:number; to:number}
  | {kind:"area"; box:AuthorBox};
export type Permission = "preview" | "apply";
export interface Grant {
  scope: Scope;
  request: string;
  expiresAt: number;
  base: string;
  mode: Permission;
}

export function nonce() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, "0")).join("");
}
const reject = (): never => { throw problem("許可された範囲を超える提案です。", "scope", "対象を確認し、許可した場所だけに絞ってください。"); };
function ranged(s: Snapshot, scope: Extract<Scope,{kind:"range"}>) {
  const b = s.model.blocks.find(b => b.id === scope.id);
  if (!b || (b.kind !== "heading" && b.kind !== "paragraph")) return reject();
  const { from, to } = scope;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= to || to > b.text.length) return reject();
  const selected = b.text.slice(from, to);
  if (!selected.trim() || /[\p{Cs}]/u.test(selected)) return reject();
  return { b, selected };
}

function visible(b: NamedBlock) {
  switch (b.kind) {
    case "paragraph": case "heading": return { text: b.text };
    case "list": return { items: b.items };
    case "table": return { columns: b.columns.map(c => ({ id: c.id, label: c.label })), rows: b.rows };
    case "equation": return { latex: b.latex };
    default: return {};
  }
}
export function share(s: Snapshot, scope: Scope) {
  if (scope.kind === "range") {
    const { b, selected } = ranged(s, scope);
    return { scope: {kind: scope.kind, id: scope.id}, blocks: [{id: b.id, kind: b.kind, text: selected, fragments: []}] };
  }
  if (scope.kind === "area") return { scope, blocks: [] };
  const ids = scope.kind === "selection" ? new Set(scope.ids) : null;
  const frames = new Map(s.layout.parts.map(p => [p.id, p.fragments]));
  const blocks = s.model.blocks.filter(b => !ids || ids.has(b.id)).map(b => ({
    id: b.id, kind: b.kind, ...visible(b),
    fragments: (frames.get(b.id) ?? []).map(({page,x,y,width,height}) => ({page,x,y,width,height})),
  }));
  if (ids && (!ids.size || blocks.length !== ids.size)) return reject();
  return { scope, blocks };
}
export function grant(s: Snapshot, scope: Scope, mode: Permission): Grant {
  const context = share(s, scope);
  if (new TextEncoder().encode(JSON.stringify(context)).length > 1_000_000) {
    throw problem("選択内容が大きすぎます。", "limit", "部品か文字を選んで依頼してください。");
  }
  return { scope: structuredClone(scope), request: nonce(), base:s.revision, mode, expiresAt: Date.now() + 300_000 };
}

export function valid(g: Grant, s: Snapshot) {
  if (Date.now() >= g.expiresAt || g.base !== s.revision) {
    throw problem("この許可は期限切れ、または古い版です。", "expired", "範囲を確認して、今の版でやり直してください。");
  }
}
export function envelope(s: Snapshot, g: Grant) {
  valid(g,s);
  const { request, expiresAt, base, mode } = g;
  return structuredClone({ schema, request, base, expiresAt, mode, ...share(s,g.scope) });
}
type Dict = Record<string,unknown>;
function isRecord(x: unknown): x is Dict {
  return !!x && typeof x === "object" && !Array.isArray(x) &&
    (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
}
function inside(frame: AuthorBox, box: AuthorBox) {
  return frame.page === box.page && frame.x >= box.x - 0.001 && frame.y >= box.y - 0.001 &&
    frame.x + frame.width <= box.x + box.width + 0.001 && frame.y + frame.height <= box.y + box.height + 0.001;
}
function allowedImageChange(op: AuthorOperation) {
  // Even old, deleted assets retained only for undo must remain inaccessible.
  if (op.op === "insert" && (!op.block || op.block.kind === "image")) return false;
  if (op.op === "update" && (!isRecord(op.fields) || "asset" in op.fields)) return false;
  return true;
}
export function decodeProposal(s: Snapshot, g: Grant, packet: unknown): AuthorBatch {
  valid(g,s);
  if (!isRecord(packet) || Object.keys(packet).some(k => !["schema","request","base","ops"].includes(k)) ||
      ("schema" in packet && packet.schema !== schema) || packet.request !== g.request || packet.base !== g.base) {
    throw problem("依頼番号か文書の版が合いません。", "stale", "この画面から渡した最新の依頼に対する提案を使ってください。");
  }
  if (!Array.isArray(packet.ops) || !packet.ops.length || packet.ops.length > 100 || packet.ops.some(o => !isRecord(o))) {
    throw problem("提案には1〜100件の操作が必要です。", "operations");
  }
  if (new TextEncoder().encode(JSON.stringify(packet)).length > 1_048_576) {
    throw problem("提案が大きすぎます。", "limit", "1 MiB 以内に分けてください。");
  }
  const {scope} = g;
  const ops = structuredClone(packet.ops) as AuthorOperation[];
  if (scope.kind === "range") {
    const { b, selected } = ranged(s,scope);
    const op = ops[0];
    if (ops.length !== 1 || !op || op.op !== "replace" || op.id !== b.id || op.find !== selected ||
        typeof op.with !== "string" || Object.keys(op).some(k => !["op","id","find","with"].includes(k))) return reject();
    return { base:g.base, ops:[{ op:"update", id:b.id, fields:{text:b.text.slice(0,scope.from)+op.with+b.text.slice(scope.to)} }] };
  }
  const allowed = new Set(scope.kind === "selection" ? scope.ids : []);
  for (const op of ops) {
    if (!allowedImageChange(op)) return reject();
    if (scope.kind === "document") continue;
    if (scope.kind === "area") {
      if (op.op !== "insert" || op.after !== undefined || !op.block.at || !inside({...op.block.at,height:0},scope.box)) return reject();
      continue;
    }
    if (op.op === "insert" || op.op === "move") {
      if (!op.after || !allowed.has(op.after)) return reject();
      if (op.op === "insert") {
        if ("at" in op.block) return reject();
        continue;
      }
    }
    if (!["update","remove","move","replace","cell","rows"].includes(op.op) ||
        !("id" in op) || !op.id || !allowed.has(op.id)) return reject();
    if (op.op === "update" && "at" in op.fields) return reject();
  }
  return {base:g.base, ops};
}

/** The core can propagate a textual change to hidden equivalences. A narrow
 * grant must not alter ANY out-of-scope source, even for this good reason. */
export function checkImpact(g: Grant, p: Candidate) {
  if (p.base !== g.base) return reject();
  const scope = g.scope;
  if (scope.kind === "document") return;
  const ids = new Set(scope.kind === "selection" ? scope.ids : scope.kind === "range" ? [scope.id] : []);
  if (p.diff.settings.length || [...p.diff.changed, ...p.diff.removed, ...p.diff.moved].some(k => !ids.has(k))) return reject();
  if (scope.kind === "area") {
    for (const id of p.diff.inserted) {
      const part = p.layout.parts.find(x => x.id === id);
      if (!part?.fragments.length || !part.fragments.every(x => inside(x,scope.box))) return reject();
    }
  }
}

export type ProposalAPI = Readonly<{
  read(): ReturnType<typeof envelope> | null;
  propose(packet: unknown): Promise<{ok:true;status:"preview"|"applied"} | {ok:false;code:string}>;
}>;

declare global {
  interface Window { pdfEditorProposal?: ProposalAPI }
}
