// ページの部品（EditSession.pageParts）：つないだ AI の見取り図（tab_parts。docs/tab-bridge.md「見る」）。
// 段落ごとに、ページの文と同じ読み方の文・行を囲む枠（ユーザー空間）・直せない理由。画面の測り方への変換は tab-shot.gate
import { expect, it } from "vitest";
import { PdfDocument } from "@pdf-editor/core";
import { EditSession } from "../src/edit/session";
import { makePdf } from "./helpers/app";

const open = (catalog = "<< /Type /Catalog /Pages 2 0 R >>") => new EditSession(PdfDocument.load(makePdf([
  catalog,
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  { dict: "", stream: "BT /F1 14 Tf 20 150 Td (Hello World) Tj ET BT /F1 14 Tf 20 100 Td (Quick brown fox) Tj ET BT /F1 14 Tf 20 84 Td (jumps over) Tj ET" },
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
])));

it("lists each paragraph with its text, in reading order, and the box around its lines", () => {
  const s = open();
  const read = s.pageParts(0);
  if (typeof read === "string") throw new Error(read);
  expect(read.version).toBe(0);
  const parts = read.parts;
  expect(parts.map((p) => p.text)).toEqual(["Hello World", "Quick brown fox jumps over"]);
  // ページの文（tab_read）と同じ文を、同じ順に
  expect(parts.map((p) => p.text).join("\n")).toBe(s.pageText(0));
  const [x0, y0, x1, y1] = parts[0]!.box;
  expect(x0).toBeLessThan(20);
  expect(x1).toBeGreaterThan(20 + 70);
  expect(y0).toBeLessThan(150);
  expect(y1).toBeGreaterThan(150 + 9);
  // 2行の段落は、2行とも囲む
  expect(parts[1]!.box[1]).toBeLessThan(84);
  expect(parts[1]!.box[3]).toBeGreaterThan(100 + 9);
  expect(parts.some((p) => p.locked)).toBe(false);
  expect(s.pageParts(1)).toBe("page");
});

it("turns edits that name a part into edits of the text read in that version, from the end of the page backwards", () => {
  const s = open();
  // 段落の中だけで探す（「o」はページに何度もあるが、1つめの段落の中の2つめ）。find がなければ段落の文の全体
  const named = s.resolveParts(0, [{ page: 0, part: 0, find: "o", occurrence: 2, replace: "0" }, { page: 0, part: 1, replace: "Slow red cat" }]);
  expect(named).toEqual({ edits: [{ page: 0, find: "Quick brown fox jumps over", replace: "Slow red cat", occurrence: 1 }, { page: 0, find: "o", replace: "0", occurrence: 2 }], order: [1, 0] });
  // 直すのは、人の直しと同じ入口：後ろの段落から直せば、前の当たりはずれない
  for (const e of (named as { edits: { page: number; find: string; replace: string; occurrence?: number }[] }).edits) expect(s.aiReplace(e.page, e.find, e.replace, e.occurrence).status).toBe("sent");
  expect(s.pageText(0)).toBe("Hello W0rld\nSlow red cat");
  // 名前は版の中だけ。段落がない・段落の中にない・段落の中で何度もある・重なる・混ぜる
  expect(s.resolveParts(0, [{ page: 0, part: 0, replace: "x" }])).toEqual({ refused: { index: 0, code: "stale" } });
  const v = s.getSnapshot().revision;
  expect(s.resolveParts(v, [{ page: 0, part: 5, replace: "x" }])).toEqual({ refused: { index: 0, code: "part" } });
  expect(s.resolveParts(v, [{ page: 0, part: 0, find: "cat", replace: "x" }])).toEqual({ refused: { index: 0, code: "missing" } });
  expect(s.resolveParts(v, [{ page: 0, part: 0, find: "l", replace: "x" }])).toEqual({ refused: { index: 0, code: "ambiguous", count: 3 } });
  expect(s.resolveParts(v, [{ page: 0, part: 1, find: "red", replace: "x" }, { page: 0, part: 1, replace: "y" }])).toEqual({ refused: { index: 1, code: "overlap" } });
  expect(s.resolveParts(v, [{ page: 0, part: 1, replace: "y" }, { page: 0, find: "Hello", replace: "Hi" }])).toEqual({ refused: { index: 1, code: "mixed" } });
  expect(s.resolveParts(v, [{ page: 3, part: 0, replace: "y" }])).toEqual({ refused: { index: 0, code: "page" } });
});
