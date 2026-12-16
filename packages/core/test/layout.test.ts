// 行・段落の推定（§9.4 の字の位置から）。正解つきのPDF（test/fixtures/layout、Chromium の組版）と、組み立てたページ。
// Chromium の文書ごとの結果（正解の段落のうち一致・別の読み方として一致・分けすぎ・まとめすぎ、行の一致、行の文字列まで
// 同じか）は fixtures/layout/results.tsv が基準。すべて合う文書は、行の文字列と段落の順まで厳密に確かめる。苦手な類の
// 文書（docs/layout.md）は合わない数を基準に残し、変わったら（改善でも）基準を更新して差分をコミットする：
//   UPDATE_LAYOUT_BASELINE=1 npx vitest run layout.test
// コーパスの構造タグとの比較は layout-corpus.gate.test.ts、読み取りの正解との比較は layout-reading.gate.test.ts。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, TextExtractor, bidiClass, bidiLevels, bidiMirror, layoutText, rebreakText, relineText, visualOrder, type PageText, type TextBreak, type TextLayout, type TextLine } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { align, breakScore, combine, labelsOf, score, type Reading } from "./helpers/reading";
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
  const HEADER = "name\tparagraphs\texact\topen\tsplit\tmerged\tlines\tlineExact\ttext\tbreaks\twrong\tflagged\tflagged-wrong\treach\treach-all";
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
      const labels = labelsOf(name, 1, chars, ["chromium"], truth.inks, combine([truth]));
      const s = score(layout, labels);
      const b = breakScore(layout, labels);
      const same = JSON.stringify(norm(paragraphs(layout))) === JSON.stringify(norm(want.paragraphs.map((x) => x.lines)));
      return [name, s.paragraphs, s.exact, s.open, s.split, s.merged, s.lines, s.lineExact, same ? "same" : "differs", b.breaks, b.wrong, b.flagged, b.flaggedWrong, b.reach, b.reachAll].join("\t");
    });
    const text = `${[HEADER, ...rows].join("\n")}\n`;
    if (process.env.UPDATE_LAYOUT_BASELINE === "1") writeFileSync(`${dir}results.tsv`, text);
    else expect(text).toBe(baseline);
  }, 60_000);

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

  it("finds word breaks in the gaps of a line that writes a space only at its end", () => {
    // 語の間を TJ の 0.36em で空け、行の終わりにだけ空白の字を書く（両端揃えで、空白の字は行の終わりにだけある文書。#23）。
    // 字と字の間に空白の字を書く行では、それくらいの隙間は語の区切りでない
    const { layout } = page(`BT /F1 10 Tf 100 700 Td [(We) -360 (need) -360 (some ) ] TJ ET BT /F1 10 Tf 100 650 Td [(Kern) -360 (ed and spaced)] TJ ET`);
    expect(layout.lines.map((l) => l.text)).toEqual(["We need some", "Kerned and spaced"]);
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
    // 終わる。番号は上下の番号とそろい、点線から 0.72em 離れる。点線より先に描いてある（点線に続けて描いていない）
    // ので、点線にはつながない：書式の欄の番号のように別の行
    const dots = (y: number) => Array.from({ length: 29 }, (_, k) => at(136 + 12 * k, y, ".")).join(" ");
    const { layout } = page([at(100, 700, "Intro "), at(482, 700, "1"), at(100, 688, "Body "), at(482, 688, "2"), dots(700), dots(688)].join(" "));
    const dotted = (title: string) => [title, ...Array<string>(29).fill(".")].join(" ");
    expect(paragraphs(layout)).toEqual([[dotted("Intro")], ["1"], [dotted("Body")], ["2"]]);
  });

  it("joins the page number after a dot leader when it is drawn right after it", () => {
    // 目次：題と点線を描いて、すぐにページ番号（点線から 1.6em。上下の番号とそろう）。番号も項目の行の一部。
    // 題は同じ字の並べ替え（幅が同じ）：点線の終わりは 206.74
    const entry = (y: number, title: string, n: string) => `${at(100, y, `${title} ${".".repeat(30)}`)} ${at(222.74, y, n)}`;
    const toc = [entry(700, "Lists", "1"), entry(688, "Slits", "1"), entry(676, "Silts", "2")].join(" ");
    const { layout } = page(toc);
    expect(paragraphs(layout).map((p) => p.map((l) => l.replace(/\.+/u, "…")))).toEqual([["Lists … 1"], ["Slits … 1"], ["Silts … 2"]]);
    expect(layout.breaks.map((b) => b.reason)).toEqual(["leader", "leader"]);
    // 点線と番号の間に線があれば、番号は線の向こうのマス（書式の行）
    const ruled = page(`214 660 m 214 720 l S ${toc}`).layout;
    expect(ruled.lines.map((l) => l.text.replace(/\.+/u, "…")).sort()).toEqual(["1", "1", "2", "Lists …", "Silts …", "Slits …"]);
  });

  it("joins an item number to the text after it, although the text starts in line with the lines below", () => {
    // 番号の後ろは 1.1em 空き、文の始まりは続きの行・ほかの項目の文とそろう（欄の境目に見える）。番号は項目の行の一部
    // 項目の1行目は右の限り（ページの余白の鏡：500）まで埋まり、続きの行は文の始まりにそろう（ぶら下げ）
    const first = ["Write the name in capital letters exactly as it is printed on the card that was officially", "Give the level of the course that you are taking now, or the certificate or diploma that"];
    const list = [
      at(100, 700, "1-"), at(120, 700, first[0]!), at(120, 688, "issued to you by the office."),
      at(100, 676, "2-"), at(120, 676, first[1]!), at(120, 664, "you hold."),
      at(100, 652, "3-"), at(120, 652, "Name the town."),
    ];
    const { layout } = page(list.join(" "));
    expect(paragraphs(layout)).toEqual([[`1- ${first[0]}`, "issued to you by the office."], [`2- ${first[1]}`, "you hold."], ["3- Name the town."]]);
    expect(layout.breaks.map((b) => b.reason)).toEqual(["full", "marker", "full", "marker"]);
    // 数の並ぶ表（番号の後ろも数）と、年・語（番号ではない）は、つながない
    const table = [0, 1, 2, 3].flatMap((i) => [at(100, 700 - 12 * i, "12"), at(120, 700 - 12 * i, "34"), at(140, 700 - 12 * i, "56")]);
    expect(page(table.join(" ")).layout.lines).toHaveLength(12);
    const year = (n: string) => page([at(100, 700, n), at(100 + 5.56 * n.length + 23, 700, "Annual report"), at(100 + 5.56 * n.length + 23, 688, "of the board")].join(" ")).layout.lines.map((l) => l.text);
    expect(year("2010").sort()).toEqual(["2010", "Annual report", "of the board"]);
    expect(year("20").sort()).toEqual(["20 Annual report", "of the board"]);
  });

  it("does not join a number to text that was not drawn right after it", () => {
    // 左の段の行の終わりの数（目次のページ番号）と、その右 1.4em に始まる右の段の文。右の段は、左の段の後で描く
    const left = [at(100, 700, "Introduction"), at(250, 700, "1"), at(100, 688, "Structures"), at(250, 688, "1"), at(100, 676, "Citations"), at(250, 676, "2")];
    const right = [at(270, 700, "An aligned set of equations is"), at(270, 688, "shown here in the right column"), at(270, 676, "of this page.")];
    const { layout } = page([...left, ...right].join(" "));
    expect(layout.lines.map((l) => l.text).filter((t) => /^\d/u.test(t))).toEqual(["1", "1", "2"]);
  });

  it("keeps the number of a form row in its own cell, and treats the numbers of one list alike", () => {
    // 番号・見出しの後ろに、線で区切られた短いマス（行番号・金額）が続く：書式の行。番号も見出しもマスの1つ
    const row = (y: number, n: string, label: string) => `${at(100, y, n)} ${at(120, y, label)} ${at(410, y, n)}`;
    const form = `400 640 m 400 720 l S 430 640 m 430 720 l S ${row(700, "7", "Wages, salaries and tips")} ${row(688, "8", "Taxable interest")} ${at(100, 676, "9")} ${at(120, 676, "Certain business expenses of")} ${at(120, 664, "reservists and artists")} ${at(410, 664, "9")}`;
    const lines = page(form).layout.lines.map((l) => l.text);
    expect(lines).toContain("Wages, salaries and tips");
    expect(lines).toContain("Taxable interest");
    // 9 の行にはマスが並ばない（見出しが2行で、マスは2行目）。同じ並びの番号なので、同じに扱う
    expect(lines).toContain("Certain business expenses of");
    expect(lines.filter((t) => /^\d$/u.test(t))).toHaveLength(6);
  });

  it("splits a line where the text after a gap starts in line with other lines", () => {
    // 見出しと値を続けて描く（間は 0.7em：語の間より広いが、断片としてはつながる）。値の始まりが、下の行の始まりとそろう
    const to = "BT /F1 10 Tf 100 700 Td [(To:) -700 (Orange Demo Inc.)] TJ ET";
    const x = 100 + 14.45 + 7;
    const { layout } = page([to, at(x, 688, "Second Street 12"), at(x, 676, "Springfield")].join(" "));
    expect(layout.lines.map((l) => l.text)).toEqual(["To:", "Orange Demo Inc.", "Second Street 12", "Springfield"]);
    // そろう行がなければ、語の間の広い1行
    expect(page([to, at(100, 688, "Second Street 12"), at(100, 676, "Springfield")].join(" ")).layout.lines[0]!.text).toBe("To: Orange Demo Inc.");
    // どの行でも値が行の中にある（行の始まりにそろう相手がいない）ときは、同じ隙間が 4 行そろえば欄
    const rows = (n: number) => ["name:", "mane:", "amen:", "mean:"].slice(0, n).map((label, i) => `BT /F1 10 Tf 100 ${700 - 12 * i} Td [(${label}) -700 (Ann)] TJ ET`).join(" ");
    expect(page(rows(4)).layout.lines).toHaveLength(8);
    expect(page(rows(2)).layout.lines).toHaveLength(2);
    // 本文の行の後ろに、大きな字の見出しが続く（狭い段の間）：隙間は小さいほうの字で測る
    const columns = [at(100, 700, "the lists and the citation lists"), "BT /F1 14 Tf 245 700 Td (2 Structures) Tj ET", at(100, 688, "are shown on the pages below it"), at(245, 688, "The article has"), at(245, 676, "many of them.")];
    expect(page(columns.join(" ")).layout.lines.map((l) => l.text)).toContain("2 Structures");
  });

  it("splits off what goes on past the right edge of a column after a gap wider than its word spaces", () => {
    // 段の行（等幅で 30 字：どれも 280 で終わる）の2行目の後ろに、余白の注記。左の片の終わりが、上下の行の終わり（段の
    // 右の端）とそろい、隙間（12：1.2em）が行の語の間（6）より広い：段の行の続きではない（監査役の pdf-editor#17）
    const courier = { 11: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>" };
    const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";
    const body = ["aaaa bbbb cccc dddd eeee fffff", "gggg hhhh iiii jjjj kkkk lllll", "mmmm nnnn oooo pppp qqqq rrrrr", "ssss tttt uuuu."];
    const column = body.map((l, i) => `BT /F2 10 Tf 100 ${700 - 12 * i} Td (${l}) Tj ET`).join(" ");
    const note = (x: number) => `BT /F1 12 Tf ${x} 688 Td (note here) Tj ET`;
    const split = page(`${column} ${note(292)}`, courier, resources).layout;
    expect(split.lines.map((l) => l.text)).toEqual(expect.arrayContaining([body[1], "note here"]));
    expect(paragraphs(split)).toContainEqual(body);
    // 左の片が段の右の端で終わっていなければ（行の途中の広い語の間）、行の続き
    const short = column.replace("kkkk lllll", "kkkk");
    expect(page(`${short} ${note(256)}`, courier, resources).layout.lines.map((l) => l.text)).toContain("gggg hhhh iiii jjjj kkkk note here");
  });

  it("reads two lines that end together by chance as two paragraphs, when the column goes on further", () => {
    // 宛名（等幅で同じ字数の2行：終わりがたまたまそろう）。下に、同じ所から始まる本文が先まで届く：2行は欄を埋めて
    // 折り返したのではなく、作者が改行した別の段落（pdf-editor#43）
    const courier = { 11: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>" };
    const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";
    const address = ["Sample Trading Co Ltd", "Sales Dept Yamada Sir"];
    const lines = address.map((l, i) => `BT /F2 10 Tf 60 ${740 - 12 * i} Td (${l}) Tj ET`);
    const title = "BT /F2 18 Tf 250 690 Td (Quotation) Tj ET";
    const body = ["Thank you for your continued business with us. We are", "pleased to send you our quotation for the items below."];
    const text = body.map((l, i) => `BT /F2 10 Tf 60 ${660 - 12 * i} Td (${l}) Tj ET`);
    const ps = paragraphs(page([...lines, title, ...text].join(" "), courier, resources).layout);
    expect(ps).toContainEqual([address[0]]);
    expect(ps).toContainEqual([address[1]]);
    // 本文がなければ、終わりのそろう2行は1つの段落（欄の幅の手がかり）
    expect(paragraphs(page([...lines, title].join(" "), courier, resources).layout)).toContainEqual(address);
  });

  it("splits a line at a gap of three em or more, even when spaces fill it", () => {
    const { layout } = page(`${at(100, 700, `Option 1${" ".repeat(15)}Option 2${" ".repeat(15)}Option 3`)} ${at(100, 688, "One.  Two spaces after a full stop.")}`);
    expect(layout.lines.map((l) => l.text)).toEqual(["Option 1", "Option 2", "Option 3", "One. Two spaces after a full stop."]);
  });

  it("starts an item at a line that begins with an item number", () => {
    // 行は右の限りまで埋まり、行送りも同じ：配置では1つの段落。番号で始まる行は、新しい項目
    const items = ["1. The first item of the list fills the line up to here", "2. The second item of the list fills the line as well", "(c) The third item of the list is as long as the others"];
    const l = page(items.map((t, i) => at(100, 700 - 12 * i, t)).join(" ")).layout;
    expect(paragraphs(l).map((p) => p.length)).toEqual([1, 1, 1]);
    expect(l.breaks.map((b) => b.reason)).toEqual(["marker", "marker"]);
    // 名前の頭文字（字1つに点）と、文の途中の数は、番号ではない
    const prose = ["This was proposed in the last century by the physicist", "A. Einstein, and it was extended by many others in the", "12 years that followed, as the reader will know by now."];
    expect(paragraphs(page(prose.map((t, i) => at(100, 700 - 12 * i, t)).join(" ")).layout).map((p) => p.length)).toEqual([3]);
  });

  it("does not end an entry at dots in the middle of a sentence", () => {
    // 記入欄の点線が文の途中にある。行は右の限りまで埋まり、点線の後ろに文が続く：項目の終わりではない
    const filled = ["The undersigned ............ born in the town of", "............ and living at number ............ declares", "that all of this is true and that the form was filled", "in by the undersigned."];
    expect(paragraphs(page(filled.map((l, i) => at(100, 700 - 12 * i, l)).join(" ")).layout).map((p) => p.length)).toEqual([4]);
    // 点線で終わる行・点線の後ろが番号だけの行は、そこで項目が終わる
    const ended = [at(100, 700, "The undersigned was born in the town ......"), at(100, 688, "The undersigned is living in the town ....."), at(100, 676, "The undersigned declares all of this .... 12"), at(100, 664, "The undersigned was born in the town of X")].join(" ");
    const l = page(ended).layout;
    expect(paragraphs(l).map((p) => p.length)).toEqual([1, 1, 1, 1]);
    expect(l.breaks.map((b) => b.reason)).toEqual(["leader", "leader", "leader"]);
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

  it("does not take a narrow glyph that is set twice in a row for overprint", () => {
    // 横に半分に縮めた行：「.」「l」の送り（1.39pt・1.11pt）は、字の大きさの 0.15 倍より狭い。続けた同じ字は、
    // 送り1つ分だけ離れている（重ね書きは、送りの半分より近い）
    const { layout } = page("BT /F1 10 Tf 50 Tz 100 700 Td (a..b ill) Tj ET");
    expect(layout.lines.map((l) => l.text)).toEqual(["a..b ill"]);
    expect(layout.duplicates.size).toBe(0);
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

  it("joins a line broken early when the sentence goes on, and not when a new one starts", () => {
    const why = (l: TextLayout) => l.breaks.map((b) => `${b.split ? "split" : "join"}, ${b.reason}`);
    // 1行目の後ろに、ページの余白まで次の語の入る場所がある。2行目が小文字で始まり、1行目が文の途中で終わる：
    // 同じ文の続き（狭い欄・図の中のことば・題を折ったもの）
    const flow = page(`${at(100, 700, "Total amount of")} ${at(100, 688, "income received")}`).layout;
    expect(paragraphs(flow)).toEqual([["Total amount of", "income received"]]);
    expect(why(flow)).toEqual(["join, sentence"]);
    expect(paragraphs(page(`${at(100, 700, "Total amount,")} ${at(100, 688, "income received")}`).layout)).toHaveLength(1);
    expect(paragraphs(page(`${at(100, 700, "Total amount re-")} ${at(100, 688, "ceived this year")}`).layout)).toHaveLength(1);
    // 大文字で始まる・文が終わっている・コロンや数字で終わる：意図した改行
    for (const [a, b] of [
      ["Total amount of", "Income received"],
      ["Total amount paid.", "income received"],
      ["Total amount:", "income received"],
      ["Total amount 12", "income received"],
      // 小文字でも、字だけの語でないもの（メールアドレス）・1字だけの行（項目の記号）は、文の続きではない
      ["Total amount of", "income@example.com received"],
      ["Total amount of", "b"],
    ]) {
      const l = page(`${at(100, 700, a!)} ${at(100, 688, b!)}`).layout;
      expect(paragraphs(l)).toEqual([[a], [b]]);
      expect(why(l)).toEqual(["split, room"]);
    }
    // 1語だけの行・同じ言葉のくり返しは、小文字で始まっても別の項目
    expect(paragraphs(page(`${at(100, 700, "yes")} ${at(100, 688, "no thanks")}`).layout)).toHaveLength(2);
    expect(paragraphs(page(`${at(100, 700, "not on file")} ${at(100, 688, "not on file")}`).layout)).toHaveLength(2);
    // 始まりも終わりもそろわず、中央寄せでもない2行（図の中に散らばることば）は、続きではない
    expect(paragraphs(page(`${at(100, 700, "Total amount of")} ${at(150, 688, "income received this year")}`).layout)).toHaveLength(2);
    // 中央寄せ・右寄せの2行は続き
    expect(paragraphs(page(`${at(100, 700, "Total amount of the")} ${at(110, 688, "income received")}`).layout)).toHaveLength(1);
    // 行送りが広い・大きさが違うなど、ほかの理由で分かれる所は、文が続いて見えても分ける
    expect(paragraphs(page(`${at(100, 700, "Total amount of")} ${at(100, 688, "income received")} ${at(100, 664, "and paid")}`).layout)).toHaveLength(2);
  });

  it("starts an item at a bullet", () => {
    // 行は右の限りまで埋まっていて、行送りも字下げも変わらない。箇条の印だけが項目の始まりを示す
    const bullet = "\\225"; // WinAnsi の •
    const lines = ["Reactivate the checker of the notices", `${bullet} Protect the privacy of every member`, `${bullet} Reactivate the checker of the notice`, "- Refuse the cookies of the other sites"];
    const { layout } = page(lines.map((l, i) => at(100, 700 - 12 * i, l)).join(" "), { 10: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>" });
    expect(paragraphs(layout).map((p) => p.length)).toEqual([1, 1, 1, 1]);
    expect(layout.breaks.map((b) => b.reason)).toEqual(["marker", "marker", "marker"]);
    // 線の後ろに空白がなければ、印ではない（負の数・語の続き）
    const minus = page(["Reactivate the checker of the notices", "-12 is the lowest value of the checker"].map((l, i) => at(100, 700 - 12 * i, l)).join(" ")).layout;
    expect(paragraphs(minus)).toHaveLength(1);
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

// どちらとも言える切れ目と、別の読み方（docs/layout.md の「別の読み方を返す」）
describe("breaks that could be read either way", () => {
  const stack = (x: number, y: number, lines: readonly string[]) => lines.map((l, i) => at(x, y - 12 * i, l)).join(" ");
  const breaks = (l: TextLayout) => l.breaks.map((b) => `${l.lines[b.after]!.text} | ${l.lines[b.before]!.text}: ${b.split ? "split" : "join"}, ${b.reason}${b.open ? ", open" : ""}`);

  it("marks a break open when the width it was judged against is only a guess", () => {
    // 見出しと値の並び（線はない）。左の行の幅の限りは、右の欄の手前までという見立て。短い行の後ろに次の語が
    // 収まるが、余りは数 em：狭い欄の折り返しかもしれない。行が見立ての限りまで埋まっていて、次が大文字で始まる所も
    // 同じ（長さのそろった別々の行かもしれない）。コロンで終わる行の次は、別の項目で確か
    const { layout } = page(`${stack(100, 700, ["Customer", "Invoice Number", "Payment received today", "Thursday", "Notes:", "Paid in full"])} ${at(240, 700, "Bayside Wholesale")}`);
    expect(breaks(layout)).toEqual([
      "Customer | Invoice Number: split, room, open",
      "Invoice Number | Payment received today: split, room, open",
      "Payment received today | Thursday: join, full, open",
      "Thursday | Notes:: split, room, open",
      "Notes: | Paid in full: split, room",
    ]);
    // 余りが大きければ（ページの余白まで 8em 以上）、短い行は別々の項目で確か
    const wide = page(stack(100, 700, ["Customer", "Invoice Number", "Amount Due"])).layout;
    expect(wide.breaks.map((b) => [b.reason, b.width, b.open])).toEqual([["room", "frame", false], ["room", "frame", false]]);
  });

  it("marks a break open after a line of one word, and where a paragraph goes on in the next column", () => {
    // 1語だけの行の後：次の語が入らなかったのか、意図した改行か、見た目では決まらない
    const body = stack(100, 700, ["Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et", "dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip"]);
    const word = page(`${body} ${stack(470, 650, ["Subtotal", "Reimbursements"])}`).layout;
    expect(breaks(word).slice(1)).toEqual(["Subtotal | Reimbursements: split, word, open"]);
    // 段をまたぐ続き
    const left = ["Lorem ipsum dolor sit amet, consectetur", "adipiscing elit, sed do eiusmod tempor in", "cididunt ut labore et dolore magna aliqua"];
    const right = ["ut enim ad minim veniam, quis nostrud exer", "citation ullamco laboris nisi ut aliquip ex", "ea commodo consequat."];
    const columns = page(`${stack(100, 700, left)} ${stack(320, 700, right)}`).layout;
    expect(paragraphs(columns)).toEqual([[...left, ...right]]);
    expect(columns.breaks.map((b) => `${b.reason}${b.open ? ", open" : ""}`)).toEqual(["full", "full", "continued, open", "full", "sentence"]);
    // 右の段が別の書体（Courier）なら、続きではない：段をまたいで続く段落は、書体が変わらない（監査役の pdf-editor#3）
    const courier = { 11: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>" };
    const other = page(`${stack(100, 700, left)} ${stack(320, 700, right).replaceAll("/F1", "/F2")}`, courier, "<< /Font << /F1 10 0 R /F2 11 0 R >> >>").layout;
    expect(paragraphs(other)).toEqual([left, right]);
    expect(other.breaks.filter((b) => b.reason === "typeface")).toHaveLength(1);
  });

  it("marks a join after a colon open: what follows may be the value, or the next heading", () => {
    const lines = [
      "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do",
      "eiusmod tempor incididunt ut labore et dolore magna aliqua as:",
      "Enim ad minim veniam, quis nostrud exercitation ullamco laboris",
      "nisi ut aliquip.",
    ];
    const { layout } = page(stack(100, 715, lines));
    expect(paragraphs(layout)).toEqual([lines]);
    expect(layout.breaks.map((b) => [b.reason, b.open])).toEqual([["full", false], ["full", true], ["full", false]]);
  });

  it("is sure where it saw the reason: a rule, a change of size, extra spacing, lines of the same block", () => {
    const { layout } = page(
      [
        "BT /F1 16 Tf 100 740 Td (Heading) Tj ET",
        at(100, 715, "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do"),
        at(100, 703, "eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut"),
        at(100, 691, "nisi ut aliquip."),
        at(100, 668, "Duis aute irure dolor in reprehenderit in voluptate velit esse"),
        at(100, 656, "cillum dolore."),
        at(100, 644, "Excepteur sint occaecat."),
        // 行送りは同じで、間に行の幅を超える線
        "90 641.5 m 500 641.5 l S",
        at(100, 632, "Below the rule."),
      ].join(" "),
    );
    expect(layout.breaks.map((b) => b.reason)).toEqual(["size", "full", "full", "spacing", "full", "room", "rule"]);
    expect(layout.breaks.some((b) => b.open)).toBe(false);
  });

  it("switches a break to the other reading and leaves the rest as it was", () => {
    const { layout } = page(`${stack(100, 700, ["Customer", "Invoice Number", "Payment received today", "Thursday", "Notes:", "Paid in full"])} ${at(240, 700, "Bayside Wholesale")}`);
    const before = [["Customer"], ["Invoice Number"], ["Payment received today", "Thursday"], ["Notes:"], ["Paid in full"], ["Bayside Wholesale"]];
    expect(paragraphs(layout)).toEqual(before);
    // 何も変えなければ、同じ読み方（行は同じもの）
    const same = rebreakText(layout, new Map());
    expect(paragraphs(same)).toEqual(before);
    expect(same.lines.every((l, i) => l === layout.lines[i])).toBe(true);
    expect(same.breaks).toEqual(layout.breaks);
    // つないだ所を分ける（切れ目 2）・分けた所をつなぐ（切れ目 0）
    const apart = rebreakText(layout, new Map([[2, true]]));
    expect(paragraphs(apart)).toEqual([["Customer"], ["Invoice Number"], ["Payment received today"], ["Thursday"], ["Notes:"], ["Paid in full"], ["Bayside Wholesale"]]);
    const joined = rebreakText(layout, new Map([[0, false]]));
    expect(paragraphs(joined)).toEqual([["Customer", "Invoice Number"], ["Payment received today", "Thursday"], ["Notes:"], ["Paid in full"], ["Bayside Wholesale"]]);
    // 切れ目の並びと添字は元のまま：変えた所の split だけが違い、理由・印はそのまま。行の添字は新しい並びのもの
    expect(joined.breaks.map((b) => b.split)).toEqual([false, true, false, true, true]);
    expect(joined.breaks.map((b) => [b.reason, b.open])).toEqual(layout.breaks.map((b) => [b.reason, b.open]));
    expect(breaks(joined)[0]).toBe("Customer | Invoice Number: join, room, open");
    // 続けて別の切れ目を変える。戻せば元どおり
    const both = rebreakText(joined, new Map([[1, false], [2, true]]));
    expect(paragraphs(both)).toEqual([["Customer", "Invoice Number", "Payment received today"], ["Thursday"], ["Notes:"], ["Paid in full"], ["Bayside Wholesale"]]);
    const back = rebreakText(both, new Map([[0, true], [1, true], [2, false]]));
    expect(paragraphs(back)).toEqual(before);
    expect(back.breaks).toEqual(layout.breaks);
    // 範囲の外の添字・今と同じ判断は、何も変えない
    expect(paragraphs(rebreakText(layout, new Map([[99, true], [-1, false], [0, true]])))).toEqual(before);
  });

  it("keeps lines joined by a break in one paragraph, whatever the breaks are", () => {
    // 手で作った読み方：行 2 は、行 0 からも行 1 からも続きうる（別々の段の終わりから、同じ行へ）
    const line = (text: string, chars: number[]): TextLine => ({ chars, text, rtl: false, direction: [1, 0], size: 10, start: 0, end: 10, position: 0, gaps: [] });
    const lines = [line("a", [0]), line("b", [1]), line("c", [2]), line("d", [3])];
    const between = (after: number, before: number): TextBreak => ({ after, before, split: true, reason: "room", width: "frame", slack: 1, open: true });
    const layout: TextLayout = { lines, paragraphs: lines.map((l) => ({ lines: [l] })), breaks: [between(0, 2), between(1, 2), between(2, 3), between(3, 0)], duplicates: new Map(), rooms: new Map() };
    const texts = (l: TextLayout) => l.paragraphs.map((p) => p.lines.map((x) => x.text));
    expect(texts(rebreakText(layout, new Map()))).toEqual([["a"], ["b"], ["c"], ["d"]]);
    // 両方からつなぐ：3行で1つの段落（つないだ切れ目の両側は、必ず同じ段落）
    const both = rebreakText(layout, new Map([[0, false], [1, false]]));
    expect(texts(both)).toEqual([["a", "c", "b"], ["d"]]);
    const para = new Map(both.paragraphs.flatMap((p, i) => p.lines.map((l) => [l, i] as const)));
    for (const b of both.breaks) expect(para.get(both.lines[b.after]!) === para.get(both.lines[b.before]!) || b.split).toBe(true);
    // ひと回りにつないでも、行を落とさない・くり返さない
    const round = rebreakText(layout, new Map([[0, false], [2, false], [3, false]]));
    expect(texts(round)).toEqual([["a", "c", "d"], ["b"]]);
    expect(new Set(round.lines).size).toBe(4);
  });

  it("orders the paragraphs of another reading by where their first character is drawn", () => {
    // 右の段、左の段の最後の行、左の段の残りの順に描く。左の段は最後の行までつながる（行が埋まっている）
    const left = ["Lorem ipsum dolor sit amet, consectetur", "adipiscing elit, sed do eiusmod tempor in", "cididunt ut labore et dolore magna aliqua"];
    const right = ["Ut enim ad minim veniam, quis nostrud exer", "citation ullamco laboris nisi ut aliquip ex", "ea commodo consequat."];
    const { layout } = page(`${stack(320, 700, right)} ${at(100, 664, "Footer")} ${stack(100, 700, left)}`);
    expect(paragraphs(layout)).toEqual([right, [...left, "Footer"]]);
    // 最後の行を分けると、先に描いたその行が、左の段の残りより前の段落になる
    const k = layout.breaks.findIndex((b) => layout.lines[b.before]!.text === "Footer");
    expect(layout.breaks[k]!.split).toBe(false);
    const other = rebreakText(layout, new Map([[k, true]]));
    expect(paragraphs(other)).toEqual([right, ["Footer"], left]);
    expect(other.lines.map((l) => l.text)).toEqual([...right, "Footer", ...left]);
    expect(other.breaks[k]).toMatchObject({ split: true, after: 6, before: 3 });
    expect(other.duplicates).toBe(layout.duplicates);
    expect(other.rooms).toBe(layout.rooms);
  });

  it("tells how far each line could reach: the guessed frame, the lines of its block, the rules of its cell", () => {
    const rooms = (l: TextLayout) => l.lines.map((x) => l.rooms.get(x)!);
    const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
    // 左の余白 100、ページの幅 600：見立ての端は、左の余白と同じだけ右の端から離れた 500
    const two = ["Lorem ipsum dolor sit amet, consectetur", "adipiscing elit."];
    expect(rooms(page(stack(100, 700, two)).layout)).toEqual([
      { before: null, after: null, block: null, frame: 500 },
      { before: null, after: null, block: null, frame: 500 },
    ]);
    // 同じ組みの長い行が3行以上そろって届いている端
    const body = ["Lorem ipsum dolor sit amet, consectetur", "adipiscing elit, sed do eiusmod tempor in", "cididunt ut labore et dolore magna aliqua", "ut enim."];
    const block = page(stack(100, 700, body)).layout;
    const reach = Math.max(...block.lines.map((l) => l.end));
    expect(rooms(block).map((r) => r.block)).toEqual([reach, reach, reach, reach]);
    // 右に並ぶ行（隣の段）があれば、見立ての端はその手前（段の間は 2em）
    const beside = page(`${stack(100, 700, two)} ${stack(320, 700, two)}`).layout;
    expect(rooms(beside).map((r) => r.frame)).toEqual([300, 300, 500, 500]);
    // 罫線のマス：両脇の線。見立ての端は、線の手前
    const cell = rooms(page(`90 670 250 50 re S ${stack(100, 700, two)}`).layout);
    expect(cell.map((r) => [round(r.before), round(r.after), round(r.frame)])).toEqual([[90, 340, 337.5], [90, 340, 337.5]]);
  });
});

// 罫線・枠（描いた図形から。src/text/rules.ts）：表のマス・記入欄・チェックの枠・行の間の線
describe("the lines and paragraphs that the caller knows", () => {
  // 同じ高さに、広く空けた3つの語（別々の欄に読まれる）と、その下の2行の段落、離れた1行
  const content = `${at(100, 700, "Alpha")} ${at(200, 700, "beta")} ${at(300, 700, "gamma")} ${at(100, 660, "Below the row there is")} ${at(100, 648, "a paragraph of two lines.")} ${at(100, 600, "Last")}`;
  const line = (l: TextLayout, text: string) => l.lines.find((x) => x.text === text)!;
  /** 行の字のうち、文字列 s の所 */
  const charsOf = (text: PageText, l: TextLine, s: string) => {
    const all = l.chars.map((c) => text.chars[c]!.text).join("");
    const from = all.indexOf(s);
    return l.chars.slice(from, from + s.length);
  };

  it("reads the characters of a known line as one line", () => {
    const { text, layout } = page(content);
    expect(paragraphs(layout)).toEqual([["Alpha"], ["beta"], ["gamma"], ["Below the row there is", "a paragraph of two lines."], ["Last"]]);
    const [a, b, c] = [line(layout, "Alpha"), line(layout, "beta"), line(layout, "gamma")];
    // 2つの行の字を、1つの行に：字は見える並びの順。間は「空白の字のない隙間」。範囲は両端まで
    const joined = relineText(layout, text.chars, [[[...b.chars, ...a.chars]]]);
    expect(paragraphs(joined.layout)).toEqual([["Alpha beta"], ["gamma"], ["Below the row there is", "a paragraph of two lines."], ["Last"]]);
    const row = joined.rows[0]![0]!;
    expect(row).toBe(line(joined.layout, "Alpha beta"));
    expect(row.chars).toEqual([...a.chars, ...b.chars]);
    expect(row.gaps).toEqual([b.chars[0]]);
    expect(row.start).toBeCloseTo(a.start, 6);
    expect(row.end).toBeCloseTo(b.end, 6);
    // ほかの行は同じもの。行の間の判断は、今の行を指す
    expect(joined.layout.lines.filter((l) => l !== row).every((l) => layout.lines.includes(l))).toBe(true);
    for (const k of joined.layout.breaks) expect(k.after < joined.layout.lines.length && k.before < joined.layout.lines.length && k.after !== k.before).toBe(true);
    // 3つとも：1行。幅の限りは、最後の片のもの
    const all = relineText(layout, text.chars, [[[...a.chars, ...b.chars, ...c.chars]]]);
    expect(paragraphs(all.layout)[0]).toEqual(["Alpha beta gamma"]);
    expect(all.layout.rooms.get(all.rows[0]![0]!)!.frame).toBe(layout.rooms.get(c)!.frame);
    // 推定の行と同じ字の行は、その行のまま。当てる組がなければ、同じ読み方
    const same = relineText(layout, text.chars, [[[...a.chars]]]);
    expect(same.rows[0]![0]).toBe(a);
    expect(paragraphs(same.layout)).toEqual(paragraphs(layout));
    expect(relineText(layout, text.chars, []).layout).toBe(layout);
    expect(relineText(layout, text.chars, [[[9999, -1]]])).toEqual({ layout, rows: [[null]] });
  });

  it("leaves the other characters of an inferred line as lines of their own", () => {
    const { text, layout } = page(content);
    const body = line(layout, "Below the row there is");
    // 行の中ほどの字だけが、知っている行：手前と先に残った字は、別々の行（1行だけの段落）。段落は、その前後で分かれる
    const middle = relineText(layout, text.chars, [[charsOf(text, body, "the row ")]]);
    expect(paragraphs(middle.layout)).toEqual([["Alpha"], ["beta"], ["gamma"], ["the row"], ["Below"], ["there is"], ["a paragraph of two lines."], ["Last"]]);
    const [row, before, after] = [middle.rows[0]![0]!, line(middle.layout, "Below"), line(middle.layout, "there is")];
    expect(row.text).toBe("the row");
    expect([...before.chars, ...row.chars, ...after.chars]).toEqual(body.chars);
    // 手前の片の幅の限りは、知っている行の 2em 手前。知っている行の幅の限りは、先の片の 2em 手前
    expect(middle.layout.rooms.get(before)!.frame).toBeCloseTo(row.start - 20, 6);
    expect(middle.layout.rooms.get(row)!.frame).toBeCloseTo(after.start - 20, 6);
    expect(middle.layout.rooms.has(body)).toBe(false);
    // 行の間の判断は、分かれた行を指し、段落のとおり
    for (const k of middle.layout.breaks) {
      const [x, y] = [middle.layout.lines[k.after]!, middle.layout.lines[k.before]!];
      if (x === row || y === row) expect(k.split).toBe(true);
    }

    // 1字おきの字が、知っている行（重ねて描かれた行のように、範囲が重なる）：残りの字は、1つの行のまま
    const odd = body.chars.filter((c, i) => i % 2 === 0 && text.chars[c]!.text.trim() !== "");
    const woven = relineText(layout, text.chars, [[odd]]);
    expect(woven.rows[0]![0]!.chars).toEqual(odd);
    const others = woven.layout.lines.filter((l) => l.chars.some((c) => body.chars.includes(c)) && l !== woven.rows[0]![0]);
    expect(others.length).toBe(1);
    expect([...others[0]!.chars, ...odd].sort((x, y) => x - y)).toEqual([...body.chars].sort((x, y) => x - y));
  });

  it("makes a paragraph of the known lines, in their order", () => {
    const { text, layout } = page(content);
    const [a, b, last] = [line(layout, "Alpha"), line(layout, "beta"), line(layout, "Last")];
    const body = [line(layout, "Below the row there is"), line(layout, "a paragraph of two lines.")];
    // 2つめの行と、離れた行で、1つの段落：元の段落は、その前で終わる
    const moved = relineText(layout, text.chars, [[[...body[1]!.chars], [...last.chars]], [[...b.chars], [...a.chars]]]);
    expect(paragraphs(moved.layout)).toEqual([["beta", "Alpha"], ["gamma"], ["Below the row there is"], ["a paragraph of two lines.", "Last"]]);
    expect(moved.rows).toEqual([[body[1], last], [b, a]]);
    expect(new Set(moved.layout.lines).size).toBe(layout.lines.length);
  });
});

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
    // 2行目は大文字で始まる（文の続き方からは決まらない）
    const text = `${at(100, 700, "Total amount due")} ${at(100, 688, "Income received")}`;
    // 罫線がなければ、1行目の後ろに、ページの余白まで次の語の入る場所がある：意図した改行
    expect(paragraphs(page(text).layout)).toEqual([["Total amount due"], ["Income received"]]);
    // 両脇に線のあるマス：右の線の手前（左と同じ余白）までに次の語は入らない。折り返し
    const joined = [["Total amount due", "Income received"]];
    expect(paragraphs(page(`${text} 95 680 m 95 715 l S 200 680 m 200 715 l S`).layout)).toEqual(joined);
    // 右の線だけでも、行の幅はそこまで。地の色のマスの端も同じ
    expect(paragraphs(page(`${text} 200 680 m 200 715 l S`).layout)).toEqual(joined);
    expect(paragraphs(page(`0.9 g 95 680 105 35 re f 0 g ${text}`).layout)).toEqual(joined);
    // マスが広ければ、次の語は入る
    expect(paragraphs(page(`${text} 95 680 m 95 715 l S 260 680 m 260 715 l S`).layout)).toEqual([["Total amount due"], ["Income received"]]);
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

// 右から左に読む行。字は Courier（どの字も 0.6em）で、小文字はヘブライ文字（a → א …）、"~" は幅のない結合する印
// （U+05B4）として読ませる（ラテン文字は大文字で書く）。文は読む順で書き、見える順（Unicode の規則で並べたもの）に描く。
// ページは幅 600 で、66 字の行（104〜500）が左右の余白 100 の間を埋める
describe("right-to-left lines", () => {
  const widths = Array.from({ length: 95 }, (_, i) => (i + 32 === 0x7e ? 0 : 600)).join(" ");
  const fonts = {
    20: `<< /Type /Font /Subtype /Type1 /BaseFont /Courier /FirstChar 32 /LastChar 126 /Widths [${widths}] /ToUnicode 21 0 R >>`,
    21: ["", "1 begincodespacerange <00> <FF> endcodespacerange 3 beginbfrange <20> <60> <0020> <61> <7A> <05D0> <7E> <7E> <05B4> endbfrange"] as [string, string],
  };
  const rtlPage = (content: string) => page(content, fonts, "<< /Font << /F1 10 0 R /F2 20 0 R >> >>");
  /** 読ませる文字列：小文字をヘブライ文字に */
  const he = (s: string) => s.replace(/[a-z]/g, (c) => String.fromCharCode(0x5d0 + c.charCodeAt(0) - 97)).replace(/~/g, "\u05b4");
  /** 読む順の文を、見える順（左から右）に。shaped は、右から左の並びの中の括弧を見える形の字にするか */
  const seen = (logical: string, base: 0 | 1 = 1, shaped = false) => {
    const codes = Array.from(he(logical)).map((c) => c.codePointAt(0)!);
    const levels = bidiLevels(codes.map(bidiClass), base, codes).levels;
    return visualOrder(levels)
      .map((i) => (shaped && levels[i]! & 1 && bidiMirror(codes[i]!) !== null ? String.fromCodePoint(bidiMirror(codes[i]!)!) : logical[i]!))
      .join("");
  };
  const lit = (s: string) => s.replace(/[()\\]/g, "\\$&");
  /** 右端を right にそろえて描く */
  const right = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x - 6 * s.length} ${y} Td (${lit(s)}) Tj ET`;
  const left = (x: number, y: number, s: string) => `BT /F2 10 Tf ${x} ${y} Td (${lit(s)}) Tj ET`;
  /** n 字の文（3字の語を並べたもの。k で語を変える） */
  const words = (n: number, k = 0) => Array.from({ length: 30 }, (_, i) => "abcdefghijklmnopqrstuvwxyz".slice((3 * (i + k)) % 24, ((3 * (i + k)) % 24) + 3)).join(" ").slice(0, n).replace(/ $/, "a");

  it("reads a paragraph from its right edge: the last line is short on the left", () => {
    const a = ["abc def ghi jkl mno pqr stu vw", "bcd efg hij klm nop qrs tuv wx", "cde fgh ij."];
    const b = ["def ghi jkl mno pqr stu vwx ab", "efg hi."];
    const { text, layout } = rtlPage([...a, ...b].map((s, i) => right(500, 700 - 12 * i, seen(s))).join(" "));
    expect(paragraphs(layout)).toEqual([a.map(he), b.map(he)]);
    expect(layout.lines.map((l) => l.rtl)).toEqual([true, true, true, true, true]);
    // 行の範囲と字の順は、見えている向き（左から右）のまま
    expect(layout.lines.map((l) => [Math.round(l.start), Math.round(l.end)])).toEqual([[320, 500], [320, 500], [434, 500], [320, 500], [458, 500]]);
    expect(layout.lines[2]!.chars.map((i) => text.chars[i]!.text).join("")).toBe(he(seen(a[2]!)));
    expect(layout.lines[0]!.direction).toEqual([1, 0]);
    // 3行目の後ろ（左）には、次の行の最初の語の入る場所がある：意図した改行
    expect(layout.breaks.map((x) => [x.split, x.reason])).toEqual([[false, "full"], [false, "full"], [true, "room"], [false, "full"]]);
    // 行の幅の手がかりも、見えている向きの座標：読み終わりの側（左）の見立ての端は、右の余白と同じだけ左の端から離れた位置
    expect(layout.lines.map((l) => layout.rooms.get(l)!.frame)).toEqual([100, 100, 100, 100, 100]);
  });

  it("starts a paragraph where the first line is indented from the right", () => {
    const a = ["abc def ghi jkl mno pqr stu", "bcd efg hij klm nop qrs tuv wx", "cde fgh ijk lmn opq rst uvw xa"];
    const b = ["def ghi jkl mno pqr stu vwx", "efg hij klm nop qrs tuv wxa bc"];
    // 両端のそろった組み：段落の最初の行だけ、右から 3 字ぶん下げる（左端はそろう）
    const draw = (s: string, i: number, first: boolean) => right(first ? 482 : 500, 700 - 12 * i, seen(s));
    const { layout } = rtlPage([...a.map((s, i) => draw(s, i, i === 0)), ...b.map((s, i) => draw(s, 3 + i, i === 0))].join(" "));
    expect(paragraphs(layout)).toEqual([a.map(he), b.map(he)]);
    expect(layout.breaks.filter((x) => x.split).map((x) => x.reason)).toEqual(["indent"]);
  });

  it("puts numbers and Latin words in reading order", () => {
    const lines = ["abc WINDOWS 10 def PDF 1.7; ghi", "jkl 12/05/2026 mno 10:30, pqr 50%", "stu 1,234.56 vwx."];
    const { layout } = rtlPage(lines.map((s, i) => right(500, 700 - 12 * i, seen(s))).join(" "));
    expect(layout.lines.map((l) => l.text)).toEqual(lines.map(he));
    expect(layout.lines.every((l) => l.rtl)).toBe(true);
  });

  it("reads brackets in order, whether the document carries them as read or as seen", () => {
    const lines = ["abc 15(b)(4) def [ghi jkl], mno", "pqr (s-$100) tuv."];
    for (const shaped of [false, true]) {
      const { layout } = rtlPage(lines.map((s, i) => right(500, 700 - 12 * i, seen(s, 1, shaped))).join(" "));
      expect(layout.lines.map((l) => l.text), `shaped ${shaped}`).toEqual(lines.map(he));
    }
  });

  it("reads a line with more Latin than right-to-left words as its block does", () => {
    // 2行目は URL とメールアドレスが多い（自分の語は左から右のほうが多い）が、上下の行と右端がそろう
    const lines = ["abc def ghi jkl mno pqr stu vw", "EXAMPLE.COM/DOCS INFO@EXAMPLE.COM abc.", "cde fgh ijk lmn."];
    const { layout } = rtlPage(lines.map((s, i) => right(500, 700 - 12 * i, seen(s))).join(" "));
    expect(layout.lines.map((l) => [l.rtl, l.text])).toEqual(lines.map((s) => [true, he(s)]));
    // 1行だけなら、語の多いほうの向き：文の終わりの点が左端に来る
    const alone = rtlPage(right(500, 700, seen(lines[1]!))).layout;
    expect(alone.lines.map((l) => [l.rtl, l.text])).toEqual([[false, `.${he("abc")} EXAMPLE.COM/DOCS INFO@EXAMPLE.COM`]]);
  });

  it("keeps a left-to-right paragraph on a right-to-left page as it is", () => {
    const rtl = [words(66), "bcd efg hi."];
    const ltr = ["THE PARAGRAPH IS READ FROM THE LEFT AND HAS THE WORD abc IN IT, SO", "DOES THE YEAR 2026."];
    expect(ltr[0]!.length).toBe(66);
    const { layout } = rtlPage([...rtl.map((s, i) => right(500, 700 - 12 * i, seen(s))), ...ltr.map((s, i) => left(100, 660 - 12 * i, seen(s, 0)))].join(" "));
    expect(paragraphs(layout)).toEqual([rtl.map(he), ltr.map(he)]);
    expect(layout.lines.map((l) => l.rtl)).toEqual([true, true, false, false]);
  });

  it("keeps the number of an item with its text, on the right", () => {
    const items = [[`1. ${words(63)}`, "bcd efg."], ["2. cde fgh."], ["3. def ghi jkl."]];
    let y = 712;
    // 番号は右端、2行目からは番号の幅だけ下げる（ぶら下げ）
    const content = items.flatMap((lines) => lines.map((s, i) => right(i === 0 ? 500 : 482, (y -= 12), seen(s))));
    const { layout } = rtlPage(content.join(" "));
    expect(paragraphs(layout)).toEqual(items.map((lines) => lines.map(he)));
    expect(layout.breaks.filter((x) => x.split).map((x) => x.reason)).toEqual(["marker", "marker"]);
  });

  it("reads text drawn in reading order, glyph by glyph from the right", () => {
    // 読む順に、右から左へ1字ずつ置く文書（コンテンツの順が読む順）
    const lines = [words(66), words(66, 1), "bcd efg."];
    const draw = (s: string, y: number) => Array.from(s, (c, k) => (c === " " ? "" : left(500 - 6 * (k + 1), y, c))).join(" ");
    const { layout } = rtlPage(lines.map((s, i) => draw(s, 700 - 12 * i)).join(" "));
    expect(paragraphs(layout)).toEqual([lines.map(he)]);
    expect(layout.lines.map((l) => l.rtl)).toEqual([true, true, true]);
  });

  it("puts a combining mark on its base, by the order the glyphs are drawn in", () => {
    // 見える順に描いた行では、印は台の字の前に描かれ、幅がないので左隣の字との境目に置かれる
    const { layout } = rtlPage(`${right(500, 700, seen("abc de~f ghi"))} ${right(500, 688, seen("jkl mno."))}`);
    expect(layout.lines.map((l) => l.text)).toEqual([he("abc de~f ghi"), he("jkl mno.")]);
    // 読む順に描いた左から右の行では、印は台の字の後ろ
    const ltr = page("BT /F2 10 Tf 100 700 Td (WORD E~X) Tj ET", fonts, "<< /Font << /F1 10 0 R /F2 20 0 R >> >>").layout;
    expect(ltr.lines.map((l) => l.text)).toEqual(["WORD E\u05b4X"]);
  });

  it("reads right-to-left words inside a left-to-right line", () => {
    const { layout } = rtlPage(`${left(100, 700, seen("THE WORDS abc def ARE READ FROM THE RIGHT.", 0))} ${left(100, 688, seen("SO IS abc, BUT 2026 IS NOT.", 0))}`);
    expect(layout.lines.map((l) => [l.rtl, l.text])).toEqual([[false, he("THE WORDS abc def ARE READ FROM THE RIGHT.")], [false, he("SO IS abc, BUT 2026 IS NOT.")]]);
  });
});

describe("unruled fields and labels", () => {
  // 10pt の Courier。1字6pt。PDF を組む所から試し、正解表の文言・座標には頼らない。
  const fonts = {
    11: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>",
    12: "<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>",
  };
  const form = (...parts: string[]) => page(parts.join(" "), fonts, "<< /Font << /F2 11 0 R /F3 12 0 R >> >>").layout;
  const put = (x: number, y: number, text: string, font = 2, size = 10) => `BT /F${font} ${size} Tf ${x} ${y} Td (${text}) Tj ET`;
  const stack = (x: number, lines: string[], y = 700, pitch = 12, font = 2) => lines.map((t, i) => put(x, y - i * pitch, t, font)).join(" ");
  const lineTexts = (l: TextLayout) => l.lines.map((r) => r.text);

  it("uses an answer on each row, not every nearby word or running line number", () => {
    const labels = ["Please check the carrier", "Reason for the delivery"];
    const left = stack(100, labels);
    const right = stack(263, ["Good", "Good"]);
    for (const l of [form(left, right), form(right, left)]) {
      expect(paragraphs(l)).toContainEqual([labels[0]]);
      expect(paragraphs(l)).toContainEqual([labels[1]]);
      expect(l.breaks.find((b) => l.lines[b.after]!.text === labels[0])).toMatchObject({ split: true, reason: "column", open: false });
    }
    // 同じ位置でも、高さがそろわない別の段や欄外の行番号では本文を切らない。
    expect(paragraphs(form(left, stack(263, ["Good", "Good"], 697)))[0]).toEqual(labels);
    const numbers = ["17", "18"];
    expect(paragraphs(form(left, stack(263, numbers)))[0]).toEqual(labels);
    const indexed = form(stack(50, numbers), left, stack(263, numbers));
    expect(paragraphs(indexed)).toContainEqual([labels[0]]);
    expect(paragraphs(indexed)).toContainEqual([labels[1]]);
    const fields = form(stack(100, ["Membership information:", "Identification number:"]), stack(263, ["Plus", "Full"]));
    expect(fields.paragraphs).toHaveLength(4);
  });

  it("allows a continuation when a repeated answer lines up with two lowercase prompts", () => {
    const left = stack(100, ["child support expenses", "other support expenses"]);
    const l = form(left, stack(263, ["Paid", "Paid"]));
    const i = l.breaks.findIndex((b) => l.lines[b.after]!.text === "child support expenses");
    expect(l.breaks[i]).toMatchObject({ split: true, reason: "column", open: true });
    expect(paragraphs(rebreakText(l, new Map([[i, false]])))[0]).toEqual(["child support expenses", "other support expenses"]);
    // 手前に並べば項目の印になる。後ろの短い記号は、それだけでは答えのくり返しにならない。
    expect(paragraphs(form(stack(50, ["*", "*"]), left))).toContainEqual(["child support expenses"]);
    expect(paragraphs(form(left))[0]).toEqual(["child support expenses", "other support expenses"]);
    const text = ["the food is cooked in a", "very large covered pot"];
    expect(paragraphs(form(stack(100, text), stack(263, ["-", "-"])))[0]).toEqual(text);
  });

  it("preserves aligned answers after moving, scaling and rotating the form", () => {
    const labels = ["Check parcel condition", "Select shipment method"];
    const body = [stack(100, labels), stack(263, ["Clear", "Clear"])].join(" ");
    for (const matrix of ["0.7 0 0 0.7 135 64", "0 1 -1 0 800 0", "1.2 0 0 1.2 -42 -108"]) {
      const l = form(`q ${matrix} cm ${body} Q`);
      expect(paragraphs(l)).toContainEqual([labels[0]]);
      expect(paragraphs(l)).toContainEqual([labels[1]]);
    }
  });

  it("leaves a choice between two short answers and the ends of another column", () => {
    const words = ["Please check the carrier", "Reason for the delivery"];
    const l = form(stack(100, words), stack(263, ["Good", "Bad"]));
    const i = l.breaks.findIndex((b) => l.lines[b.after]!.text === words[0]);
    expect(l.breaks[i]).toMatchObject({ split: true, open: true });
    const joined = rebreakText(l, new Map([[i, false]]));
    expect(paragraphs(joined)[0]).toEqual(words);
    expect(paragraphs(rebreakText(joined, new Map([[i, true]])))).toEqual(paragraphs(l));
  });

  it("separates a recurring option from a differently set prompt, not a word from prose", () => {
    const choice = (t: string, font = 2) => form(stack(100, ["Off", "Off", t], 700, 12, 3), put(123, 700, "details", font));
    const options = choice("Off");
    expect(paragraphs(options)).toEqual([["Off"], ["Off"], ["Off"], ["details"]]);
    // 欄の間隔は 0.5em。実際に入っている語より狭い見立てでは、編集で幅の限りがなくなる。
    for (const line of options.lines.filter((l) => l.text === "Off")) {
      expect(options.rooms.get(line)!.frame).toBeGreaterThan(line.end);
      expect(options.rooms.get(line)!.frame).toBeLessThan(123);
    }
    expect(lineTexts(choice("Run"))).toContain("Off details"); // 終わりの位置だけが同じ
    expect(lineTexts(choice("Off", 3))).toContain("Off details"); // 書体も同じ
  });

  it("does not infer an answer slot just because adjacent values in a table happen to match", () => {
    const frames = (values: string[]) => {
      const l = form(stack(100, values), stack(125, ["11", "12", "13"]));
      const first = l.lines.filter((row) => row.start === 100);
      expect(first.map((row) => row.text)).toEqual(values);
      return first.map((row) => l.rooms.get(row)!.frame);
    };
    expect(frames(["70", "70", "70"])).toEqual(frames(["70", "80", "90"]));
  });

  it("recognizes the return to a label after a value, not an ordinary double space", () => {
    const row = "BT /F3 10 Tf 100 700 Td (Parent:) Tj /F2 10 Tf ( Alpha  ) Tj /F3 10 Tf (Child:) Tj /F2 10 Tf ( Beta) Tj ET";
    expect(lineTexts(form(row))).toEqual(["Parent: Alpha", "Child: Beta"]);
    expect(lineTexts(form(row.replaceAll("/F3", "/F2")))).toEqual(["Parent: Alpha Child: Beta"]);
    expect(lineTexts(form(put(100, 700, "2050", 3, 18), put(150, 700, "Register")))).toEqual(["2050", "Register"]);
  });

  it("uses leaders on adjacent rows to recover a single remaining dot", () => {
    const row = (n: number) => form(put(100, 700, "Participation fee"), put(218, 700, "."),
      ...Array.from({ length: n }, (_, i) => put(218 + i * 12, 688, ".")));
    expect(lineTexts(row(4))).toContain("Participation fee .");
    expect(lineTexts(row(1))).toContain("Participation fee");
  });

  it("pairs a heading with a number only where at least two local leaders end", () => {
    const contents = (n: number) => form(put(100, 700, "2"), put(126, 700, "Directory"), put(309, 700, "8"),
      ...Array.from({ length: n }, (_, i) => {
        const y = 688 - i * 12;
        return [put(128, y, (i + 1) + "."), put(146, y, "Office ................."), put(309, y, "9")].join(" ");
      }));
    expect(paragraphs(contents(2))[0]).toEqual(["2 Directory 8"]);
    expect(lineTexts(contents(1)).slice(0, 2)).toEqual(["2 Directory", "8"]);
  });

  it("distinguishes a raised note at a blank from a page number", () => {
    const end = (y: number, size: number) => form(put(220, 700, "Make a correction ........."), put(382, y, "6", 2, size),
      put(220, 688, "and put your name here"));
    expect(end(704, 7).paragraphs).toHaveLength(1);
    expect(end(700, 10).paragraphs).toHaveLength(2);
  });

  it("treats a compact caption as a unit and permits the other reading", () => {
    const l = form(put(100, 700, "Open"), put(91, 688, "Details"));
    expect(paragraphs(l)).toEqual([["Open", "Details"]]);
    expect(l.breaks[0]).toMatchObject({ split: false, open: true });
    expect(paragraphs(rebreakText(l, new Map([[0, true]])))).toEqual([["Open"], ["Details"]]);
    expect(paragraphs(form(stack(266, ["Single", "Narrow", "Title"], 700, 11)))).toEqual([["Single", "Narrow", "Title"]]);
    expect(form(stack(266, ["No", "Yes", "No"], 700, 11)).paragraphs).toHaveLength(3);
  });

  it("separates addresses, right-aligned signatures and repeated records even when the first row looks full", () => {
    const examples = [
      form(put(228, 700, "Team directory"), put(219, 688, "help@example.test")),
      form(put(266, 700, "Suite Five"), put(284, 680, "Central")),
      form(stack(220, ["Dec. 13 - Radio collection", "Jan. 24 - Music"])),
      form(stack(220, ["Related event number 100", "Related event number 201"])),
    ];
    for (const l of examples) expect(l.breaks[0]).toMatchObject({ split: true, reason: "column" });
    expect(examples[0]!.breaks[0]!.open).toBe(true);
  });
});
