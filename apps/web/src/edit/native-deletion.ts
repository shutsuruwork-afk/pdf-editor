type Deletion = readonly [step: -1 | 1, unit: "element" | "word"];

/**
 * ソフトキーボードなどは Backspace/Delete を keydown で知らせず、beforeinput だけで削除を頼む。
 * 入力欄は文書ではなく、変換と確定を受ける所。ここで文書を消さず、今の選択に対する操作へ渡す。
 */
export function nativeDeletion(
  event: Pick<InputEvent, "inputType" | "isComposing" | "cancelable" | "defaultPrevented">,
  composing: boolean,
): Deletion | null {
  if (composing || event.isComposing || !event.cancelable || event.defaultPrevented) return null;
  switch (event.inputType) {
    case "deleteContentBackward": return [-1, "element"];
    case "deleteContentForward": return [1, "element"];
    case "deleteWordBackward": return [-1, "word"];
    case "deleteWordForward": return [1, "word"];
    // 切り取りは clipboard と、変換・入力は native input と同じ入口を使う。
    default: return null;
  }
}
