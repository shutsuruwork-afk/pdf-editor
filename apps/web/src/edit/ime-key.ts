/** 変換中のキーは本文にも記入欄にも属さない。変換の端で isComposing が落ちても 229 は IME のキー。 */
export const imeOwnsKey = (event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean =>
  event.isComposing || event.keyCode === 229;
