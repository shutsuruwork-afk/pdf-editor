// 行・段落の推定（§9.4 の字の位置から）。正解つきのPDF（test/fixtures/layout、Chromium の組版）と、組み立てたページ。
// Chromium の文書ごとの結果（正解の段落のうち一致・別の読み方として一致・分けすぎ・まとめすぎ、行の一致、行の文字列まで
// 同じか）は fixtures/layout/results.tsv が基準。すべて合う文書は、行の文字列と段落の順まで厳密に確かめる。苦手な類の
// 文書（docs/layout.md）は合わない数を基準に残し、変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_LAYOUT_BASELINE=1 npx vitest run layout.test
// コーパスの構造タグとの比較は layout-corpus.gate.test.ts、読み取りの正解との比較は layout-reading.gate.test.ts。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, TextExtractor, layoutText, type PageText, type TextLayout } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { align, combine, labelsOf, score, type Reading } from "./helpers/reading";
import { pageBounds } from "./helpers/structure";

const HELVETICA = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

/** 1: カタログ、2: ページ木、3: ページ（600×800）、4: コンテンツ、10: Helvetica（/F1）。ほかは objects（[辞書, 中身] はストリーム） */
function page(content: string, objects: Record<number, string | [string, string]> = {}, resources = "<< /Font << /F1 10 0 R >> >>"): { text: PageText; layout: TextLayout } {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources ${resources} >>`);
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R >>");
  b.stream(4, "", enc(content));
  const all = { 10: HELVETICA, ...objects };
  for (const [n, o] of Object.entries(all)) {
    if (typeof o === "string") b.obj(Number(n), o);
    else b.stream(Number(n), o[0], enc(o[1]));
  }
  b.xrefTable(`<< /Size ${Math.max(...Object.keys(all).map(Number)) + 1} /Root 1 0 R >>`);
  const doc = PdfDocument.load(b.bytes());
  const p = doc.getPages()[0]!.dict;
  const text = new TextExtractor(doc).page(p);
  return { text, layout: layoutText(text.chars, { bounds: pageBounds(doc, p), shapes: text.shapes }) };
}

const paragraphs = (l: TextLayout) => l.paragraphs.map((p) => p.lines.map((x) => x.text));
const at = (x: number, y: number, s: string) => `BT /F1 10 Tf ${x} ${y} Td (${s}) Tj ET`;

describe("line and paragraph inference", () => {
  const dir = fileURLToPath(new URL("./fixtures/layout/", import.meta.url));
  const names = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
  const HEADER = "name\tparagraphs\texact\topen\tsplit\tmerged\tlines\tlineExact\ttext";
  const baseline = readFileSync(`${dir}results.tsv`, "utf8");
  // 合字（ﬂ）と全角の括弧は、PDF の ToUnicode のとおりに読むので、比べる前にそろえる
  const norm = (ps: readonly (readonly string[])[]) => ps.map((lines) => lines.map((l) => l.normalize("NFKC")));
  const load = (name: string) => {
    const doc = PdfDocument.load(new Uint8Array(readFileSync(`${dir}${name}.pdf`)));
    const p = doc.getPages()[0]!.dict;
    const bounds = pageBounds(doc, p);
    const { chars, shapes } = new TextExtractor(doc).page(p);
    return { chars, bounds, layout: layoutText(chars, { bounds, shapes }), want: JSON.parse(readFileSync(`${dir}${name}.json`, "utf8")) as Reading };
  };

  it("matches what Chromium set, document by document, as recorded", () => {
    const rows = names.map((name) => {
      const { chars, bounds, layout, want } = load(name);
      // 正解の行（文字列）をページの字に結び付けて、字の集まりで比べる（test/helpers/reading.ts）
      const truth = align(chars, want, bounds);
      expect(truth.missed, name).toEqual([]);
      const s = score(layout, labelsOf(name, 1, chars, ["chromium"], truth.inks, combine([truth])));
      const same = JSON.stringify(norm(paragraphs(layout))) === JSON.stringify(norm(want.paragraphs.map((x) => x.lines)));
      return [name, s.paragraphs, s.exact, s.open, s.split, s.merged, s.lines, s.lineExact, same ? "same" : "differs"].join("\t");
    });
    const text = `${[HEADER, ...rows].join("\n")}\n`;
    if (process.env.UPDATE_LAYOUT_BASELINE === "1") writeFileSync(`${dir}results.tsv`, text);
    else expect(text).toBe(baseline);
  });

  for (const row of baseline.split("\n").slice(1)) {
    const [name, total, exact, , , , , , text] = row.split("\t");
    if (!name || total !== exact || text !== "same") continue;
    it(`finds the lines and paragraphs Chromium set in ${name}`, () => {
      const { layout, want } = load(name);
      expect(norm(paragraphs(layout))).toEqual(norm(want.paragraphs.map((x) => x.lines)));
    });
  }

  it("puts a line in visual order and finds word breaks in the gaps", () => {
    // 2行目は後ろの語を先に描く。語の間は TJ の 0.3em と 0.48em、"s" の前は 0.04em（詰め）
    const { text, layout } = page(`BT /F1 10 Tf 100 700 Td [(Hello) -300 (world) -40 (s)] TJ ET ${at(122, 688, "end")} ${at(100, 688, "The")}`);
    // 1行目の後ろに、ページの余白まで "The" の入る場所がある：意図した改行
    expect(paragraphs(layout)).toEqual([["Hello worlds"], ["The end"]]);
    expect(layout.lines[1]!.chars.map((i) => text.chars[i]!.text).join("")).toBe("Theend");
    expect(layout.lines[0]!.direction).toEqual([1, 0]);
    expect(layout.lines[0]!.size).toBe(10);
  });

  it("tells word breaks from letter spacing", () => {
    // Tc の字間は送りに入る。字ごとに 0.2em 空けた行では、語の間は 0.45em
    const { layout } = page(`BT /F1 10 Tf 3 Tc 100 700 Td (Spaced out) Tj ET BT /F1 10 Tf 100 650 Td [(a) -200 (b) -200 (c) -450 (d) -200 (e)] TJ ET`);
    expect(layout.lines.map((l) => l.text)).toEqual(["Spaced out", "abc de"]);
  });

  it("keeps columns apart, even when they are drawn row by row", () => {
    // 語の間に空白の字を書く文書で、段の間は 1.2em（行の終わりの空白の後ろに 0.92em）。右の段の行の始まりがそろう
    const left = "one two three four five six seven ";
    const right = "eight nine ten eleven twelve";
    const rows = [left, left, "one "].map((s, i) => `${at(100, 700 - 12 * i, s)} ${at(279.3, 700 - 12 * i, right)}`);
    const { layout } = page(rows.join(" "));
    expect(paragraphs(layout)).toEqual([[left.trim(), left.trim(), "one"], [right, right, right]]);
  });

  it("joins dot leaders to the text before them, and ends the entry there", () => {
    // 点線は文字の後でまとめて描かれる（コンテンツの順では離れる）。点は 0.92em おきで、上下の行の点とそろう。
    // 題との間は 1em 以上（段の境目の規則ではつながらない）。点線は行を右の余白の近くまで埋めるが、項目はその行で
    // 終わる。番号は上下の番号とそろい、点線から 0.72em 離れる：書式の欄の番号のように別の行
    const dots = (y: number) => Array.from({ length: 29 }, (_, k) => at(136 + 12 * k, y, ".")).join(" ");
    const { layout } = page([at(100, 700, "Intro "), at(482, 700, "1"), at(100, 688, "Body "), at(482, 688, "2"), dots(700), dots(688)].join(" "));
    const dotted = (title: string) => [title, ...Array<string>(29).fill(".")].join(" ");
    expect(paragraphs(layout)).toEqual([[dotted("Intro")], ["1"], [dotted("Body")], ["2"]]);
  });

  it("follows the direction the glyphs are set in", () => {
    const { layout } = page(
      "BT /F1 10 Tf 0 1 -1 0 300 100 Tm (Upward) Tj ET BT /F2 10 Tf 100 500 Td <000100020003> Tj ET",
      {
        11: "<< /Type /Font /Subtype /Type0 /BaseFont /V /Encoding /Identity-V /DescendantFonts [12 0 R] /ToUnicode 13 0 R >>",
        12: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /V /DW 1000 >>",
        13: ["", "1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfrange <0001> <0003> <65E5> endbfrange"],
      },
      "<< /Font << /F1 10 0 R /F2 11 0 R >> >>",
    );
    expect(layout.lines.map((l) => [l.text, l.direction.map((x) => Math.round(x) + 0)])).toEqual([
      ["Upward", [0, 1]],
      ["日旦旧", [0, -1]],
    ]);
  });

  it("reads overprinted text (faked bold) once, but keeps all its characters in the line", () => {
    const { layout } = page(`${at(100, 700, "Bold")} ${at(100.3, 700, "Bold")}`);
    expect(layout.lines.map((l) => [l.text, l.chars.length])).toEqual([["Bold", 8]]);
  });

  it("splits paragraphs at extra spacing, a change of size and an early break", () => {
    const { layout } = page(
      [
        "BT /F1 16 Tf 100 740 Td (Heading) Tj ET",
        // 右をそろえない組み：長い行の終わりが近いので、そこが行の幅の限り
        at(100, 715, "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do"),
        at(100, 703, "eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut"),
        at(100, 691, "enim ad minim veniam, quis nostrud exercitation ullamco laboris"),
        at(100, 679, "nisi ut aliquip."),
        // 行送りが広い
        at(100, 656, "Duis aute irure dolor in reprehenderit in voluptate velit esse"),
        at(100, 644, "cillum dolore."),
        // 行送りは同じだが、前の行の後ろに次の行の最初の語が収まる
        at(100, 632, "Excepteur sint occaecat."),
      ].join(" "),
    );
    expect(paragraphs(layout)).toEqual([
      ["Heading"],
      [
        "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do",
        "eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut",
        "enim ad minim veniam, quis nostrud exercitation ullamco laboris",
        "nisi ut aliquip.",
      ],
      ["Duis aute irure dolor in reprehenderit in voluptate velit esse", "cillum dolore."],
      ["Excepteur sint occaecat."],
    ]);
  });

  it("says why it split or joined each pair of neighbouring lines", () => {
    const { layout } = page(
      [
        "BT /F1 16 Tf 100 740 Td (Heading) Tj ET",
        at(100, 715, "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do"),
        at(100, 703, "eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut"),
        at(100, 691, "enim ad minim veniam, quis nostrud exercitation ullamco laboris"),
        at(100, 679, "nisi ut aliquip."),
        at(100, 656, "Duis aute irure dolor in reprehenderit in voluptate velit esse"),
        at(100, 644, "cillum dolore."),
        at(100, 632, "Excepteur sint occaecat."),
      ].join(" "),
    );
    const first = (i: number) => layout.lines[i]!.text.split(" ")[0];
    expect(layout.breaks.map((b) => `${first(b.after)} | ${first(b.before)}: ${b.split ? "split" : "join"}, ${b.reason}`)).toEqual([
      "Heading | Lorem: split, size",
      "Lorem | eiusmod: join, full",
      "eiusmod | enim: join, full",
      "enim | nisi: join, full",
      "nisi | Duis: split, spacing",
      "Duis | cillum: join, full",
      "cillum | Excepteur: split, room",
    ]);
    // 段落は、つないだ切れ目でつながる行の集まり
    const para = new Map(layout.paragraphs.flatMap((p, i) => p.lines.map((l) => [l, i] as const)));
    for (const b of layout.breaks) expect(para.get(layout.lines[b.after]!) === para.get(layout.lines[b.before]!)).toBe(!b.split);
    // 幅の限りの元（同じ組みの長い行の終わり）と、余った幅（em）：最後の行の後ろには、次の行の最初の語が十分に入る
    const last = layout.breaks[layout.breaks.length - 1]!;
    expect(last.width).toBe("block");
    expect(last.slack).toBeGreaterThan(10);
    expect(layout.breaks[1]!.slack).toBeLessThan(0);
  });
});

// 罫線・枠（描いた図形から。src/text/rules.ts）：表のマス・記入欄・チェックの枠・行の間の線
describe("line and paragraph inference with rules and boxes", () => {
  it("does not join text across a line drawn between cells", () => {
    // 2つのマスの字が 0.15em まで近い（線がなければ、語の間）
    const near = `${at(100, 700, "Name")} ${at(128.2, 700, "Value")}`;
    expect(paragraphs(page(near).layout)).toEqual([["Name Value"]]);
    expect(paragraphs(page(`${near} 127.4 680 m 127.4 720 l S`).layout)).toEqual([["Name"], ["Value"]]);
    // その行だけの短い線（記入欄の1字ごとの区切りの印）は、字が 1em より離れているときだけ区切り
    expect(paragraphs(page(`${near} 127.4 698 m 127.4 708 l S`).layout)).toEqual([["Name Value"]]);
    const apart = `${at(100, 700, "Name")} ${at(138, 700, "Value")}`;
    expect(paragraphs(page(apart).layout)).toEqual([["Name Value"]]);
    expect(paragraphs(page(`${apart} 132 698 m 132 708 l S`).layout)).toEqual([["Name"], ["Value"]]);
    // 面の境目（地の色の端）は、行を切らない
    expect(paragraphs(page(`0.9 g 127.4 680 100 40 re f 0 g ${near}`).layout)).toEqual([["Name Value"]]);
  });

  it("reads the characters of a comb field as one value", () => {
    // 1字ごとのマス：17pt おきの区切りの線（その行だけの高さ）の間に、1字ずつ（字の間は 1em を超える）
    const letters = "abcdef";
    const text = [...letters].map((c, k) => at(105 + 17 * k, 700, c)).join(" ");
    const frame = "100 695 102 18 re S";
    const dividers = Array.from({ length: 5 }, (_, k) => `${117 + 17 * k} 695 m ${117 + 17 * k} 713 l S`).join(" ");
    expect(paragraphs(page(`${text} ${frame} ${dividers}`).layout)).toEqual([["a b c d e f"]]);
    // 間隔のそろわない区切り（別々の記入欄の枠）は、区切り
    expect(paragraphs(page(`${text} ${frame} 117 695 m 117 713 l S 151 695 m 151 713 l S`).layout)).toEqual([["a"], ["b c"], ["d e f"]]);
  });

  it("ends a paragraph at a rule between two lines, but not at an underline or a highlight", () => {
    const lines = [
      "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do",
      "eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut",
      "enim ad minim veniam, quis nostrud exercitation ullamco laboris",
      "nisi ut aliquip.",
    ];
    const text = lines.map((l, i) => at(100, 715 - 12 * i, l)).join(" ");
    expect(paragraphs(page(text).layout)).toEqual([lines]);
    // 2行目と3行目の間に、行の幅を超える線
    expect(paragraphs(page(`${text} 90 700.5 m 500 700.5 l S`).layout)).toEqual([lines.slice(0, 2), lines.slice(2)]);
    // 2行目の字の範囲だけの下線、2行目の地の色
    expect(paragraphs(page(`${text} 100 701.5 m 376 701.5 l S`).layout)).toEqual([lines]);
    expect(paragraphs(page(`1 1 0 rg 100 700.5 280 11 re f 0 g ${text}`).layout)).toEqual([lines]);
    // 行の一部にしか掛からない線
    expect(paragraphs(page(`${text} 100 700.5 m 200 700.5 l S`).layout)).toEqual([lines]);
  });

  it("takes the width of a cell as the width its lines were set to", () => {
    const text = `${at(100, 700, "Total amount of")} ${at(100, 688, "income received")}`;
    // 罫線がなければ、1行目の後ろに、ページの余白まで次の語の入る場所がある：意図した改行
    expect(paragraphs(page(text).layout)).toEqual([["Total amount of"], ["income received"]]);
    // 両脇に線のあるマス：右の線の手前（左と同じ余白）までに次の語は入らない。折り返し
    const joined = [["Total amount of", "income received"]];
    expect(paragraphs(page(`${text} 95 680 m 95 715 l S 200 680 m 200 715 l S`).layout)).toEqual(joined);
    // 右の線だけでも、行の幅はそこまで。地の色のマスの端も同じ
    expect(paragraphs(page(`${text} 200 680 m 200 715 l S`).layout)).toEqual(joined);
    expect(paragraphs(page(`0.9 g 95 680 105 35 re f 0 g ${text}`).layout)).toEqual(joined);
    // マスが広ければ、次の語は入る
    expect(paragraphs(page(`${text} 95 680 m 95 715 l S 260 680 m 260 715 l S`).layout)).toEqual([["Total amount of"], ["income received"]]);
  });

  it("separates the labels of fields whose boxes are drawn row by row", () => {
    const text = `${at(100, 700, "Name of the")} ${at(100, 686, "applicant here")}`;
    // 右に、2行にまたがる1つの枠：枠の手前までに次の語は入らない。1つの見出しの折り返し
    expect(paragraphs(page(`${text} 170 682 200 28 re S`).layout)).toEqual([["Name of the", "applicant here"]]);
    // 行ごとの枠：2行の間の高さで、脇の線から枠の辺が出ている。行ごとに別の見出し
    expect(paragraphs(page(`${text} 170 696 200 14 re S 170 682 200 14 re S`).layout)).toEqual([["Name of the"], ["applicant here"]]);
  });

  it("starts an item at a check box", () => {
    const text = `${at(112, 700, "I agree to the terms and")} ${at(112, 688, "conditions of the offer")}`;
    const cell = "95 680 m 95 715 l S 225 680 m 225 715 l S";
    const joined = [["I agree to the terms and", "conditions of the offer"]];
    expect(paragraphs(page(`${text} ${cell}`).layout)).toEqual(joined);
    // 1行目の前だけに枠：2行目は折り返し
    expect(paragraphs(page(`${text} ${cell} 100 699 8 8 re S`).layout)).toEqual(joined);
    // 2行目の前にも枠：別の項目
    expect(paragraphs(page(`${text} ${cell} 100 699 8 8 re S 100 687 8 8 re S`).layout)).toEqual([["I agree to the terms and"], ["conditions of the offer"]]);
  });

  it("does not continue a paragraph out of a closed cell", () => {
    const left = ["The quick brown fox jumps over the lazy", "dog and then runs far away, out of the"];
    const right = ["farm where it had been kept for so many", "years."];
    const text = [...left.map((l, i) => at(100, 700 - 12 * i, l)), ...right.map((l, i) => at(300, 700 - 12 * i, l))].join(" ");
    // 罫線がなければ、2つの段：左の段の終わりの行は埋まっていて、右の段の始めへ続く
    expect(paragraphs(page(text).layout)).toEqual([[...left, ...right]]);
    // 2つのマス（両脇と、行の先に線）：それぞれの段落
    expect(paragraphs(page(`${text} 95 680 190 35 re S 290 680 190 35 re S`).layout)).toEqual([left, right]);
    expect(paragraphs(page(`${text} 95 680 385 35 re S 290 680 m 290 715 l S`).layout)).toEqual([left, right]);
    // 段の間の線だけ（上下に線がない）なら、続く
    expect(paragraphs(page(`${text} 290 680 m 290 715 l S`).layout)).toEqual([[...left, ...right]]);
  });

  it("uses the shapes of the layer the text is in", () => {
    // ページの文の上に、注釈で描いた枠（校正の印）：ページの文は区切らない。注釈の中の字には、注釈の中の線が効く
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 10 0 R >> >> /Annots [20 0 R 21 0 R] >>");
    b.stream(4, "", enc(`${at(100, 700, "Name")} ${at(128.2, 700, "Value")}`));
    b.obj(10, HELVETICA);
    b.obj(20, "<< /Type /Annot /Subtype /Square /Rect [127 680 200 720] /AP << /N 30 0 R >> >>");
    b.stream(30, "/Type /XObject /Subtype /Form /BBox [127 680 200 720]", enc("127.4 680 m 127.4 720 l S"));
    b.obj(21, "<< /Type /Annot /Subtype /Widget /Rect [100 600 200 630] /AP << /N 31 0 R >> >>");
    b.stream(31, "/Type /XObject /Subtype /Form /BBox [0 0 100 30] /Resources << /Font << /F1 10 0 R >> >>", enc(`${at(2, 10, "Name")} ${at(30.2, 10, "Value")} 29.4 0 m 29.4 30 l S`));
    b.xrefTable("<< /Size 32 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    const text = new TextExtractor(doc).page(doc.getPages()[0]!.dict);
    expect(paragraphs(layoutText(text.chars, { shapes: text.shapes }))).toEqual([["Name Value"], ["Name"], ["Value"]]);
    // 記入欄（Widget）の枠は書式の一部：ページの字も区切る
    const widget = text.shapes.map((x) => (x.annotation?.num === 20 ? { ...x, widget: true } : x));
    expect(paragraphs(layoutText(text.chars, { shapes: widget }))).toEqual([["Name"], ["Value"], ["Name"], ["Value"]]);
    expect(text.shapes.map((x) => [x.annotation?.num, x.fromAnnotation, x.widget])).toEqual([[20, true, false], [21, true, true]]);
  });

  it("reads a glyph that draws nothing as a space", () => {
    // 空白の字形に、空白でない文字が付いている書体（記号の書体の空白 など）
    const { text } = page(`${at(100, 700, "Total#amount#of")} ${at(100, 688, "income#received")}`);
    expect(layoutText(text.chars).lines.map((l) => l.text)).toEqual(["Total#amount#of", "income#received"]);
    const chars = text.chars.map((c) => (c.text === "#" ? { ...c, font: { ...c.font, presence: () => "empty" as const } } : c));
    const layout = layoutText(chars);
    expect(layout.lines.map((l) => l.text)).toEqual(["Total amount of", "income received"]);
    // 字は行に残る（編集の書き戻しが、行の字をすべて持つ）
    expect(layout.lines.map((l) => l.chars.length)).toEqual([15, 15]);
  });
});
