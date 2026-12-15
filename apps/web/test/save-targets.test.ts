import { afterEach, expect, test, vi } from "vitest";
import { sha256 } from "@pdf-editor/core";
import { saveFile, SaveTargets, type SaveHandle } from "../src/save";

afterEach(() => vi.unstubAllGlobals());

const b = (s: string) => new TextEncoder().encode(s);
function file(name: string, initial: string) {
  let data = b(initial);
  const write = vi.fn(async (_: Uint8Array) => {});
  const aborted = vi.fn(), committed = vi.fn();
  const object = {
    name,
    getFile: async () => new File([data as Uint8Array<ArrayBuffer>], name),
    isSameEntry: async (other: unknown) => other === object,
    createWritable: vi.fn(async () => {
      let next = data;
      return {
        write: async (value: Uint8Array) => { next = new Uint8Array(value); await write(value); },
        close: async () => { data = next; committed(); },
        abort: async () => { aborted(); },
      };
    }),
  };
  return { handle: object as unknown as SaveHandle, write, aborted, committed, open: object.createWritable,
    outside: (s: string) => { data = b(s); }, read: () => new TextDecoder().decode(data) };
}

test("指紋は開いた紙のもの。外で同じ大きさの内容に変わっても勝手に上書きしない", async () => {
  vi.stubGlobal("navigator", {});
  const original = file("first.pdf", "A");
  const targets = new SaveTargets(original.handle, async () => sha256(b("A")));
  original.outside("B");
  await expect(targets.write(original.handle, b("C"), () => true, false)).rejects.toThrow("ファイルが変わりました");
  expect(original.open).not.toHaveBeenCalled();
  expect(original.read()).toBe("B");
});

test("編集を進めている間に古い版を書きかけても、一時ファイルだけ破棄する", async () => {
  vi.stubGlobal("navigator", {});
  const original = file("first.pdf", "A");
  const targets = new SaveTargets(original.handle, async () => sha256(b("A")));
  let current = true;
  original.write.mockImplementation(async () => { current = false; });
  await expect(targets.write(original.handle, b("B"), () => current, false)).rejects.toThrow("編集内容が変わりました");
  expect(original.aborted).toHaveBeenCalledOnce();
  expect(original.committed).not.toHaveBeenCalled();
  expect(original.read()).toBe("A");
});

test("署名などで守る原本の代わりとして、同じ保存先と同じ内容の未確認コピーを拒否する", async () => {
  vi.stubGlobal("navigator", {});
  const original = file("first.pdf", "A");
  const aliasBytes = file("unproved.pdf", "A");
  const distinct = file("new.pdf", "");
  const targets = new SaveTargets(original.handle, async () => sha256(b("A")));
  await expect(targets.write(original.handle, b("B"), () => true, true)).rejects.toThrow("元のファイル");
  await expect(targets.write(aliasBytes.handle, b("B"), () => true, true)).rejects.toThrow("元のファイル");
  expect(original.read()).toBe("A");
  expect(aliasBytes.read()).toBe("A");
  await targets.write(distinct.handle, b("B"), () => true, true);
  await targets.write(distinct.handle, b("C"), () => true, true);
  expect(distinct.read()).toBe("C");
});

test("取り消しや書込権限の拒否で、ほかの保存先に切り替えない", async () => {
  vi.stubGlobal("navigator", {});
  const original = file("first.pdf", "A");
  const picker = vi.fn(async () => { throw new DOMException("cancelled", "AbortError"); });
  vi.stubGlobal("window", { showSaveFilePicker: picker });
  const targets = new SaveTargets(original.handle, async () => sha256(b("A")));
  await expect(saveFile(b("B"), "copy.pdf", original.handle, targets, () => true, true)).resolves.toEqual({ status: "cancelled" });
  expect(original.open).not.toHaveBeenCalled();
  original.open.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
  await expect(saveFile(b("B"), "copy.pdf", original.handle, targets, () => true)).resolves.toEqual({ status: "cancelled" });
  expect(picker).toHaveBeenCalledOnce();
  expect(original.read()).toBe("A");
});

test("実際に保存できた内容を次回の比較元にする。書込エラーは反映しない", async () => {
  vi.stubGlobal("navigator", {});
  const original = file("first.pdf", "A");
  const expected = vi.fn(async () => sha256(b("A")));
  const targets = new SaveTargets(original.handle, expected);
  await targets.write(original.handle, b("B"), () => true, false);
  original.write.mockRejectedValueOnce(new DOMException("write failed", "QuotaExceededError"));
  await expect(targets.write(original.handle, b("C"), () => true, false)).rejects.toThrow("write failed");
  expect(original.aborted).toHaveBeenCalledOnce();
  expect(original.read()).toBe("B");
  await targets.write(original.handle, b("D"), () => true, false);
  expect(original.read()).toBe("D");
  expect(expected).toHaveBeenCalledOnce();
});
