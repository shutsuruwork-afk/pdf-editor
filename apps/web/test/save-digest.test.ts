import { webcrypto } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SaveChanged, SaveTargets, type SaveHandle } from "../src/save";

afterEach(() => vi.unstubAllGlobals());

const file = (text: string) => new File([text], "work.pdf", {type:"application/pdf"});
const data = (text: string) => new TextEncoder().encode(text);

function destination() {
  let current = file("opening contents");
  let pending = current;
  let changeDuringWrite = false;
  let commits = 0;
  let aborts = 0;
  const handle = {
    name:"work.pdf",
    getFile: async () => current,
    createWritable: async () => ({
      write:async (v: Uint8Array<ArrayBuffer>) => {
        pending = new File([v], "work.pdf", {type:"application/pdf"});
        if (changeDuringWrite) current = file("external change");
      },
      close:async () => {current=pending;commits++;},
      abort:async () => {aborts++;},
    }),
  } as unknown as SaveHandle;
  return {
    handle, current: () => current.text(), commits: () => commits, aborts: () => aborts,
    external: () => {current=file("external change");},
    changeDuringWrite: () => {changeDuringWrite=true;},
  };
}

for (const native of [true,false]) {
  describe(native?"保存先の照合（WebCrypto）":"保存先の照合（WebCryptoなし）",()=>{
    it("実データを書き、次回は保存直後の指紋を使う", async()=>{
      vi.stubGlobal("crypto", native ? webcrypto : {});
      const s=destination();
      const files=await SaveTargets.open(null,await file("unused").arrayBuffer());
      await files.write(s.handle,data("first save"),()=>true);
      await files.write(s.handle,data("second save"),()=>true);
      expect(await s.current()).toBe("second save");
      expect(s.commits()).toBe(2);
      expect(s.aborts()).toBe(0);
    });
    it("読んだ後に外で書き換えられたファイルを上書きしない", async()=>{
      vi.stubGlobal("crypto", native ? webcrypto : {});
      const s=destination();
      const files=await SaveTargets.open(s.handle,await file("opening contents").arrayBuffer());
      s.external();
      await expect(files.write(s.handle,data("inapp edit"),()=>true)).rejects.toBeInstanceOf(SaveChanged);
      expect(await s.current()).toBe("external change");
      expect(s.commits()).toBe(0);
    });
    it("書き込み中の外部変更でも閉じずに破棄する", async()=>{
      vi.stubGlobal("crypto", native ? webcrypto : {});
      const s=destination();
      const files=await SaveTargets.open(null,await file("unused").arrayBuffer());
      s.changeDuringWrite();
      await expect(files.write(s.handle,data("inapp edit"),()=>true)).rejects.toBeInstanceOf(SaveChanged);
      expect(await s.current()).toBe("external change");
      expect(s.commits()).toBe(0);
      expect(s.aborts()).toBe(1);
    });
  });
}
