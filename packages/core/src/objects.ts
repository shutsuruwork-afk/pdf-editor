// PDFの基本オブジェクト（ISO 32000-2 §7.3）

export class PdfName {
  constructor(readonly name: string) {}
}

export class PdfString {
  constructor(
    readonly bytes: Uint8Array,
    /** 元が16進表記 <...> だったか。書き戻しで表記を保つため。 */
    readonly hex: boolean,
  ) {}
}

/**
 * 字の列を、テキスト文字列（§7.9.2.2）にする：UTF-16BE（先頭に FE FF）。対になっていないサロゲートは書けないので、
 * 呼ぶ側が先に断る
 */
export function textStringOf(s: string): PdfString {
  const data = new Uint8Array(s.length * 2 + 2);
  const v = new DataView(data.buffer);
  v.setUint16(0, 0xfeff);
  for (let i = 0; i < s.length; i++) v.setUint16(i * 2 + 2, s.charCodeAt(i));
  return new PdfString(data, true);
}

export class PdfRef {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}
}

export class PdfDict {
  constructor(readonly map: Map<string, PdfObject> = new Map()) {}
  get(key: string): PdfObject | undefined {
    return this.map.get(key);
  }
}

/** ストリーム（§7.3.8）。raw は展開前のバイト列。 */
export class PdfStream {
  constructor(
    readonly dict: PdfDict,
    readonly raw: Uint8Array,
    /** ファイル（または読んだバイト列）内で raw が始まる位置 */
    readonly offset: number,
  ) {}
}

export type PdfObject =
  | null
  | boolean
  | number
  | PdfName
  | PdfString
  | PdfRef
  | PdfDict
  | PdfStream
  | PdfObject[];
