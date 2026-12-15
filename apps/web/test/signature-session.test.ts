// 署名・時刻印のある文書を通常の画面で直すとき（src/edit/session.ts の signature）。編集しようとしたら、署名が
// 無効になると確かめ、確かめてから字を入れる。署名した人が変更を禁じた文書（DocMDP の段階 1）は表示のみ。
import { describe, expect, it } from "vitest";
import { PdfDocument, lineText, linePoint } from "@pdf-editor/core";
import { PdfBuilder, enc } from "../../../packages/core/test/helpers/build";
import { EditSession } from "../src/edit/session";

function signed(level: 1 | 2 | null): PdfDocument {
  const b = new PdfBuilder();
  const perms = level ? "/Perms << /DocMDP 20 0 R >>" : "";
  b.obj(1, `<< /Type /Catalog /Pages 2 0 R ${perms} /AcroForm << /Fields [21 0 R] /SigFlags 3 >> >>`);
  b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> >>");
  b.stream(4, "", enc("BT /F1 12 Tf 100 700 Td (Hello World) Tj ET"));
  b.obj(10, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  b.obj(20, `<< /Type /Sig /Filter /Adobe.PPKLite /ByteRange [0 1 2 3] /Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /P ${level ?? 2} >> >>] >>`);
  b.obj(21, "<< /FT /Sig /T (s) /V 20 0 R >>");
  b.xrefTable("<< /Size 22 /Root 1 0 R >>");
  return PdfDocument.load(b.bytes());
}

/** Hello の後ろにキャレットを置く */
function caret(s: EditSession): void {
  const line = s.page(0)!.lines[0]!;
  s.press(0, linePoint(line, line.stops[5]!, line.baseline - line.ascent / 2) as [number, number], 2, "caret");
  expect(s.getSnapshot().selection).not.toBeNull();
}
const text = (s: EditSession) => s.page(0)!.lines.map(lineText).join("\n");

describe("a signed document in the ordinary editor", () => {
  it("asks before the first change, and makes the change once confirmed", () => {
    const s = new EditSession(signed(null));
    expect(s.getSnapshot().signature).toEqual({ locked: false, asking: false, accepted: false });
    caret(s);
    s.insert("!");
    expect(s.getSnapshot().signature?.asking).toBe(true);
    expect(s.getSnapshot().dirty).toBe(false);
    s.acceptSignature();
    expect(s.getSnapshot().signature).toEqual({ locked: false, asking: false, accepted: true });
    expect(text(s)).toContain("Hello!");
    expect(s.getSnapshot().dirty).toBe(true);
  });
  it("changes nothing when the person declines, and asks again next time", () => {
    const s = new EditSession(signed(2));
    caret(s);
    s.remove(-1);
    expect(s.getSnapshot().signature?.asking).toBe(true);
    s.declineSignature();
    expect(s.getSnapshot().signature?.asking).toBe(false);
    expect(text(s)).toContain("Hello World");
    s.remove(-1);
    expect(s.getSnapshot().signature?.asking).toBe(true);
  });
  it("opens a document whose signer forbade changes for reading only", () => {
    const s = new EditSession(signed(1));
    expect(s.getSnapshot().signature?.locked).toBe(true);
    expect(s.getSnapshot().notice?.text).toMatch(/表示のみ/);
    caret(s);
    s.insert("!");
    s.acceptSignature();
    expect(s.getSnapshot().signature?.asking).toBe(false);
    expect(text(s)).toContain("Hello World");
    expect(s.getSnapshot().dirty).toBe(false);
  });
});
