import { deflateSync,crc32 } from "node:zlib";
import { expect,it } from "vitest";
import { DocumentEditor,OrdinarySession,PdfDocument,PdfDict,findPaperPage,literalPdfMatches,locatePaperMatch,rewriteWithAdditions,type Box } from "../src";
import { PdfBuilder,enc } from "./helpers/build";

function document(signed=false){
  const b=new PdfBuilder();
  b.obj(1,"<< /Type /Catalog /Pages 2 0 R "+(signed?"/Perms << /DocMDP 7 0 R >>":"")+" >>");
  b.obj(2,"<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 350 480] >>");
  b.obj(3,"<< /Type /Page /Parent 2 0 R /Contents 5 0 R /Resources << /Font << /T << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>");
  b.obj(4,"<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>");
  b.stream(5,"",enc("BT /T 14 Tf 24 405 Td (TEST TEST AAA) Tj 3 Tr 0 -44 Td (hidden) Tj ET"));
  b.stream(6,"",enc("0.2 0.4 0.6 rg 20 20 10 10 re f"));
  if(signed)b.obj(7,"<< /Type /Sig /ByteRange [0 35 75 18] /Contents <001122> >>");
  b.xrefTable("<< /Root 1 0 R /Size "+(signed?8:7)+" >>");
  return PdfDocument.load(b.bytes());
}
const where=[17,17,160,100] as const;
const inside={kind:"square",rect:[40,30,120,44] as Box,width:1.2} as const;

it("ordinary UI and local tools retain the same literal offsets without treating a hidden row as searchable",()=>{
  const e=new DocumentEditor(document());
  const found=findPaperPage(e,0,"TEST",40);
  expect(found.total).toBe(2);
  expect(found.matches.map(({from,to})=>[from,to])).toEqual([[0,4],[5,9]]);
  expect([...literalPdfMatches("AAA","AA")].map(({from,to})=>[from,to])).toEqual([[0,2],[1,3]]);
  expect(findPaperPage(e,0,"teST",40).total).toBe(0);
  expect(findPaperPage(e,0,"hidden",40)).toEqual({total:0,matches:[]});
  const second=locatePaperMatch(e,found.matches[1]!,"TEST",true);
  expect(second).toMatchObject({selection:{from:{index:5},to:{index:9}},writable:true});
  expect(second.boxes[0]![2]).toBeGreaterThan(second.boxes[0]![0]);
  expect(()=>locatePaperMatch(e,found.matches[1]!,"OTHER",true)).toThrow("stale");
  expect(()=>locatePaperMatch(e,{...found.matches[1]!,box:[0,0,10,10]},"TEST",true)).toThrow("stale");
});

it("live-page markup never writes on preview; confirms exactly once and removes added objects on Undo",async()=>{
  const doc=document();
  const e=new DocumentEditor(doc);
  const untouched=doc.getPages()[1]!.dict;
  const next=await OrdinarySession.marking(e,0,where,inside,{});
  const noAnnotations=()=>expect(doc.resolve(doc.getPages()[0]!.dict.get("Annots"))).toBe(null);
  noAnnotations();expect(e.revision).toBe(0);
  expect(next.proposal).toMatchObject({pages:[1],additions:1});
  const reopened=PdfDocument.load(next.proposal.bytes);
  expect(reopened.resolve(reopened.getPages()[0]!.dict.get("Annots"))).toHaveLength(1);
  expect(()=>next.accept("wrong")).toThrow("proposal");
  next.accept(next.proposal.target);
  expect(()=>next.accept(next.proposal.target)).toThrow("stale");
  expect(e.revision).toBe(1);
  expect(doc.resolve(doc.getPages()[0]!.dict.get("Annots"))).toHaveLength(1);
  expect(doc.getPages()[1]!.dict).toBe(untouched);
  expect(e.undo()).toBe(true);noAnnotations();
  expect(e.redo()).toBe(true);
  const annotation=(doc.resolve(doc.getPages()[0]!.dict.get("Annots")) as PdfDict[])[0];
  expect(doc.resolve(annotation)).toBeInstanceOf(PdfDict);
});

it("refuses an out-of-scope frame and preserves signed originals",async()=>{
  const doc=document(),e=new DocumentEditor(doc);
  await expect(OrdinarySession.marking(e,0,[16,16,70,42],inside,{})).rejects.toMatchObject({code:"room"});
  expect(doc.hasChanges).toBe(false);
  const signed=document(true);
  await expect(OrdinarySession.marking(new DocumentEditor(signed),0,where,inside,{})).rejects.toMatchObject({code:"signed"});
  expect(signed.hasChanges).toBe(false);
});

function int(n:number){const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;}
function part(tag:string,data:Buffer) {
  const payload=Buffer.concat([Buffer.from(tag),data]);
  return Buffer.concat([int(data.length),payload,int(crc32(payload))]);
}
it("contains a 2:1 PNG in a square without stretching or making content outside the box",()=>{
  const bytes=Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),
    part("IHDR",Buffer.concat([int(2),int(1),Buffer.from([8,2,0,0,0])])),
    part("IDAT",deflateSync(Buffer.from([0,33,66,99,121,111,99]))),part("IEND",Buffer.alloc(0))]);
  const plain={kind:"image",bytes,x:50,y:60,width:80,height:80} as const;
  const doc=document();
  const result=rewriteWithAdditions(doc,[{page:0,items:[{...plain,fit:"contain"}]}]);
  expect(result).toMatchObject({ok:true,areas:[{page:0,kind:"image",bounds:[50,80,130,120]}]});
  const explicit=rewriteWithAdditions(doc,[{page:0,items:[plain]}]);
  expect(explicit).toMatchObject({ok:true,areas:[{bounds:[50,60,130,140]}]});
  expect(doc.hasChanges).toBe(false);
});
