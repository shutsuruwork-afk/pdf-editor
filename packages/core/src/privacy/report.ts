// 結果には消した語・周囲の文・任意の辞書キーを載せない。表示する側が必要なら入力の番号から引く。
import { PdfError } from "../errors";
import { latin1 } from "../bytes";
import type { PdfString } from "../objects";

/** 変更が成立した後も取り消されていない削除・置換の、変更前の文字列とページ番号（0始まり）。 */
export interface TextRemoval {
  readonly page: number;
  readonly text: string;
}

export type RemovalArea =
  | "info" | "outline" | "annotation" | "form" | "structure" | "marked-content"
  | "metadata" | "thumbnail" | "text" | "appearance" | "image" | "attachment"
  | "script" | "link" | "other" | "document";

export interface RemovalLocation {
  readonly area: RemovalArea;
  /** 何番目の削除か。縮小画像・読めない箇所などでは値がない。 */
  readonly target?: number;
  readonly page?: number;
  readonly object?: number;
}

export type RemovalDoubt =
  | "partial" | "variant" | "unknown-encoding" | "unsupported" | "shared"
  | "uncertain-text" | "clipping" | "unreadable" | "uninspected" | "limit"
  | "signature" | "permission" | "not-removed";

export interface RemovalAudit {
  /** 調べるのは指定された文。画像認識・輪郭の読解・任意の符号化や隠し方の証明ではない。 */
  readonly scope: "specified-text";
  readonly pages: number;
  /** 一緒に取り除ける非表示の値。保存後の報告では新たに見つけたものだけ。 */
  readonly hidden: readonly RemovalLocation[];
  /** 画面に見える、または見える可能性のある同文。自動では消さない。 */
  readonly visible: readonly RemovalLocation[];
  /** 残る疑い、同定できなかった値、文字として調べられない範囲。 */
  readonly unverified: readonly (RemovalLocation & { readonly reason: RemovalDoubt })[];
}

export class Findings implements RemovalAudit {
  readonly scope = "specified-text";
  constructor(readonly pages: number) {}
  readonly hidden: RemovalLocation[] = [];
  readonly visible: RemovalLocation[] = [];
  readonly unverified: (RemovalLocation & { reason: RemovalDoubt })[] = [];
  private readonly seen = new Set<string>();

  // 同じ場所を数千回報告しない。上限到達は「見つからなかった」と区別する。
  add(result: "visible" | "hidden" | RemovalDoubt, site: RemovalLocation): void {
    if (this.seen.size >= 4096) {
      if (this.seen.size === 4096) {
        this.seen.add("limit");
        this.unverified.push({ area: "document", reason: "limit" });
      }
      return;
    }
    const key = [result, site.area, site.page, site.object, site.target].join(":");
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (result === "visible" || result === "hidden") this[result].push(site);
    else this.unverified.push({ ...site, reason: result });
  }
}

// 自動処理は元の文字列がぴったり一致したときだけ。空白・正規化・不可視の制御文字を
// 取り除かないと一致しないものは、人の確認に回す。NFKC で似たものを勝手に消してはいけない。
function fold(s: string): string {
  return s.normalize("NFKC").replace(/[\s\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "");
}

/** 一致が別の場所にもあるとき、境目をまたいだ候補だけを見落とさないための数。 */
export function occurrences(source: string, target: string): number {
  const s = fold(source);
  const t = fold(target);
  let n = 0;
  if (t) for (let at = s.indexOf(t); at >= 0; at = s.indexOf(t, at + 1)) n++;
  return n;
}

export type Match = { target: number; kind: "exact" | "partial" | "variant" };

export class Terms {
  readonly edited = new Set<number>();
  readonly byText = new Map<string, number>();
  readonly entriesByIndex = new Map<number, string>();
  readonly entries: { text: string; folded: string; target: number }[] = [];

  constructor(deleted: readonly TextRemoval[], pages: number) {
    if (!deleted.length) throw new PdfError("expected text removed from the document");
    let length = 0;
    for (const [target, { text, page }] of deleted.entries()) {
      if (!Number.isInteger(page) || page < 0 || page >= pages) throw new PdfError("invalid removal page");
      if (!text || !fold(text) || /[\uD800-\uDFFF]/u.test(text)) throw new PdfError("invalid removal text");
      this.edited.add(page);
      if (this.byText.has(text)) continue;
      this.byText.set(text, target);
      length += text.length;
      if (this.byText.size > 512 || length > 1_000_000) throw new PdfError("text removal audit limit reached");
      this.entriesByIndex.set(target, text);
      this.entries.push({ text, folded: fold(text), target });
    }
  }

  matches(s: string): Match[] {
    if (!s) return [];
    let folded: string | undefined;
    const hits: Match[] = [];
    for (const { text, target, folded: key } of this.entries) {
      if (text === s) hits.push({ target, kind: "exact" });
      else if (s.includes(text)) hits.push({ target, kind: "partial" });
      else if ((folded ??= fold(s)).includes(key)) hits.push({ target, kind: "variant" });
    }
    return hits;
  }
}

// ISO 32000-2 §7.9.2.2、附属書 D（PDFDocEncoding）。辞書のテキスト文字列と
// 描画命令のフォント固有のコードとを混同しない。壊れた符号列を置換文字で一致させない。
const special = "•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž";
export function textString(value: PdfString): string | null {
  const b = value.bytes;
  try {
    if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be", { fatal: true, ignoreBOM: true }).decode(b.subarray(2));
    if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b.subarray(3));
    if (b[0] === 0xff && b[1] === 0xfe) return null;
    if (b.some(c => c === 0x7f || c === 0x9f || c === 0xad || (c < 24 && c !== 9 && c !== 10 && c !== 13))) return null;
    return latin1(b).replace(/[\x18-\x1f\x80-\xa0]/g, c => {
      const code = c.charCodeAt(0);
      if (code < 32) return "˘ˇˆ˙˝˛˚˜"[code - 24]!;
      return code === 160 ? "€" : special[code - 128]!;
    });
  } catch {
    return null;
  }
}

/** UTF-8 を目印なしで置くなど、規格外の読み方でも一致したら消さずに知らせる。 */
export function suspectText(bytes: Uint8Array): string | null {
  if (bytes.every(n => n < 128)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** 日付・任意の値・規格にない符号列を、別の読み方でも照合する。自動削除の根拠にはしない。 */
export function possibleText(value: PdfString, standard = textString(value), utf8 = suspectText(value.bytes)): string[] {
  const texts = new Set<string>();
  for (const text of [standard, utf8]) if (text) texts.add(text);
  const b = value.bytes;
  // 例：「木材」の UTF-16BE は 67 28 67 50、全て ASCII の印字可能な値にもなる。
  // 正式な BOM がないときは両方の順で照合する。規格外の読み方を採って書き換えてはならない。
  const bom = (b[0] === 0xfe && b[1] === 0xff) || (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf);
  if (!bom && b.length && b.length % 2 === 0) {
    for (const encoding of ["utf-16le", "utf-16be"]) {
      try {
        texts.add(new TextDecoder(encoding, { fatal: true }).decode(b));
      } catch {
        // 文字の組にならない。辞書の用途を特定できた場合は field でも知らせる。
      }
    }
  }
  if (!texts.size && b.length) texts.add(latin1(b));
  return [...texts];
}
