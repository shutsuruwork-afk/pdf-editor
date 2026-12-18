import { describe, expect, it } from "vitest";
import { nativeDeletion } from "../src/edit/native-deletion";

const event = (inputType: string) => ({ inputType, isComposing: false, defaultPrevented: false, cancelable: true });

describe("native paper deletion", () => {
  it.each([
    ["deleteContentBackward", -1, "element"],
    ["deleteContentForward", 1, "element"],
    ["deleteWordBackward", -1, "word"],
    ["deleteWordForward", 1, "word"],
  ])("uses the existing edit command for %s", (inputType, step, unit) => {
    expect(nativeDeletion(event(inputType), false)).toEqual([step, unit]);
  });

  it("does not remove paper text from an active IME preedit", () => {
    const del = event("deleteContentBackward");
    expect(nativeDeletion(del, true)).toBeNull();
    expect(nativeDeletion({ ...del, isComposing: true }, false)).toBeNull();
    expect(nativeDeletion({ ...del, cancelable: false }, false)).toBeNull();
    expect(nativeDeletion({ ...del, defaultPrevented: true }, false)).toBeNull();
  });

  it.each(["deleteCompositionText", "deleteByComposition", "deleteByCut", "deleteByDrag", "insertLineBreak", "insertText", "historyUndo", "insertReplacementText"])(
    "does not reinterpret %s", (inputType) => {
      expect(nativeDeletion(event(inputType), false)).toBeNull();
    },
  );
});
