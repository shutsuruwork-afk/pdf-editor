// 開く・保存：利用者の端末のファイルを読み、バイト列を書く。外部には送らない。
// File System Access API のあるブラウザでは、開いたファイルそのものに上書きする（保存）か、保存先を選んでもらう
// （別名で保存）。次からは、同じファイルに聞かずに上書きする。ないブラウザでは、ダウンロードとして渡す。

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

async function write(handle: FileSystemFileHandle, data: Uint8Array): Promise<void> {
  const out = await handle.createWritable();
  try {
    await out.write(data as Uint8Array<ArrayBuffer>);
  } catch (err) {
    await out.abort().catch(() => {});
    throw err;
  }
  await out.close();
}

/**
 * data を保存する。handle は開いたファイルか、前に保存したファイル（あれば、そこに上書きする。ブラウザが、
 * 最初の1回だけ書いてよいかを利用者に確かめる）。choose なら、必ず保存先を選んでもらう（別名で保存）。
 * 保存先を選ぶのをやめたら cancelled。書けなかったら例外。
 */
export async function saveFile(data: Uint8Array, name: string, handle: SaveHandle | null, choose = false): Promise<SaveResult> {
  const picker = savePicker();
  if (handle && !(choose && typeof picker === "function")) {
    try {
      await write(handle, data);
      return { status: "saved", handle, name: handle.name };
    } catch (err) {
      // 書くのを利用者が断った
      if (isAbort(err) || (err instanceof DOMException && err.name === "NotAllowedError")) return { status: "cancelled" };
      // 書けなくなった（ファイルが消えた・動かされた）：保存先を選び直してもらう
      if (typeof picker !== "function") throw err;
    }
  }
  if (typeof picker === "function") {
    let chosen: FileSystemFileHandle;
    try {
      chosen = await picker.call(window, { suggestedName: name, types: PDF });
    } catch (err) {
      if (isAbort(err)) return { status: "cancelled" };
      throw err;
    }
    await write(chosen, data);
    return { status: "saved", handle: chosen, name: chosen.name };
  }
  downloadPdf(data, name);
  return { status: "downloaded", handle: null };
}

/** 元のファイルへ書く権限を使わず、ダウンロードとして新しい控えを渡す。 */
export function downloadPdf(data: Uint8Array, name: string): void {
  const url = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>], { type: "application/pdf" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
