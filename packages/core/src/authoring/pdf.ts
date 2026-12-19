import { CannotAdd } from "../add/primitives";
import { imageMark, type ImageCache } from "../add/image";
import { checkDocument } from "../add/permissions";
import { dict, name, numbers, stream } from "../add/primitives";
import { textMark } from "../add/text";
import type { AddColor } from "../add/types";
import { PdfDocument } from "../document";
import { inflate } from "../filters";
import { PdfDict, PdfRef, PdfStream, PdfString, type PdfObject } from "../objects";
import { ByteWriter, writeIndirect, writeXrefTable, type XrefRow } from "../writer";
import { paginate, type Frame, type Plan } from "./layout";
import { library, paintAsset, type Library, type MediaIndex } from "./media";
import { initialize, type State } from "./model";
import { bookmarks, destinations, Tags } from "./tags";
import { prepare } from "./type";
import type { AuthorAssets, AuthorBox } from "./types";
import type { Paint } from "./units";
import { AuthorError, canonical, context, hexHash, integer, keys, need, utf8 } from "./validate";

const root = new PdfRef(1,0), pages = new PdfRef(2,0);

/** §7.5. A fresh page tree, never a copy of the preceding file. */
export function blank(): PdfDocument {
  const out=new ByteWriter().text("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n");
  const table=new Map<number,XrefRow>([[0,{type:0,next:0,gen:65535}]]);
  const emit=(r: PdfRef, d: PdfDict)=>{
    table.set(r.num,{type:1,offset:out.position,gen:0});
    writeIndirect(out,r.num,0,d);
  };
  emit(root,dict({Type:name("Catalog"), Pages:pages}));
  emit(pages,dict({Type:name("Pages"), Count:0, Kids:[]}));
  writeXrefTable(out,table,dict({Size:3,Root:root}));
  return PdfDocument.load(out.toBytes());
}

export interface Compiled {
  state: State;
  epoch: number;
  revision: string;
  pdf: Uint8Array;
  plan: Plan;
}
interface SourceFile extends State {
  format: 1;
  epoch: number;
  images: MediaIndex[];
}
function rgb(s: string): AddColor {
  const n=Number.parseInt(s.slice(1),16);
  return [(n>>16)/255,((n>>8)&255)/255,(n&255)/255];
}
const literal = (s: string) => new PdfString(utf8(s),false);

function geometry(d: Extract<Paint,{kind:"rule"|"box"}>, height: number): string {
  const cmds: string[]=[];
  if (d.kind==="rule") {
    return numbers(rgb(d.color))+" RG "+numbers([d.weight])+" w "+
      numbers([d.x,height-d.y])+" m "+numbers([d.x+d.dx,height-d.y-d.dy])+" l S";
  }
  if (d.fill) cmds.push(numbers(rgb(d.fill))+" rg");
  if (d.stroke) cmds.push(numbers(rgb(d.stroke))+" RG "+numbers([d.weight!])+" w");
  const inset=(d.weight??0)/2, x=d.x+inset, y=height-d.y-d.height+inset, w=d.width-inset*2, h=d.height-inset*2;
  if (!d.ellipse) cmds.push(numbers([x,y,w,h])+" re");
  else {
    const a=w/2, b=h/2, u=x+a, v=y+b, k=.5522847498307936;
    cmds.push(numbers([x+w,v])+" m",
      numbers([x+w,v+k*b,u+k*a,y+h,u,y+h])+" c",numbers([u-k*a,y+h,x,v+k*b,x,v])+" c",
      numbers([x,v-k*b,u-k*a,y,u,y])+" c",numbers([u+k*a,y,x+w,v-k*b,x+w,v])+" c h");
  }
  cmds.push(d.fill ? (d.stroke?"B":"f"):"S");
  return cmds.join("\n");
}
function contains(b: AuthorBox, rect: readonly number[], h: number): boolean {
  return rect[0]!>=b.x-.0001 && rect[2]!<=b.x+b.width+.0001 &&
    h-rect[3]!>=b.y-.0001 && h-rect[1]!<=b.y+b.height+.0001;
}
function brightness(color: string) {
  const [r,g,b] = rgb(color).map(v=>v<=.04045 ? v/12.92 : ((v+.055)/1.055)**2.4);
  return .2126*r!+.7152*g!+.0722*b!;
}

function checkType(frame: Frame, plan: Plan, foreground: string, bg: string): void {
  bg=bg.toLowerCase();
  need(foreground.toLowerCase()!==bg,"文字と地の色が同じです。","contrast","文字色か背景色を変更してください。");
  const a=brightness(foreground), b=brightness(bg);
  if ((Math.max(a,b)+.05)/(Math.min(a,b)+.05)<3 && plan.layout.notices.at(-1)?.box!==frame.box) {
    plan.layout.notices.push({severity:"warning",code:"faint",id:frame.owner,page:frame.box.page,box:frame.box,
      message:"文字と背景の明るさが近く、読みにくい可能性があります。",
      next:"色を見直すか、確認した場合だけ acceptWarnings を指定してください。"});
  }
}

function today(): string {
  return "D:"+new Date().toISOString().slice(0,19).replace(/\D/g,"")+"Z";
}
export function compile(state: State, lib: Library, epoch: number, publish=false, stamp=today(), fileId?: Uint8Array): Compiled {
  const doc=blank(), model=state.model;
  const types=prepare(doc,model,lib.fonts);
  const plan=paginate(model,types,lib);
  const {width,height}=plan.layout.sheet;
  const refs=plan.pages.map(()=>doc.createObject(new PdfDict()));
  const tags=new Tags(doc,refs,model);
  const targets=destinations(plan.layout,refs);
  const models=new Map(model.blocks.map(b=>[b.id,b]));
  const cache:ImageCache=new Map(), images=new Map<string,MediaIndex>();
  const fonts=new Map([...types.fonts.keys()].map((k,i)=>[k,"F"+i]));
  for (const [index,frames] of plan.pages.entries()) {
    const font=new PdfDict(), xobj=new PdfDict(), annots:PdfRef[]=[];
    const commands:string[]=[];
    const ref=refs[index]!;
    for (const frame of frames) context({id:frame.owner,page:index+1,box:frame.box},()=>{
      const b=models.get(frame.owner);
      // A background is a solid box before its lines or the start of a table row.
      let bg="#ffffff";
      for (const d of frame.draw) {
        if (d.kind==="box" && d.fill) bg=d.fill;
        let op:string, role="/Artifact BMC";
        if (d.kind==="type") {
          const src=types.fonts.get(d.font)!, label=fonts.get(d.font)!;
          const mark=textMark({kind:"text",font:src.data,x:d.x,y:height-d.y,
            size:d.size,color:rgb(d.color),text:d.text},src.embedded);
          need(contains(frame.box,mark.bounds,height),"文字が枠からはみ出します。","outside","枠か行高を広げてください。");
          checkType(frame,plan,d.color,bg);
          font.map.set(label,src.embedded.ref);
          op=mark.commands.replace("/F ","/"+label+" ");
          role=tags.start(frame.owner,index,d.tag,d.link);
          if (d.link) annots.push(doc.createObject(dict({Type:name("Annot"),Subtype:name("Link"),
            Rect:[...mark.bounds],Border:[0,0,0],P:ref,Dest:targets.get(d.link)!})));
        } else if (d.kind==="image") {
          const raster=lib.pictures.get(d.asset)!;
          paintAsset(doc,raster,cache,lib);
          const record=cache.get(raster.samples)!;
          const label="Im"+record.ref.num;
          images.set(d.asset,{asset:d.asset,number:record.ref.num,orientation:record.orientation});
          xobj.map.set(label,record.ref);
          const mark=imageMark(doc,{kind:"image",x:d.x,y:height-d.y-d.height,width:d.width,height:d.height,bytes:raster.samples},cache);
          need(contains(frame.box,mark.bounds,height),"画像が枠からはみ出します。","outside");
          op=mark.commands.replace("/Im Do","/"+label+" Do");
          role=tags.start(frame.owner,index);
        } else {
          op=geometry(d,height);
          if (b?.kind==="shape" || (b?.kind==="equation" && d.kind==="rule")) role=tags.start(frame.owner,index);
        }
        commands.push(role+"\nq\n"+op+"\nQ\nEMC");
      }
    });
    const resources=dict({Font:font,XObject:xobj});
    doc.setObject(ref,dict({Type:name("Page"),Parent:pages,MediaBox:[0,0,width,height],Resources:resources,
      StructParents:index,Tabs:name("S"),Contents:stream(doc,{},commands.join("\n")+"\n",true),
      ...(annots.length?{Annots:annots}:{})}));
  }
  doc.setObject(pages,dict({Type:name("Pages"),Count:refs.length,Kids:refs}));
  const catalog: Record<string,PdfObject>={
    Type:name("Catalog"),Pages:pages,Lang:literal(model.language ?? "ja-JP"),
    MarkInfo:dict({Marked:true}), StructTreeRoot:tags.finish(),
    ...bookmarks(doc,model,plan.layout,refs),
  };
  if (!publish) {
    // §14.5 Page-piece dictionary. Only the current typed source and references
    // to the images actually on the page. No paths, old versions or commands.
    const source: SourceFile={format:1,epoch,model,next:state.next,images:[...images.values()]};
    const bytes=utf8(canonical(source));
    need(bytes.length<=4*1024*1024,"原稿は4MiB以内です。","limit");
    catalog.PieceInfo=dict({PDFEditor:dict({LastModified:literal(stamp),Private:stream(doc,{},bytes,true)})});
  }
  doc.setObject(root,dict(catalog));
  // An existing unencrypted file ID can only be used for the byte-for-byte
  // validation below, never as a substitute for a new ID on a new revision.
  const pdf=doc.rewrite(fileId ? {randomBytes:n=>fileId.slice(0,n)} : {});
  need(pdf.length<=128*1024*1024,"PDFの大きさが128MiBを超えました。","limit");
  return {state,epoch,pdf,revision:hexHash(pdf),plan};
}

const old="この版の原稿とページの内容が一致しません。";
const next="変更されたPDFを原稿で上書きしません。元の編集用ファイルで開くか、既存PDFとして扱ってください。";

/** §14.5 is only a hint: external editors may preserve an obsolete dictionary.
 * Parse as data, regenerate from scratch, compare every byte before permitting edits. */
export function restore(pdf: Uint8Array, assets: AuthorAssets): { current: Compiled; lib: Library } {
  need(pdf instanceof Uint8Array && pdf.length<=128*1024*1024,"対象PDFは128MiB以内です。","limit");
  const doc=PdfDocument.load(pdf);
  // 署名・時刻印のある文書は、作成機能（作成画面・MCP・CLI）では開けない：原稿から作り直しても署名の追記は再現できず、
  // 下のバイト単位の一致で必ず落ちる。先に理由を示す（規則として断るのではない。AI の入口の規則は decisions 2026-12-15）。
  // 決め方は通常の編集と同じ isSigned（checkDocument）。画面は通常の編集で開き、署名が無効になると本人が確かめてから
  // 直して、別名で保存する（docs/decisions.md 2026-12-15）
  try { checkDocument(doc); }
  catch (e) {
    need(!(e instanceof CannotAdd && e.reason==="signed"),"電子署名か時刻印のあるPDFです。作成機能は原稿から同じPDFを作り直せる文書だけを開き直すため、署名のあとの文書は開けません。",
      "signed","通常の編集画面で、署名が無効になることを本人が確かめてから直し、別名で保存してください。");
    throw e;
  }
  need(!doc.isEncrypted, "この作成機能では暗号化されたPDFを開き直せません。","locked",next);
  const info=doc.resolve(doc.catalog?.get("PieceInfo"));
  const app=info instanceof PdfDict?doc.resolve(info.get("PDFEditor")):null;
  need(app instanceof PdfDict,"このPDFに編集用の原稿はありません。","foreign",next);
  const data=doc.resolve(app.get("Private")), date=doc.resolve(app.get("LastModified"));
  const ids=doc.resolve(doc.trailer.get("ID"));
  need(data instanceof PdfStream && date instanceof PdfString && Array.isArray(ids) &&
    ids[0] instanceof PdfString && ids[0].bytes.length===16,old,"changed",next);
  const stamp=new TextDecoder().decode(date.bytes);
  need(/^D:\d{14}Z$/.test(stamp),old,"changed",next);
  let raw:SourceFile;
  try { raw=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(inflate(data.raw,4*1024*1024))); }
  catch { throw new AuthorError({code:"changed",message:old,next}); }
  // 新しい版のエディタが書いた原稿は、項目が増えていることもあるので、項目を見る前に版で断る（画面は、編集できる形で
  // 開かず、エディタを新しくするよう勧める。古い版で上書きすると、新しい版の情報が消えるため）
  const format=(raw as {format?:unknown}|null)?.format;
  need(!(typeof raw==="object" && Number.isInteger(format) && (format as number)>1),
    "新しい版のエディタで作られたPDFです。エディタを新しくしてから開いてください。","newer",next);
  keys(raw,"format epoch model next images");
  need(raw.format===1,"対応していない原稿の版です。","version",next);
  integer(raw.epoch,1,1_000_000_000,"原稿の版");
  const state=initialize(raw.model,raw.next,true);
  const lib=library(assets,{doc,index:raw.images});
  const current=compile(state,lib,raw.epoch,false,stamp,ids[0].bytes);
  need(current.pdf.length===pdf.length && current.pdf.every((v,i)=>v===pdf[i]),old,"changed",next);
  return {current,lib};
}
