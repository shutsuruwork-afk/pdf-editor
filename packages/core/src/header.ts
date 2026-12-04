import { latin1 } from "./bytes";

/** ファイル先頭1024バイト内の "%PDF-x.y" からバージョンを読む（§7.5.2）。見つからなければ null。 */
export function readPdfVersion(data: Uint8Array): string | null {
  const head = latin1(data.subarray(0, 1024));
  const m = /%PDF-(\d+\.\d+)/.exec(head);
  return m ? m[1]! : null;
}
