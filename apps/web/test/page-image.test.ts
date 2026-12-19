import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShownDocument } from "../src/view/PdfView";
import { pageImage, type Region } from "../src/view/page-image";

const all: Region = [0, 0, 1, 1];
const half: Region = [0, 0, 1, 0.5];

function fixture() {
  const pending: Array<{ done: () => void; fail: (e: Error) => void }> = [];
  const rendered = vi.fn(() => {
    const promise = new Promise<void>((done, fail) => pending.push({ done, fail }));
    return { promise };
  });
  let bytes = "pixels";
  const encode = vi.fn(() => "data:image/png;base64," + bytes);
  vi.stubGlobal("document", {
    createElement: () => ({ width: 0, height: 0, getContext: () => ({ fillRect: () => {} }), toDataURL: encode }),
  });
  const page = { getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 150 * scale }), render: rendered };
  const pdf = { getPage: vi.fn(async () => page) };
  const doc = { revision: 9, pdf, pages: [{ index: 0 }, { index: 1 }] } as unknown as ShownDocument;
  const finish = async (n: number, error?: Error) => {
    await Promise.resolve();
    if (error) pending[n]!.fail(error);
    else pending[n]!.done();
  };
  return { doc, encode, rendered, pdf, finish, payload: (v: string) => { bytes = v; } };
}

afterEach(() => vi.unstubAllGlobals());

describe("exact page image reuse", () => {
  it("shares pending and settled exact requests without rendering or encoding twice", async () => {
    const t = fixture();
    const first = pageImage(t.doc, 0, all, 600);
    const parallel = pageImage(t.doc, 0, [0, 0, 1, 1], 600);
    await t.finish(0);
    expect(await Promise.all([first, parallel])).toEqual([
      { width: 600, height: 900, png: "pixels" }, { width: 600, height: 900, png: "pixels" },
    ]);
    expect(await pageImage(t.doc, 0, all, 600)).toEqual(await first);
    expect(t.pdf.getPage).toHaveBeenCalledOnce();
    expect(t.rendered).toHaveBeenCalledOnce();
    expect(t.encode).toHaveBeenCalledOnce();
  });

  it("retains one request, never crosses document/revision, and keys page, crop and width", async () => {
    const t = fixture();
    const newRevision = { ...t.doc, revision: t.doc.revision + 1 };
    const otherDocument = { ...t.doc, pdf: { ...t.pdf } } as unknown as ShownDocument;
    const requests = [
      [t.doc, 0, all, 600], [t.doc, 0, half, 600], [t.doc, 0, half, 700], [t.doc, 1, half, 700],
      [t.doc, 0, all, 600], [newRevision, 0, all, 600], [otherDocument, 0, all, 600],
    ] as const;
    for (const [i, [doc, page, region, width]] of requests.entries()) {
      const result = pageImage(doc, page, region, width);
      t.payload("encoding" + i);
      await t.finish(i);
      expect((await result)?.png).toBe("encoding" + i);
    }
    expect(t.encode).toHaveBeenCalledTimes(requests.length);
    expect(await pageImage(t.doc, 2, all, 600)).toBeNull();
  });

  it("does not retain a response over the size cap", async () => {
    const t = fixture();
    const oversized = "a".repeat(3 * 1024 * 1024 + 1);
    t.payload(oversized);
    // 幅が最低まで縮まっていた答えは、もとの規則どおり返すが、覚えない。
    const first = pageImage(t.doc, 0, all, 100);
    await t.finish(0);
    expect((await first)?.png.length).toBe(oversized.length);
    t.payload("next");
    const next = pageImage(t.doc, 0, all, 100);
    await t.finish(1);
    expect((await next)?.png).toBe("next");
    expect(t.rendered).toHaveBeenCalledTimes(2);
  });

  it("does not remember failures or let an older failure drop the newer result", async () => {
    const t = fixture();
    const first = pageImage(t.doc, 0, all, 600);
    const oldFailure = expect(first).rejects.toThrow("cancelled");
    const now = pageImage(t.doc, 0, half, 600);
    await t.finish(1);
    await now;
    await t.finish(0, new Error("cancelled"));
    await oldFailure;
    await expect(pageImage(t.doc, 0, half, 600)).resolves.toEqual(await now);
    const fail = pageImage(t.doc, 0, all, 600);
    const failed = expect(fail).rejects.toThrow("cancelled");
    await t.finish(2, new Error("cancelled"));
    await failed;
    const retry = pageImage(t.doc, 0, all, 600);
    await t.finish(3);
    await expect(retry).resolves.toEqual({ width: 600, height: 900, png: "pixels" });
    expect(t.rendered).toHaveBeenCalledTimes(4);
  });
});
