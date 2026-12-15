import { describe, expect, it } from "vitest";
import { PdfDict, PdfDocument, PdfRef, PdfStream, TextExtractor, changePdfSelection, layoutText, lineText, parseContent, type PageText } from "../src";
import { editingReader, pageProgram } from "../src/content/program";
import { pageText } from "../src/edit/paragraph";
import { measuredLines } from "../src/edit/measured";
import { editableLine } from "../src/edit/line";
import { enc } from "./helpers/build";
import { build, open } from "./helpers/edit";

// 読み直した値を、その版を初めて読む抽出器に照らす。関数を持つ書体だけは名前にする。
const values = (t: PageText) => ({
  ...t,
  runs: t.runs.map((r) => ({ ...r, font: r.font.name })),
  chars: t.chars.map((c) => ({ ...c, font: c.font.name, run: t.runs.indexOf(c.run) })),
});
const art = Array.from({ length: 40 }, (_, i) => `${10 + i} 5 2 2 re f\n`).join("");
const words = "BT /F1 12 Tf 70 740 Td [(a b) 125 (cd)] TJ ET";
const tail = "BT /F2 12 Tf 50 530 Td (Another line) Tj ET";

describe("編集のたびに実際の命令を読む", () => {
  it("空白・コメント・配列・インライン画像の読み終わりを越えて古い境界を引き継がない", () => {
    const reader = editingReader({});
    for (const part of [
      "2 4 6 8 re f", "2 4 6 8 re f*", "2 4 6 8 re f % comment\nQ", "2 4 6 8 re f % comment Q",
      "[(abc) 30 12 Tc (b)] TJ", "[(abc) 30 12 Tc (b) TJ",
      "BI /W 5 /H 1 /BPC 8 /CS /G ID a EI x EI Q", "BI /W 5 /H 1 /BPC 8 /CS /G ID a EI x EI QQQ EI Q",
      "0 0 m 30 60 l S", "0 0 m 30 60 l S", "", "0 0 m 30 60 l s", "1 2 m (a) Tj",
    ]) {
      const bytes = enc(art + part);
      expect(pageProgram(reader, bytes)).toStrictEqual(parseContent(bytes));
      bytes.fill(0); // 呼び出し元のバイトを照合に使い続けない
    }
  });

  it("末尾が揃っても文字列・画像の中なら命令扱いしない。後ろの命令は今回の位置で読む", () => {
    const reader = editingReader({});
    const end = "1 2 Td /F1 12 Tf (end) Tj ET\n".repeat(4);
    for (const part of ["BT (abc) Tj", "BT (abc", "BT %", "BT () Tj", "BI /W 1 /H 1 ID ! EI Q", "BI /W 1 /H 1 ID ", "Q"]) {
      const bytes = enc(part + " " + end);
      expect(pageProgram(reader, bytes)).toStrictEqual(parseContent(bytes));
    }
    // 字句解析が再び揃う前の区間だけ変わった。末尾の命令の同一性を、先頭からの一致の根拠にしない。
    const first = pageProgram(reader, enc("Q " + end));
    const next = pageProgram(reader, enc("q " + end));
    expect(next.at(-1)).not.toBe(first.at(-1));
    expect(next.at(-1)!.operands).toBe(first.at(-1)!.operands);
  });

  it("描く命令の増減をまたいでも、同じ後続の字は同じ位置を使い、出所は更新する", () => {
    const doc = PdfDocument.load(build(words + "\n" + tail));
    const page = doc.getPages()[0]!.dict;
    const reader = editingReader(new TextExtractor(doc));
    let old = reader.page(page);
    for (const part of ["(e) Tj (f) Tj", "(e) Tj", ""]) {
      doc.setObject(new PdfRef(4, 0), new PdfStream(new PdfDict(), enc(words.replace(" ET", " " + part + " ET") + "\n" + tail), 0));
      const now = reader.page(page);
      expect(values(now)).toStrictEqual(values(new TextExtractor(doc).page(page)));
      expect(now.chars.at(-1)!.matrix).toBe(old.chars.at(-1)!.matrix);
      expect(now.chars.at(-1)!.source.op).not.toBe(old.chars.at(-1)!.source.op);
      old = now;
    }
  });

  it("位置・間隔・文字列の境界が変わる版と、描画状態だけ変わる版の両方を最初から読んだ結果に合わせる", () => {
    const doc = PdfDocument.load(build(""));
    const page = doc.getPages()[0]!.dict;
    const reader = editingReader(new TextExtractor(doc));
    let old: PageText | undefined;
    for (const [i, input] of [
      art + words, art + "1 0 0 rg /Span << /MCID 44 >> BDC " + words + " EMC",
      art + words.replace("Tf", "Tf 7 Tr"), art + words.replace("Tf", "Tf 3 Tr"),
      art + words.replace("Tf", "Tf 5 Tw 3 Tc 1 Ts 75 Tz"), art + words.replace("125", "110"),
      art + words.replace("(a b)", "(a)( b)"), art + words.replace("a b", "a bX"), art + words.replace("F1", "F2"),
      art + "2 0 0 1 10 2 cm " + words, art + "5 0 12 4 re W n " + words,
      art + words + " " + words, art + words, art.replace("10 5", "12 5") + words,
    ].entries()) {
      doc.setObject(new PdfRef(4, 0), new PdfStream(new PdfDict(), enc(input + "\n" + tail), 0));
      const current = reader.page(page);
      const fresh = new TextExtractor(doc).page(page);
      expect(values(current)).toStrictEqual(values(fresh));
      const layout = layoutText(current.chars, { shapes: current.shapes });
      const plain = layoutText(fresh.chars, { shapes: fresh.shapes });
      expect(layout).toStrictEqual(plain);
      expect(measuredLines(reader, current, layout)).toStrictEqual(plain.lines.map((l) => editableLine(fresh, plain, l)));
      if (i === 1) {
        expect(current.shapes[0]).toBe(old!.shapes[0]);
        expect(current.chars[0]!.matrix).toBe(old!.chars[0]!.matrix);
        expect(current.chars[0]!.marks[0]!.mcid).toBe(44);
      }
      old = current;
    }
  });

  it("先に描いた字の追加・移動・削除で重ね書きが生じたり消えたりする", () => {
    const doc = PdfDocument.load(build(""));
    const page = doc.getPages()[0]!.dict;
    const reader = editingReader(new TextExtractor(doc));
    const label = (at: number) => `BT /F1 12 Tf ${at} 330 Td (Home) Tj ET\n`;
    for (const [a, b, size] of [[170, 50, 0], [50, 50, 4], [50, 190, 0], [190, 190.1, 4], [50, 190, 0]] as const) {
      const bytes = enc(label(a) + words + "\n" + label(b) + tail);
      doc.setObject(new PdfRef(4, 0), new PdfStream(new PdfDict(), bytes, 0));
      const next = reader.page(page);
      const layout = layoutText(next.chars);
      expect(layout.duplicates.size).toBe(size);
      expect(layout).toStrictEqual(layoutText(new TextExtractor(doc).page(page).chars));
    }
  });

  it("前からの命令数も上限に数え、打ち切ったページを完全なものにしない", () => {
    const doc = PdfDocument.load(build(art + words));
    const reader = editingReader(new TextExtractor(doc, { maxOperations: 86 }));
    const page = doc.getPages()[0]!.dict;
    expect(reader.page(page).complete).toBe(true);
    doc.setObject(new PdfRef(4, 0), new PdfStream(new PdfDict(), enc(art + words + " " + tail), 0));
    const result = reader.page(page);
    expect(result.complete).toBe(false);
    expect(values(result)).toStrictEqual(values(new TextExtractor(doc, { maxOperations: 86 }).page(page)));
  });

  it("打鍵・取消・やり直しをまたいでも後続行の位置・出所・読み方を保つ", () => {
    const ed = open(art + words + "\n" + tail);
    const at = { line: 0, index: 1 };
    const original = ed.page(0);
    const first = original.lines.map(lineText);
    const key = (text: string) => {
      const result = changePdfSelection(ed.page(0), { from: at, to: at, text });
      expect(result).toMatchObject({ changed: true, rejected: [] });
      const now = ed.page(0);
      const reopened = new TextExtractor(ed.doc).page(ed.doc.getPages()[0]!.dict);
      expect(values(now.text)).toStrictEqual(values(reopened));
      expect(now.lines.map(lineText).at(-1)).toBe("Another line");
      return now.lines.map(lineText);
    };
    const second = key("Longer");
    expect(ed.undo()).toBe(true);
    expect(ed.page(0).lines.map(lineText)).toEqual(first);
    expect(ed.redo()).toBe(true);
    expect(ed.page(0).lines.map(lineText)).toEqual(second);
    expect(ed.undo()).toBe(true);
    expect(key("Different")).not.toEqual(second);
    expect(ed.canRedo).toBe(false);
    expect(original.lines.map(lineText)).toEqual(first);
  });
});

it("単語の照合は改行のハイフンで行い、行の始まりと文を保つ", () => {
  for (const [part, join, n] of [["exam-", "example", 1], ["exam", "exam ple", 0]] as const) {
    const page = open(`BT /F2 10 Tf 100 700 Td (aaaa bbbb cccc dddd ${part}) Tj 0 -12 Td (ple ffff gggg hhhh iiii) Tj 0 -12 Td (kkkk llll.) Tj ET
      BT /F2 10 Tf 100 600 Td (An example of it) Tj ET`).page(0);
    let calls = 0;
    const starts: number[] = [];
    const result = pageText({ lines: page.lines, paragraphs: page.paragraphs, vocabulary: () => { calls++; return page.vocabulary(); } }, starts);
    expect(result).toContain(join);
    expect(result.slice(starts[1])).toMatch(/^ple /);
    expect(result.slice(starts[3])).toBe("An example of it");
    expect(calls).toBe(n);
  }
});
