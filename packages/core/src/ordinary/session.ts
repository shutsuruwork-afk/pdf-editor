import { DocumentEditor, type Change } from "../edit/editor";
import type { ChangeMark } from "../document";
import { PdfRef } from "../objects";
import { offsetOf,type Position } from "../edit/paragraph";
import { typedText } from "./selection";
import { copyMath, type MathCopy } from "../math";
import { rewriteAfterRemoval } from "../privacy";
import type { Box } from "../text/extract";
import { execute, prepareActions, type SelectionFonts } from "./batch";
import { assertSource,checkShared, openDocument, start, supply } from "./integrity";
import { pageId, readPage, selection } from "./page";
import { OrdinaryError, requirePdf as ok, type OrdinaryOperation, type OrdinaryOptions,
  type OrdinaryPreview } from "./types";

interface Version { bytes:Uint8Array; base:string }
interface Reading extends Version { editor:DocumentEditor }
type Report=Omit<OrdinaryPreview,"bytes">;
type Proposal={report:Report;reading:Reading;objects?:ChangeMark};
const maxBytes=64*1024*1024;

async function digest(bytes:Uint8Array):Promise<string> {
  const bytesOfHash=new Uint8Array(await crypto.subtle.digest("SHA-256",new Uint8Array(bytes)));
  return Array.from(bytesOfHash,b=>b.toString(16).padStart(2,"0")).join("");
}
function remember(history:Version[],{bytes,base}:Version) {
  history.push({bytes,base});
  let total=0;
  for(let i=history.length-1;i>=0;i--) {
    total+=history[i]!.bytes.length;
    if(total>128*1024*1024 || history.length-i>32) {history.splice(0,i+1);break;}
  }
}

function letters(s:string):string {
  return s.normalize("NFC").replace(/\s/gu,"");
}
function sameCharacters(a:string,b:string) {
  if(a.length!==b.length) return false;
  const set=new Map<string,number>();
  for (const c of a) set.set(c,(set.get(c)??0)+1);
  for (const c of b) {
    const count=set.get(c);
    if (!count) return false;
    if (count===1) set.delete(c); else set.set(c,count-1);
  }
  return set.size===0;
}

/** A local, host-side session. Only the trusted host receives PDF bytes.
 * Edit the existing paper; do not create or persist an inferred author model.
 * Every commit and undo is the exact version checked by reopening the bytes. */
export class OrdinarySession {
  private readonly past:Version[]=[];
  private readonly future:Version[]=[];
  private readonly allowed=new Map<string,number>();
  private current:Reading;
  private pending?:Proposal;
  private options:OrdinaryOptions;
  private sequence=0;
  private capture?:{source:Uint8Array;mark:ChangeMark;fonts?:SelectionFonts};
  private constructor(initial:Reading,options:OrdinaryOptions) {
    this.current=initial;
    this.options=options;
    const count=initial.editor.pageCount;
    const pages=options.pages==="all"?Array.from({length:count},(_,i)=>i+1):options.pages;
    ok(Array.isArray(pages) && pages.length>0 && pages.length<=count,"scope");
    for(const n of pages) {
      ok(Number.isInteger(n) && n>0 && n<=count && !this.allowed.has(pageId(n)),"scope");
      this.allowed.set(pageId(n),n);
    }
  }
  static async open(input:Uint8Array,options:OrdinaryOptions):Promise<OrdinarySession> {
    ok(input instanceof Uint8Array && input.byteLength>0 && input.byteLength<=maxBytes,"limit");
    const cfg=structuredClone(options);
    const bytes=new Uint8Array(input);
    try {
      const editor=await start(openDocument(bytes,cfg));
      return new OrdinarySession({bytes,editor,base:await digest(bytes)},cfg);
    } catch(e) { throw e instanceof OrdinaryError?e:new OrdinaryError("source"); }
  }
  /**
   * One host-owned selection in an already open browser editor, 0-based page.
   * The client gets no offsets or PDF. Prove the detached edit first and
   * install the proven object changes as one ordinary Undo step, never a
   * second text search against a potentially different live selection.
   */
  static async selected(editor:DocumentEditor,index:number,from:Position,to:Position,password?:string,fonts?:SelectionFonts) {
    const {doc,revision}=editor;
    const initial=doc.changeMark();
    const same=()=>{
      const now=doc.changeMark();
      ok(editor.revision===revision && now.next===initial.next && now.changes.size===initial.changes.size &&
        [...now.changes].every(([k,v])=>v===initial.changes.get(k)),"stale");
      ok(!doc.recovered,"damaged");
    };
    assertSource(doc);
    ok(doc.mayModify,"permission");
    const page=editor.page(index),n=index+1,id=pageId(n);
    const {starts}=page.fullText();
    const a=offsetOf(page,starts,from),b=offsetOf(page,starts,to);
    const original=readPage(editor,n).text,selected=original.slice(a,b);
    ok(selected.trim().length>0 && selected.length<=8192 && !selected.includes("\ufffc"),"scope");
    const positions=selection(page,original,a,b);
    ok(positions.from.line===from.line && positions.from.index===from.index &&
      positions.to.line===to.line && positions.to.index===to.index && page.textBetween(from,to)===selected,"boundary");
    const draft=await this.open(doc.rewrite(),{pages:[n],password});
    same();
    // A held gap or a different paragraph reading must not shift the region.
    const reopened=draft.read(id);
    ok(original===reopened.text && reopened.rows.length===page.lines.length,"mismatch");
    const used=selection(draft.current.editor.page(index),original,a,b);
    ok(used.from.line===from.line && used.from.index===from.index && used.to.line===to.line && used.to.index===to.index,"boundary");
    draft.capture={source:doc.data,mark:initial,fonts};
    let attempted=false;
    let prepared:{report:Report;objects:ChangeMark}|undefined;
    return {
      base:draft.revision,text:selected,
      async prepare(input:string) {
        same();
        ok(!attempted,"proposal");
        attempted=true;
        ok(typeof input==="string" && input.length<=8192,"limit");
        const text=typedText(input);
        const proposal=await draft.preview(draft.revision,[{op:"splice",id,from:a,to:b,expect:selected,text}]);
        same();
        ok(draft.read(id,proposal.target).text===original.slice(0,a)+text+original.slice(b),"scope");
        const pending=draft.pending;
        ok(pending?.objects && pending.objects.changes.size>0,"evidence");
        prepared={objects:pending.objects,report:pending.report};
        return {proposal,before:draft.bytes(),text};
      },
      accept(target:string,reviewed=false) {
        same();
        ok(prepared && prepared.report.target===target,"proposal");
        ok(reviewed===true || !prepared.report.notices.some(n=>n.severity==="warning"),"warning");
        const changes:Change[]=[],fresh=[];
        // New objects must be absent from the list replayed by setObject on
        // Redo. The editor's normal before/after marks own their lifetimes.
        for (const [num,entry] of prepared.objects.changes) {
          if (initial.changes.get(num)===entry) continue;
          if (!initial.changes.has(num) && !doc.entries.has(num)) {
            ok(entry.gen===0,"evidence");
            fresh.push({num,value:entry.value});
            continue;
          }
          const before=doc.getObject(num,entry.gen);
          ok(before!=null,"shared");
          changes.push({ref:new PdfRef(num,entry.gen),before,after:entry.value,font:true});
        }
        same();
        ok(changes.length,"evidence");
        try {
          for (const {num,value} of fresh.sort((a,b)=>a.num-b.num)) ok(doc.createObject(value).num===num,"shared");
          ok(doc.changeMark().next===prepared.objects.next,"shared");
          editor.apply(changes);
        } catch (e) {
          doc.restoreChanges(initial);
          throw e;
        }
        prepared=undefined;
        editor.commit(changes,{page:index,pins:[],composed:[]});
      },
    };
  }
  get revision() { return this.current.base; }
  get ids():string[] { return [...this.allowed.keys()]; }
  get canUndo() { return !!this.past.length; }
  get canRedo() { return !!this.future.length; }
  get encrypted() { return this.current.editor.doc.isEncrypted; }
  get permissions() {
    const doc=this.current.editor.doc;
    return {text:doc.mayModify,annotations:!doc.security || doc.security.allows(6)};
  }
  private page(id:string) { const page=this.allowed.get(id);ok(page,"scope");return page; }
  private reading(proposal?:string):Reading {
    if(proposal===undefined) return this.current;
    ok(this.pending && this.pending.report.target===proposal,"proposal");
    return this.pending.reading;
  }
  read(id:string,proposal?:string) {
    const editor=this.reading(proposal).editor;
    const p=readPage(editor,this.page(id));
    ok(!editor.doc.recovered,"damaged");
    return p;
  }
  math(id:string,span:{from:number;to:number}|{box:Box},proposal?:string):MathCopy {
    const editor=this.reading(proposal).editor;
    const body=this.read(id,proposal),n=body.page-1;
    if ("box" in span) {
      const {box}=span;
      const [l,b,r,t]=body.bounds;
      ok(Array.isArray(box) && box.length===4 && box.every(Number.isFinite) &&
        box[0]<box[2] && box[1]<box[3] && box[0]>=l && box[1]>=b && box[2]<=r && box[3]<=t,"scope");
      ok(!body.rows.some(row=>row.masked && row.bounds[0]<box[2] && row.bounds[2]>box[0] &&
        row.bounds[1]<box[3] && row.bounds[3]>box[1]),"scope");
      return copyMath(editor,n,{kind:"box",box});
    }
    ok(span.to>span.from,"boundary");
    const {from:anchor,to:focus}=selection(editor.page(n),body.text,span.from,span.to,false);
    return copyMath(editor,n,{kind:"text",anchor,focus});
  }
  bytes(proposal?:string) { return this.reading(proposal).bytes.slice(); }
  discard() { this.sequence++;this.pending=undefined; }

  async preview(base:string,operations:readonly OrdinaryOperation[]):Promise<OrdinaryPreview> {
    ok(base===this.revision,"stale");
    this.discard();
    const ticket=this.sequence;
    const ops=structuredClone(operations);
    const cfg=this.options;
    // Isolate every mutation, including glyph supplementation and delayed
    // line fitting. Throwing away an unsuccessful draft is the rollback.
    try {
      // For a live paper use the original object namespace and the exact
      // caller-owned mark. A rewrite can drop unreachable objects and thus
      // would not be a safe source of new object numbers for Undo/Redo.
      const doc=openDocument(this.capture?.source??this.current.bytes,cfg);
      if (this.capture) doc.restoreChanges(this.capture.mark);
      const editor=await start(doc);
      const plan=prepareActions(editor,this.allowed,ops,cfg);
      if(plan.edits) {ok(doc.mayModify,"permission");supply(editor,cfg);}
      const {notices,removed,expected}=await execute(editor,plan,!!cfg.similar,this.capture?.fonts);
      const pages=[...plan.plans.keys()].sort((a,b)=>a-b);
      checkShared(doc,new Set(pages),this.capture?.mark);
      let bytes:Uint8Array, audit:OrdinaryPreview["audit"];
      if (removed.length) {
        let r;
        try {r=rewriteAfterRemoval(doc,removed,{password:cfg.password,includeReviewCopy:true});}
        catch {throw new OrdinaryError("audit");}
        // Even metadata and shared title edits are edits. A page scope never
        // authorizes removing a string elsewhere behind the user's back.
        if(r.removed.length) {
          ok(cfg.pages==="all","scope");
          notices.push({code:"hidden-cleaned",severity:"warning"});
        }
        audit={status:r.status,removed:r.removed.length,visible:r.audit.visible.length,hidden:r.audit.hidden.length,
          unverified:r.audit.unverified.length,reasons:[...new Set(r.audit.unverified.map(x=>x.reason))]};
        if (r.status==="review") {
          notices.push({code:"review-removal",severity:"warning"});
          ok(r.reviewCopy,"audit");
          bytes=r.reviewCopy;
        } else bytes=r.bytes;
      } else bytes=doc.rewrite();
      ok(!doc.recovered && bytes.length<=maxBytes,"limit");
      const next=openDocument(bytes,cfg);
      ok(next.isEncrypted===doc.isEncrypted && next.getPages().length===editor.pageCount &&
        next.trailer.get("Prev")===undefined,"evidence");
      const reopened=await start(next);
      for (const [page,text] of expected) {
        const extra=plan.plans.get(page)!.items.map(a=>a.kind==="text"?a.text:"").join("");
        const after=readPage(reopened,page).text;
        if (extra) {
          // Inferred reading order of the added marks can differ. Do not let
          // disappearing letters or a blank insertion count as success.
          ok(sameCharacters(letters(after),letters(text)+letters(extra)),"evidence");
        } else if(after!==text) {
          ok(letters(after)===letters(text),"evidence");
          notices.push({code:"spacing",severity:"warning",page});
        }
      }
      ok(!next.recovered,"damaged");
      const target=await digest(bytes);
      ok(ticket===this.sequence && base===this.revision,"stale");
      ok(target!==base,"unchanged");
      const report={base,target,pages,notices,edits:plan.edits,additions:plan.additions,audit};
      this.pending={report,reading:{bytes,base:target,editor:reopened},...(this.capture && {objects:doc.changeMark()})};
      return {...structuredClone(report),bytes:bytes.slice()};
    } catch(e) { throw e instanceof OrdinaryError?e:new OrdinaryError("evidence"); }
  }

  commit(base:string,target:string,acceptWarnings=false) {
    ok(base===this.revision,"stale");
    const p=this.pending;
    ok(p && p.report.base===base && p.report.target===target,"proposal");
    ok(acceptWarnings===true || !p.report.notices.some(n=>n.severity==="warning"),"warning");
    this.discard();
    remember(this.past,this.current);this.current=p.reading;this.future.length=0;
    return this.revision;
  }
  history(base:string,direction:"undo"|"redo") {
    ok(base===this.revision,"stale");
    ok(!this.pending,"proposal");
    ok(direction==="undo" || direction==="redo");
    const [from,to]=direction==="undo"?[this.past,this.future]:[this.future,this.past];
    const version=from!.at(-1);ok(version,"history");
    // All accepted edits were opened on the same document, so the CMaps
    // have already been loaded. Recreate no UI-only empty line or cursor.
    const editor=new DocumentEditor(openDocument(version.bytes,this.options));
    this.discard();from!.pop();remember(to!,this.current);
    this.current={...version,editor};return this.revision;
  }
}
