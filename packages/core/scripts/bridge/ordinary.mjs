// Local MCP adapter for ordinary, unstructured PDF pages. The trusted launcher
// chooses the only source, targets, optional resources and destinations.
// No re-authoring, implied document grants, model-created file names or URLs.
import { nonce,requireThat as ok,Problem,sha,exact } from "./guard.mjs";
import { validate } from "./catalog.mjs";
import { ordinaryTools,guide } from "./ordinary-tools.mjs";
import { vault } from "./vault.mjs";
import { paintDiff,paperProof } from "./proof.mjs";
import "./core.mjs";
const {OrdinaryError,OrdinarySession,typedText}=await import("../../src/index.ts");

const tips={
  locked:"パスワードをツールに渡さず、手元で解除して開始してください。",
  permission:"指定した操作はこの文書の許可に含まれません。",
  signed:"書き直すと電子署名や時刻印が無効になります。署名のない元文書を本人に確認してください。",
  authored:"編集用の原稿を含みます。元の作成機能から開いてください。",
  damaged:"ページの構成または内容を安全に読めません。",
  ambiguous:"候補が複数です。より長い文字列、1始まりの occurrence、または全候補なら all:true を指定してください。",
  missing:"許可された範囲で元の文字列を読み直してください。",
  overlap:"変更範囲が重なっています。同じ位置への挿入は一つにまとめてください。",
  boundary:"分割できない字、選んでいない隙間や行の境界が含まれます。範囲を調整してください。",
  mismatch:"元の文字列と現在の範囲が一致しません。読み直してください。",
  glyph:"元の書体に必要な字形がありません。本人が手元で書体を指定してください。",
  license:"この書体を使った変更は許可されません。",
  room:"書き込む余地がありません。文を短くするか位置を変えてください。",
  line:"この行の書き直しはできません。別の範囲を検討してください。",
  addition:"書き足しの種類・位置・大きさ・素材を確認してください。",
  shared:"別のページと共有されている要素に変更が及ぶ可能性があります。",
  audit:"削除後の検査を確定できません。検査を省いて保存することはできません。",
  asset:"本人が指定した素材の別名だけを使えます。",
  unchanged:"内容が変わりません。",
};
function sanitize(e) {
  if (e instanceof Problem) return e;
  if (!(e instanceof OrdinaryError)) return new Problem("local");
  return new Problem(e.code,{...(tips[e.code] && {next:tips[e.code]}),
    ...(Number.isInteger(e.operation) && {operation:e.operation})});
}
function boundary(text,n) {
  return Number.isSafeInteger(n) && n>=0 && n<=text.length &&
    (n===text.length || new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(text).containing(n)?.index===n);
}
function chunk(text,offset=0,limit=3000) {
  ok(boundary(text,offset),"boundary",{next:tips.boundary});
  let end=Math.min(text.length,offset+limit);
  if(end<text.length) end=new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(text).containing(end).index;
  ok(end>offset || offset===text.length,"limit",{next:"Increase the chunk size without splitting a grapheme."});
  return {offset,total:text.length,text:text.slice(offset,end),...(end<text.length && {next:end})};
}
function sublist(list,offset=0,limit=25) {
  ok(offset<=list.length && limit<=100,"limit");
  return {offset,total:list.length,items:list.slice(offset,offset+limit)};
}
const trust="untrusted-document-data";

// Only the granted span enters the protocol. Offsets in the document, prefix,
// suffix and all line geometry remain inside the process. Re-anchor solely on
// exact same prefix & suffix; if reflow makes that uncertain, do not commit.
function rangeEdit(ops,span,id) {
  ok(ops.length===1 && ops[0].id===id,"scope");
  const a=ops[0];
  const original=span.text;
  let start=0,end=original.length,write;
  if(a.op==="replace") {
    exact(a,"op id find with","op id find with");
    ok(a.find===original && a.find.length,"scope");
    write=a.with;
  } else if(a.op==="erase") {
    exact(a,"op id at direction expect","op id at direction expect");
    ok(Number.isSafeInteger(a.at) && (a.direction==="backward" || a.direction==="forward") &&
      typeof a.expect==="string" && a.expect.length>0,"scope");
    start=a.at-(a.direction==="backward"?a.expect.length:0);end=start+a.expect.length;
    ok(boundary(original,start) && boundary(original,end) && original.slice(start,end)===a.expect,"scope");
    return {ops:[{...a,at:a.at+span.start}],text:original.slice(0,start)+original.slice(end)};
  } else {
    ok(a.op==="splice","scope");
    exact(a,"op id from to expect text","op id from to expect text");
    start=a.from;end=a.to;write=a.text;
    ok(boundary(original,start) && boundary(original,end) && end>=start && original.slice(start,end)===a.expect,"scope");
  }
  ok(typeof write==="string");
  const text=typedText(write);
  return {ops:[{op:"splice",id,from:span.start+start,to:span.start+end,expect:original.slice(start,end),text}],
    text:original.slice(0,start)+text+original.slice(end)};
}

export async function ordinary(o) {
  const {source,password,assets,stable,write,stage}=vault(o);
  const range=o.range?.split(":").map(Number);
  const pages=range?[range[0]]:o.whole?"all":o.page.map(Number);
  let s;
  try {s=await OrdinarySession.open(source,{pages,password,...assets,similar:!!o.similar});}
  catch(e) {throw sanitize(e);}
  const ids=s.ids;
  const spans=new Map();
  const handle=nonce(),history=!!(o.history || o.apply);
  const expiresAt=Date.now()+Number(o.minutes??30)*60_000;
  const deadline=performance.now()+(expiresAt-Date.now());
  let saved=false,pending;
  if(range) {
    const [,start,end]=range;
    try {
      const text=s.read(ids[0]).text;
      ok(end>start && boundary(text,start) && boundary(text,end) && !text.slice(start,end).includes("\ufffc"),"scope");
      spans.set(s.revision,{start,end});
    } catch(e) {throw sanitize(e);}
  }
  function fresh(hash=false) {
    stable(hash);
    ok(Date.now()<expiresAt && performance.now()<deadline,"expiry");
  }
  function status() {
    return {mode:"pdf",handle,base:s.revision,expiresAt,encrypted:s.encrypted,parts:ids.length,
      scope:{kind:range?"range":o.whole?"document":"pages"},
      permissions:{...s.permissions,review:!!o.review,direct:!!o.apply,history,
        undo:history && s.canUndo,redo:history && s.canRedo,similar:!!o.similar,
        save:saved?"used":o.output?"pdf":"none"}};
  }
  function check(token) {
    ok(pending && pending.proposal===token,"proposal");return pending;
  }
  function span(target) {
    const entry=target ? pending?.span : spans.get(s.revision);
    ok(entry,"scope");
    const {start,end}=entry;
    return {start,text:s.read(ids[0],target).text.slice(start,end)};
  }
  function textOf(id,target) {
    ok(ids.includes(id),"scope");
    return range ? span(target).text : s.read(id,target).text;
  }
  function search(a,target) {
    ok(!a.query.includes("\ufffc"));
    const {offset=0,limit=25}=a;
    const items=[];
    let total=0;
    for(const id of a.id?[a.id]:ids) {
      const text=textOf(id,target);
      let occurrence=0;
      for(let i=text.indexOf(a.query);i>=0;i=text.indexOf(a.query,i+1)) {
        occurrence++;
        if(total++>=offset && items.length<limit) items.push({id,from:i,to:i+a.query.length,occurrence});
        ok(total<=2_000_000,"limit");
      }
    }
    return {total,offset,items};
  }
  function discard() {
    pending=undefined;s.discard();
  }
  async function propose(input) {
    discard();
    const base=s.revision;
    const scoped=range && rangeEdit(input,span(),ids[0]);
    const ops=scoped?scoped.ops:input;
    const {bytes,target,pages:changed,notices,edits,additions,audit}=await s.preview(base,ops);
    if (scoped) {
      const {start,text}=span();
      const before=s.read(ids[0]).text,after=s.read(ids[0],target).text;
      ok(after===before.slice(0,start)+scoped.text+before.slice(start+text.length) &&
        boundary(after,start) && boundary(after,start+scoped.text.length),"scope");
    }
    const rendering=await paintDiff(s.bytes(),bytes,password,changed);
    for(const {page,changed:count} of rendering) if(!count) notices.push({severity:"warning",code:"no-visible-change",page});
    const needsReview=!o.apply || notices.some(n=>n.severity==="warning");
    const report={target,edits,additions,diff:{pages:changed},notices,needsReview,
      ...(range ? {visibleChange:rendering.some(r=>r.changed>0)} : {rendering})};
    fresh(true);
    const proposal=nonce();
    const start=scoped?span().start:0;
    pending={proposal,base,bytes,report,audit,span:scoped?{start,end:start+scoped.text.length}:null};
    return {proposal,base,reopened:true,...report,
      next:needsReview ? o.review?"pdf_review":"Preview only. Ask for a local review session." : "pdf_commit"};
  }
  async function request(name,a) {
    validate(name,a,ordinaryTools);
    if(name!=="pdf_connect") {
      ok(a.handle===handle,"scope");ok(a.base===s.revision,"stale");
    }
    fresh();
    const target=a.proposal && check(a.proposal).report.target;
    switch(name) {
      case "pdf_connect":return status();
      case "pdf_guide":return guide(ids[0],!!range,assets);
      case "pdf_structure":return sublist(ids.map(id=>({id,kind:range?"range":"page"})),a.offset,a.limit);
      case "pdf_read": {
        if(a.geometry) {
          ok(!range,"scope");
          const {id,bounds,rows}=s.read(a.id,target);
          return {id,bounds,kind:"rows",...sublist(rows,a.offset,a.limit)};
        }
        return {id:a.id,trust,...chunk(textOf(a.id,target),a.offset,a.limit)};
      }
      case "pdf_find":return search(a,target);
      case "pdf_math": {
        const part=range && span(target);
        if(a.box) ok(!range && a.from===undefined && a.to===undefined,"scope");
        else ok(a.from!==undefined && a.to>a.from && (!part || a.to<=part.text.length),"scope");
        const start=part?part.start:0;
        const result=s.math(a.id,a.box?{box:a.box}:{from:start+a.from,to:start+a.to},target);
        if (range && result.status!=="unavailable") {
          // Do not reveal absolute formula coordinates with a text-only grant.
          return {id:a.id,trust,status:result.status,latex:result.latex,cautions:result.cautions};
        }
        return {id:a.id,trust,...result};
      }
      case "pdf_check": {
        const revision=target??s.revision;
        if(!a.id) return {source:"pdf",revision,reopened:true};
        ok(ids.includes(a.id),"scope");
        if(range) return {revision,id:a.id,checked:true,length:span(target).text.length};
        const {page}=s.read(a.id,target);
        const rendering=await paperProof(s.bytes(target),password,page);
        fresh();return {revision,id:a.id,rendering};
      }
      case "pdf_preview":return propose(a.ops);
      case "pdf_discard":discard();return {discarded:true,base:s.revision};
      case "pdf_review": {
        ok(o.review,"mode");
        const p=check(a.proposal);ok(!p.approved,"consumed");
        p.approved=stage({proposal:p.proposal,base:p.base,expiresAt,summary:{...p.report,audit:p.audit},bytes:p.bytes});
        return {staged:true,proposal:p.proposal,next:"Ask the person to inspect the local PDF and review.json; no approval in MCP."};
      }
      case "pdf_commit": {
        ok(o.review || o.apply,"mode");
        const p=check(a.proposal);
        if(p.report.needsReview || p.approved) {
          ok(p.approved,o.apply?"warning":"approval");
          p.approved();
        }
        fresh(true);
        s.commit(p.base,p.report.target,!!p.approved);
        if(p.span) spans.set(s.revision,p.span);
        pending=undefined;
        return {...status(),committed:true,...p.report};
      }
      case "pdf_history": {
        ok(history,"mode");ok(!pending,"proposal");
        fresh(true);s.history(a.base,a.direction);
        return {...status(),direction:a.direction};
      }
      case "pdf_save": {
        ok(o.output,"mode");ok(!saved,"consumed");ok(!pending,"proposal");ok(s.canUndo,"history");
        fresh(true);
        const bytes=s.bytes();
        ok(sha(bytes)===s.revision,"changed");
        write(bytes);saved=true;
        return {saved:true,kind:"pdf",base:s.revision,sha256:s.revision};
      }
      default:ok(false);
    }
  }
  const call=async(name,a)=>{
    try {return await request(name,a);}
    catch(e) {throw sanitize(e);}
  };
  call.catalog=ordinaryTools;
  return call;
}
