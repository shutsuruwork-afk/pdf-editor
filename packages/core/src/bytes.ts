/** バイト列を1バイト=1文字（latin1）の文字列にする。長い入力でも引数の上限で落ちないよう分割する。 */
export function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[]);
  }
  return out;
}
