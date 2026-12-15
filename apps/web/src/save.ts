// 開く・保存：利用者の端末のファイルを読み、バイト列を書く。外部には送らない。
// File System Access API のあるブラウザでは、開いたファイルそのものに上書きする（保存）か、保存先を選んでもらう
// （別名で保存）。次からは、同じファイルに聞かずに上書きする。ないブラウザでは、ダウンロードとして渡す。

import { saveFingerprint } from "./save-fingerprint";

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

/** 途中で文書・版・保存先が変わったら、別の保存先に黙って書かない。 */
export class SaveChanged extends Error {}
export function requireCurrent(current: () => boolean): void {
  if (!current()) throw new SaveChanged("文書または編集内容が変わりました。もう一度保存してください。");
}

const sameHash = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameFile = async (a: SaveHandle, b: SaveHandle) => a === b || !!(a.isSameEntry && await a.isSameEntry(b));

/** この文書で最後に確認したファイルそのものと内容。指紋は保存や他の画面に渡さない。 */
export class SaveTargets {
  private readonly known: { handle: SaveHandle; hash: Uint8Array }[] = [];

  constructor(private readonly original: SaveHandle | null, private readonly originalHash: () => Promise<Uint8Array>) {}

  private async knownFile(handle: SaveHandle) {
    for (const entry of this.known) if (await sameFile(handle, entry.handle)) return entry;
    return undefined;
  }

  async write(handle: SaveHandle, data: Uint8Array, current: () => boolean, preserveOriginal: boolean): Promise<SaveResult> {
    requireCurrent(current);
    const entry = await this.knownFile(handle);
    const original = this.original !== null && await sameFile(handle, this.original);
    // 読む口を提供するファイルなら、時刻・名前ではなく確かな内容で比べる。
    // 書く口だけを提供する窓は、元のファイルを守るときには同一性を照合できないので使わない。
    const read = typeof handle.getFile === "function"
      ? async () => saveFingerprint(new Uint8Array(await (await handle.getFile()).arrayBuffer()))
      : null;
    if ((original && !read) || (preserveOriginal && (original || !read))) {
      throw new SaveChanged("元のファイルは上書きせず、別の保存先を選んでください。");
    }
    const expected = entry ? entry.hash : original ? await this.originalHash() : await read?.();
    const exactOriginal = preserveOriginal ? await this.originalHash() : undefined;
    const hash = read ? await saveFingerprint(data) : undefined;
    const check = async () => {
      requireCurrent(current);
      if (read) {
        const found = await read();
        if (exactOriginal && sameHash(exactOriginal, found)) {
          throw new SaveChanged("元のファイルは上書きせず、別の保存先を選んでください。");
        }
        if (expected && !sameHash(expected, found)) {
          throw new SaveChanged("別のタブやアプリでファイルが変わりました。上書きせず、別名で保存してください。");
        }
      }
      requireCurrent(current);
    };
    const commit = async () => {
      await check();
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
      if (hash) {
        if (entry) entry.hash = hash;
        else this.known.push({ handle, hash });
      }
    };
    if (navigator.locks) await navigator.locks.request("pdf-editor:write", commit);
    else await commit();
    return { status: "saved", handle, name: handle.name };
  }
}

/** 同じ文書の同じ版だけを渡す。別名を選べないとき、元のファイルの上書きには戻さない。 */
export async function saveFile(
  data: Uint8Array, name: string, handle: SaveHandle | null, files: SaveTargets,
  current: () => boolean, choose = false, preserveOriginal = false,
): Promise<SaveResult> {
  requireCurrent(current);
  const picker = savePicker();
  if (handle && !choose) {
    try {
      return await files.write(handle, data, current, preserveOriginal);
    } catch (err) {
      if (isAbort(err) || (err instanceof DOMException && err.name === "NotAllowedError")) return { status: "cancelled" };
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
    return files.write(chosen, data, current, preserveOriginal);
  }
  requireCurrent(current);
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
