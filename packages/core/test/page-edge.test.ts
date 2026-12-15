import {expect,it} from "vitest";
import {DocumentEditor,PdfDocument} from "../src";
import {PdfBuilder,enc} from "./helpers/build";

function sample(x=142,y=170,words="a bc d",bounds="/MediaBox [0 0 200 240]",page="",style="") {
  const b=new PdfBuilder();
  b.obj(1,"<< /Type /Catalog /Pages 2 0 R >>");
  b.obj(2,"<< /Type /Pages /Count 1 /Kids [3 0 R] "+bounds+" /Resources << /Font << /F 4 0 R >> >> >>");
  b.obj(3,"<< /Type /Page /Parent 2 0 R /Contents 5 0 R "+page+" >>");
  b.obj(4,"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  b.stream(5,"",enc("BT /F 16 Tf "+style+" "+x+" "+y+" Td ("+words+") Tj ET"));
  b.xrefTable("<< /Root 1 0 R /Size 6 >>");
  return PdfDocument.load(b.bytes());
}

it("uses the actual edge to wrap a previously unconstrained paragraph, with one undo unit",()=>{
  const doc=sample(), e=new DocumentEditor(doc), page=e.page(0), before=doc.rewrite({ randomBytes: n => new Uint8Array(n).fill(17) });
  const at={line:0,index:page.lines[0]!.elements.length};
  expect(page.edit(at,at," VW XYZ")).toMatchObject({changed:true,overlap:false,added:2});
  expect(e.page(0).fullText().text).toBe("a bc d VW XYZ");
  expect(e.page(0).lines).toHaveLength(3);
  const saved=doc.rewrite({ randomBytes: n => new Uint8Array(n).fill(17) });
  expect(new DocumentEditor(PdfDocument.load(saved)).page(0).fullText().text.replace(/\s+/g," ")).toContain("VW XYZ");
  expect(e.undo()).toBeTruthy();
  expect(doc.rewrite({ randomBytes: n => new Uint8Array(n).fill(17) })).toEqual(before);
  expect(e.redo()).toBeTruthy();
  expect(doc.rewrite({ randomBytes: n => new Uint8Array(n).fill(17) })).toEqual(saved);
});

it("does not commit a clipped retry, a bottom-edge wrap, or an overflowing one-line edit",()=>{
  for(const [doc,text] of [
    [sample(142,170,"abcde"),"VWXYZ"],
    [sample(142,10)," VW XYZ"],
    [sample(142,170,"abcde","/MediaBox [0 0 500 600] /CropBox [20 20 195 220]"),"VWXYZ"],
    [sample(142,170,"abcde","/MediaBox [0 0 200 240]","/Rotate 90"),"VWXYZ"],
    [sample(142,170,"abcde","/MediaBox [0 0 200 240] /CropBox [0 0 500 240]"),"VWXYZ"],
  ] as const){
    const e=new DocumentEditor(doc), p=e.page(0), at={line:0,index:p.lines[0]!.elements.length};
    const before=doc.rewrite({ randomBytes: n => new Uint8Array(n).fill(17) });
    expect(p.edit(at,at,text)).toMatchObject({changed:false,refused:"room",outside:true});
    expect(e.page(0).replace(0,{from:at.index,to:at.index,text})).toMatchObject({changed:false,refused:"room",outside:true});
    expect(e.revision).toBe(0);
    expect(doc.rewrite({ randomBytes: n => new Uint8Array(n).fill(17) })).toEqual(before);
    expect(e.undo()).toBeFalsy();
  }
});

it("continues to allow edits with a near-edge caret, ordinary visible edits and deletion of clipped old ink",()=>{
  const a=sample(178,170,"A","/MediaBox [0 0 200 240]","","12 Tc");
  const b=sample(165,170,"abcde");
  const normal=sample(46,170,"abcde");
  const x=new DocumentEditor(a);
  expect(x.page(0).replace(0,{from:0,to:1,text:"V"})).toMatchObject({changed:true});
  const e=new DocumentEditor(b);
  expect(e.page(0).replace(0,{from:4,to:5,text:""})).toMatchObject({changed:true});
  const n=new DocumentEditor(normal);
  const p=n.page(0);
  expect(p.edit({line:0,index:5},{line:0,index:5},"V")).toMatchObject({changed:true});
});
