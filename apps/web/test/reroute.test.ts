// 作成画面が断った作成PDFを通常の画面で開くときの決め方（src/reroute.ts）。元のファイルには上書きしない。
import { describe, expect, it } from "vitest";
import { plainCopyName, rerouteFor, saveTarget } from "../src/reroute";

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
    for (const code of ["version", "changed", "foreign", "locked", "limit"]) expect(rerouteFor({ code, message: "" }).readOnly).toBe(false);
  });
  it("names the copy apart from the original", () => {
    expect(plainCopyName("a.pdf")).toBe("a_通常PDF.pdf");
    expect(plainCopyName("A.PDF")).toBe("A_通常PDF.pdf");
    expect(plainCopyName("memo")).toBe("memo_通常PDF.pdf");
  });
});
