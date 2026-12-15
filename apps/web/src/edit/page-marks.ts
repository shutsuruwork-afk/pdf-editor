import { OrdinaryError,OrdinarySession,type Box,type OrdinaryMark,type OrdinaryOptions } from "@pdf-editor/core";
import type { Candidate } from "./paper-transfer";
import type { EditSession } from "./session";
import { studioFonts } from "../studio/fonts";

export type MarkKind="text"|"image"|"note"|"highlight"|"square";
export type Placement={kind:MarkKind;page:number;rect:Box;revision:number};
export type MarkInput={text?:string;file?:File;size?:number};
export type MarkCommand=
  | {action:"prepare";request:string;at:Placement;input:MarkInput;password:string}
  | {action:"accept";request:string;target:string}
  | {action:"cancel";request:string};

function expect(condition:unknown,message="位置か文書の版が変わりました。選び直してください。"):asserts condition {
  if(!condition)throw Error(message);
}
let bodyFont:Promise<Uint8Array>|undefined;
function font() {
  return bodyFont??=(async()=>{
    // The URL is fixed, not made from user data. Reuse the shipped face
    // used to begin a blank Japanese document.
    const url=new URL(import.meta.env.BASE_URL+"fonts/studio/"+studioFonts[0][1],self.location.href);
    if(url.origin!==self.location.origin)throw Error("同梱の書体を読めません。");
    const r=await fetch(url,{credentials:"omit",mode:"same-origin",redirect:"error",referrerPolicy:"no-referrer"});
    if(!r.ok)throw Error("同梱の書体を読めません。");
    return new Uint8Array(await r.arrayBuffer());
  })().catch(e=>{bodyFont=undefined;throw e;});
}
async function item(at:Placement,input:MarkInput) {
  const [l,b,r,t]=at.rect;
  expect(at.rect.length===4&&at.rect.every(Number.isFinite)&&r-l>=7&&t-b>=7,"少し広い範囲を囲んでください。");
  const rect=[l+1.4,b+1.4,r-1.4,t-1.4] as const;
  const o:Omit<OrdinaryOptions,"pages">={};
  const text=input.text??"";
  const paragraph=()=>expect(typeof text==="string"&&!!text.trim()&&text.length<=8192,"8,192文字以内で入力してください。");
  let mark:OrdinaryMark;
  switch(at.kind) {
    case "text": {
      paragraph();
      const size=input.size??12;
      expect(Number.isFinite(size)&&size>=7&&size<=72&&t-b>=size*1.35,"字を小さくするか、もう少し広い範囲を囲んでください。");
      o.fonts={body:await font()};
      mark={kind:"text",x:l+2,y:t-size-2,size,text,font:"body"};
      break;
    }
    case "image": {
      const f=input.file;
      expect(f instanceof File&&f.size>0&&f.size<=12*1024*1024,"12 MiB以内のPNGかJPEGを選んでください。");
      o.images={picture:new Uint8Array(await f.arrayBuffer())};
      mark={kind:"image",x:l+1,y:b+1,width:r-l-2,height:t-b-2,asset:"picture",fit:"contain"};
      break;
    }
    case "note": {
      paragraph();
      const size=Math.min(18,r-l-3,t-b-3);
      expect(size>=8,"付箋の場所を、もう少し広く囲んでください。");
      mark={kind:"note",x:l+1.5,y:t-size-1.5,contents:text,size};
      break;
    }
    case "square": mark={kind:"square",rect,width:1.35,color:[.19,.45,.37]};break;
    case "highlight": mark={kind:"highlight",rect,color:[.99,.72,.18],opacity:.38};break;
    default:throw Error("追加する内容を選び直してください。");
  }
  return {mark,options:o,text};
}

const faults:Partial<Record<OrdinaryError["code"],string>>={
  signed:"電子署名や時刻印を壊さないため、このPDFには書き足せません。",
  locked:"暗号を解除していないため、このPDFには書き足せません。",
  permission:"このPDFでは、取り出し・編集または注釈の権限がありません。",
  damaged:"このPDFの紙面やページの構成を確かめられません。",
  glyph:"同梱の書体にない字が含まれます。",
  addition:"書き足す場所か画像の形式を確かめてください。",
  room:"指定した枠に入りません。枠を広げるか、文字を短く・小さくしてください。",
  shared:"ほかのページに影響するため、書き足しません。",
  limit:"64 MiBを超えるPDFや大きすぎる用紙は、この方法では下見できません。",
};

type Ready=Awaited<ReturnType<typeof OrdinarySession.marking>>;
type Ticket={key:string;revision:number;session:EditSession;until:number;ready?:Ready};

/** Only a one-time, local UI placement can arrive here. No new MCP grant or
 * third-party communications. A reply never installs an unreviewed draft. */
export class PageMarks {
  private live?:Ticket;
  private expiry?:ReturnType<typeof setTimeout>;
  close(){this.live=undefined;clearTimeout(this.expiry);}
  changed(){
    const x=this.live;
    if(x&&x.session.getSnapshot().revision!==x.revision)this.close();
  }
  private check(t:Ticket) {
    this.changed();
    expect(this.live===t&&performance.now()<t.until);
  }
  async run(session:EditSession,c:MarkCommand):Promise<Candidate|null>{
    try{
      if(c.action==="cancel"){
        if(this.live?.key===c.request)this.close();
        return null;
      }
      if(c.action==="prepare"){
        this.close();
        expect(c.at.revision===session.getSnapshot().revision&&/^[a-f0-9]{32}$/.test(c.request));
        const t:Ticket={key:c.request,revision:c.at.revision,session,until:performance.now()+300_000};
        this.live=t;
        this.expiry=setTimeout(()=>this.close(),300_000);
        const {mark,options,text}=await item(c.at,c.input);
        this.check(t);
        t.ready=await OrdinarySession.marking(session.editor,c.at.page,c.at.rect,mark,{...options,password:c.password});
        this.check(t);
        const {proposal,before}=t.ready;
        return {before,after:proposal.bytes,page:c.at.page+1,target:proposal.target,text,manual:true,
          warnings:proposal.notices.filter(n=>n.severity==="warning").map(n=>n.code)};
      }
      const t=this.live;
      expect(t?.key===c.request&&t.ready&&t.ready.proposal.target===c.target);
      this.check(t);
      this.close();
      session.acceptMarks(t.ready.addition,()=>t.ready!.accept(c.target));
      return null;
    }catch(e) {
      if(this.live?.key===c.request)this.close();
      if(e instanceof OrdinaryError)throw Error(faults[e.code]??"安全に保存できると確かめられないので、書き足しません。");
      throw e;
    }
  }
}
