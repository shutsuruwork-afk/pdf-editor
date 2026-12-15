import {expect,it} from "vitest";
import {DocumentEditor,PdfDocument} from "../src";
import {PdfBuilder,enc} from "./helpers/build";

function sample(clip: string, words = "a bc d", at = 142, graphics = "", textStyle = "") {
  const b=new PdfBuilder();
  b.obj(1,"<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2,"<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 612 792] /Resources << /Font << /F 4 0 R >> >> >>");
  b.obj(3,"<< /Type /Page /Parent 2 0 R /Contents 5 0 R >>");
  b.obj(4,"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  b.stream(5,"",enc("q "+clip+" W n "+graphics+" BT /F 16 Tf "+textStyle+" "+at+" 680 Td ("+words+") Tj ET Q"));
  b.xrefTable("<< /Root 1 0 R /Size 6 >>");
  return PdfDocument.load(b.bytes());
}
const replay = {randomBytes:(n:number)=>new Uint8Array(n).fill(35)};

it("uses a single proved content rectangle to wrap live text instead of clipping it within the paper",()=>{
  const d=sample("110 570 76 140 re"), e=new DocumentEditor(d), p=e.page(0);
  const at={line:0,index:p.lines[0]!.elements.length};
  const before=d.rewrite(replay);
  expect(p.edit(at,at," VW XYZ")).toMatchObject({changed:true,added:2});
  expect(e.page(0).fullText().text).toBe("a bc d VW XYZ");
  expect(e.page(0).lines).toHaveLength(3);
  const changed=d.rewrite(replay);
  expect(e.undo()).toBe(true);
  expect(d.rewrite(replay)).toEqual(before);
  expect(e.redo()).toBe(true);
  expect(d.rewrite(replay)).toEqual(changed);
});

it("leaves the document and redo alone when there is no visible region for the text",()=>{
  for (const how of ["paragraph","line"]){
    const d=sample("110 675 76 22 re"), e=new DocumentEditor(d);
    expect(e.page(0).replace(0,{from:0,to:1,text:"c"}).changed).toBe(true);
    expect(e.undo()).toBe(true);
    const p=e.page(0), index=p.lines[0]!.elements.length, at={line:0,index};
    const before=d.rewrite(replay), revision=e.revision;
    const r=how==="line"?p.replace(0,{from:index,to:index,text:" VW XYZ"}):p.edit(at,at," VW XYZ");
    expect(r).toMatchObject({changed:false,refused:"room",clipped:true});
    expect(e.revision).toBe(revision);
    expect(d.rewrite(replay)).toEqual(before);
    expect(e.redo()).toBe(true);
    expect(e.page(0).fullText().text).toBe("c bc d");
  }
});

it("does not move or refuse an ordinary edit within the existing content rectangle",()=>{
  const d=sample("110 675 100 22 re","abcde");
  const e=new DocumentEditor(d), p=e.page(0), at={line:0,index:p.lines[0]!.elements.length};
  expect(p.edit(at,at,"V")).toMatchObject({changed:true,added:0});
  expect(e.page(0).fullText().text).toBe("abcdeV");
});

it("does not assert that a stroke or an uncertain substitute outline is wholly clipped",()=>{
  for (const doc of [sample("110 675 76 22 re","abcde"), sample("110 675 76 22 re","abcde",142,"20 w","1 Tr")]){
    const e=new DocumentEditor(doc), p=e.page(0), index=p.lines[0]!.elements.length;
    expect(p.replace(0,{from:index,to:index,text:"V"})).toMatchObject({changed:true});
  }
});

it("does not save letters lost beyond the sloping side of a straight clip", () => {
  for (const how of ["paragraph", "line"]) {
    const d = sample("100 575 m 210 575 l 100 700 l h", "a", 101);
    const e = new DocumentEditor(d), p = e.page(0);
    const index = p.lines[0]!.elements.length, at = {line: 0, index};
    const before = d.rewrite(replay), revision = e.revision;
    const result = how === "paragraph" ? p.edit(at, at, "VWXYZ") : p.replace(0, {from: index, to: index, text: "VWXYZ"});
    expect(result).toMatchObject({changed: false, refused: "room", clipped: true});
    expect(e.revision).toBe(revision);
    expect(d.rewrite(replay)).toEqual(before);
  }
});

it("does not carry a straight clip past Q or guess what its curved replacement hides", () => {
  const d = sample(
    "100 575 m 210 575 l 100 700 l h W n Q q 100 575 m 210 575 l 140 650 180 720 100 700 c h",
    "a", 101,
  );
  const e = new DocumentEditor(d), p = e.page(0);
  expect(p.text.chars[0]?.run.clipEnvelope).toBeUndefined();
  const index = p.lines[0]!.elements.length;
  expect(p.replace(0, {from: index, to: index, text: "VW"}).changed).toBe(true);
});

it("records the independently transformed perimeter of a rotated Form and keeps its parent's scope", () => {
  const b = new PdfBuilder();
  b.obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>");
  b.obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F 4 0 R >> /XObject << /O 6 0 R >> >> >>");
  b.obj(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  b.stream(5, "", enc("/O Do BT /F 16 Tf 22 720 Td (z) Tj ET"));
  b.stream(6, "/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Matrix [1 1 -1 1 300 300] /Resources << /Font << /F 4 0 R >> >>", enc("BT /F 16 Tf 20 20 Td (a) Tj ET"));
  b.xrefTable("<< /Root 1 0 R /Size 7 >>");
  const d = PdfDocument.load(b.bytes()), page = new DocumentEditor(d).page(0);
  const form = page.text.chars.find(c => c.text === "a")?.run;
  expect(form?.clip).toEqual([200,300,400,500]);
  expect(form?.clipExact).toBe(false);
  expect(form?.clipEnvelope?.some(([x,y,v]) => 210*x + 310*y > v)).toBe(true);
  expect(form?.clipEnvelope?.every(([x,y,v]) => 300*x + 390*y <= v)).toBe(true);
  expect(page.text.chars.find(c => c.text === "z")?.run.clipEnvelope).toBeUndefined();
});
