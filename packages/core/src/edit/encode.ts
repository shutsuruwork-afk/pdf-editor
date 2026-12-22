// 書体で書ける字：Unicode から文字コードを引く。
// 新しく書けるのは、元のフォントに字形があり（presence）、字幅が辞書に書かれていて、表示するソフト（poppler・pdf.js）も
// 同じ字形を描く（drawnAlike）コードだけ。部分集合のフォントでは、ほぼ「文書のどこかで使われている字」に当たる。
// 書けない字は、書体に字形を足して書けるようにする（supplement.ts）。

import type { FontGlyph, PdfFont } from "../font/font";
import { viewerCode } from "../font/viewers";

export interface EncodedGlyph {
  /** 文字列に書くバイト列（1つのコード） */
  readonly bytes: Uint8Array;
  readonly glyph: FontGlyph;
}

const WHITESPACE = /^\s+$/u;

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

  constructor(readonly font: PdfFont) {}

  /**
   * 文書で使われていたグリフを覚える。字形があるか分からないフォント（プログラムを読めないなど）でも、
   * 使われていた字は元の文書と同じに描ける。
   */
  observe(glyph: FontGlyph): void {
    if (glyph.unicode === "" || this.observed.has(glyph.unicode)) return;
    const presence = this.font.presence(glyph);
    if (presence === "missing" || (presence === "empty" && !WHITESPACE.test(glyph.unicode))) return;
    this.observed.set(glyph.unicode, { bytes: codeBytes(glyph.code, glyph.length), glyph });
  }

  /** 1字（Unicode の1つの字。合字のグリフなら複数字）を書くコード。この書体で書けなければ null */
  encode(text: string): EncodedGlyph | null {
    return this.observed.get(text) ?? this.all().get(text) ?? null;
  }

  /** この字を、文書が（読んだページで）この書体で描いているか */
  drawn(text: string): boolean {
    return this.observed.has(text);
  }

  /** この書体で書ける字 */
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
      if (glyphs.length !== 1 || !g || g.length !== bytes.length || g.unicode === "" || table.has(g.unicode)) return;
      // 字幅が書かれていて、表示するソフトもこちらと同じ字形を描くコードだけ
      if (!font.widthDeclared(g) || !font.drawnAlike(g)) return;
      const presence = font.presence(g);
      if (presence === "present" || presence === "external" || (presence === "empty" && WHITESPACE.test(g.unicode))) {
        table.set(g.unicode, { bytes: bytes.slice(), glyph: g });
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
