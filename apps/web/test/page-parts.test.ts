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
  const parts = s.pageParts(0);
  if (typeof parts === "string") throw new Error(parts);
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
