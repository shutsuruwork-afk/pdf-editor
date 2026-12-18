// 署名・時刻印のある文書を通常の画面で直すとき（src/edit/session.ts の signature）。編集しようとしたら、署名が
// 無効になると確かめ、確かめてから字を入れる。署名した人が変更を禁じた文書（DocMDP の段階 1）は表示のみ。
import { describe, expect, it } from "vitest";
import { PdfDocument, lineText, linePoint } from "@pdf-editor/core";
import { signedPdf } from "../../../packages/core/test/helpers/signed";
import { EditSession, SIGNATURE_ADDED, SIGNATURE_BROKEN } from "../src/edit/session";

const HELLO = { content: "BT /F1 12 Tf 100 700 Td (Hello World) Tj ET", resources: "<< /Font << /F1 7 0 R >> >>", objects: ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"] };

/** 署名した文書（level があれば、作成者の署名として DocMDP の段階をつける） */
function signedBytes(level: 1 | 2 | null): Uint8Array {
  return signedPdf({
    ...HELLO,
    ...(level ? { catalog: "/Perms << /DocMDP 5 0 R >>", sigExtra: `/Reference [<< /Type /SigRef /TransformMethod /DocMDP /TransformParams << /P ${level} >> >>]` } : {}),
  });
}
const signed = (level: 1 | 2 | null) => PdfDocument.load(signedBytes(level));

/** Hello の後ろにキャレットを置く */
/** 開いた直後の確かめ（worker は最初の状態を返してから行う）まで済ませた編集 */
function open(doc: PdfDocument): EditSession {
  const s = new EditSession(doc);
  s.verifySignatures();
  return s;
}

function caret(s: EditSession): void {
  const line = s.page(0)!.lines[0]!;
  s.press(0, linePoint(line, line.stops[5]!, line.baseline - line.ascent / 2) as [number, number], 2, "caret");
  expect(s.getSnapshot().selection).not.toBeNull();
}
const text = (s: EditSession) => s.page(0)!.lines.map(lineText).join("\n");

describe("a signed document in the ordinary editor", () => {
  it("asks the human when a connected AI tries to change it, and lets the AI through only once the human confirms", () => {
    const s = open(signed(null));
    expect(s.aiBlocked()).toBe("signature");
    s.askSignatureFor("Hands");
    expect(s.getSnapshot().signature).toEqual({ locked: false, asking: true, accepted: false, for: "Hands" });
    // 人がやめれば、AI はまだ断られる
    s.declineSignature();
    expect(s.getSnapshot().signature).toEqual({ locked: false, asking: false, accepted: false });
    expect(s.aiBlocked()).toBe("signature");
    s.askSignatureFor("Hands");
    s.acceptSignature();
    expect(s.getSnapshot().signature).toEqual({ locked: false, asking: false, accepted: true });
    expect(s.aiBlocked()).toBeNull();
    // 変更を禁じた文書には、確かめを出さない
    const locked = open(signed(1));
    locked.askSignatureFor("Hands");
    expect(locked.getSnapshot().signature?.asking).toBe(false);
    expect(locked.aiBlocked()).toBe("restricted");
  });

  it("asks before the first change, and makes the change once confirmed", () => {
    const s = open(signed(null));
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
    const s = open(signed(2));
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
    const s = open(signed(1));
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

describe("checking a signature when the document opens", () => {
  it("says nothing more for an untouched signature", () => {
    const s = open(signed(null));
    expect(s.getSnapshot().signatureCheck).toBeUndefined();
    expect(s.getSnapshot().notice).toBeNull();
  });
  it("warns when the file was changed after signing, and leaves nothing to protect", () => {
    const bytes = signedBytes(null);
    const at = new TextDecoder().decode(bytes).indexOf("(Hello World)") + 1;
    bytes[at] = "J".charCodeAt(0);
    const s = open(PdfDocument.load(bytes));
    expect(s.getSnapshot().signatureCheck).toBe("broken");
    expect(s.getSnapshot().notice?.text).toBe(SIGNATURE_BROKEN);
    // 署名はもう無効：確かめずに直せ、保存も別名にしない
    expect(s.getSnapshot().signature).toBeUndefined();
    caret(s);
    s.insert("!");
    expect(text(s)).toContain("Jello!");
  });
  it("checks after the first state, and lets a held change through when every signature turns out already broken", () => {
    const bytes = signedBytes(null);
    bytes[new TextDecoder().decode(bytes).indexOf("(Hello World)") + 1] = "J".charCodeAt(0);
    const s = new EditSession(PdfDocument.load(bytes));
    expect(s.getSnapshot().signatureCheck).toBeUndefined();
    caret(s);
    s.insert("!");
    expect(s.getSnapshot().signature?.asking).toBe(true);
    s.verifySignatures();
    expect(s.getSnapshot().signature).toBeUndefined();
    expect(text(s)).toContain("Jello!");
  });
  it("finds our own saved copy changed after signing; the signature and its field are kept as they were", () => {
    const s = open(signed(null));
    caret(s);
    s.insert("!");
    s.acceptSignature();
    const copy = s.doc.rewrite();
    const reopened = PdfDocument.load(copy);
    const field = reopened.resolve((reopened.catalog!.get("AcroForm") as never as { get(k: string): unknown }).get("Fields") as never) as unknown[];
    expect(field).toHaveLength(1);
    const again = open(reopened);
    expect(again.getSnapshot().signatureCheck).toBe("broken");
    expect(again.getSnapshot().notice?.text).toBe(SIGNATURE_BROKEN);
  });
  it("notes, quietly, an addition after signing that left the signed version intact", () => {
    const doc = signed(null);
    doc.createObject(1);
    const s = open(PdfDocument.load(doc.save()));
    expect(s.getSnapshot().signatureCheck).toBe("added");
    expect(s.getSnapshot().notice).toMatchObject({ text: SIGNATURE_ADDED, tone: "info" });
    expect(s.getSnapshot().signature?.locked).toBe(false);
  });
});
