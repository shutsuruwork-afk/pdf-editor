// つないだ AI の提案の帳面（EditSession.propose。docs/tab-bridge.md「提案」）：文書は変えず、当たる所を版ごとに探し直し、
// 帳面から外した提案の行方（反映・捨てた・取り下げた）を AI に返せる。反映そのもの（worker の aiEdit）は tab-bridge.gate
import { expect, it } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

function open() {
  return new EditSession(PdfDocument.load(makePdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 100 Td (Quick brown fox) Tj ET" },
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ])));
}

it("lists a request without touching the document, and places each edit on the current text", () => {
  const s = open();
  const put = s.propose("Agent", [{ page: 0, find: "brown", replace: "red" }, { page: 0, find: "red fox", replace: "red cat" }]);
  expect(put).toEqual({ request: 1, ids: [1, 2] });
  const snap = s.getSnapshot();
  expect(snap.revision).toBe(0);
  expect(snap.dirty).toBeFalsy();
  expect(snap.canUndo).toBeFalsy();
  // 2つめは1つめを当てた後の字に当たる：今の字では場所がない
  expect(snap.proposals!.map((p) => [p.find, p.by, !!p.at])).toEqual([["brown", "Agent", true], ["red fox", "Agent", false]]);
  expect(s.proposalStates([1, 2])).toEqual(["pending", "pending"]);
});

it("refuses the whole request when one edit is missing or ambiguous", () => {
  const s = open();
  expect(s.propose("Agent", [{ page: 0, find: "Hello", replace: "Hi" }, { page: 0, find: "nowhere", replace: "x" }])).toEqual({ refused: { index: 1, code: "missing" } });
  expect(s.propose("Agent", [{ page: 0, find: "o", replace: "0" }])).toEqual({ refused: { index: 0, code: "ambiguous", count: 4 } });
  expect(s.propose("Agent", [{ page: 3, find: "Hello", replace: "Hi" }])).toEqual({ refused: { index: 0, code: "page" } });
  expect(s.getSnapshot().proposals).toBeUndefined();
});

it("remembers what happened to each proposal once it leaves the list", () => {
  const s = open();
  s.propose("Agent", [{ page: 0, find: "Hello", replace: "Hi" }, { page: 0, find: "World", replace: "There" }, { page: 0, find: "fox", replace: "cat" }]);
  s.dropProposals([1], "applied");
  s.dropProposals([2], "dropped");
  expect(s.proposalStates([1, 2, 3])).toEqual(["applied", "dropped", "pending"]);
  s.dropProposals(s.pendingOf(1), "withdrawn");
  expect(s.proposalStates([1, 2, 3])).toEqual(["applied", "dropped", "withdrawn"]);
  expect(s.getSnapshot().proposals).toBeUndefined();
  // 外したものを、もう1度外しても行方は変わらない
  s.dropProposals([1], "dropped");
  expect(s.proposalStates([1])).toEqual(["applied"]);
});
