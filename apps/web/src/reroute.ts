// 作成画面が開き直せなかった作成PDFを、通常の画面でどう開くか（App.tsx）。元のファイルは上書きしない。
import type { SaveHandle } from "./save";

/** 作成画面が開き直せなかったPDFを、ここで開いた理由。readOnly なら見るだけ（新しい版のエディタが作ったPDF） */
export type Reroute = { message: string; readOnly: boolean };
/** 作成画面が断ったPDFを通常の画面で直したものの、保存の名前の候補（元のファイルとは別の名前） */
export const plainCopyName = (name: string) => name.replace(/(\.pdf)?$/i, "_通常PDF.pdf");
/** 署名のある元のバイト列をそのまま受け取る操作。書き直した通常PDFとは名前も分ける。 */
export const signedOriginalCopyName = (name: string) => name.replace(/(\.pdf)?$/i, "_原本コピー.pdf");
/** 作成画面の断りから、通常の画面での開き方を決める */
export const rerouteFor = (issue: { code: string; message: string }): Reroute => ({ message: issue.message, readOnly: issue.code === "newer" });
/** 最初の保存先と名前。作成画面が断ったPDFは、元のファイルを保存先にしない（最初の保存は別名で、別の名前を勧める） */
export const saveTarget = (name: string, source: SaveHandle | null, rerouted: Reroute | null | undefined): { handle: SaveHandle | null; name: string } =>
  rerouted ? { handle: null, name: plainCopyName(name) } : { handle: source, name };

/**
 * 署名のある文書を直したものの保存先。署名した元のファイルには上書きしない：保存先が開いたファイルのままなら、別名
 * （元とは別の名前）にする。一度別名で保存したら、そのファイルに保存する
 */
export const signedSaveTarget = (name: string, current: SaveHandle | null, original: SaveHandle | null, signed: boolean): { handle: SaveHandle | null; name: string } =>
  signed && current === original ? { handle: null, name: name.endsWith("_通常PDF.pdf") ? name : plainCopyName(name) } : { handle: current, name };
