// The worker owns the selected offsets, capability lifetime and proof.
// Only the string the person picked appears in the transferable JSON.
import { OrdinaryError, OrdinarySession } from "@pdf-editor/core";
import type { EditSession, Selection } from "./session";
import { samePosition, ordered } from "./lines";

export interface Packet {
  schema:"pdf-editor.proposal/1";
  request:string;
  base:string;
  expiresAt:number;
  mode:"preview"|"apply";
  scope:{kind:"range";id:"selection"};
  blocks:[{id:"selection";kind:"paragraph";text:string;fragments:[]}];
}
export type Command=
  | {action:"issue";request:string;revision:number;selection:Selection;password:string;permitLocal:boolean;mode:Packet["mode"];local?:true}
  | {action:"prepare";request:string;raw:string}
  | {action:"prepareLocal";request:string;text:string}
  | {action:"accept";request:string;target:string;manual:boolean}
  | {action:"cancel";request:string};

export interface Candidate {
  text:string;page:number;target:string;before:Uint8Array;after:Uint8Array;
  manual:boolean;warnings:string[];
}

type Binding=Awaited<ReturnType<typeof OrdinarySession.selected>>;
interface Ticket {
  request:string;
  selection:Selection;
  revision:number;
  session:EditSession;
  until:number;
  expires:number;
  mode:Packet["mode"];
  local:boolean;
  binding?:Binding;
  preparedText?:string;
  state:"opening"|"issued"|"waiting"|"review";
}

function valid(test:unknown,reason="範囲を確かめられません。選び直してください。"):asserts test {
  if(!test)throw new Error(reason);
}
const invalid="依頼番号・版・選択した文のどれかが違うか、余分な操作があります。";
function only(obj:unknown,names:string[]):asserts obj is Record<string,unknown> {
  valid(obj && typeof obj==="object" && !Array.isArray(obj) && Object.keys(obj).length===names.length &&
    names.every(k=>Object.hasOwn(obj,k)),invalid);
}
function reply(raw:string,key:Ticket):string {
  valid(typeof raw==="string" && raw.length<=180_000,invalid);
  let p;
  try {p=JSON.parse(raw);}
  catch {throw new Error("提案の JSON が読めません。受け取った内容を確かめてください。");}
  only(p,["schema","request","base","ops"]);
  valid(p.schema==="pdf-editor.proposal/1" && p.request===key.request && p.base===key.binding!.base &&
    Array.isArray(p.ops) && p.ops.length===1,invalid);
  const op:unknown=p.ops[0];
  only(op,["op","id","find","with"]);
  // There are exactly eight fields in the two objects. Count every string
  // token, including escaped names, without counting punctuation inside it.
  const tokens=raw.matchAll(/"(?:[^"\\]|\\.)*"([\s]*:)?/gu);
  let count=0;
  for(const t of tokens) if(t[1]) count++;
  valid(count===8 && op.id==="selection" && op.op==="replace" && op.find===key.binding!.text &&
    typeof op.with==="string" && op.with.length<=8192 && !/[\p{Cs}\u0000-\u0009\u000b-\u001f\u007f-\u009f\ufffc]/u.test(op.with),invalid);
  return op.with;
}
const issue:Partial<Record<OrdinaryError["code"],string>>={
  signed:"電子署名や時刻印が無効になるため、この文書は変更できません。",
  permission:"この文書は文字の取り出し、または編集が許可されていません。",
  authored:"作成画面から原稿を開いて、依頼してください。",
  scope:"選んだ文だけを読み書きできると確認できません。画像や隠れた説明も確認してください。",
  boundary:"行の境目や分けられない字を含みます。選ぶ範囲を変えてください。",
  glyph:"この文書の書体で表示できない字があります。提案を見直してください。",
  room:"文が収まりません。短い案でやり直してください。",
  unchanged:"元の文字と同じです。",
  limit:"選択は8,192文字、文書は64 MiB までです。長い文は小分けにしてください。",
  shared:"ほかのページにも変更が及ぶおそれがあります。",
  stale:"選択または文書の版が変わりました。依頼を作り直してください。",
};
export class PaperTransfer {
  private live?:Ticket;
  private timer?:ReturnType<typeof setTimeout>;
  close(){
    clearTimeout(this.timer);
    this.live=undefined;
  }
  changed() {
    const t=this.live;
    const now=t?.session.getSnapshot();
    if(t && (now!.revision!==t.revision || now!.selection!==t.selection))this.close();
  }
  private check(t:Ticket) {
    this.changed();
    valid(this.live===t && Date.now()<t.expires && performance.now()<t.until,
      "この依頼は失効しました。範囲を確認し、依頼を作り直してください。");
  }
  async run(session:EditSession,command:Command):Promise<Packet|Candidate|null> {
    const {request}=command;
    try {
      if(command.action==="cancel") {
        if (this.live?.request===request)this.close();
        return null;
      }
      if(command.action==="issue") {
        this.close();
        const {revision,selection}=session.getSnapshot();
        const {mode,selection:at}=command;
        valid(selection && selection.page===at.page && samePosition(selection.anchor,at.anchor) &&
          samePosition(selection.focus,at.focus) && revision===command.revision && /^[a-f0-9]{32}$/.test(request));
        const key:Ticket={request,selection,revision,mode,session,state:"opening",expires:Date.now()+300000,
          until:performance.now()+300000,local:command.local===true};
        this.live=key;
        this.timer=setTimeout(()=>this.close(),300000);
        const binding=await OrdinarySession.selected(session.editor,at.page,...ordered(selection),command.password,
          session.selectionFonts(command.permitLocal===true,()=>this.check(key)));
        this.check(key);
        key.binding=binding;
        key.state="issued";
        if(key.local)return null;
        return {schema:"pdf-editor.proposal/1",request,base:binding.base,mode,expiresAt:key.expires,
          scope:{kind:"range",id:"selection"},
          blocks:[{kind:"paragraph",id:"selection",text:binding.text,fragments:[]}]};
      }
      const t=this.live;
      valid(t && t.request===request && t.session===session && t.binding);
      this.check(t);
      if(command.action==="prepare" || command.action==="prepareLocal") {
        valid(t.state==="issued" && t.local===(command.action==="prepareLocal"));
        t.state="waiting"; // A failed reply also consumes this attempt.
        const input=command.action==="prepareLocal"?command.text:reply(command.raw,t);
        const {text,proposal:p,before}=await t.binding.prepare(input);
        this.check(t);
        t.state="review";t.preparedText=text;
        const warnings=p.notices.filter(n=>n.severity==="warning").map(n=>n.code);
        return {text,page:t.selection.page+1,target:p.target,before,after:p.bytes,
          warnings,manual:t.mode!=="apply" || warnings.length>0};
      }
      valid(t.state==="review" && (command.manual || !t.local && t.mode==="apply"));
      const binding=t.binding;
      this.close();
      session.acceptPaperSelection(t.selection,t.preparedText!,()=>binding.accept(command.target,command.manual));
      return null;
    } catch(e) {
      if(this.live?.request===request)this.close();
      if(e instanceof OrdinaryError)throw new Error(issue[e.code]??"安全に書き直せると確かめられないため、反映しませんでした。");
      throw e;
    }
  }
}
