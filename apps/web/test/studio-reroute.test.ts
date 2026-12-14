// 作成画面が開き直せなかったPDF：行き止まり（「開始画面へ」だけ）にせず、理由を添えて呼び出し元へ返す。
// 呼び出し元（App.tsx）は、それを通常の編集画面で開く。作成の worker は本物の代わりに、断る答えを返す。
import { describe, expect, it, vi } from "vitest";
import type { AuthorIssue } from "@pdf-editor/core";

const refusal: AuthorIssue = {
  severity: "reject", code: "changed", message: "この版の原稿とページの内容が一致しません。",
  next: "変更されたPDFを原稿で上書きしません。",
};
vi.mock("../src/studio/client", () => ({
  StudioClient: class {
    ask() { return Promise.reject(refusal); }
    dispose() {}
  },
}));
const { Studio } = await import("../src/studio/studio");
const settle = () => new Promise(r => setTimeout(r, 0));

describe("a PDF the studio cannot reopen", () => {
  it("is handed back with the reason, so the ordinary editor can open it", async () => {
    const studio = new Studio(), refused = vi.fn();
    const stop = studio.bind({ kind: "pdf", file: new File([], "a.pdf") }, refused);
    await settle();
    expect(refused).toHaveBeenCalledWith(refusal);
    expect(studio.get().issue).toBeUndefined();
    stop();
  });
  it("without a way out, still shows the reason (as before)", async () => {
    const studio = new Studio();
    const stop = studio.bind({ kind: "pdf", file: new File([], "a.pdf") });
    await settle();
    expect(studio.get().issue).toEqual(refusal);
    stop();
  });
  it("a blank sheet or a draft is never handed to the ordinary editor", async () => {
    const studio = new Studio(), refused = vi.fn();
    const stop = studio.bind({ kind: "paper", draft: { blocks: [] } }, refused);
    await settle();
    expect(refused).not.toHaveBeenCalled();
    expect(studio.get().issue).toEqual(refusal);
    stop();
  });
});
