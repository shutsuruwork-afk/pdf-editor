// 双方向の文字の並び（src/text/bidi.ts）。規則の全件の検査（Unicode の適合テスト）は bidi.gate.test.ts。
// ここでは、表の引き方と、行の推定が頼る性質：読む順 → 見える順（UAX #9）と、その逆（見える順 → 読む順）。
import { describe, expect, it } from "vitest";
import { bidiClass, bidiClassIndex, bidiLevels, bidiMirror, bracketPairs, readingOrder, visualOrder } from "../src";

const cp = (s: string) => Array.from(s).map((c) => c.codePointAt(0)!);
const name = (code: number) => (["L", "R", "AL", "EN", "ES", "ET", "AN", "CS", "NSM", "BN", "B", "S", "WS", "ON", "LRE", "LRO", "RLE", "RLO", "PDF", "LRI", "RLI", "FSI", "PDI"] as const).find((n) => bidiClassIndex(n) === bidiClass(code));

/** 読む順の文字列を、行の向き base で見える順（左から右）に並べる。shaped は、右から左の並びの中の括弧を見える形にするか */
function shown(logical: string, base: 0 | 1, shaped = false): string {
  const codes = cp(logical);
  const levels = bidiLevels(codes.map(bidiClass), base, codes).levels;
  return visualOrder(levels)
    .map((i) => String.fromCodePoint(shaped && levels[i]! & 1 ? (bidiMirror(codes[i]!) ?? codes[i]!) : codes[i]!))
    .join("");
}

/** 見える順の文字列を、読む順に並べ直す */
function read(visual: string, base: 0 | 1, shaped = false): { text: string; verified: boolean } {
  const codes = cp(visual);
  const r = readingOrder(codes.map(bidiClass), codes, base, shaped);
  return { text: r.order.map((i) => String.fromCodePoint(shaped && r.levels[i]! & 1 ? (bidiMirror(codes[i]!) ?? codes[i]!) : codes[i]!)).join(""), verified: r.verified };
}

describe("bidi classes", () => {
  it("looks up the class of a code point", () => {
    expect(name(0x61)).toBe("L");
    expect(name(0x5d0)).toBe("R");
    expect(name(0x627)).toBe("AL");
    expect(name(0x31)).toBe("EN");
    expect(name(0x664)).toBe("AN");
    expect(name(0x2b)).toBe("ES");
    expect(name(0x25)).toBe("ET");
    expect(name(0x2c)).toBe("CS");
    expect(name(0x20)).toBe("WS");
    expect(name(0x28)).toBe("ON");
    expect(name(0x301)).toBe("NSM");
    expect(name(0x5b4)).toBe("NSM");
    expect(name(0x200f)).toBe("R");
    expect(name(0x202b)).toBe("RLE");
    expect(name(0x2067)).toBe("RLI");
    expect(name(0x4e00)).toBe("L");
    // まだ字のない位置は、その区画の既定（ヘブライ文字の区画は R、アラビア文字の区画は AL）
    expect(name(0x5ff)).toBe("R");
    expect(name(0x700)).toBe("AL");
    // 範囲の外（Unicode の分からない字）は、向きのない字
    expect(name(-1)).toBe("ON");
    expect(name(0x110000)).toBe("ON");
  });

  it("gives the mirrored form of the characters that have one", () => {
    expect(bidiMirror(0x28)).toBe(0x29);
    expect(bidiMirror(0x5d)).toBe(0x5b);
    expect(bidiMirror(0xab)).toBe(0xbb);
    expect(bidiMirror(0x61)).toBeNull();
    expect(bidiMirror(0x5d0)).toBeNull();
  });

  it("counts the bracket pairs that open and close in order", () => {
    expect(bracketPairs(cp("15(ב)(4)"))).toBe(2);
    expect(bracketPairs(cp("15)ב()4("))).toBe(1);
    expect(bracketPairs(cp("[a (b) c]"))).toBe(2);
    expect(bracketPairs(cp(")(]["))).toBe(0);
  });
});

describe("reading order to what is seen (UAX #9)", () => {
  it("puts right-to-left words from right to left, and numbers and Latin words from left to right", () => {
    // 右から左に読む行：最初の語が右端。数字とラテン文字の語は、中の順は左から右のまま
    expect(shown("אבג דהו", 1)).toBe("והד גבא");
    expect(shown("אבג 123 דהו", 1)).toBe("והד 123 גבא");
    expect(shown("מערכת Windows 10 פותחת", 1)).toBe("תחתופ Windows 10 תכרעמ");
    // 左から右に読む行の中の、右から左の語
    expect(shown("the word שלום here", 0)).toBe("the word םולש here");
    // 行の向きで、文の終わりの点の側が変わる
    expect(shown("אבג.", 1)).toBe(".גבא");
    expect(shown("אבג.", 0)).toBe("גבא.");
  });

  it("keeps a date, a time and a percentage in one piece, and mirrors brackets inside right-to-left text", () => {
    expect(shown("ביום 12/05/2026 בשעה 10:30", 1)).toBe("10:30 העשב 12/05/2026 םויב");
    expect(shown("עלה 50% יותר", 1)).toBe("רתוי 50% הלע");
    // 括弧：読む順の字のままなら開く・閉じるが逆に並び、見える形にすれば見たとおり
    expect(shown("סעיף 15(ב)(4) לחוק", 1)).toBe("קוחל )4()ב(15 ףיעס");
    expect(shown("סעיף 15(ב)(4) לחוק", 1, true)).toBe("קוחל (4)(ב)15 ףיעס");
  });

  it("puts Arabic digits from left to right inside Arabic text", () => {
    expect(shown("الرقم ٤٥٦ هنا", 1)).toBe("انه ٤٥٦ مقرلا");
  });
});

describe("what is seen back to reading order", () => {
  const cases: [string, 0 | 1][] = [
    ["אבג דהו", 1],
    ["אבג 123 דהו", 1],
    ["מערכת Windows 10 ותוכנת Adobe Acrobat 9.5 פותחות קובצי PDF 1.7; ראו", 1],
    ["https://example.com/docs/page.html או כתבו אל info@example.com לפרטים.", 1],
    ["לפי סעיף 15(ב)(4) לחוק מבקר המדינה [נוסח משולב], הדוח פורסם ביום 12/05/2026 בשעה 10:30,", 1],
    ["ועלה 50% יותר (כ-$100) מהשנה שעברה.", 1],
    ["הטווח 10–20 (כלומר, עשר עד עשרים) מופיע בטבלה 3.2, והמספר 1,234.56 מופיע בעמוד 7.", 1],
    ["1. הסעיף הראשון ברשימה", 1],
    ["المدى 10–20 يظهر في الجدول 3.2، والأرقام ٤٥٦ و ١٢٫٥ عربية.", 1],
    ["This English paragraph mentions the Hebrew word שלום and the year 2026.", 0],
    ["plain English, with (brackets) and 12.5%", 0],
  ];

  it("finds the reading order of lines of mixed text, and what it finds is displayed as seen", () => {
    for (const [logical, base] of cases) {
      // 読む順の字のままの文書と、括弧が見える形の字で入っている文書
      expect(read(shown(logical, base), base), logical).toEqual({ text: logical, verified: true });
      expect(read(shown(logical, base, true), base, true), logical).toEqual({ text: logical, verified: true });
    }
  });

  it("reads a Latin word and the number next to it as one left-to-right piece", () => {
    // 見える並び "Windows 10" は、右から左の行では「Windows 10」とも「10 Windows」とも書ける（どちらも同じに見える）。
    // ひと続きの左から右のまとまりとして読む
    expect(read("תחתופ Windows 10 תכרעמ", 1).text).toBe("מערכת Windows 10 פותחת");
    expect(read("תחתופ 10 Windows תכרעמ", 1).text).toBe("מערכת 10 Windows פותחת");
  });

  it("leaves a left-to-right line as it is", () => {
    const r = readingOrder(cp("abc (12) def").map(bidiClass), cp("abc (12) def"), 0);
    expect(r.order).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(r.verified).toBe(true);
  });

  it("returns an order for any input, also when no order can be certified", () => {
    // 見える並びだけからは作れない列（上書きの制御で並べたもの）でも、すべての字を1回ずつ返す
    const classes = [bidiClassIndex("R"), bidiClassIndex("EN"), bidiClassIndex("L"), bidiClassIndex("AN"), bidiClassIndex("R"), bidiClassIndex("ES"), bidiClassIndex("EN")];
    for (const base of [0, 1] as const) {
      const r = readingOrder(classes, classes.map(() => 0x61), base);
      expect([...r.order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(r.levels.length).toBe(7);
    }
    expect(readingOrder([], [], 1)).toEqual({ order: [], levels: [], verified: true });
  });
});
