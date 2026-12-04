/** このパッケージが投げる例外の基底。これ以外の例外は不具合とみなす。 */
export class PdfError extends Error {
  override name = "PdfError";
}

/** 構文の誤り。 */
export class PdfSyntaxError extends PdfError {
  override name = "PdfSyntaxError";
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(`${message} (offset ${offset})`);
  }
}

/** ストリームの展開の失敗（未対応のフィルタ、展開後の大きさの上限超えなど）。 */
export class PdfFilterError extends PdfError {
  override name = "PdfFilterError";
}
