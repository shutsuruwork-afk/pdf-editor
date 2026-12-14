// AI の提案を許す規則（src/authoring/proposal.ts）。画面（apps/web の grant.ts）とブリッジ
// （scripts/bridge/policy.mjs）が同じこの関数を使う。前は2つの写しがあり、画面の側だけが
// 代替テキストと label の書き換えを通していた。
import { describe, expect, it } from "vitest";
import { proposalImpact, proposalRefusal, type ProposalPart, type ProposalScope } from "../src";

const parts: ProposalPart[] = [
  { id: "lead", kind: "paragraph", text: "午前9時に集合" },
  { id: "pic", kind: "image" },
  { id: "line", kind: "shape" },
];
const document: ProposalScope = { kind: "document" };
const selection: ProposalScope = { kind: "selection", ids: ["lead", "pic", "line"] };
const box = { page: 1, x: 10, y: 20, width: 100, height: 50 };
const area: ProposalScope = { kind: "area", box };
const refusal = (scope: ProposalScope, ...ops: unknown[]) => proposalRefusal(ops, scope, scope.kind === "area" ? [] : parts);

describe("one rule for every way an AI proposal comes in", () => {
  it("never lets a proposal change hidden accessibility text, whatever the scope", () => {
    for (const scope of [document, selection]) {
      expect(refusal(scope, { op: "update", id: "pic", fields: { alt: "別の説明" } })).toEqual({ code: "scope", operation: 0 });
      expect(refusal(scope, { op: "update", id: "line", fields: { label: "x" } })?.code).toBe("scope");
      expect(refusal(scope, { op: "update", id: "lead", fields: { text: "午前10時に集合" } })).toBeNull();
    }
  });
  it("keeps images and their assets out of reach", () => {
    for (const op of [
      { op: "insert", after: "lead", block: { kind: "image", asset: "a", alt: "画像" } },
      { op: "insert", after: "lead", block: { kind: "paragraph", text: "x", asset: "a" } },
      { op: "insert", after: "lead" },
      { op: "update", id: "pic", fields: { asset: "old" } },
      { op: "update", id: "pic" },
    ]) expect(refusal(document, op), JSON.stringify(op)).not.toBeNull();
  });
  it("replaces text only inside a named part that shows text", () => {
    expect(refusal(document, { op: "replace", id: "lead", find: "9", with: "10" })).toBeNull();
    for (const op of [
      { op: "replace", find: "9", with: "10" },
      { op: "replace", id: "pic", find: "a", with: "b" },
      { op: "replace", id: "line", find: "a", with: "b" },
      { op: "replace", id: "elsewhere", find: "a", with: "b" },
    ]) expect(refusal(document, op), JSON.stringify(op)).not.toBeNull();
  });
  it("keeps a narrow grant away from styles, contents and placement", () => {
    for (const op of [
      { op: "update", id: "lead", fields: { style: "big" } },
      { op: "update", id: "lead", fields: { depth: 2 } },
      { op: "update", id: "lead", fields: { at: { page: 1, x: 0, y: 0, width: 9 } } },
      { op: "insert", after: "lead", block: { kind: "paragraph", text: "x", style: "big" } },
      { op: "insert", after: "lead", block: { kind: "contents" } },
      { op: "insert", after: "lead", block: { kind: "paragraph", text: "x", at: { page: 1, x: 0, y: 0, width: 9 } } },
      { op: "insert", block: { kind: "paragraph", text: "x" } },
      { op: "move", id: "lead", after: "hidden" },
      { op: "remove", id: "hidden" },
      { op: "style", name: "body", fields: { size: 12 } },
      { op: "paper", fields: { width: 100 } },
      { op: "title", text: "x" },
    ]) expect(refusal(selection, op), JSON.stringify(op)).not.toBeNull();
    expect(refusal(selection, { op: "insert", after: "lead", block: { kind: "paragraph", text: "x" } })).toBeNull();
    expect(refusal(selection, { op: "move", id: "lead", after: "line" })).toBeNull();
    expect(refusal(document, { op: "style", name: "body", fields: { size: 12 } })).toBeNull();
  });
  it("places an insertion inside the marked area and nowhere else", () => {
    const insert = (at: object, extra: object = {}) => ({ op: "insert", block: { kind: "paragraph", text: "ここ", at, ...extra } });
    expect(refusal(area, insert({ page: 1, x: 10, y: 20, width: 100 }))).toBeNull();
    expect(refusal(area, insert({ page: 1, x: 10, y: 20, width: 100 }, { height: 50 }))).toBeNull();
    for (const op of [
      insert({ page: 2, x: 10, y: 20, width: 100 }),
      insert({ page: 1, x: 9.9, y: 20, width: 100 }),
      insert({ page: 1, x: 10, y: 20, width: 100.1 }),
      insert({ page: 1, x: 10, y: 70, width: 10 }),
      insert({ page: 1, x: 10, y: 20, width: 0 }),
      insert({ page: 1, x: 10, y: 20, width: Number.NaN }),
      insert({ page: 1, x: 10, y: 20, width: 100 }, { height: 51 }),
      { ...insert({ page: 1, x: 10, y: 20, width: 100 }), after: "lead" },
      { op: "update", id: "lead", fields: { text: "x" } },
    ]) expect(refusal(area, op), JSON.stringify(op)).not.toBeNull();
  });
  it("binds a range to one replacement of exactly the selected text", () => {
    const range: ProposalScope = { kind: "range", id: "lead" };
    const selected = [{ id: "lead", kind: "paragraph", text: "9時" }];
    const op = { op: "replace", id: "lead", find: "9時", with: "10時" };
    expect(proposalRefusal([op], range, selected)).toBeNull();
    expect(proposalRefusal([op, op], range, selected)?.code).toBe("scope");
    expect(proposalRefusal([{ ...op, all: true }], range, selected)?.code).toBe("input");
    expect(proposalRefusal([{ ...op, find: "9" }], range, selected)?.code).toBe("scope");
    expect(proposalRefusal([{ ...op, with: "x".repeat(8193) }], range, selected)?.code).toBe("scope");
    expect(proposalRefusal([{ ...op, with: "改\u0007行" }], range, selected)?.code).toBe("scope");
    expect(proposalRefusal([op], range, [])?.code).toBe("scope");
  });
  it("bounds the size of a proposal", () => {
    expect(refusal(document)).toEqual({ code: "limit" });
    expect(proposalRefusal(Array(101).fill({ op: "remove", id: "lead" }), document, parts)?.code).toBe("limit");
    expect(refusal(document, { op: "update", id: "lead", fields: { text: "x".repeat(1024 * 1024) } })?.code).toBe("limit");
    expect(proposalRefusal("ops", document, parts)?.code).toBe("limit");
  });
});

describe("proposalImpact: one judgment for the tab, the bridge and the CLI", () => {
  const diff = { inserted: [], removed: [], changed: [], moved: [], reflowed: [], pages: [1], settings: [] };
  const layout = { pages: 1, scale: 1, parts: [], notices: [] };
  const before = { pages: 1, scale: 1 };
  const sel = { kind: "selection", ids: ["a"] } as const;
  const judge = (p: Partial<Parameters<typeof proposalImpact>[0]>) =>
    proposalImpact({ scope: sel, granted: new Set(["a"]), diff, layout, before, direct: true, ...p });
  it("rejects a change to a source outside the grant, or to the settings", () => {
    expect(judge({ diff: { ...diff, changed: ["a", "b"] } }).kind).toBe("reject");
    expect(judge({ diff: { ...diff, settings: ["title"] } }).kind).toBe("reject");
    expect(judge({ diff: { ...diff, moved: ["b"] } }).kind).toBe("reject");
  });
  it("previews a postscript that adds a page and changes the page-count field, even when direct is allowed", () => {
    const r = judge({ diff: { ...diff, inserted: ["p"], reflowed: ["@footer"] }, layout: { ...layout, pages: 2 } });
    expect(r).toEqual({ kind: "preview", reasons: ["reflow", "pages"] });
  });
  it("applies directly only when asked, within the grant and with nothing to show", () => {
    expect(judge({ diff: { ...diff, changed: ["a"] } })).toEqual({ kind: "apply" });
    expect(judge({ diff: { ...diff, changed: ["a"] }, direct: false })).toEqual({ kind: "preview", reasons: ["asked"] });
    expect(judge({ diff: { ...diff, changed: ["a"] }, layout: { ...layout, scale: 0.9 } }).kind).toBe("preview");
  });
  it("previews any notice, and refuses hidden text cleaned outside the grant", () => {
    const notice = (code: string, id?: string) => ({ severity: "notice" as const, code, message: "", next: "", id });
    expect(judge({ layout: { ...layout, notices: [notice("fit")] } }).kind).toBe("preview");
    expect(judge({ layout: { ...layout, notices: [notice("hidden-cleaned", "a")] } }).kind).toBe("preview");
    expect(judge({ layout: { ...layout, notices: [notice("hidden-cleaned", "b")] } }).kind).toBe("reject");
  });
  it("lets a whole-document grant change anything, but still previews notices", () => {
    const doc = { scope: { kind: "document" } as const, granted: new Set<string>() };
    expect(judge({ ...doc, diff: { ...diff, changed: ["x"], reflowed: ["y"] }, layout: { ...layout, pages: 3 } })).toEqual({ kind: "apply" });
    expect(judge({ ...doc, layout: { ...layout, notices: [{ severity: "warning", code: "faint", message: "", next: "" }] } }).kind).toBe("preview");
  });
  it("rejects a part inserted outside the marked area", () => {
    const box = { page: 1, x: 0, y: 0, width: 100, height: 100 };
    const part = (y: number) => ({ id: "n", kind: "paragraph", fragments: [{ page: 1, x: 10, y, width: 50, height: 20 }] });
    const area = { scope: { kind: "area", box } as const, granted: new Set<string>(), diff: { ...diff, inserted: ["n"] } };
    expect(judge({ ...area, layout: { ...layout, parts: [part(10)] as never } }).kind).toBe("apply");
    expect(judge({ ...area, layout: { ...layout, parts: [part(90)] as never } }).kind).toBe("reject");
  });
});
