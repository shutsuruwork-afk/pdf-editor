// 「見ている人の読み取り」を正解にする道具（test/helpers/reading.ts）。書き起こした行を、ページの字に結び付ける。
// 結び付けそのものの検査：Chromium の組版の正解（test/fixtures/layout の JSON。行の文字列）を「読み違えない読み手」
// の書き起こしとして通すと、どの行も見つかり、どの字も読まれ、段落は構造タグ（Chromium が付けた P・H）と同じに分かれる。
// 推定をこの正解と比べるのは layout.test.ts。
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, TextExtractor, layoutText } from "../src";
import { align, calibrate, combine, fold, indices, labelsOf, score, type Reading } from "./helpers/reading";
import { charKey, pageBounds, structParagraphs } from "./helpers/structure";

const dir = fileURLToPath(new URL("./fixtures/layout/", import.meta.url));
const names = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();

function load(name: string) {
  const doc = PdfDocument.load(new Uint8Array(readFileSync(`${dir}${name}.pdf`)));
  const page = doc.getPages()[0]!;
  const chars = new TextExtractor(doc).page(page.dict).chars;
  const reading = JSON.parse(readFileSync(`${dir}${name}.json`, "utf8")) as Reading;
  return { doc, page, chars, reading, bounds: pageBounds(doc, page.dict) };
}

describe("binding a reader's transcription to the characters of the page", () => {
  for (const name of names) {
    it(`finds every line of ${name}, and the paragraphs are those of the tagged structure`, () => {
      const { doc, page, chars, reading, bounds } = load(name);
      const a = align(chars, reading, bounds);
      expect(a.missed).toEqual([]);
      expect(a.unread).toEqual([]);
      // 見つけた字の文字列は、書き起こした行と同じ（右から左の文字の行は、並びが見える順なので、字の集まりで比べる）
      a.paragraphs.forEach((p, pi) =>
        p.lines.forEach((l, li) => {
          const want = fold(reading.paragraphs[pi]!.lines[li]!);
          const got = fold(l!.map((c) => chars[c]!.text).join(""));
          if (/[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(want.join(""))) expect([...got].sort()).toEqual([...want].sort());
          else expect(got.join("")).toBe(want.join(""));
        }),
      );
      // 構造の段落を持つ字どうしは、同じ構造の段落にあるときだけ、同じ段落にある
      const owner = new Map<string, number>();
      structParagraphs(doc).forEach((p, i) => {
        for (const k of p) owner.set(k, i);
      });
      const pairs = new Set<string>();
      a.paragraphs.forEach((p, pi) => {
        for (const c of p.lines.flat()) {
          const key = charKey(chars[c!]!, page.ref!);
          const s = key === null ? undefined : owner.get(key);
          if (s !== undefined) pairs.add(`${pi}:${s}`);
        }
      });
      const mine = [...pairs].map((x) => x.split(":")[0]);
      const theirs = [...pairs].map((x) => x.split(":")[1]);
      expect(new Set(mine).size).toBe(mine.length);
      expect(new Set(theirs).size).toBe(theirs.length);
    });
  }

  it("tolerates misreadings, and puts repeated lines where the transcription has them", () => {
    const { chars, reading, bounds } = load("structure-en");
    const exact = align(chars, reading, bounds);
    // 読み違い（1行に1字）と、行の終わりの句読点の読み落とし
    const sloppy: Reading = {
      paragraphs: reading.paragraphs.map((p) => ({ lines: p.lines.map((l) => (l.length > 12 ? `${l.slice(0, 5)}#${l.slice(6)}`.replace(/[.,]$/, "") : l)) })),
    };
    const a = align(chars, sloppy, bounds);
    expect(a.missed).toEqual([]);
    expect(a.paragraphs).toEqual(exact.paragraphs);
  });

  it("reads through a font whose Unicode is wrong, by deciphering it from the transcription", () => {
    const { chars, reading, bounds } = load("book-en");
    const exact = align(chars, reading, bounds);
    expect(exact.deciphered).toBe(0);
    // どの字も、別の字（英字は3つ先の字、ほかは分からない字）として抽出される書体
    const shift = (ch: string) => (/[a-z]/.test(ch) ? String.fromCharCode(((ch.charCodeAt(0) - 97 + 3) % 26) + 97) : /[A-Z]/.test(ch) ? String.fromCharCode(((ch.charCodeAt(0) - 65 + 3) % 26) + 65) : "");
    const wrong = chars.map((c) => (/^\s*$/u.test(c.text) ? c : { ...c, text: Array.from(c.text).map(shift).join("") }));
    const a = align(wrong, reading, bounds);
    expect(a.deciphered).toBeGreaterThan(exact.inks * 0.9);
    expect(a.missed).toEqual([]);
    expect(a.paragraphs).toEqual(exact.paragraphs);
  });

  it("takes leaders (dots, rules to fill in) as they come: written or not, however many", () => {
    const { chars, reading, bounds } = load("basic-en");
    const exact = align(chars, reading, bounds);
    // ページの側：最初の行の3つ目の語を点線にする。読み手は点線を書かない・数を違えて書く
    const first = reading.paragraphs[0]!.lines[0]!;
    const words = first.split(" ");
    expect(words.length).toBeGreaterThan(4);
    const line = exact.paragraphs[0]!.lines[0]!;
    const from = fold(words.slice(0, 2).join("")).length;
    const dotted = new Set(line.slice(from, from + fold(words[2]!).length));
    const page = chars.map((c, i) => (dotted.has(i) ? { ...c, text: "." } : c));
    for (const blank of ["", "..", "................"]) {
      const lines = [[...words.slice(0, 2), blank, ...words.slice(3)].join(" "), ...reading.paragraphs[0]!.lines.slice(1)];
      const a = align(page, { paragraphs: [{ lines }, ...reading.paragraphs.slice(1)] }, bounds);
      expect(a.missed).toEqual([]);
      expect(a.unread).toEqual([]);
      expect(a.paragraphs).toEqual(exact.paragraphs);
    }
    // 行の初めの点線（前の行から続く記入欄）も、その行に入る
    const head = new Set(line.slice(0, fold(words[0]!).length));
    const leading = chars.map((c, i) => (head.has(i) ? { ...c, text: "." } : c));
    const b = align(leading, { paragraphs: [{ lines: [words.slice(1).join(" "), ...reading.paragraphs[0]!.lines.slice(1)] }, ...reading.paragraphs.slice(1)] }, bounds);
    expect(b.missed).toEqual([]);
    expect(b.paragraphs).toEqual(exact.paragraphs);
    // 行の終わりの点線は、その行に入る
    const tail = new Set(line.slice(-fold(words[words.length - 1]!).length));
    const trailing = chars.map((c, i) => (tail.has(i) ? { ...c, text: "_" } : c));
    const a = align(trailing, { paragraphs: [{ lines: [words.slice(0, -1).join(" "), ...reading.paragraphs[0]!.lines.slice(1)] }, ...reading.paragraphs.slice(1)] }, bounds);
    expect(a.missed).toEqual([]);
    expect(a.paragraphs).toEqual(exact.paragraphs);
  });

  it("leaves a line the reader skipped unread, instead of giving its characters to the lines above and below", () => {
    const { chars, reading, bounds } = load("basic-en");
    const exact = align(chars, reading, bounds);
    const ps = reading.paragraphs;
    expect(ps[1]!.lines.length).toBeGreaterThan(1);
    // 2つ目の段落の最後の行を書き落とし、ページにない行を1つ書く（縦に積んだ並びも探すことになる）
    const skipped = exact.paragraphs[1]!.lines[ps[1]!.lines.length - 1]!;
    const a = align(chars, { paragraphs: [ps[0]!, { lines: ps[1]!.lines.slice(0, -1) }, { lines: ["Words that are not on this page at all"] }, ...ps.slice(2)] }, bounds);
    expect(a.missed.map((m) => m.text)).toEqual(["Words that are not on this page at all"]);
    expect([...a.unread].sort((x, y) => x - y)).toEqual(skipped);
    expect(a.paragraphs[1]!.lines).toEqual(exact.paragraphs[1]!.lines.slice(0, -1));
    expect(a.paragraphs.slice(3)).toEqual(exact.paragraphs.slice(2));
  });

  it("does not expect a reader to see glyphs that draw nothing", () => {
    const { chars, reading, bounds } = load("basic-en");
    const exact = align(chars, reading, bounds);
    // 空白の字形に、空白でない文字が付いている書体：語の間の空白が "#" として抽出される
    const hashed = chars.map((c) => (c.text === " " ? { ...c, text: "#", font: { ...c.font, presence: () => "empty" as const } } : c));
    expect(hashed.some((c) => c.text === "#")).toBe(true);
    const a = align(hashed, reading, bounds);
    expect(a.inks).toBe(exact.inks);
    expect(a.missed).toEqual([]);
    expect(a.paragraphs).toEqual(exact.paragraphs);
  });

  it("combines readers: the common refinement, with the breaks they disagree on kept open", () => {
    const { chars, reading, bounds } = load("basic-en");
    const one = align(chars, reading, bounds);
    // 2人目は、2つ目と3つ目の段落を1つに読み、4つ目は分けたが迷った
    const ps = reading.paragraphs;
    const other: Reading = { paragraphs: [ps[0]!, { lines: [...ps[1]!.lines, ...ps[2]!.lines] }, { lines: ps[3]!.lines, prev: "maybe" }] };
    const two = align(chars, other, bounds);
    const c = combine([one, two]);
    expect(c.paragraphs.length).toBe(4);
    expect(c.links).toEqual([
      [1, 2, "SJ"],
      [2, 3, "SM"],
    ]);
    expect(c.agreement).toEqual([
      { paragraphs: 4, same: 4 },
      { paragraphs: 3, same: 2 },
    ]);
    const labels = labelsOf("basic-en", 1, chars, ["a", "b"], one.inks, c);
    expect(labels.covered).toEqual([one.inks, one.inks]);
    expect(labels.paragraphs.flatMap((p) => p.lines.flatMap(indices)).length).toBe(one.inks);
    // 推定は4つに分ける：どれもちょうど合う。2つ目と3つ目をつないだ推定は「別の読み方」として合う
    const layout = layoutText(chars, { bounds });
    expect(score(layout, labels)).toMatchObject({ paragraphs: 4, exact: 4, open: 0, split: 0, merged: 0 });
    const joined = { ...layout, paragraphs: [layout.paragraphs[0]!, { lines: [...layout.paragraphs[1]!.lines, ...layout.paragraphs[2]!.lines] }, layout.paragraphs[3]!] };
    expect(score(joined, labels)).toMatchObject({ paragraphs: 4, exact: 2, open: 2, split: 0, merged: 0 });
    // 1つ目と2つ目をつなぐのは、誰の読み方でもない
    const wrong = { ...layout, paragraphs: [{ lines: [...layout.paragraphs[0]!.lines, ...layout.paragraphs[1]!.lines] }, layout.paragraphs[2]!, layout.paragraphs[3]!] };
    expect(score(wrong, labels)).toMatchObject({ paragraphs: 4, exact: 2, open: 0, split: 0, merged: 2 });
  });
});

// 読み手の確かさの記録（test/reading/calibration/）：画を読めるモデル2種（a・b）が、Chromium の文書の画だけを見て
// 書き起こした答え。答えの分かっているページなので、読み手がどれだけ確かかが分かる。ここでは、その答えを結び付けて
// 正解と比べた数が、記録（results.tsv）のとおりであることを確かめる（結び付けの道具を変えても、数が変わらないこと）。
// 記録を作り直す：UPDATE_READING_BASELINE=1 npx vitest run test/reading.test.ts
describe("how sure the readers are, measured on the pages Chromium set", () => {
  const cal = fileURLToPath(new URL("./reading/calibration/", import.meta.url));
  const readers = readdirSync(cal, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();

  it("matches the record, and no reader breaks a paragraph where Chromium did not (or the reverse) without doubt", () => {
    expect(readers.length).toBeGreaterThanOrEqual(2);
    const rows = ["reader\tname\tparagraphs\tsame\tlines\tsame-lines\twrong-breaks\tunsure-breaks\tunread"];
    for (const r of readers) {
      const total = { paragraphs: 0, same: 0, lines: 0, sameLines: 0, wrong: 0, unsure: 0, unread: 0 };
      for (const name of names) {
        const path = `${cal}${r}/${name}.json`;
        if (!existsSync(path)) continue;
        const { chars, reading, bounds } = load(name);
        const a = align(chars, JSON.parse(readFileSync(path, "utf8")) as Reading, bounds);
        const k = calibrate(align(chars, reading, bounds), a);
        expect(a.missed, `${r} ${name}`).toEqual([]);
        rows.push([r, name, k.paragraphs, k.same, k.lines, k.sameLines, k.wrong, k.unsure, a.unread.length].join("\t"));
        for (const key of ["paragraphs", "same", "lines", "sameLines", "wrong", "unsure"] as const) total[key] += k[key];
        total.unread += a.unread.length;
      }
      rows.push([r, "(all)", total.paragraphs, total.same, total.lines, total.sameLines, total.wrong, total.unsure, total.unread].join("\t"));
      // どの読み手も、迷いなしに正解と逆の切れ目を入れない。段落の 98% 以上・行の全部が正解と同じ
      expect(total.wrong, r).toBe(0);
      expect(total.same / total.paragraphs, r).toBeGreaterThan(0.98);
      expect(total.sameLines, r).toBe(total.lines);
    }
    const text = `${rows.join("\n")}\n`;
    const path = `${cal}results.tsv`;
    if (process.env.UPDATE_READING_BASELINE === "1") writeFileSync(path, text);
    expect(text).toBe(readFileSync(path, "utf8"));
  }, 60_000);
});
