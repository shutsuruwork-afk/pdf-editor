import type { AuthorBox } from "./types";

/** What an AI proposal may change, for a scope the person granted.
 *
 * The one rule for both ways in: the editing tab (apps/web studio/grant.ts),
 * which applies the change to the document, and the local bridge
 * (scripts/bridge/policy.mjs), which reviews it before handing it back.
 * Two copies drifted apart once (the tab let Alt text and labels through);
 * keep every check here so neither side can be looser than the other.
 * The checks see only operations and the parts shared for the scope, never
 * the PDF or the hidden model. */
export type ProposalScope =
  | { kind: "document" }
  | { kind: "selection"; ids: readonly string[] }
  | { kind: "range"; id: string }
  | { kind: "area"; box: AuthorBox };

/** A part as shared for the scope. For a range: the selected text only. */
export interface ProposalPart { id: string; kind: string; text?: string }

export interface ProposalRefusal {
  /** input: the operation is not in the form the scope accepts. */
  code: "scope" | "limit" | "input";
  /** Index of the first operation that goes beyond the grant. */
  operation?: number;
}

export const proposalLimits = {
  operations: 100,
  bytes: 1024 * 1024,
  /** Replacement text for a selected range. */
  replacement: 8192,
} as const;

type Dict = Record<string, unknown>;
const control = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
const selectionOps = ["update", "remove", "cell", "rows", "replace", "move", "insert"];
const has = (o: Dict, k: string) => Object.hasOwn(o, k);
function record(x: unknown): x is Dict {
  return !!x && typeof x === "object" && !Array.isArray(x) &&
    (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
}
function finite(...n: unknown[]) { return n.every(v => typeof v === "number" && Number.isFinite(v)); }

/** Placement of an inserted part must start inside the marked area and,
 * where its height is given, end inside it. */
function placed(block: Dict, box: AuthorBox) {
  const at = block.at;
  if (!record(at)) return false;
  const { page, x, y, width } = at;
  if (page !== box.page || !finite(x, y, width)) return false;
  const px = x as number, py = y as number, pw = width as number;
  if (!(px >= box.x && py >= box.y && pw > 0 && px + pw <= box.x + box.width + 1e-7 && py < box.y + box.height)) return false;
  const h = block.height;
  return h === undefined || (finite(h) && py + (h as number) <= box.y + box.height + 1e-7);
}

/** null when every operation stays within the grant, else why not. */
export function proposalRefusal(ops: unknown, scope: ProposalScope, parts: readonly ProposalPart[]): ProposalRefusal | null {
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > proposalLimits.operations ||
      new TextEncoder().encode(JSON.stringify(ops)).length > proposalLimits.bytes) return { code: "limit" };
  const shared = new Map(parts.map(p => [p.id, p]));
  if (scope.kind === "range") {
    // One replacement of exactly the selected text, never widened to a global one.
    if (ops.length !== 1) return { code: "scope" };
    const a = ops[0], selected = parts.length === 1 && parts[0]!.id === scope.id ? parts[0]!.text : undefined;
    if (!record(a) || Object.keys(a).length !== 4 || !["op", "id", "find", "with"].every(k => has(a, k))) return { code: "input" };
    const ok = a.op === "replace" && a.id === scope.id && typeof selected === "string" && a.find === selected &&
      typeof a.with === "string" && a.with.length <= proposalLimits.replacement && !control.test(a.with);
    return ok ? null : { code: "scope" };
  }
  for (const [operation, a] of ops.entries()) {
    const refused = { code: "scope", operation } as const;
    if (!record(a)) return refused;
    const block = record(a.block) ? a.block : undefined, fields = record(a.fields) ? a.fields : undefined;
    // Images and their assets, even old ones kept only for undo, stay out of reach.
    if (a.op === "insert" && (!block || block.kind === "image" || has(block, "asset"))) return refused;
    if (a.op === "update" && (!fields || has(fields, "asset"))) return refused;
    // A proposal cannot silently change hidden accessibility text.
    if (a.op === "update" && (has(fields!, "alt") || has(fields!, "label"))) return refused;
    if (a.op === "replace") {
      const target = typeof a.id === "string" ? shared.get(a.id) : undefined;
      if (!target || target.kind === "shape" || target.kind === "image") return refused;
    }
    if (scope.kind === "document") continue;
    if (block?.kind === "contents") return refused;
    if (a.op === "update" && (has(fields!, "style") || has(fields!, "depth"))) return refused;
    if (a.op === "insert" && has(block!, "style")) return refused;
    if (scope.kind === "area") {
      if (a.op !== "insert" || has(a, "after") || !placed(block!, scope.box)) return refused;
      continue;
    }
    // selection
    if (typeof a.op !== "string" || !selectionOps.includes(a.op)) return refused;
    if (a.op !== "insert" && !(typeof a.id === "string" && shared.has(a.id))) return refused;
    if ((a.op === "move" || a.op === "insert") && !(typeof a.after === "string" && shared.has(a.after))) return refused;
    if (fields && has(fields, "at")) return refused;
    if (block && has(block, "at")) return refused;
  }
  return null;
}
