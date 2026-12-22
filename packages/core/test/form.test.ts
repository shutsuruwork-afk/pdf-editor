import { describe, expect, it } from "vitest";
import { DocumentEditor, FillError, PdfDict, PdfDocument, PdfName, PdfRef, PdfStream, PdfString, TextExtractor, captionOf, readForm } from "../src";
import { PdfBuilder } from "./helpers/build";
import { empty, font, simple } from "./helpers/truetype";

// 記入欄（§12.7）：欄を読み、値を入れ、外観を作る。取り消しは字の編集と同じ履歴。
function formPdf(opts: { xfa?: "static" | "dynamic"; notesFont?: string; notesSize?: number; bare?: boolean; zipMax?: number } = {}): Uint8Array {
  const b = new PdfBuilder();
  const fields = "[10 0 R 11 0 R 12 0 R 13 0 R 16 0 R 17 0 R 20 0 R 21 0 R 22 0 R 23 0 R 24 0 R]";
  const xfa = opts.xfa ? " /XFA 30 0 R" : "";
  b.obj(1, `<< /Type /Catalog /Pages 2 0 R /AcroForm 5 0 R${opts.xfa === "dynamic" ? " /NeedsRendering true" : ""} >>`)
    .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
    .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [10 0 R 11 0 R 12 0 R 14 0 R 15 0 R 16 0 R 18 0 R 19 0 R 20 0 R 21 0 R 22 0 R 23 0 R 24 0 R] >>")
    .obj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    .obj(5, `<< /Fields ${fields} /DA (/Helv 0 Tf 0 g)${opts.bare ? "" : " /DR << /Font << /Helv 4 0 R >> >>"}${xfa} >>`)
    // 文字の欄（人に見せる名前、中央そろえ、自動の大きさ）
    .obj(10, "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /TU (Your name) /Q 1 /Rect [72 700 272 720] /P 3 0 R /MK << /BC [0 0 1] >> >>")
    // 複数行
    .obj(11, `<< /Type /Annot /Subtype /Widget /FT /Tx /T (notes) /Ff 4096 /DA (/${opts.notesFont ?? "Helv"} ${opts.notesSize ?? 10} Tf 0 0 1 rg) /Rect [72 600 272 660] /P 3 0 R >>`)
    // 升目（/MaxLen 5、Comb）
    .obj(12, `<< /Type /Annot /Subtype /Widget /FT /Tx /T (zip) /Ff ${opts.zipMax === 0 ? 0 : 16777216} /MaxLen ${opts.zipMax ?? 5} /Rect [72 560 172 580] /P 3 0 R >>`)
    // 親（addr）の子 city：2か所に表示
    .obj(13, "<< /T (addr) /Kids [25 0 R] >>")
    .obj(25, "<< /T (city) /FT /Tx /Parent 13 0 R /Kids [14 0 R 15 0 R] >>")
    .obj(14, "<< /Type /Annot /Subtype /Widget /Parent 25 0 R /Rect [300 700 500 720] /P 3 0 R >>")
    .obj(15, "<< /Type /Annot /Subtype /Widget /Parent 25 0 R /Rect [300 660 500 680] /P 3 0 R >>")
    .obj(16, "<< /Type /Annot /Subtype /Widget /FT /Btn /T (agree) /V /Off /AS /Off /Rect [72 520 84 532] /P 3 0 R /AP << /N << /Yes 26 0 R /Off 27 0 R >> >> >>")
    // ラジオ（S・M）。いったん選んだら外せない
    .obj(17, "<< /FT /Btn /T (size) /Ff 49152 /V /S /Kids [18 0 R 19 0 R] >>")
    .obj(18, "<< /Type /Annot /Subtype /Widget /Parent 17 0 R /AS /S /Rect [72 480 84 492] /P 3 0 R /AP << /N << /S 26 0 R /Off 27 0 R >> >> >>")
    .obj(19, "<< /Type /Annot /Subtype /Widget /Parent 17 0 R /AS /Off /Rect [100 480 112 492] /P 3 0 R /AP << /N << /M 26 0 R /Off 27 0 R >> >> >>")
    // 組み合わせボックス（書き出し値と表示名）
    .obj(20, "<< /Type /Annot /Subtype /Widget /FT /Ch /T (color) /Ff 131072 /Opt [[(r) (Red)] [(g) (Green)]] /Rect [300 520 400 540] /P 3 0 R >>")
    // 複数を選べる一覧
    .obj(21, "<< /Type /Annot /Subtype /Widget /FT /Ch /T (langs) /Ff 2097152 /Opt [(en) (ja) (fr)] /Rect [300 420 400 480] /P 3 0 R >>")
    .obj(22, "<< /Type /Annot /Subtype /Widget /FT /Tx /T (id) /Ff 1 /V (A-1) /Rect [300 380 400 400] /P 3 0 R >>")
    .obj(23, "<< /Type /Annot /Subtype /Widget /FT /Sig /T (sig) /Rect [300 340 400 360] /P 3 0 R >>")
    .obj(24, "<< /Type /Annot /Subtype /Widget /FT /Btn /T (go) /Ff 65536 /Rect [300 300 400 320] /P 3 0 R >>")
    .stream(26, "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", new TextEncoder().encode("0 0 12 12 re f"))
    .stream(27, "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", new Uint8Array());
  if (opts.xfa) b.stream(30, "", new TextEncoder().encode("<xdp:xdp/>"));
  b.xrefTable(`<< /Size ${opts.xfa ? 31 : 28} /Root 1 0 R >>`);
  return b.bytes();
}

function open(opts?: { xfa?: "static" | "dynamic"; notesFont?: string; notesSize?: number; bare?: boolean; zipMax?: number }) {
  const doc = PdfDocument.load(formPdf(opts));
  return { doc, editor: new DocumentEditor(doc) };
}

/** 保存して開き直した文書 */
function reopened(doc: PdfDocument): PdfDocument {
  return PdfDocument.load(doc.rewrite());
}

/** ページの字（欄の外観の中の字も入る） */
function pageText(doc: PdfDocument): string {
  const page = doc.getPages()[0]!.dict;
  return new TextExtractor(doc).page(page).chars.map((c) => c.text).join("");
}

/** ページの i 番目の注釈 */
function annot(doc: PdfDocument, i: number): PdfDict {
  const annots = doc.resolve(doc.getPages()[0]!.dict.get("Annots")) as unknown[];
  return doc.resolve(annots[i] as never) as PdfDict;
}

function refusal(f: () => unknown): string | null {
  try {
    f();
    return null;
  } catch (e) {
    if (e instanceof FillError) return e.reason;
    throw e;
  }
}

describe("form fields", () => {
  it("reads every field with its full name, kind, value and choices", () => {
    const { doc } = open();
    const form = readForm(doc);
    expect(form.xfa).toBe("none");
    const by = new Map(form.fields.map((f) => [f.name, f]));
    expect([...by.keys()]).toEqual(["name", "notes", "zip", "addr.city", "agree", "size", "color", "langs", "id", "sig", "go"]);
    expect(by.get("name")).toMatchObject({ kind: "text", label: "Your name", value: "", multiline: false, refusal: null, widgets: [{ page: 0, rect: [72, 700, 272, 720] }] });
    expect(by.get("zip")).toMatchObject({ maxLength: 5 });
    expect(by.get("addr.city")!.widgets).toHaveLength(2);
    expect(by.get("agree")).toMatchObject({ kind: "checkbox", value: false, options: [{ value: "Yes", label: "Yes" }] });
    expect(by.get("size")).toMatchObject({ kind: "radio", value: "S", options: [{ value: "S" }, { value: "M" }] });
    expect(by.get("color")).toMatchObject({ kind: "choice", editable: false, multiple: false, options: [{ value: "r", label: "Red" }, { value: "g", label: "Green" }] });
    expect(by.get("langs")).toMatchObject({ kind: "choice", multiple: true });
    expect(by.get("id")).toMatchObject({ value: "A-1", readOnly: true, refusal: "readonly" });
    expect(by.get("sig")!.refusal).toBe("signature-field");
    expect(by.get("go")!.refusal).toBe("button");
  });

  it("fills a text field: the value, an appearance in the field's font, one undo step", () => {
    const { doc, editor } = open();
    const r = editor.fill("name", "Hanako Yamada");
    expect(r).toMatchObject({ changed: true, field: { value: "Hanako Yamada" } });
    expect(editor.canUndo).toBe(true);
    const again = reopened(doc);
    expect(readForm(again).fields.find((f) => f.name === "name")!.value).toBe("Hanako Yamada");
    expect(pageText(again)).toContain("Hanako Yamada");
    // 外観は欄の書体を資源に持ち、/Tx の印で囲む（§12.7.4.3）
    const n = again.resolve((again.resolve(annot(again, 0).get("AP")) as PdfDict).get("N")) as PdfStream;
    const content = new TextDecoder().decode(again.decodeStream(n));
    expect(content.startsWith("/Tx BMC")).toBe(true);
    expect(content).toMatch(/\/Helv [\d.]+ Tf/);
    expect(content).toContain("0 0 1 RG");

    expect(editor.undo()).toBe(true);
    expect(readForm(doc).fields.find((f) => f.name === "name")!.value).toBe("");
    expect(pageText(doc)).not.toContain("Hanako");
    expect(editor.redo()).toBe(true);
    expect(pageText(doc)).toContain("Hanako Yamada");
  });

  it.runIf(process.env.FORM_SHOT)("draws (for a look)", async () => {
    const { doc, editor } = open();
    editor.fill("name", "Hanako Yamada");
    editor.fill("notes", "first line\nsecond line that is long enough to wrap inside the field width");
    editor.fill("zip", "12345");
    editor.fill("addr.city", "Tokyo");
    editor.fill("agree", true);
    editor.fill("size", "M");
    editor.fill("color", "Green");
    editor.fill("langs", ["fr", "en"]);
    (await import("node:fs")).writeFileSync(process.env.FORM_SHOT!, doc.rewrite());
  });

  it("does nothing for the same value, or when only checking", () => {
    const { doc, editor } = open();
    expect(editor.fill("name", "")).toMatchObject({ changed: false });
    const count = doc.changeCount;
    expect(editor.fill("name", "Kim", () => false)).toMatchObject({ changed: false, field: { value: "Kim" } });
    expect(readForm(doc).fields[0]!.value).toBe("");
    expect(doc.changeMark().next).toBe(PdfDocument.load(formPdf()).changeMark().next);
    expect(doc.changeCount).toBeGreaterThan(count);
    expect(editor.canUndo).toBe(false);
  });

  it("wraps a multi-line field and spaces a comb field into its cells", () => {
    const { doc, editor } = open();
    editor.fill("notes", "first line\nsecond line that is long enough to wrap inside the field width");
    editor.fill("zip", "12345");
    const text = pageText(reopened(doc));
    expect(text).toContain("first line");
    expect(text).toContain("12345");
  });

  it("wraps a long pasted value like the same explicit line breaks, including the unpainted tail", () => {
    // 最低サイズの 4pt では欄の幅 196pt に Helvetica の W が51字（と空白）入るが52字は入らない。
    const word = "W".repeat(51), words = Array<string>(88).fill(word);
    const appearance = (value: string) => {
      const { doc, editor } = open({ notesSize: 0 });
      const { hidden } = editor.fill("notes", value);
      const ap = doc.resolve(annot(doc, 1).get("AP")) as PdfDict;
      const n = doc.resolve(ap.get("N")) as PdfStream;
      expect(readForm(reopened(doc)).fields.find((f) => f.name === "notes")?.value).toBe(value);
      return { ink: Array.from(doc.decodeStream(n)), hidden };
    };
    const explicit = appearance(words.join("\n"));
    expect(explicit.hidden?.split("\n").length).toBeGreaterThan(60);
    expect(appearance(words.join(" "))).toEqual(explicit);
    expect(appearance(words.join(""))).toEqual(explicit);
  });

  it("tells which part of a value the field cannot show: lines below a multi-line field, characters past a fixed-size line", () => {
    const { doc, editor } = open();
    // notes：10pt、高さ 60pt（5行）。6行目から下は描かれない（値には入る）
    const r = editor.fill("notes", "one\ntwo\nthree\nfour\nfive\nsix\nseven");
    expect(r).toMatchObject({ changed: true, hidden: "six\nseven", field: { value: "one\ntwo\nthree\nfour\nfive\nsix\nseven" } });
    expect(pageText(reopened(doc))).toContain("five");
    expect(pageText(reopened(doc))).not.toContain("six");
    expect(editor.fill("notes", "one\ntwo")).not.toHaveProperty("hidden");
    // 大きさの決まった1行の欄：入らない値は、そろえに関わらず頭から書き、終わりが切れる
    const name = doc.getObject(10, 0) as PdfDict;
    doc.setObject(new PdfRef(10, 0), new PdfDict(new Map([...name.map, ["DA", new PdfString(new TextEncoder().encode("/Helv 14 Tf 0 g"), false)]])));
    const long = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    expect(editor.fill("name", long).hidden).toBe("UVWXYZ0123456789");
    const left = doc.getObject(10, 0) as PdfDict;
    doc.setObject(new PdfRef(10, 0), new PdfDict(new Map([...left.map, ["Q", 0]])));
    expect(editor.fill("name", long + "!").hidden).toBe("UVWXYZ0123456789!");
    // 描かない字は外観に書かない（書き出しで紙面にない字を拾えない）。値には全部
    expect(pageText(reopened(doc))).toContain("ABCDEFGHIJKLMNOPQRST");
    expect(pageText(reopened(doc))).not.toContain("U");
    expect(readForm(reopened(doc)).fields.find((f) => f.name === "name")?.value).toBe(long + "!");
    expect(editor.fill("name", "Hanako")).not.toHaveProperty("hidden");
  });

  it("writes in the form's font when the field names a font that no resources hold", () => {
    // IRS の書式にある：欄の /DA が /DR にない書体の名前。大きさと色は欄のまま
    const { doc, editor } = open({ notesFont: "HelveticaLTStd-Bold" });
    expect(editor.fill("notes", "Hi")).toMatchObject({ changed: true });
    const n = doc.resolve((doc.resolve(annot(doc, 1).get("AP")) as PdfDict).get("N")) as PdfStream;
    const content = new TextDecoder().decode(doc.decodeStream(n));
    expect(content).toMatch(/\/Helv 10 Tf/);
    expect(content).toContain("0 0 1 rg");
  });

  it("writes in Helvetica when neither the field's font nor the form's is anywhere in the document", () => {
    // 書体の表（/DR）がなく、欄の /DA の書体の名前も空（「/ 12 Tf」）
    for (const notesFont of ["", "F1"]) {
      const { doc, editor } = open({ notesFont, bare: true });
      expect(editor.fill("notes", "Hi")).toMatchObject({ changed: true, field: { value: "Hi" } });
      expect(editor.fill("name", "Taro")).toMatchObject({ changed: true });
      const again = reopened(doc);
      expect(pageText(again)).toContain("Hi");
      const n = again.resolve((again.resolve(annot(again, 1).get("AP")) as PdfDict).get("N")) as PdfStream;
      // 大きさと色は、欄のまま
      expect(new TextDecoder().decode(again.decodeStream(n))).toMatch(/0 0 1 rg\s+\/Helv 10 Tf/);
      const used = again.resolve((again.resolve((again.resolve(n.dict.get("Resources")) as PdfDict).get("Font")) as PdfDict).get("Helv")) as PdfDict;
      expect((used.get("BaseFont") as PdfName).name).toBe("Helvetica");
      while (editor.canUndo) editor.undo();
      expect(readForm(doc).fields.find((f) => f.name === "notes")?.value).toBe("");
    }
  });

  it("reads a maximum length of 0 as no limit", () => {
    const { editor } = open({ zipMax: 0 });
    expect(editor.form().fields.find((f) => f.name === "zip")).not.toHaveProperty("maxLength");
    expect(editor.fill("zip", "123456")).toMatchObject({ changed: true, field: { value: "123456" } });
  });

  it("writes the characters the field's font lacks with the given typeface, once it is handed over", () => {
    const { doc, editor } = open();
    // 「山」「田」の字形だけの書体（同梱の書体の代わり）
    const square = (x: number) => simple([[[x, 0, true], [x, 700, true], [x + 300, 700, true], [x + 300, 0, true]]]);
    const jp = font({ glyphs: [empty, square(100), square(400)], advances: [500, 1000, 1000], cmap: [[3, 1, { 0x5c71: 1, 0x7530: 2 }]] });
    const wanted = (() => {
      try {
        editor.fill("name", "山田 Yamada", undefined, ["jp"]);
      } catch (e) {
        if (e instanceof FillError) return [e.reason, e.wanted];
      }
      return null;
    })();
    // 書体がまだなければ、文書を変えずに、その名前を頼む
    expect(wanted).toEqual(["font", ["jp"]]);
    expect(editor.canUndo).toBe(false);
    expect(editor.addSimilarFont("jp", "Squares", jp)).toBe(true);
    const r = editor.fill("name", "山田 Yamada", undefined, ["jp"]);
    expect(r).toMatchObject({ changed: true, field: { value: "山田 Yamada" } });
    expect([...r.fallback!]).toEqual([["山", "Squares"], ["田", "Squares"]]);
    const again = reopened(doc);
    expect(pageText(again)).toContain("山田 Yamada");
    // 補った字は外観の中の Type 3 の書体で、欄の書体と替えて書く
    const n = again.resolve((again.resolve(annot(again, 0).get("AP")) as PdfDict).get("N")) as PdfStream;
    const content = new TextDecoder().decode(again.decodeStream(n));
    expect(content).toMatch(/\/Fb [\d.]+ Tf\s+<0102> Tj\s+\/Helv [\d.]+ Tf\s+< ?20/i);
    const fb = again.resolve((again.resolve((again.resolve(n.dict.get("Resources")) as PdfDict).get("Font")) as PdfDict).get("Fb")) as PdfDict;
    expect((fb.get("Subtype") as PdfName).name).toBe("Type3");
    expect(fb.get("Widths")).toEqual([1000, 1000]);
    // 書体を渡していても、その書体にない字は断る
    expect(refusal(() => editor.fill("name", "山川", undefined, ["jp"]))).toBe("font");
  });

  it("fills one field shown in two places", () => {
    const { doc, editor } = open();
    editor.fill("addr.city", "Tokyo");
    expect(pageText(reopened(doc)).match(/Tokyo/g)).toHaveLength(2);
  });

  it("checks boxes and radio buttons by their states", () => {
    const { doc, editor } = open();
    editor.fill("agree", true);
    editor.fill("size", "M");
    const again = reopened(doc);
    const by = new Map(readForm(again).fields.map((f) => [f.name, f]));
    expect(by.get("agree")!.value).toBe(true);
    expect(by.get("size")!.value).toBe("M");
    const as = (i: number) => (annot(again, i).get("AS") as PdfName).name;
    expect([as(5), as(6), as(7)]).toEqual(["Yes", "Off", "M"]);
    // いったん選んだラジオは外せない（NoToggleToOff）
    expect(refusal(() => editor.fill("size", "Off"))).toBe("option");
  });

  it("picks choices by export value or label; a list keeps its selected indices", () => {
    const { doc, editor } = open();
    expect(editor.fill("color", "Green").field.value).toBe("g");
    expect(editor.fill("langs", ["fr", "en"]).field.value).toEqual(["fr", "en"]);
    const again = reopened(doc);
    expect(pageText(again)).toContain("Green");
    expect(annot(again, 9).get("I")).toEqual([0, 2]);
    expect(refusal(() => editor.fill("color", "Blue"))).toBe("option");
  });

  it("refuses without changing the document", () => {
    const { doc, editor } = open();
    const before = doc.changeCount;
    const cases: [string, unknown, string][] = [
      ["nothing", "x", "missing"],
      ["id", "B-2", "readonly"],
      ["sig", "x", "signature-field"],
      ["go", "x", "button"],
      ["zip", "123456", "length"],
      ["name", "a\nb", "lines"],
      ["name", "山田", "font"],
      ["agree", "Maybe", "option"],
      ["agree", ["Yes"], "value"],
    ];
    for (const [name, value, reason] of cases) expect(refusal(() => editor.fill(name, value as never)), name).toBe(reason);
    expect(doc.changeCount).toBe(before);
    expect(editor.canUndo).toBe(false);
  });

  it("drops a static XFA description when filling, and refuses a dynamic XFA form", () => {
    const fixed = open({ xfa: "static" });
    expect(readForm(fixed.doc).xfa).toBe("static");
    fixed.editor.fill("name", "Kim");
    const again = reopened(fixed.doc);
    expect((again.resolve(again.catalog!.get("AcroForm")) as PdfDict).get("XFA")).toBeUndefined();
    fixed.editor.undo();
    expect((fixed.doc.resolve(fixed.doc.catalog!.get("AcroForm")) as PdfDict).get("XFA")).toBeDefined();

    const dynamic = open({ xfa: "dynamic" });
    expect(readForm(dynamic.doc).fields[0]!.refusal).toBe("xfa");
    expect(refusal(() => dynamic.editor.fill("name", "Kim"))).toBe("xfa");
  });

  it("reads the printed caption beside or above a field, not the field's own text", () => {
    const line = (text: string, x0: number, x1: number, y: number, size = 8) => ({ text, direction: [1, 0] as const, start: x0, end: x1, position: -y, size });
    const field: [number, number, number, number] = [100, 600, 300, 612];
    const lines = [
      line("Name and address", 36, 110, 640), // 上、離れすぎ
      line("Taxpayer name", 100, 160, 616), // 上
      line("Hanako", 102, 130, 605), // 欄の中（入れた値）
      line("Phone", 40, 80, 606), // 左
    ];
    expect(captionOf(lines, field)).toBe("Taxpayer name");
    expect(captionOf(lines.filter((l) => l.text !== "Taxpayer name"), field)).toBe("Phone");
    expect(captionOf([line("Hanako", 102, 130, 605)], field)).toBeNull();
    expect(captionOf([line("/ /", 120, 140, 616), line("Phone", 40, 80, 606)], field)).toBe("Phone");
    // 表の欄：同じ高さの左の見出しが、上の行の見出しより少し遠くても、左を（IRS 2848 の PTIN の上の CAF No.）
    expect(captionOf([line("CAF No.", 100, 130, 616), line("PTIN", 70, 92, 606)], field)).toBe("PTIN");
    // 行の番号（数だけ）は見出しにしない
    expect(captionOf([line("12", 88, 96, 606), line("Other taxes", 100, 150, 616)], field)).toBe("Other taxes");
    // 同点なら元の読む順。既に近い候補が見つかっても、別の欄に入ったもっと近い値は選ばない。
    const near: [number, number, number, number] = [70, 600, 98, 612];
    expect(captionOf([line("First", 40, 68, 606), line("Tie", 39, 68, 606), line("Other value", 71, 97, 606)], field, [field, near])).toBe("First");
    expect(captionOf([line("Inside another field", 71, 97, 606), line("First", 40, 68, 606)], field, [field, near])).toBe("First");
    // チェック・ラジオは、右に並ぶ字も見る
    const box: [number, number, number, number] = [100, 600, 108, 608];
    const choices = [line("Filing Status", 100, 160, 612), line("Single", 112, 140, 602), line("Head of household", 30, 90, 602)];
    expect(captionOf(choices, box, [box], true)).toBe("Single");
    expect(captionOf(choices, box)).toBe("Head of household");
  });
});

// 完全な名前が同じ欄は、同じ1つの欄の別の表示（§12.7.4.2）。別々の辞書に書かれていても、値はどこでも同じになる
describe("fields that share one full name", () => {
  const twins = () => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R 11 0 R 12 0 R 15 0 R 16 0 R] /DA (/Helv 10 Tf 0 g) /DR << /Font << /Helv 4 0 R >> >> >> >>")
      .obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>")
      .obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [10 0 R 11 0 R 13 0 R 14 0 R 15 0 R 16 0 R] >>")
      .obj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
      // 同じ名前の文字の欄が2つ。2つめは右寄せ・18pt
      .obj(10, "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Old) /Rect [72 700 272 720] >>")
      .obj(11, "<< /Type /Annot /Subtype /Widget /FT /Tx /T (name) /V (Old) /Q 2 /DA (/Helv 18 Tf 0 g) /Rect [72 600 272 630] >>")
      // ラジオの表示の場所が、それぞれ部分名を持つ（issue15096 の形）
      .obj(12, "<< /FT /Btn /Ff 49152 /T (g) /V /A /Kids [13 0 R 14 0 R] >>")
      .obj(13, "<< /Type /Annot /Subtype /Widget /Parent 12 0 R /T (g) /V /A /AS /A /Rect [72 500 84 512] /AP << /N << /A 20 0 R /Off 21 0 R >> >> >>")
      .obj(14, "<< /Type /Annot /Subtype /Widget /Parent 12 0 R /T (g) /V /Off /AS /Off /Rect [92 500 104 512] /AP << /N << /B 20 0 R /Off 21 0 R >> >> >>")
      // 名前のない欄どうしは、同じ欄とは言えない
      .obj(15, "<< /Type /Annot /Subtype /Widget /FT /Tx /V (one) /Rect [72 400 172 420] >>")
      .obj(16, "<< /Type /Annot /Subtype /Widget /FT /Tx /V (two) /Rect [72 370 172 390] >>")
      .stream(20, "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", new TextEncoder().encode("0 0 12 12 re f"))
      .stream(21, "/Type /XObject /Subtype /Form /BBox [0 0 12 12]", new Uint8Array());
    b.xrefTable("<< /Size 22 /Root 1 0 R >>");
    const doc = PdfDocument.load(b.bytes());
    return { doc, editor: new DocumentEditor(doc) };
  };

  it("reads them as one field shown in several places, but keeps nameless fields apart", () => {
    const { doc } = twins();
    expect(readForm(doc).fields.map((f) => [f.name, f.value, f.widgets.length])).toEqual([["name", "Old", 2], ["g.g", "A", 2], ["", "one", 1], ["", "two", 1]]);
  });

  it("fills every place, each in its own size, and undoes them together", () => {
    const { doc, editor } = twins();
    editor.fill("name", "Mika");
    const after = reopened(doc);
    for (const n of [10, 11]) expect((after.getObject(n, 0) as PdfDict).get("V")).toEqual((after.getObject(10, 0) as PdfDict).get("V"));
    const chars = new TextExtractor(after).page(after.getPages()[0]!.dict).chars;
    expect(chars.map((c) => c.text).join("")).toBe("MikaMika");
    expect([chars[0]!.matrix[0], chars[4]!.matrix[0]].map(Math.round)).toEqual([10, 18]);
    expect(chars[4]!.matrix[4]).toBeGreaterThan(200);
    editor.undo();
    expect(editor.canUndo).toBe(false);
    expect((doc.getObject(11, 0) as PdfDict).get("AP")).toBeUndefined();
  });

  it("chooses any of the radio buttons, and only that one", () => {
    const { doc, editor } = twins();
    editor.fill("g.g", "B");
    const after = reopened(doc);
    expect(readForm(after).fields[1]!.value).toBe("B");
    expect([13, 14].map((n) => ((after.getObject(n, 0) as PdfDict).get("AS") as PdfName).name)).toEqual(["Off", "B"]);
  });
});
