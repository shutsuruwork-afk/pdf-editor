import { addToPage, type AddedArea, type PageAddition } from "../add";
import { DocumentEditor, type EditResult } from "../edit/editor";
import { EditError } from "../edit/patch";
import type { TextRemoval } from "../privacy/report";
import { marker, readPage, selection } from "./page";
import { changePdfSelection, typedText } from "./selection";
import { OrdinaryError, requirePdf as ok, type OrdinaryMark, type OrdinaryNotice, type OrdinaryOperation, type OrdinaryOptions } from "./types";

function keys(o:object,allowed:string,required=allowed) {
  ok(o && typeof o==="object" && !Array.isArray(o));
  ok(Object.keys(o).every(k=>allowed.split(" ").includes(k)));
  ok(required.split(" ").every(k=>Object.hasOwn(o,k)));
}
function content(s:string) {
  ok(typeof s==="string" && s.length<=32_768 && !/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\ufffc\p{Cs}]/u.test(s));
  return typedText(s);
}
function data(table:OrdinaryOptions["images"],alias:string) {
  ok(typeof alias==="string" && !!table && Object.hasOwn(table,alias) && table[alias] instanceof Uint8Array,"asset");
  return table[alias]!;
}
function mark(item:OrdinaryMark,o:OrdinaryOptions): PageAddition {
  ok(item && typeof item==="object");
  const attrs=" color contents author";
  switch(item.kind) {
    case "text":
      keys(item,"kind x y size text font faceIndex lineHeight color","kind x y text size font");
      return {...item,text:content(item.text),font:data(o.fonts,item.font)};
    case "image": {
      keys(item,"kind x y width height asset fit","kind x y width height asset");
      const {asset,...rest}=item; return {...rest,bytes:data(o.images,asset)};
    }
    case "stroke": keys(item,"kind paths width color","kind paths width"); break;
    case "ink": keys(item,"kind paths width"+attrs,"kind paths"); break;
    case "line": keys(item,"kind from to width"+attrs,"kind from to"); break;
    case "highlight": keys(item,"kind rect opacity"+attrs,"kind rect"); break;
    case "square": keys(item,"kind rect width"+attrs,"kind rect"); break;
    case "note": keys(item,"kind x y size"+attrs,"kind x y contents"); break;
    default: throw new OrdinaryError("input");
  }
  if ("author" in item) content(item.author!);
  if ("contents" in item) content(item.contents!);
  return item;
}

type Splice={from:number;to:number;expect:string;text:string;erase?:-1|1;operation:number};
type Plan={page:number;edits:Splice[];items:PageAddition[];original:string};

export function prepareActions(editor:DocumentEditor, allowed:ReadonlyMap<string,number>,
    ops:readonly OrdinaryOperation[], options:OrdinaryOptions) {
  ok(Array.isArray(ops) && ops.length && ops.length<=100 && JSON.stringify(ops).length<=1_048_576,"limit");
  const plans=new Map<number,Plan>();
  let edits=0, additions=0, budget=128*1024;
  for(const [operation,op] of ops.entries()) try {
    ok(op && typeof op==="object");
    const p=allowed.get(op.id); ok(p,"scope");
    let plan=plans.get(p);
    if (!plan) {
      plan={page:p,edits:[],items:[],original:readPage(editor,p).text};
      plans.set(p,plan);
    }
    function push(start:number,expect:string,text:string,erase?:-1|1) {
      budget-=expect.length+text.length;
      ok(++edits<=100 && budget>=0,"limit");
      ok(expect!==text,"unchanged");
      plan!.edits.push({from:start,to:start+expect.length,expect,text,...(erase && {erase}),operation});
    }
    const v=plan.original;
    switch(op.op) {
      case "replace": {
        keys(op,"op id find with occurrence all","op id find with");
        ok(typeof op.find==="string" && op.find.length>0 && !op.find.includes(marker));
        ok((op.occurrence===undefined || (Number.isSafeInteger(op.occurrence) && op.occurrence>0)) &&
          (op.all===undefined || typeof op.all==="boolean") && !(op.all && op.occurrence!==undefined));
        const text=content(op.with);
        let found=0;
        for (let k=v.indexOf(op.find);k!==-1;k=v.indexOf(op.find,k+1)) {
          if (++found>1 && !op.all && op.occurrence===undefined) throw new OrdinaryError("ambiguous");
          if (op.all || (op.occurrence??1)===found) push(k,op.find,text);
          if (op.occurrence===found) break;
        }
        ok(found >= (op.occurrence??1),"missing");
        break;
      }
      case "erase": {
        keys(op,"op id at direction expect");
        ok(Number.isSafeInteger(op.at) && (op.direction==="backward" || op.direction==="forward"));
        ok(typeof op.expect==="string" && op.expect.length>0 && !op.expect.includes(marker));
        const from=op.at-(op.direction==="backward"?op.expect.length:0);
        ok(from>=0 && v.slice(from,from+op.expect.length)===op.expect,"mismatch");
        push(from,op.expect,"",op.direction==="backward"?-1:1);
        break;
      }
      case "splice": {
        keys(op,"op id from to expect text");
        ok(Number.isSafeInteger(op.from) && Number.isSafeInteger(op.to) && op.from>=0 && op.to>=op.from && op.to<=v.length,"boundary");
        ok(typeof op.expect==="string" && v.slice(op.from,op.to)===op.expect && !op.expect.includes(marker),"mismatch");
        push(op.from,op.expect,content(op.text));
        break;
      }
      case "add":
        keys(op,"op id item");
        plan.items.push(mark(op.item,options)); additions++;
        break;
      default:throw new OrdinaryError("input");
    }
  } catch(e) {
    throw new OrdinaryError(e instanceof OrdinaryError?e.code:"input",operation);
  }
  for (const {edits:list} of plans.values()) {
    list.sort((a,b)=>b.from-a.from || b.to-a.to);
    for(let i=1;i<list.length;i++) {
      const a=list[i-1]!,b=list[i]!;
      if(b.to>a.from || b.from===a.from) throw new OrdinaryError("overlap",b.operation);
    }
  }
  return {plans,edits,additions};
}

/**
 * Private to a local host, not a command it can receive through JSON. A
 * rejected edit writes nothing. Host fonts may be supplied to this detached
 * editor only. null stops, false retries an exact face, true permits a match.
 */
export type SelectionFonts=(editor:DocumentEditor,missing:EditResult,similar:boolean)=>Promise<boolean|null>;

export async function execute(editor:DocumentEditor,plan:ReturnType<typeof prepareActions>,similar:boolean,
    fonts?:SelectionFonts) {
  const notices:OrdinaryNotice[]=[], removed:TextRemoval[]=[],areas:AddedArea[]=[];
  const expected=new Map<number,string>();
  const warn=(page:number,code:OrdinaryNotice["code"],severity:OrdinaryNotice["severity"]="warning")=>{
    if(!notices.some(n=>n.code===code && n.page===page)) notices.push({code,page,severity});
  };
  for (const {page,edits,original} of plan.plans.values()) {
    let v=original;
    for (const {operation,from,to,expect,text,erase} of edits) try {
      const current=editor.page(page-1);
      const view=readPage(editor,page);
      ok(view.text.slice(0,to)===v.slice(0,to),"mismatch");
      const targets=selection(current,view.text,from,to);
      const input=erase ? {at:erase===-1?targets.to:targets.from,erase} : {...targets,text};
      let allowSimilar=similar;
      let r=changePdfSelection(current,input,allowSimilar);
      for(let i=0;fonts && !r.changed && r.rejected.length && i<12;i++) {
        const retry=await fonts(editor,r,allowSimilar);
        if(retry===null)break;
        allowSimilar=retry;
        r=changePdfSelection(editor.page(page-1),input,allowSimilar);
      }
      ok(!r.refused,r.refused==="room"?"room":"line");
      ok(r.rejected.length===0,"glyph");
      ok(r.changed,"unchanged");
      if (r.similar?.length) warn(page,"similar");
      else if (r.supplied?.length) warn(page,"supplement","info");
      if (r.added || r.sent || r.scattered || r.held || r.open || r.overlap || r.outside) warn(page,"reflow");
      if (/[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(text)) warn(page,"invisible");
      if (expect.replace(/[\s\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu,"")) {
        removed.push({page:page-1,text:expect});
      }
      v=v.slice(0,from)+text+v.slice(to);
      // Backspace/Delete may join a line or erase a whole glyph cluster. The host
      // authorizes only the exact exposed unit, never an inferred neighbour.
      if (erase) ok(readPage(editor,page).text===v,"mismatch");
    } catch(e) {
      throw new OrdinaryError(e instanceof OrdinaryError?e.code:e instanceof EditError?"line":"evidence",operation);
    }
    expected.set(page,v);
  }
  // Resolve all ranges against the unchanged paper. Never target text which
  // an earlier command has just inserted or a shifted page's inferred offset.
  for (const {page,items} of plan.plans.values()) {
    if (!items.length) continue;
    const prior=readPage(editor,page);
    const result=addToPage(editor.doc,page-1,items);
    if (!result.ok) throw new OrdinaryError(result.reason==="permission" ? "permission"
      : result.reason==="license" ? "license" : result.reason==="glyph" ? "glyph" : "addition");
    areas.push(...result.areas);
    for (const a of result.areas) {
      if (a.warning) warn(page,"annotation-overlap");
      // An overlay may cover existing content but is never redaction.
      if (["image","stroke","text","ink"].includes(a.kind)) {
        const [x,y,r,t]=a.bounds;
        if (prior.rows.some(({bounds:[l,b,u,v]})=>r>l && t>b && x<u && y<v)) warn(page,"coverage");
      }
    }
  }
  return {notices,removed,expected,areas};
}
