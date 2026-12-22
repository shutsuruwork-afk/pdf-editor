// 書体で書ける字：Unicode から文字コードを引く。
// 新しく書けるのは、元のフォントに字形があり（presence）、字幅が辞書に書かれていて、表示するソフト（poppler・pdf.js）も
// 同じ字形を描く（drawnAlike）コードだけ。部分集合のフォントでは、ほぼ「文書のどこかで使われている字」に当たる。
// 書けない字は、書体に字形を足して書けるようにする（supplement.ts）。

import { programAdvance } from "../font/advance";
import type { FontGlyph, PdfFont } from "../font/font";
import { viewerCode } from "../font/viewers";

export interface EncodedGlyph {
  /** 文字列に書くバイト列（1つのコード） */
  readonly bytes: Uint8Array;
  readonly glyph: FontGlyph;
}

const WHITESPACE = /^\s+$/u;

/** 送りのないのが正しい字：前の字に重ねる印・書式の字（幅のない空白など）・つないで組むハングルの字母 */
const NO_ADVANCE = /^[\p{M}\p{Cf}\u1160-\u11ff\ud7b0-\ud7ff]+$/u;

/** 書体ごとの、stuck の答え（コードから。字形のプログラムを読むので、字のたびには読まない） */
const stuckCodes = new WeakMap<PdfFont, Map<number, boolean>>();

/**
 * 見える字の幅が 0 と書かれているか（使っていない字の幅を 0 と書くPDFがある）。書くと、次の字が重なる。縦書きの
 * 書体は、横の幅で送らない。埋め込まれたプログラムの送りも 0 なら、正しい 0（母音の印などを欧文のコードに置いた書体）。
 * 幅を直して書けるようにするのは supplement.ts（writeWidths）
 */
export function stuck(font: PdfFont, g: FontGlyph): boolean {
  if (g.width !== 0 || font.vertical || NO_ADVANCE.test(g.unicode) || WHITESPACE.test(g.unicode)) return false;
  let known = stuckCodes.get(font);
  if (!known) stuckCodes.set(font, (known = new Map()));
  let answer = known.get(g.code);
  if (answer === undefined) known.set(g.code, (answer = programAdvance(font, g) !== 0));
  return answer;
}

/** コードを、その長さのバイト列（上位から）にする */
export function codeBytes(code: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = length - 1, v = code; i >= 0; i--, v = Math.floor(v / 256)) out[i] = v % 256;
  return out;
}

export class FontEncoder {
  /** 文書で実際に使われていた字（確かに描ける） */
  private readonly observed = new Map<string, EncodedGlyph>();
  private table: Map<string, EncodedGlyph> | null = null;
  /** 初めに見つけたコードの幅が 0 と書かれている字（stuck）の、幅の正しい別のコード */
  private readonly spare = new Map<string, EncodedGlyph>();

  constructor(readonly font: PdfFont) {}

  /**
   * 文書で使われていたグリフを覚える。字形があるか分からないフォント（プログラムを読めないなど）でも、
   * 使われていた字は元の文書と同じに描ける。
   */
  observe(glyph: FontGlyph): void {
    if (glyph.unicode === "" || !this.wants(this.observed, glyph)) return;
    const presence = this.font.presence(glyph);
    if (presence === "missing" || (presence === "empty" && !WHITESPACE.test(glyph.unicode))) return;
    this.keep(this.observed, { bytes: codeBytes(glyph.code, glyph.length), glyph });
  }

  /** 表 table に、この字がまだないか、あってもその幅では書けず、このコードなら書けるか */
  private wants(table: ReadonlyMap<string, EncodedGlyph>, glyph: FontGlyph): boolean {
    const known = table.get(glyph.unicode);
    return !known || (stuck(this.font, known.glyph) && !this.spare.has(glyph.unicode) && !stuck(this.font, glyph));
  }

  private keep(table: Map<string, EncodedGlyph>, g: EncodedGlyph): void {
    (table.has(g.glyph.unicode) ? this.spare : table).set(g.glyph.unicode, g);
  }

  /** 1字（Unicode の1つの字。合字のグリフなら複数字）を描くコード。この書体で描けなければ null。新しく書く字は write で引く */
  encode(text: string): EncodedGlyph | null {
    return this.observed.get(text) ?? this.all().get(text) ?? null;
  }

  /** 新しく書く字のコード：encode のうち、幅が 0 と書かれていて次の字に重なるもの（stuck）を除く。書けなければ null */
  write(text: string): EncodedGlyph | null {
    const sent = (g: EncodedGlyph | undefined) => (g && !stuck(this.font, g.glyph) ? g : null);
    return sent(this.observed.get(text)) ?? sent(this.all().get(text)) ?? this.spare.get(text) ?? null;
  }

  /** この字を、文書が（読んだページで）この書体で描いているか */
  drawn(text: string): boolean {
    return this.observed.has(text);
  }

  /** この書体で描ける字（encode で引けるもの） */
  characters(): string[] {
    return [...new Set([...this.observed.keys(), ...this.all().keys()])];
  }

  /** 字形があり、字幅が書かれ、表示するソフトも同じ字形を描くコードのすべて。同じ字に複数のコードがあれば、小さいコード */
  private all(): Map<string, EncodedGlyph> {
    if (this.table) return this.table;
    const table = new Map<string, EncodedGlyph>();
    const font = this.font;
    const consider = (bytes: Uint8Array) => {
      const glyphs = font.decode(bytes);
      const g = glyphs[0];
      if (glyphs.length !== 1 || !g || g.length !== bytes.length || g.unicode === "" || !this.wants(table, g)) return;
      // 字幅が書かれていて、表示するソフトもこちらと同じ字形を描くコードだけ
      if (!font.widthDeclared(g) || !font.drawnAlike(g)) return;
      const presence = font.presence(g);
      if (presence === "present" || presence === "external" || (presence === "empty" && WHITESPACE.test(g.unicode))) {
        this.keep(table, { bytes: bytes.slice(), glyph: g });
      }
    };
    const candidates = font.identityCandidates;
    if (!candidates) {
      const one = new Uint8Array(1);
      for (let c = 0; c < 256; c++) {
        one[0] = c;
        consider(one);
      }
    }
    if (font.kind === "Type0") {
      const two = new Uint8Array(2);
      const pair = (c: number) => {
        two[0] = c >> 8;
        two[1] = c & 0xff;
        consider(two);
      };
      if (candidates) {
        for (const code of candidates()) pair(code);
      } else {
        for (let c = 0; c < 0x10000; c++) pair(c);
      }
      // 可変長では 3・4 バイトも。全範囲を走査せず、対応の書かれたコードについてだけ試す。
      const custom = font.cidCodes;
      if (custom?.codespace.some((r) => r.length > 2)) {
        const known = custom.cids.entries();
        if (known) {
          const codes = Array.from(known, ([code]) => code).sort((a, b) => a - b);
          for (const code of codes) for (const n of custom.lengths(code)) if (n > 2) {
            const bytes = codeBytes(code, n);
            if (viewerCode(custom, bytes)) consider(bytes);
          }
        }
      }
    }
    this.table = table;
    return table;
  }
}

/** 文書の中で、書体ごとの FontEncoder を使い回す */
export class FontEncoders {
  private readonly byFont = new WeakMap<PdfFont, FontEncoder>();

  of(font: PdfFont): FontEncoder {
    let e = this.byFont.get(font);
    if (!e) {
      e = new FontEncoder(font);
      this.byFont.set(font, e);
    }
    return e;
  }
}
