import { requireThat as ok, Problem, nonce, sha } from "./guard.mjs";
import { authoring } from "./core.mjs";
import { vault } from "./vault.mjs";
import { schema,uiInput,visible,summary,readPart,search,restrict,validateUi } from "./policy.mjs";
import { validate,guide } from "./catalog.mjs";
import { localTools,controls,expand,privateChange } from "./controls.mjs";
import { prove } from "./proof.mjs";

const tips={
  locked:"暗号化された文書は作成用の原稿として開けません。",
  glyph:"この書体には必要な文字がありません。手元の書体と対象の文字を確認してください。",
  lines:"文字量を減らすか、段落・表を分けてください。",
  overlap:"同じ場所を使う要素があります。固定枠の位置・大きさを見直してください。",
  outside:"領域の外に出ます。位置、余白、文章量またはページ上限を見直してください。",
  width:"幅を広げるか、文字を小さくするか、内容を分けてください。",
  ambiguous:"候補は複数です。文字列を長くするか、部品内すべてなら all:true を指定してください。",
  missing:"許可した部品内で対象を確認してください。",
  unchanged:"前と同じ内容です。",
  duplicate:"発行済みの名前です。別名にするか、自動発番を使ってください。",
  style:"使える書式名を確認してください。全文許可なら先に書式を定義できます。",
  asset:"登録済みの素材を手元で確認してください。",
  shaping:"対応する文字または書体が必要です。",
  hidden:"非表示の記述に変更が及びます。本人に確認を依頼してください。",
  "hidden-reference":"削除した文字が参照名にもあります。参照先を含め、手元で点検してください。",
};
// Core errors are never relayed verbatim: they may name a private part, path,
// document string or missing glyph outside the authorized range.
function value(result,allowed) {
  if (result.ok) return result.value;
  const {code,operation,id,other,page}=result.issue;
  const safe=/^[a-z][a-z0-9-]{0,40}$/.test(code) ? code : "input";
  throw new Problem(safe,{
    ...(tips[safe] && {next:tips[safe]}),
    ...(Number.isInteger(operation) && {operation}),
    ...(allowed?.has(id) && {id}),...(allowed?.has(other) && {other}),
    ...(Number.isInteger(page) && (!allowed || allowed.has(id)) && {page}),
  });
}
const active=blocks=>new Set(blocks.map(b=>b.id));
const info=(blocks,v)=>visible(v.model(),v.inspect().layout,blocks);

export async function workspace(o) {
  if (o.pdf) return (await import("./ordinary.mjs")).ordinary(o);
  const {assets,source,stable,stage,write}=vault(o);
  const ui=o.ui ? uiInput(source) : null;
  const mode=ui ? "handoff" : o.blank ? "blank" : "authored";
  const handle=nonce();
  const history=!!(o.apply || o.history);
  const expiresAt=ui?.expiresAt ?? Date.now()+Number(o.minutes??30)*60_000;
  const deadline=performance.now()+(expiresAt-Date.now());
  const authorized=o.only && new Set(o.only);
  const scope=ui?.scope ?? (authorized ? {kind:"selection"} : {kind:"document"});
  const AuthorSession=ui ? null : await authoring();
  const s=ui ? null : value(o.blank ? AuthorSession.create({blocks:[]},assets) : AuthorSession.open(source,assets));
  let blocks=ui?.blocks ?? info(authorized,s);
  if (authorized) ok(blocks.length===authorized.size,"scope");
  let pending, sent=false, saved=false;
  const base=()=>ui?.base ?? s.revision;
  const status=()=>({handle,base:base(),expiresAt,mode,
    scope:scope.kind==="area" ? scope : {kind:scope.kind},
    parts:blocks.length,...(!ui && !authorized && {pages:s.inspect().layout.pages}),
    permissions:{review:!!o.review,direct:!!o.apply,
      save:saved ? "used" : o.publish ? "publish" : o.editable ? "editable" : "none",
      ...(ui ? {reply:o.reply?"file":"packet",uiMode:ui.mode} : {history,undo:history && s.canUndo,redo:history && s.canRedo})},
  });
  function fresh(rehash=false) {
    ok(!sent,"consumed");
    ok(Date.now()<expiresAt && performance.now()<deadline,"expiry");
    stable(rehash);
  }
  const check=p=>{ ok(pending && p===pending.proposal,"proposal");return pending;};
  const deliver=(a,allowed,before)=>{
    const {diff,layout}=a;
    const ids=key=>diff[key].filter(k=>allowed.has(k));
    const notices=layout.notices.map(n=>({
      code:n.code,severity:n.severity,...(allowed.has(n.id) && {id:n.id}),
    }));
    return {target:a.revision,
      diff:{inserted:ids("inserted"),removed:ids("removed"),changed:ids("changed"),moved:ids("moved"),
        reflowed:ids("reflowed"),...(authorized ? {
          // Generated page numbers and headers may change even when
          // no other named block has moved. Confirm those changes too.
          outsideReflow:layout.pages!==before.pages || layout.scale!==before.scale ||
            diff.reflowed.some(k=>!allowed.has(k)),
        } : {pages:diff.pages,settings:diff.settings})},
      notices:notices.slice(0,30),noticeCount:notices.length,
      ...(!authorized && {pages:layout.pages,scale:layout.scale})};
  };
  const review=(ops)=>{
    pending=undefined;
    restrict(ops,scope,blocks,assets.images,!!o.descriptions,!ui);
    const proposal=nonce();
    const batch={base:base(),ops};
    if (ui) {
      validateUi(ops,ui);
      fresh();
      pending={proposal,batch};
      return {proposal,base:base(),layoutChecked:false,needsUI:true,operations:ops.length,
        next:"Return once with pdf_reply. The originating UI must still verify scope, version, layout and consent."};
    }
    const allowed=active(blocks);
    const expanded=expand(ops,s,allowed);
    batch.ops=expanded.ops;
    const change=value(s.preview(batch),allowed);
    const {diff,layout,pdf}=change;
    if (authorized) {
      ok(diff.settings.every(k=>k==="styles" && expanded.localStyle) && [...diff.changed,...diff.removed,...diff.moved].every(k=>allowed.has(k)),"scope");
      ok(!layout.notices.some(n=>n.code==="hidden-cleaned" && !allowed.has(n.id)),"scope");
    }
    for (const k of diff.inserted) allowed.add(k);
    const proof=value(AuthorSession.open(pdf,{fonts:assets.fonts}),allowed);
    const candidate=info(authorized ? allowed : null,proof);
    const report=deliver(change,allowed,s.inspect().layout);
    // Screen readers use these fields even when the printed page is identical.
    const local=privateChange(s,proof,!!o.descriptions);
    const description=local.length>0;
    if (description) report.descriptionChanged=true;
    const needsReview=!o.apply || description || layout.notices.some(n=>n.severity==="warning" || n.code==="hidden-cleaned"
      || n.code==="visible-copy") || !!report.diff.outsideReflow;
    fresh();
    pending={proposal,batch,bytes:pdf,candidate,proof,report,needsReview,local};
    return {proposal,base:base(),layoutChecked:true,...report,needsReview,
      next:needsReview ? o.review ? "pdf_review" : "Preview only; human approval path not enabled." : "pdf_commit"};
  };
  function commit(a) {
    const p=check(a.proposal);
    ok(!ui && (o.review || o.apply),"mode");
    if (p.needsReview || p.approved) {
      ok(p.approved,o.apply?"warning":"approval");
      p.approved();
    }
    fresh(true);
    const changed=value(s.apply(p.batch,{acceptWarnings:!!p.approved}),active(blocks));
    // AuthorSession commits its exact cached preview, including file identifiers.
    ok(changed.revision===p.report.target,"changed");
    for (const k of changed.diff.inserted) authorized?.add(k);
    blocks=p.candidate; pending=undefined;
    return {...status(),committed:true,...p.report};
  }
  async function call(name,a) {
    validate(name,a,call.catalog);
    if (name!=="pdf_connect") {
      ok(a.handle===handle,"scope");
      ok(a.base===base(),"stale");
    }
    fresh();
    const data=()=> {
      if (!a.proposal) return blocks;
      ok(!ui,"mode"); return check(a.proposal).candidate;
    };
    switch (name) {
      case "pdf_connect": return status();
      case "pdf_guide": {
        const available=guide(scope,mode,assets.fonts);
        const aliases=Object.keys(assets.images);
        if (aliases.length) available.image={aliases,example:{op:"insert",...(authorized && {after:blocks[0]?.id}),
          block:{kind:"image",asset:aliases[0],alt:"手元で選んだ図",width:160}},
          update:"update.fields.asset takes the same aliases. No local paths or image bytes."};
        if (o.descriptions) available.descriptions="Set alt on images or label on shapes. Changes require review.";
        if (!ui) {
          available.controls={
            format:{op:"format",id:"intro",fields:{size:18,color:"#045599"}},
            duplicate:{op:"duplicate",id:"intro"},
            rule:"pdf_format reads appearance. Format isolates that ID. Duplicate a current unedited part without pin or ID; not contents. pdf_find details:true gives exact locations.",
            fonts:Object.keys(assets.fonts),
            ...(!authorized && {folios:"Use replace on @header or @footer. Omit id in pdf_format to inspect the paper."}),
            ...(!authorized && o.descriptions && {replaceAll:"With all:true omit id to include all parts, descriptors and folios. Changes to descriptions require review."}),
          };
        }
        return available;
      }
      case "pdf_structure": return summary(data(),a);
      case "pdf_read": return {trust:"untrusted-document-data",...readPart(data(),a)};
      case "pdf_format": {
        const allowed=active(data());
        return controls(a.proposal?pending.proof:s,a,allowed,authorized,o,assets);
      }
      case "pdf_find": {
        const parts=data();
        if (!a.details) return search(parts,a);
        const allowed=active(parts),current=a.proposal?pending.proof:s;
        const hits=value(current.findDetails(a.query),allowed).filter(hit=>
          (allowed.has(hit.id) || (!authorized && hit.id.startsWith("@"))) &&
          (hit.field!=="hidden" || o.descriptions));
        const {offset=0,limit=25}=a;
        return {trust:"untrusted-document-data",total:hits.length,offset,items:hits.slice(offset,offset+limit)};
      }
      case "pdf_preview": return review(a.ops);
      case "pdf_discard": check(a.proposal);pending=undefined;return {discarded:true,base:base()};
      case "pdf_measure":
        ok(!ui && ["paragraph","heading","shape","equation","table","list","image","break","contents"].includes(a.block.kind),"mode");
        if (a.block.kind==="image") ok(typeof a.block.asset==="string" && Object.hasOwn(assets.images,a.block.asset),"scope");
        if (a.block.kind==="contents") ok(!authorized,"scope");
        if (authorized) ok(!Object.hasOwn(a.block,"style"),"scope");
        return {measure:value(s.measure(a.block,a.width),active(blocks))};
      case "pdf_check": {
        ok(!ui,"mode");
        const parts=data();
        if (!a.proposal) value(s.verify(),active(blocks));
        const answer={source:"authored",reopened:true,revision:a.proposal ? pending.report.target : base()};
        if (a.id===undefined) {ok(a.fragment===undefined);return answer;}
        const part=parts.find(b=>b.id===a.id);
        ok(part,"scope");const frame=part.fragments[a.fragment??0];
        ok(frame && part.kind!=="break");
        const rendering=await prove(a.proposal?pending.bytes:s.save(),frame);
        fresh();
        return {...answer,id:a.id,fragment:a.fragment??0,rendering};
      }
      case "pdf_review": {
        ok(!ui && o.review,"mode");
        const p=check(a.proposal);
        ok(!p.approved,"consumed");
        p.approved=stage({proposal:a.proposal,base:base(),expiresAt,summary:p.local.length?{...p.report,descriptions:p.local}:p.report,bytes:p.bytes});
        return {staged:true,proposal:a.proposal,next:"Ask the person to check the local preview and approve outside MCP."};
      }
      case "pdf_commit": return commit(a);
      case "pdf_history": {
        ok(!ui && history,"mode");ok(!pending,"proposal");
        const allowed=active(blocks),before=s.inspect().layout;
        const change=value(s[a.direction](base()),allowed);
        blocks=info(authorized,s);
        for (const b of blocks) allowed.add(b.id);
        return {...status(),direction:a.direction,...deliver(change,allowed,before)};
      }
      case "pdf_save": {
        ok(!ui && (o.editable || o.publish),"mode");
        ok(!saved,"consumed");ok(!pending,"proposal");
        ok(s.canUndo,"history");
        value(s.verify(),active(blocks));
        const bytes=o.publish ? value(s.publish(),active(blocks)) : s.save();
        fresh(); write(bytes);saved=true;
        return {saved:true,kind:o.publish?"publish":"editable",base:base(),sha256:sha(bytes)};
      }
      case "pdf_reply": {
        ok(ui,"mode");
        const p=check(a.proposal);
        const reply={schema,request:ui.request,base:base(),ops:p.batch.ops};
        const wire=JSON.stringify(reply);
        ok(Buffer.byteLength(wire)<=1024*1024,"limit");
        fresh(true);
        if (o.reply) write(wire);
        sent=true;pending=undefined;
        return o.reply ? {exported:true,applied:false,needsUI:true} : reply;
      }
      default: ok(false);
    }
  }
  if (!ui) call.catalog=localTools;
  return call;
}
