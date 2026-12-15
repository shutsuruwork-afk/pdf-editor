// 保存の照合は同じSHA-256で行う。開いた紙も書く先も、利用者の端末の外へ渡さない。
import { sha256 } from "@pdf-editor/core";

/** 対応ブラウザでは計算中に編集の流れを止めない。 */
export async function saveFingerprint(bytes: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  return subtle ? new Uint8Array(await subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)) : sha256(bytes);
}
