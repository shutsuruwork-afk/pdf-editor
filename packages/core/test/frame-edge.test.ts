// 枠・欄の線を新しく越える字は、枠の描き方（1つの四角・4本の線）によらず断る（grownRoom の shapeCuts）。元から行の帯を
// 通っていた線（下線・斜線の模様）と、塗っただけの地の色は、数えない
import { describe, expect, it } from "vitest";
import { lineOf, open } from "./helpers/edit";

const TEXT = " 0 g BT /F1 10 Tf 100 700 Td (Interpreting) Tj ET"; // x 100〜151
const add = (drawing: string, word: string, text = TEXT) => {
  const editor = open(drawing + text);
  const line = lineOf(editor.page(0), "Interpreting");
  return editor.page(0).edit({ line, index: 12 }, { line, index: 12 }, word);
};
const REFUSED = { changed: false, refused: "room", overlap: true };

describe("the edge of a frame around a line", () => {
  it.each([
    ["four lines", "90 690 m 165 690 l S 90 715 m 165 715 l S 90 690 m 90 715 l S 165 690 m 165 715 l S"],
    ["one rectangle", "90 690 75 25 re S"],
    ["a rectangle close to the letters", "90 697 75 13 re S"],
    ["a filled rectangle with its outline", "0.8 g 90 690 75 25 re B"],
    ["a fill, then an outline", "0.8 g 90 690 75 25 re f 90 690 75 25 re S"],
    ["an outline on the edge of its own clip", "q 90 690 75 25 re W n 90 690 75 25 re S Q"],
    ["a table in one path", "90 690 75 25 re 165 690 75 25 re S"],
  ])("is not crossed: %s", (_, drawing) => {
    expect(add(drawing, "gg")).toMatchObject({ changed: true }); // 枠の中
    expect(add(drawing, "ggggggg")).toMatchObject(REFUSED);
  });

  it("is not crossed one character at a time either", () => {
    const editor = open("90 690 75 25 re S" + TEXT);
    let last;
    for (let i = 0; i < 7; i++) {
      const page = editor.page(0);
      const at = { line: 0, index: page.lines[0]!.elements.length };
      last = page.edit(at, at, "g");
    }
    expect(last).toMatchObject(REFUSED);
    expect(editor.page(0).lines[0]!.stops.at(-1)).toBeLessThan(165);
  });

  it("does not count what the line already lay on, or what is not seen", () => {
    for (const [name, drawing] of [
      ["a filled ground", "0.8 g 90 690 75 25 re f"],
      ["a line along the letters", "90 699 m 400 699 l S"],
      ["hatching in one path", Array.from({ length: 40 }, (_, i) => `${60 + i * 8} 680 m ${100 + i * 8} 720 l`).join(" ") + " S"],
      ["an outline cut away", "q 0 0 160 800 re W n 90 690 75 25 re S Q"],
    ] as const) expect(add(drawing, "ggggggg"), name).toMatchObject({ changed: true });
  });

  it("moves with a frame that grows with its paragraph", () => {
    // 枠の中で折り返す段落：行が増えると枠も下へ伸びる。伸びる前の下の線は、もうそこにない
    const editor = open("90 670 130 45 re S 0 g BT /F1 10 Tf 12 TL 100 700 Td (some words in a frame) Tj T* (and more words here) Tj T* (to end) Tj ET");
    const at = { line: 0, index: 10 };
    expect(editor.page(0).edit(at, at, " and some and some and some and some and some")).toMatchObject({ changed: true });
    const page = editor.page(0);
    expect(page.lines.length).toBeGreaterThan(4);
    const frame = page.text.shapes[0]!.box;
    for (const l of page.lines) {
      expect(l.stops.at(-1)).toBeLessThan(frame[2]);
      expect(-l.baseline).toBeGreaterThan(frame[1]);
    }
  });

  it("is found along a line that is turned", () => {
    const turn = "q 0.8 0.6 -0.6 0.8 300 100 cm";
    const text = " 0 g BT /F1 10 Tf 100 200 Td (Interpreting) Tj ET Q";
    expect(add(`${turn} 90 190 75 25 re S`, "ggggggg", text)).toMatchObject(REFUSED);
    // 帯を囲む四角（軸に沿った矩形）には入るが、帯には掛からない線（1つの経路で、行の左から上へ回る）
    expect(add(`${turn} 80 190 m 80 213 l 190 213 l S`, "ggggggg", text)).toMatchObject({ changed: true });
  });
});
