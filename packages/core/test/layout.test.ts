// 行・段落の推定（§9.4 の字の位置から）。正解つきのPDF（test/fixtures/layout、Chromium の組版）と、組み立てたページ。
// コーパスの構造タグとの比較は layout-corpus.gate.test.ts。
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, TextExtractor, layoutText, type PageText, type TextLayout } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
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
  return { text, layout: layoutText(text.chars, { bounds: pageBounds(doc, p) }) };
}

const paragraphs = (l: TextLayout) => l.paragraphs.map((p) => p.lines.map((x) => x.text));
const at = (x: number, y: number, s: string) => `BT /F1 10 Tf ${x} ${y} Td (${s}) Tj ET`;

describe("line and paragraph inference", () => {
  const dir = fileURLToPath(new URL("./fixtures/layout/", import.meta.url));
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort()) {
    it(`finds the lines and paragraphs Chromium set in ${name}`, () => {
      const doc = PdfDocument.load(new Uint8Array(readFileSync(`${dir}${name}.pdf`)));
      const p = doc.getPages()[0]!.dict;
      const layout = layoutText(new TextExtractor(doc).page(p).chars, { bounds: pageBounds(doc, p) });
      const want = (JSON.parse(readFileSync(`${dir}${name}.json`, "utf8")) as { paragraphs: { lines: string[] }[] }).paragraphs;
      // 合字（ﬂ）と全角の括弧は、PDF の ToUnicode のとおりに読むので、比べる前にそろえる
      const norm = (ps: string[][]) => ps.map((lines) => lines.map((l) => l.normalize("NFKC")));
      expect(norm(paragraphs(layout))).toEqual(norm(want.map((x) => x.lines)));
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
});
