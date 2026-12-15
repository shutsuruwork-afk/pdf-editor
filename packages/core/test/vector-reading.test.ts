import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDocument, TextExtractor, changePdfSelection, lineText, pageRules } from "../src";
import { build, open } from "./helpers/edit";

const phrase = "BT /F2 12 Tf 42 710 Td (Near river) Tj ET";
const asText = (content: string) => open(content).page(0).text;
const rects = "q 1 0.25 -0.125 0.75 20 10 cm 15 10 13 -7 re 12 8 -2 4 re B* Q";

describe("図形を含むページの読み取り", () => {
  it("切り抜きの有無にかかわらず、傾いた負の幅・高さの矩形を4本の辺と同じに読む", () => {
    const expanded = rects.replace("15 10 13 -7 re", "15 10 m 28 10 l 28 3 l 15 3 l h").replace("12 8 -2 4 re", "12 8 m 10 8 l 10 12 l 12 12 l h");
    const geometry = (cmd: string) => asText(cmd).shapes.map(({ lines, box, fill, stroke, clip }) => ({ lines, box, fill, stroke, clip }));
    for (const clip of ["", "0 0 500 750 re W n ", "0 0 500 750 re W* n "]) {
      expect(geometry(clip + rects)).toEqual(geometry(clip + expanded));
    }
    expect(geometry(rects)).toEqual(geometry(rects + " 0 0 100 100 re W n"));
  });

  it("同じ外接矩形でも、別の経路や異なる規則で切り抜いた字は同じ文脈と見なさない", () => {
    const paths = ["0 0 m 50 0 l 0 50 l h", "0 0 m 50 0 l 50 50 l h", "0 0 m 50 0 l 0 50 l h", "0 0 m 50 0 l 0 50 l h"];
    const form = paths.map((d, i) => `q ${d} ${i === 2 ? "W*" : "W"} n BT /F2 8 Tf 4 3 Td (${i}) Tj ET Q`).join(" ");
    const check = (ctx: readonly number[]) => {
      expect(ctx).toHaveLength(4);
      expect(new Set(ctx).size).toBe(3);
      expect(ctx[3]).toBe(ctx[0]);
    };
    check(asText(form).runs.map((r) => r.context));
    const source = open("/X Do", { 12: ["/Type /XObject /Subtype /Form /BBox [0 0 50 50] /Resources << /Font << /F2 11 0 R >> >>", form] },
      "<< /Font << /F2 11 0 R >> /XObject << /X 12 0 R >> >>");
    check(source.page(0).text.runs.map((r) => r.context));
  });

  it("長い列の最後の辺または切り抜きだけが変わっても、以前の罫線を返さない", () => {
    const repeated = "0 0 3 3 re f ".repeat(128);
    const lines = (cmd: string) => pageRules(asText(repeated + cmd).shapes).filter((s) => s.horizontal && s.at > 600);
    const short = lines("100 700 35 1 re f");
    const long = lines("100 700 90 1 re f");
    expect(short).toHaveLength(1);
    expect(long).not.toEqual(short);
    expect(lines("100 699 35 5 re W n 100 700 90 1 re f")).toEqual(short);
    expect(lines("100 700 90 1 re f")).toEqual(long);
  });

  it("上限を超えたときは読み終えたとしない", () => {
    const doc = PdfDocument.load(build("1 2 3 4 re f ".repeat(100) + phrase));
    const page = new TextExtractor(doc, { maxOperations: 29 }).page(doc.getPages()[0]!.dict);
    expect(page.complete).toBe(false);
    expect(page.shapes).toHaveLength(14);
    expect(page.chars).toHaveLength(0);
  });

  it("矩形の隅の足し算が有限でなくなったら、残りの内容を安全に読めたとしない", () => {
    const doc = PdfDocument.load(build("1e308 0 1e308 1 re f " + phrase));
    const page = new TextExtractor(doc).page(doc.getPages()[0]!.dict);
    expect(page.complete).toBe(false);
    expect(page.problems).toContain("rectangle corner is out of range");
  });

  it("一つにまとめた編集を戻し、別の続きに進んでからも、紙面・取り消し・保存が正しい", () => {
    const ed = open(rects + " " + "0 0 m 1 1 4 5 8 10 c h f ".repeat(64) + phrase);
    const original = ed.page(0).text.shapes;
    const insert = (index: number, text: string) => {
      const at = { line: 0, index };
      const changed = changePdfSelection(ed.page(0), { from: at, to: at, text });
      expect(changed.changed).toBe(true);
      expect(ed.page(0).text.shapes).toEqual(original);
    };
    insert(4, "X");
    insert(5, "Y");
    expect(ed.joinLast()).toBe(true);
    expect(ed.undo()).toBe(true);
    insert(4, "Z");
    expect(ed.canRedo).toBe(false);
    expect(ed.undo()).toBe(true);
    expect(ed.page(0).lines.map(lineText)).toEqual(["Near river"]);
    expect(ed.redo()).toBe(true);
    const restored = new DocumentEditor(PdfDocument.load(ed.doc.rewrite())).page(0);
    expect(restored.text.shapes).toEqual(original);
    expect(restored.lines.map(lineText)).toEqual(["NearZ river"]);
  });
});
