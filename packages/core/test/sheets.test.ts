// ページごとの写し（src/edit/sheets.ts）：ページの内容から、載らないものを消したページを作る。残したものは、元と
// 同じ命令が、元と同じ位置に描き、消したものは、文書に残らない。
import { describe, expect, it } from "vitest";
import { DocumentEditor, PdfDict, PdfDocument, PdfRef, PdfStream, deriveSheet, pageAnnotations, pageContent, verifySheet, type PageText, type SheetKeep } from "../src";
import { PdfBuilder, enc } from "./helpers/build";
import { build, type Objects } from "./helpers/edit";

const RESOURCES = "<< /Font << /F1 10 0 R /F2 11 0 R >> >>";
const all = () => true;

/** 文書を開いて、ページの読み取りを返す */
const read = (bytes: Uint8Array) => {
  const doc = PdfDocument.load(bytes);
  const editor = new DocumentEditor(doc);
  const entry = doc.getPages()[0]!;
  return { doc, entry, text: editor.page(0).text, annotations: pageAnnotations(doc, entry.dict) };
};
/** 字の原点の y が、lo 以上 hi 未満のものを載せる（図形・画像は、囲む矩形の下の端で） */
const band = (text: PageText, lo: number, hi: number, annotation: (i: number) => boolean = all, others = true): SheetKeep => ({
  char: (i) => text.chars[i]!.matrix[5] >= lo && text.chars[i]!.matrix[5] < hi,
  shape: (i) => text.shapes[i]!.box[1] >= lo && text.shapes[i]!.box[1] < hi,
  image: (i) => (text.images[i]!.box?.[1] ?? 0) >= lo && (text.images[i]!.box?.[1] ?? 0) < hi,
  annotation,
  others,
});
/** 写しを作って、書き出して読み直す */
const sheet = (bytes: Uint8Array, keep: (text: PageText) => SheetKeep) => {
  const { doc, entry, text, annotations } = read(bytes);
  const made = deriveSheet(doc, entry.dict, text, annotations, keep(text));
  doc.setObject(entry.ref!, made);
  const again = PdfDocument.load(doc.rewrite());
  const page = again.getPages()[0]!;
  const after = new DocumentEditor(again).page(0).text;
  return {
    doc: again,
    dict: page.dict,
    made,
    master: entry.dict,
    text: after,
    content: Buffer.from(pageContent(again, page.dict).data).toString("latin1"),
    problem: verifySheet(text, after, annotations, keep(text)),
    chars: after.chars.map((c) => [c.text, c.matrix[4], c.matrix[5]]),
  };
};
const placed = (text: PageText, keep: SheetKeep) => text.chars.filter((_, i) => keep.char(i)).map((c) => [c.text, c.matrix[4], c.matrix[5]]);
const xobjects = (doc: PdfDocument, dict: PdfDict) => doc.resolve((doc.resolve(dict.get("Resources")) as PdfDict).get("XObject")) as PdfDict;
const streamOf = (doc: PdfDocument, o: unknown) => Buffer.from(doc.decodeStream(doc.resolve(o as PdfRef) as PdfStream)).toString("latin1");

describe("a page with what does not belong to it erased", () => {
  const LINES = "BT /F2 10 Tf 100 700 Td (First line) Tj 0 -12 Td (Second line) Tj 0 -12 Td (Third line) Tj T* (Fourth) Tj ET";
  const content = `0.9 g 90 690 200 30 re f ${LINES} 1 0 0 RG 90 640 m 290 640 l S BT /F1 10 Tf 100 600 Td (Below the rule) Tj ET`;

  it("keeps the glyphs it keeps where they were, to the last bit, and holds nothing else", () => {
    const bytes = build(content);
    const master = read(bytes).text;
    for (const [lo, hi] of [[0, 650], [650, 800], [680, 695], [0, 0]] as const) {
      const s = sheet(bytes, (t) => band(t, lo, hi));
      expect(s.problem, `${lo}–${hi}`).toBeNull();
      expect(s.chars, `${lo}–${hi}`).toEqual(placed(master, band(master, lo, hi)));
    }
    // 2つに分けると、どの字も、どちらか一方にだけ載る
    const [above, below] = [sheet(bytes, (t) => band(t, 650, 800)), sheet(bytes, (t) => band(t, 0, 650))];
    expect(above.chars.length + below.chars.length).toBe(master.chars.length);
    expect(above.text.shapes.map((x) => x.box)).toEqual([master.shapes[0]!.box]);
    expect(below.text.shapes.map((x) => x.box)).toEqual([master.shapes[1]!.box]);
  });

  it("erases text by taking the glyphs out of the operators, and leaves the other operators as they were", () => {
    const s = sheet(build(content), (t) => band(t, 680, 695));
    // 相対の位置決め（Td・T*）は残る：行の行列は、消した字に依らない
    expect(s.content).toContain("0 -12 Td (Second line) Tj 0 -12 Td");
    expect(s.content).not.toMatch(/First|Third|Fourth|Below/);
    // 図形は、経路を残して、塗る命令だけを n に
    expect(s.content).toContain("90 640 m 290 640 l n");
    expect(s.content).toContain("90 690 200 30 re f");
    expect(s.text.shapes).toHaveLength(1);
  });

  it("keeps the glyphs that follow erased ones on the same line in place", () => {
    const bytes = build("BT /F2 10 Tf 100 700 Td (Hello ) Tj (brave ) Tj [(new) -250 ( world)] TJ ET");
    const master = read(bytes).text;
    const keep = (t: PageText): SheetKeep => ({ ...band(t, 0, 800), char: (i) => i >= 6 && i < 12 ? false : i < 15 });
    const s = sheet(bytes, keep);
    expect(s.problem).toBeNull();
    expect(s.chars).toEqual(placed(master, keep(master)));
    expect(s.chars.map((c) => c[0]).join("")).toBe("Hello new");
  });

  it("returns the page itself when everything belongs to it", () => {
    const { doc, entry, text, annotations } = read(build(content));
    const before = doc.changeMark();
    expect(deriveSheet(doc, entry.dict, text, annotations, band(text, 0, 800))).toBe(entry.dict);
    expect(doc.changeMark()).toEqual(before);
  });

  it("takes images, inline images and shadings out by their operators", () => {
    const objects: Objects = {
      20: ["/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8", "x"],
      21: "<< /ShadingType 2 /ColorSpace /DeviceGray /Coords [0 0 1 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0] /C1 [1] /N 1 >> >>",
    };
    const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Im 20 0 R >> /Shading << /Sh 21 0 R >> >>";
    const drawn =
      "q 50 0 0 50 100 700 cm /Im Do Q q 50 0 0 50 100 500 cm /Im Do Q q 20 0 0 20 300 700 cm BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q " +
      "q 300 500 40 40 re W n 40 0 0 40 300 500 cm /Sh sh Q BT /F2 10 Tf 100 300 Td (Text) Tj ET";
    const bytes = build(drawn, objects, resources);
    const master = read(bytes).text;
    expect(master.images.map((i) => i.kind)).toEqual(["image", "image", "inline", "shading"]);
    const top = sheet(bytes, (t) => band(t, 600, 800));
    expect(top.problem).toBeNull();
    expect(top.text.images.map((i) => i.kind)).toEqual(["image", "inline"]);
    expect(top.content).toBe("q 50 0 0 50 100 700 cm /Im Do Q q 50 0 0 50 100 500 cm  Q q 20 0 0 20 300 700 cm BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Q q 300 500 40 40 re W n 40 0 0 40 300 500 cm  Q BT /F2 10 Tf 100 300 Td ET");
    const bottom = sheet(bytes, (t) => band(t, 0, 600));
    expect(bottom.problem).toBeNull();
    expect(bottom.text.images.map((i) => i.kind)).toEqual(["image", "shading"]);
    expect(bottom.chars.map((c) => c[0]).join("")).toBe("Text");
  });

  it("does not erase glyphs that clip what is kept", () => {
    // 描画モード 7 の字は、ET で切り抜きに加わり、Q まで、後ろの図形・字を切り抜く（§9.4.3）
    const clipped = "q BT /F2 40 Tf 7 Tr 100 700 Td (Clip) Tj ET 0 1 0 rg 90 500 200 20 re f BT /F1 10 Tf 0 Tr 100 300 Td (Under) Tj ET Q 80 100 100 20 re f BT /F1 10 Tf 100 200 Td (Free) Tj ET";
    const bytes = build(clipped);
    const { doc, entry, text, annotations } = read(bytes);
    expect(text.shapes.map((s) => s.throughText)).toEqual([true, false]);
    // 切り抜く字を消して、切り抜かれるもの（図形・字）を残すことはできない
    expect(() => deriveSheet(doc, entry.dict, text, annotations, band(text, 400, 600))).toThrow(/through the shapes of glyphs/);
    expect(() => deriveSheet(doc, entry.dict, text, annotations, band(text, 250, 350))).toThrow(/through the shapes of glyphs/);
    // 切り抜く字と一緒なら、分けられる。切り抜きの外（Q の後）のものは、どちらでも
    for (const [lo, hi] of [[250, 800], [0, 250], [0, 150], [150, 800]] as const) expect(sheet(bytes, (t) => band(t, lo, hi)).problem, `${lo}–${hi}`).toBeNull();
    expect(sheet(bytes, (t) => band(t, 0, 250)).content).toContain("q BT /F2 40 Tf 7 Tr 100 700 Td ET 0 1 0 rg 90 500 200 20 re n");
  });
});

describe("form XObjects on the sheets of a page", () => {
  const FORM: [string, string] = ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F2 11 0 R >> >>", "BT /F2 10 Tf 100 700 Td (Upper) Tj 0 -300 Td (Lower) Tj ET 0.5 g 100 380 50 5 re f"];
  const resources = "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Fm 20 0 R >> >>";

  it("drops the operator of a form with nothing kept, and leaves a form kept whole alone", () => {
    const bytes = build("BT /F1 10 Tf 100 100 Td (Page) Tj ET /Fm Do", { 20: FORM }, resources);
    const none = sheet(bytes, (t) => band(t, 0, 200));
    expect(none.problem).toBeNull();
    expect(none.content).toBe("BT /F1 10 Tf 100 100 Td (Page) Tj ET ");
    expect(none.text.chars.map((c) => c.text).join("")).toBe("Page");
    const whole = sheet(bytes, (t) => band(t, 200, 800));
    expect(whole.problem).toBeNull();
    expect(whole.content).toBe("BT /F1 10 Tf 100 100 Td ET /Fm Do");
    expect(whole.made.get("Resources")).toBe(whole.master.get("Resources"));
  });

  it("draws a copy of a form that is kept in part, and leaves the form itself as it was", () => {
    const bytes = build("/Fm Do", { 20: FORM }, resources);
    const master = read(bytes).text;
    const s = sheet(bytes, (t) => band(t, 500, 800));
    expect(s.problem).toBeNull();
    expect(s.chars).toEqual(placed(master, band(master, 500, 800)));
    expect(s.content).toBe("/Fm Do");
    const copy = xobjects(s.doc, s.dict).get("Fm");
    expect(streamOf(s.doc, copy)).toBe("BT /F2 10 Tf 100 700 Td (Upper) Tj 0 -300 Td ET 0.5 g 100 380 50 5 re n");
    // 原本の文書のフォームは、元のまま
    const { doc, entry, text, annotations } = read(bytes);
    deriveSheet(doc, entry.dict, text, annotations, band(text, 500, 800));
    expect(streamOf(doc, new PdfRef(20, 0))).toBe(FORM[1]);
  });

  it("renames only the operator that draws the copy when the form is drawn more than once", () => {
    // 同じフォームを、元の場所と、300 下げた場所に描く：上の半分に載るのは、1つ目の Upper と Lower、2つ目の Upper
    const bytes = build("/Fm Do q 1 0 0 1 200 -250 cm /Fm Do Q", { 20: FORM }, resources);
    const master = read(bytes).text;
    const s = sheet(bytes, (t) => band(t, 420, 800));
    expect(s.problem).toBeNull();
    expect(s.chars).toEqual(placed(master, band(master, 420, 800)));
    expect(s.chars.map((c) => c[0]).join("")).toBe("UpperUpper");
    expect(s.content).toBe("/Fm-1 Do q 1 0 0 1 200 -250 cm /Fm-2 Do Q");
    // 1つだけが一部なら、その Do だけを書き換える
    const one = sheet(bytes, (t) => band(t, 140, 420));
    expect(one.problem).toBeNull();
    expect(one.chars).toEqual(placed(master, band(master, 140, 420)));
    expect(one.chars.map((c) => c[0]).join("")).toBe("LowerLower");
    expect(one.content).toBe("/Fm-1 Do q 1 0 0 1 200 -250 cm /Fm-2 Do Q");
    // 1つ目に載るものがなく、2つ目だけが一部なら、1つ目の Do を外し、2つ目は、名前の指す先を写しに替える
    const kept = sheet(bytes, (t) => band(t, 0, 200));
    expect(kept.problem).toBeNull();
    expect(kept.chars.map((c) => c[0]).join("")).toBe("Lower");
    expect(kept.content).toBe(" q 1 0 0 1 200 -250 cm /Fm Do Q");
    expect(streamOf(kept.doc, xobjects(kept.doc, kept.dict).get("Fm"))).toBe("BT /F2 10 Tf 100 700 Td 0 -300 Td (Lower) Tj ET 0.5 g 100 380 50 5 re f");
  });

  it("copies the forms on the way to a form drawn inside another", () => {
    const outer: [string, string] = ["/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F2 11 0 R >> /XObject << /In 20 0 R >> >>", "BT /F2 10 Tf 300 750 Td (Outer) Tj ET /In Do"];
    const bytes = build("/Out Do", { 20: FORM, 21: outer }, "<< /Font << /F1 10 0 R /F2 11 0 R >> /XObject << /Out 21 0 R >> >>");
    const master = read(bytes).text;
    const s = sheet(bytes, (t) => band(t, 0, 720));
    expect(s.problem).toBeNull();
    expect(s.chars).toEqual(placed(master, band(master, 0, 720)));
    expect(s.chars.map((c) => c[0]).join("")).toBe("UpperLower");
    const out = s.doc.resolve(xobjects(s.doc, s.dict).get("Out")) as PdfStream;
    expect(streamOf(s.doc, xobjects(s.doc, s.dict).get("Out"))).toBe("BT /F2 10 Tf 300 750 Td ET /In Do");
    // 中のフォームは、すべて載る：写しを作らず、元のものを描く
    expect((s.doc.resolve((s.doc.resolve(out.dict.get("Resources")) as PdfDict).get("XObject")) as PdfDict).get("In")).toBeInstanceOf(PdfRef);
    const inner = sheet(bytes, (t) => band(t, 500, 720));
    expect(inner.problem).toBeNull();
    expect(inner.chars.map((c) => c[0]).join("")).toBe("Upper");
  });
});

describe("the annotations of the sheets of a page", () => {
  const annotated = (annots: string, objects: Objects) => {
    const b = new PdfBuilder();
    b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    b.obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources ${RESOURCES} /Annots ${annots} >>`);
    b.stream(4, "", enc("BT /F2 10 Tf 100 700 Td (Upper) Tj 0 -400 Td (Lower) Tj ET"));
    b.obj(10, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
    b.obj(11, "<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>");
    for (const [n, o] of Object.entries(objects)) {
      if (typeof o === "string") b.obj(Number(n), o);
      else b.stream(Number(n), o[0], enc(o[1]));
    }
    b.xrefTable(`<< /Size ${Math.max(11, ...Object.keys(objects).map(Number)) + 1} /Root 1 0 R >>`);
    return b.bytes();
  };
  const LINK = (y: number) => `<< /Type /Annot /Subtype /Link /Rect [100 ${y} 130 ${y + 10}] /Border [0 0 0] /A << /S /URI /URI (https://example.com/) >> >>`;
  const objects: Objects = {
    20: LINK(698),
    21: LINK(298),
    22: "<< /Type /Annot /Subtype /Text /Rect [200 300 220 320] /Contents (A note) /Popup 23 0 R >>",
    23: "<< /Type /Annot /Subtype /Popup /Rect [300 300 400 400] /Parent 22 0 R >>",
    24: ["/Type /XObject /Subtype /Form /BBox [0 0 30 10] /Resources << /Font << /F2 11 0 R >> >>", "BT /F2 8 Tf 1 2 Td (Stamp) Tj ET"],
    25: "<< /Type /Annot /Subtype /Stamp /Rect [400 700 430 710] /AP << /N 24 0 R >> >>",
  };
  const refs = (doc: PdfDocument, dict: PdfDict) => {
    const list = doc.resolve(dict.get("Annots"));
    return Array.isArray(list) ? list.map((x) => (x instanceof PdfRef ? x.num : "direct")) : null;
  };

  it("lists on each sheet the annotations that belong to it, a popup with its parent", () => {
    for (const annots of ["[20 0 R 21 0 R 22 0 R 23 0 R 25 0 R << /Subtype /Link >>]", "30 0 R"]) {
      const bytes = annotated(annots, { ...objects, 30: "[20 0 R 21 0 R 22 0 R 23 0 R 25 0 R << /Subtype /Link >>]" });
      const { annotations } = read(bytes);
      expect(annotations.map((a) => a.ref?.num)).toEqual([20, 21, 22, 25]);
      const upper = (i: number) => annotations[i]!.box[1] >= 500;
      const top = sheet(bytes, (t) => band(t, 500, 800, upper, true));
      expect(top.problem).toBeNull();
      expect(refs(top.doc, top.dict)).toEqual([20, 25, "direct"]);
      // 外観の中の字は、注釈と一緒
      expect(top.chars.map((c) => c[0]).join("")).toBe("UpperStamp");
      const bottom = sheet(bytes, (t) => band(t, 0, 500, (i) => !upper(i), false));
      expect(bottom.problem).toBeNull();
      expect(refs(bottom.doc, bottom.dict)).toEqual([21, 22, 23]);
      expect(bottom.chars.map((c) => c[0]).join("")).toBe("Lower");
    }
  });

  it("has no list of annotations when none belongs to the sheet", () => {
    const s = sheet(annotated("[20 0 R 21 0 R]", objects), (t) => band(t, 0, 800, () => false, false));
    expect(s.made.get("Annots")).toBeUndefined();
    expect(s.problem).toBeNull();
  });

  it("tells a sheet that does not hold what it should", () => {
    const bytes = annotated("[20 0 R 21 0 R 25 0 R]", objects);
    const { doc, entry, text, annotations } = read(bytes);
    const upper = (i: number) => annotations[i]!.box[1] >= 500;
    doc.setObject(entry.ref!, deriveSheet(doc, entry.dict, text, annotations, band(text, 500, 800, upper)));
    const made = new DocumentEditor(PdfDocument.load(doc.rewrite())).page(0).text;
    expect(verifySheet(text, made, annotations, band(text, 500, 800, upper))).toBeNull();
    expect(verifySheet(text, made, annotations, band(text, 0, 800, upper))).toMatch(/glyphs/);
    expect(verifySheet(text, made, annotations, band(text, 500, 800, () => false, false))).toMatch(/glyphs/);
    expect(verifySheet(text, text, annotations, band(text, 500, 800, upper))).toMatch(/glyphs/);
  });
});
