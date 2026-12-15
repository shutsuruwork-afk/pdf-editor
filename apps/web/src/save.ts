// 開く・保存：利用者の端末のファイルを読み、バイト列を書く。外部には送らない。
// File System Access API のあるブラウザでは、開いたファイルそのものに上書きする（保存）か、保存先を選んでもらう
// （別名で保存）。次からは、同じファイルに聞かずに上書きする。ないブラウザでは、ダウンロードとして渡す。

import { sha256 } from "@pdf-editor/core";

/** 保存先（File System Access API のファイル）。ダウンロードで渡したときは null */
export type SaveHandle = FileSystemFileHandle;

export type SaveResult =
  | { status: "saved"; handle: SaveHandle; name: string }
  | { status: "downloaded"; handle: null }
  | { status: "cancelled" };

interface SavePickerOptions {
  suggestedName?: string;
  types?: { description?: string; accept: Record<string, string[]> }[];
}

type Picker = (options?: SavePickerOptions) => Promise<FileSystemFileHandle>;
type OpenPicker = (options?: { multiple?: boolean; types?: SavePickerOptions["types"] }) => Promise<FileSystemFileHandle[]>;

const PDF = [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }];
const savePicker = () => (window as unknown as { showSaveFilePicker?: Picker }).showSaveFilePicker;
const openPicker = () => (window as unknown as { showOpenFilePicker?: OpenPicker }).showOpenFilePicker;

/** 開いたファイルに上書きできる形で、ファイルを選んでもらえるか */
export const canPickFile = () => typeof openPicker() === "function";
/** 保存先を選んでもらえるか */
export const canChooseDestination = () => typeof savePicker() === "function";

/** ファイルを選んでもらう。選ぶのをやめたら null */
export async function pickFile(): Promise<{ file: File; handle: SaveHandle } | null> {
  let handle: FileSystemFileHandle | undefined;
  try {
    [handle] = await openPicker()!.call(window, { multiple: false, types: PDF });
  } catch (err) {
    if (isAbort(err)) return null;
    throw err;
  }
  return handle ? { file: await handle.getFile(), handle } : null;
}

const isAbort = (err: unknown) => err instanceof DOMException && err.name === "AbortError";

/** 文書・版が変わったときは、別の保存先への自動的なやり直しも行わない。 */
export class SaveChanged extends Error {}
export function requireCurrent(current: () => boolean): void {
  if (!current()) throw new SaveChanged("文書または編集内容が変わりました。もう一度保存してください。");
}

// 保存先の窓を提供するホストに WebCrypto があるとは限らない。
// どちらでも同じ SHA-256 を使い、照合を飛ばして書き込まない。
const digest = async (bytes: Uint8Array<ArrayBuffer>) => {
  const subtle = globalThis.crypto?.subtle;
  return subtle ? new Uint8Array(await subtle.digest("SHA-256", bytes)) : sha256(bytes);
};

/**
 * この文書を開いた時点か、ここから最後に保存した時点のファイルの内容。別タブからの変更を
 * ファイル名や時刻だけで判定しない。内容・ファイル名・指紋はストレージや他のタブに送らない。
 */
export class SaveTargets {
  private readonly known: { handle: SaveHandle; hash: Uint8Array }[] = [];
  private constructor(public handle: SaveHandle | null) {}

  static async open(handle: SaveHandle | null, data: ArrayBuffer): Promise<SaveTargets> {
    const files = new SaveTargets(handle);
    if (handle) files.known.push({ handle, hash: await digest(new Uint8Array(data)) });
    return files;
  }

  private async find(handle: SaveHandle) {
    for (const entry of this.known) {
      if (entry.handle === handle || (handle.isSameEntry && await handle.isSameEntry(entry.handle))) return entry;
    }
    return null;
  }

  async write(handle: SaveHandle, data: Uint8Array, current: () => boolean): Promise<SaveResult> {
    const entry = await this.find(handle);
    // 明示して選んだ別の保存先の初回も、順番待ちのあいだに変わったら書かない。
    const read = async () => digest(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
    const expected = entry ? entry.hash : typeof handle.getFile === "function" ? await read() : null;
    const hash = await digest(data as Uint8Array<ArrayBuffer>);
    const check = async () => {
      requireCurrent(current);
      if (expected && !(await read()).every((v, i) => v === expected[i])) {
        throw new SaveChanged("別のタブやアプリでファイルが変わりました。上書きせず、別名で保存してください。");
      }
      requireCurrent(current);
    };
    const commit = async () => {
      await check();
      // 対応ブラウザでは他の書き手がいるあいだ開かない。書いている途中で編集が進んだ場合も、
      // 一時ファイルを閉じて反映する前に破棄する。
      const exclusive = { keepExistingData: false, mode: "exclusive" };
      const out = await handle.createWritable(exclusive);
      try {
        requireCurrent(current);
        await out.write(data as Uint8Array<ArrayBuffer>);
        await check();
        await out.close();
      } catch (err) {
        await out.abort().catch(() => {});
        throw err;
      }
      if (entry) entry.hash = hash;
      else if (expected) this.known.push({ handle, hash });
      this.handle = handle;
    };
    if (navigator.locks) await navigator.locks.request("pdf-editor:write", commit);
    else await commit();
    return { status: "saved", handle, name: handle.name };
  }
}

/** 書き出し候補の版が変わっていないときだけ、その文書の保存先に渡す。 */
export async function saveFile(data: Uint8Array, name: string, files: SaveTargets, current: () => boolean, choose = false): Promise<SaveResult> {
  requireCurrent(current);
  const picker = savePicker();
  // 別名を明示した後で選択窓が使えなくなった場合も、元ファイルの上書きには切り替えない。
  if (files.handle && !choose) {
    try {
      return await files.write(files.handle, data, current);
    } catch (err) {
      if (isAbort(err)) return { status: "cancelled" };
      if (err instanceof DOMException && err.name === "NotAllowedError") {
        throw new SaveChanged("このファイルへの書き込みが許可されていません。保存先を確認してください。");
      }
      // 消失・移動のときだけ選び直す。別の版や書き込み中のファイルに重ねない。
      if (typeof picker !== "function" || !(err instanceof DOMException && err.name === "NotFoundError")) throw err;
    }
  }
  if (typeof picker === "function") {
    let chosen: FileSystemFileHandle;
    try {
      requireCurrent(current);
      chosen = await picker.call(window, { suggestedName: name, types: PDF });
    } catch (err) {
      if (isAbort(err)) return { status: "cancelled" };
      throw err;
    }
    requireCurrent(current);
    return files.write(chosen, data, current);
  }
  const url = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { status: "downloaded", handle: null };
}
