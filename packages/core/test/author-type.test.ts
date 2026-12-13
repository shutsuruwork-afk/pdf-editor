import { describe, expect, it } from "vitest";
import { basicObjects, PdfBuilder } from "./helpers/build";
import { PdfDocument } from "../src";
import { proofFace } from "./helpers/author";
import { formulaGlyphs, parseFormula, setFormula } from "../src/authoring/math";
import { extent, face, prepare, wrap } from "../src/authoring/type";
import { initialize } from "../src/authoring/model";
import { attempt } from "../src/authoring/validate";

function types() {
  const data = proofFace();
  const b = basicObjects(new PdfBuilder());
  b.xrefTable("<< /Root 1 0 R /Size 5 >>");
  const doc = PdfDocument.load(b.bytes());
  const { model } = initialize({ styles:{ body:{ size:10 } }, blocks:[{kind:"paragraph",text:"ABC 日本。"}] });
  const t = prepare(doc,model,new Map([["body",data]]));
  return { t, f:face(model,model.blocks[0]!) };
}

describe("origination uses actual embedded type metrics", () => {
  it("obeys side bearings and does not split a word or leave punctuation at the head", () => {
    const {t,f}=types();
    const w=extent(t,f,"ABC").width;
    expect(wrap(t,f,"AB AB\nABC",w).map(l=>l.text)).toEqual(["AB","AB","ABC"]);
    expect(wrap(t,f,"日日本。",w).map(l=>l.text)).toEqual(["日日","本。"]);
    expect(wrap(t,f,"ABC",w).every(l=>l.width<=w)).toBe(true);
    expect(attempt(()=>wrap(t,f,"ABC",1))).toMatchObject({ok:false,issue:{code:"width"}});
  });
  it("uses structured fractions, indexed atoms and vector radicals", () => {
    const eq=parseFormula("\\frac{x_i^2}{\\sqrt{2+\\pi}}");
    expect(formulaGlyphs(eq)).toBe("x2i2+π");
    const b=setFormula(eq,18,(s,size)=>({width:size*.6,dx:0,above:size*.7,below:size*.2}));
    expect(b.rules).toHaveLength(5);
    expect(b.above).toBeGreaterThan(10);
    expect(b.below).toBeGreaterThan(5);
    expect(b.glyphs.find(g=>g.text==="i")!.base).toBeGreaterThan(b.glyphs.find(g=>g.text==="x")!.base);
  });
  it("rejects source macros, unsupported input and unbounded nesting", () => {
    for (const latex of ["\\input{secret}", "x^^2", "x_1_2", "\\frac{2}", "{}", "x}", "{".repeat(60)]) {
      expect(attempt(()=>parseFormula(latex))).toMatchObject({ok:false,issue:{code:"formula"}});
    }
  });
});
