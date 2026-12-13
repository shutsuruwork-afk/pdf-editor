import { describe, expect, it } from "vitest";
import { edited, initialize } from "../src/authoring/model";
import { attempt, copy } from "../src/authoring/validate";
import type { AuthorDraft, AuthorOperation } from "../src/authoring/types";

const start: AuthorDraft = {
  blocks: [
    { kind: "heading", id: "intro", text: "Section A" },
    { kind: "paragraph", text: "A paragraph" },
    { kind: "table", id: "cost", columns: [{ id: "item", label: "Name" }, { id: "qty", label: "No." }],
      rows: [{ id: "tea", cells: { item: "Tea", qty: 2 } }] },
  ],
};

describe("intent-level authoring transactions", () => {
  it("uses stable names for parts, rows and columns, even after a move", () => {
    const src = initialize(start);
    const a = edited(src, [
      { op: "move", id: "cost", after: null },
      { op: "cell", id: "cost", row: "tea", column: "qty", value: 9 },
      { op: "insert", after: "intro", block: { kind: "paragraph", text: "Opening" } },
      { op: "replace", id: "part-1", find: "A", with: "One" },
    ]);
    expect(a.model.blocks.map(b => b.id)).toEqual(["cost", "intro", "part-2", "part-1"]);
    expect(a.model.blocks[0]).toMatchObject({ rows: [{ id: "tea", cells: { item: "Tea", qty: 9 } }] });
    expect(a.model.blocks[3]).toMatchObject({ text: "One paragraph" });
    expect(src).toEqual(initialize(start));
  });
  it("never applies the first of several operations when a later target is ambiguous", () => {
    const src = initialize(start);
    const result = attempt(() => edited(src, [
      { op: "remove", id: "cost" }, { op: "replace", find: "A", with: "B" },
    ]));
    expect(result).toMatchObject({ ok: false, issue: { code: "ambiguous", operation: 1 } });
    expect(src.model.blocks).toHaveLength(3);
  });
  it("reports unknown fields instead of keeping stale or opaque data", () => {
    for (const op of [
      { op: "update", id: "intro", fields: { command: "drop" } },
      { op: "cell", id: "cost", row: "tea", column: "price", value: 33 },
      { op: "insert", block: { id: "intro", kind: "break" } },
      { op: "insert", block: { kind: "paragraph" } },
      { op: "rows", id: "cost", rows: [null] },
      { op: "style", name: "body", fields: { size: NaN } },
    ]) expect(attempt(() => edited(initialize(start), [op as AuthorOperation])).ok).toBe(false);
  });
  it("does not run callbacks or follow prototype, cycle or deep inputs", () => {
    let calls = 0;
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const v of [cyclic, { get content() { calls++; return "text"; } },
      JSON.parse('{"__proto__":{"x":1}}'), new Array(1_000_000)]) {
      expect(attempt(() => copy(v)).ok).toBe(false);
    }
    expect(calls).toBe(0);
  });
  it("round-trips IDs beyond ten and never reorders numerical arrays", () => {
    const s = initialize({ blocks: Array.from({ length: 40 }, (_,i) => ({ kind: "paragraph", text: String(i) })) });
    expect(s.model.blocks.map(b => b.id)).toEqual(Array.from({ length: 40 }, (_,i) => "part-" + (i+1)));
  });
});
