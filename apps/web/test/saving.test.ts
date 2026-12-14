// 保存の順番と「保存できた」の確かめ（src/saving.ts）。ボタンと Ctrl+S が同じ1本を通り、重ねて書かない。
// ダウンロードは、始めただけでは保存済みにしない。
import { describe, expect, it } from "vitest";
import { Saving, type SaveRun } from "../src/saving";

function setup(kind: "saved" | "downloaded" = "saved") {
  let revision = 1;
  const runs: { choose: boolean; revision: number; done: (r?: SaveRun) => void }[] = [];
  const marked: number[] = [];
  const saving = new Saving(
    (choose) => new Promise<SaveRun>((resolve) => {
      const at = revision;
      runs.push({ choose, revision: at, done: (r) => resolve(r ?? { status: kind, revision: at }) });
    }),
    () => revision,
    (r) => marked.push(r),
  );
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { saving, runs, marked, tick, edit: () => { revision += 1; } };
}

describe("one save at a time", () => {
  it("does not write twice when Ctrl+S and the button come together", async () => {
    const t = setup();
    const a = t.saving.request();
    const b = t.saving.request();
    expect(t.saving.snapshot.busy).toBe(true);
    await t.tick();
    expect(t.runs).toHaveLength(1);
    t.runs[0]!.done();
    await Promise.all([a, b]);
    expect(t.runs).toHaveLength(1);
    expect(t.marked).toEqual([1]);
    expect(t.saving.snapshot.busy).toBe(false);
  });
  it("writes once more after the save when the document changed meanwhile", async () => {
    const t = setup();
    const a = t.saving.request();
    await t.tick();
    t.edit();
    t.saving.request();
    t.saving.request();
    t.runs[0]!.done();
    await t.tick();
    expect(t.runs).toHaveLength(2);
    expect(t.runs[1]!.revision).toBe(2);
    t.runs[1]!.done();
    await a;
    expect(t.marked).toEqual([1, 2]);
  });
  it("still asks for a destination when save-as was pressed during a save", async () => {
    const t = setup();
    const a = t.saving.request();
    await t.tick();
    t.saving.request(true);
    t.runs[0]!.done();
    await t.tick();
    expect(t.runs.map((r) => r.choose)).toEqual([false, true]);
    t.runs[1]!.done();
    await a;
  });
  it("forgets the queued request when the save fails, and can save again", async () => {
    const t = setup();
    const saving = new Saving(async () => { throw new Error("disk"); }, () => 1, () => {});
    await expect(saving.request()).rejects.toThrow("disk");
    expect(saving.snapshot.busy).toBe(false);
    await expect(saving.request()).rejects.toThrow("disk");
    expect(t.runs).toHaveLength(0);
  });
});

describe("a download is not a save", () => {
  it("keeps the changes unsaved until the person confirms the file was saved", async () => {
    const t = setup("downloaded");
    const a = t.saving.request();
    await t.tick();
    t.runs[0]!.done();
    await a;
    expect(t.marked).toEqual([]);
    expect(t.saving.snapshot.receipt).toBe(1);
    t.saving.confirm();
    expect(t.marked).toEqual([1]);
    expect(t.saving.snapshot.receipt).toBe(null);
  });
  it("does not mark a later version saved when the person edited after the download", async () => {
    const t = setup("downloaded");
    const a = t.saving.request();
    await t.tick();
    t.runs[0]!.done();
    await a;
    t.edit();
    t.saving.confirm();
    expect(t.marked).toEqual([]);
  });
  it("does not download the same version twice when asked again during the download", async () => {
    const t = setup("downloaded");
    const a = t.saving.request();
    t.saving.request();
    await t.tick();
    t.runs[0]!.done();
    await a;
    expect(t.runs).toHaveLength(1);
  });
  it("a cancelled save leaves everything as it was", async () => {
    const t = setup();
    const a = t.saving.request();
    await t.tick();
    t.runs[0]!.done({ status: "cancelled" });
    await a;
    expect(t.marked).toEqual([]);
    expect(t.saving.snapshot.receipt).toBe(null);
  });
});
