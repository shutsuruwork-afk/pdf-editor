import { dict,name } from "../add/primitives";
import { PdfRef,type PdfDict } from "../objects";
import { ByteWriter,writeIndirect,writeXrefTable,type XrefRow } from "../writer";

const paperRoot=new PdfRef(1,0), paperPages=new PdfRef(2,0);
export interface PaperSize {
  /** Physical size in PDF points, before any rotation. */
  width:number;
  height:number;
}

/** An ordinary one-page PDF, without any private authoring record or old file. */
export function createBlankPdf(sheet:PaperSize={width:595.28,height:841.89}):Uint8Array {
  const out=new ByteWriter().text("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n");
  const table=new Map<number,XrefRow>([[0,{type:0,next:0,gen:65535}]]);
  const emit=(r:PdfRef,d:PdfDict)=>{
    table.set(r.num,{type:1,offset:out.position,gen:0});
    writeIndirect(out,r.num,0,d);
  };
  emit(paperRoot,dict({Type:name("Catalog"),Pages:paperPages}));
  const {width,height}=sheet;
  if(![width,height].every(n=>Number.isFinite(n)&&n>=36&&n<=14400))
    throw new RangeError("用紙の大きさは36〜14,400ポイントで指定してください。");
  const page=new PdfRef(3,0);
  emit(paperPages,dict({Type:name("Pages"),Count:1,Kids:[page]}));
  emit(page,dict({Type:name("Page"),Parent:paperPages,MediaBox:[0,0,width,height],Resources:dict({})}));
  writeXrefTable(out,table,dict({Size:4,Root:paperRoot}));
  return out.toBytes();
}
