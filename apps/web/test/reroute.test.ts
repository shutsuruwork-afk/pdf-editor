// 作成画面が断った作成PDFを通常の画面で開くときの決め方（src/reroute.ts）。元のファイルには上書きしない。
import { describe, expect, it } from "vitest";
import { plainCopyName, rerouteFor, saveTarget, signedSaveTarget } from "../src/reroute";

const original = { name: "見積書.pdf" } as unknown as FileSystemFileHandle;

describe("a refused authored PDF in the ordinary editor", () => {
  it("never saves over the original file, and suggests another name", () => {
    const rerouted = rerouteFor({ code: "changed", message: "一致しません" });
    expect(rerouted.readOnly).toBe(false);
    expect(saveTarget("見積書.pdf", original, rerouted)).toEqual({ handle: null, name: "見積書_通常PDF.pdf" });
    expect(saveTarget("見積書.pdf", original, null)).toEqual({ handle: original, name: "見積書.pdf" });
  });
  it("opens a PDF from a newer editor for reading only", () => {
    expect(rerouteFor({ code: "newer", message: "新しい版" })).toEqual({ message: "新しい版", readOnly: true });
    for (const code of ["version", "changed", "foreign", "locked", "limit", "signed"]) expect(rerouteFor({ code, message: "" }).readOnly).toBe(false);
  });
  it("names the copy apart from the original", () => {
    expect(plainCopyName("a.pdf")).toBe("a_通常PDF.pdf");
    expect(plainCopyName("A.PDF")).toBe("A_通常PDF.pdf");
    expect(plainCopyName("memo")).toBe("memo_通常PDF.pdf");
  });
});

describe("a signed document in the ordinary editor", () => {
  const copy = { name: "契約書_通常PDF.pdf" } as unknown as FileSystemFileHandle;
  it("never saves over the signed original: the first save goes to another name", () => {
    expect(signedSaveTarget("契約書.pdf", original, original, true)).toEqual({ handle: null, name: "契約書_通常PDF.pdf" });
    expect(signedSaveTarget("契約書.pdf", null, null, true)).toEqual({ handle: null, name: "契約書_通常PDF.pdf" });
  });
  it("saves to the copy once there is one, and leaves unsigned documents as they are", () => {
    expect(signedSaveTarget("契約書.pdf", copy, original, true)).toEqual({ handle: copy, name: "契約書.pdf" });
    expect(signedSaveTarget("契約書.pdf", original, original, false)).toEqual({ handle: original, name: "契約書.pdf" });
  });
  it("does not add the suffix twice", () => {
    expect(signedSaveTarget("契約書_通常PDF.pdf", null, null, true).name).toBe("契約書_通常PDF.pdf");
  });
});
