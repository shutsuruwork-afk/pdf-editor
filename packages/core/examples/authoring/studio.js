import {getDocument,PDFWorker,VerbosityLevel} from "pdfjs-dist/build/pdf.mjs";

const $ = id => document.getElementById(id);
const assets=JSON.parse($("assets").textContent);
$("assets").remove();
$("licenses").textContent=assets.licenses.join("\n\n");
const bytes=b64=>{
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(b64);
  const s=atob(b64), out=new Uint8Array(s.length);
  for (let i=0;i<s.length;i++) out[i]=s.charCodeAt(i);
  return out;
};
function worker(code) {
  const url=URL.createObjectURL(new Blob([bytes(code)],{type:"text/javascript"}));
  // file:// is an opaque origin: module workers cannot fetch blob: imports.
  // Both scripts are self-contained classic workers with no importScripts calls.
  const w=new Worker(url);
  const revoke=()=>URL.revokeObjectURL(url);
  w.addEventListener("message",revoke,{once:true});
  w.addEventListener("error",revoke,{once:true});
  return w;
}
const engine=worker(assets.engine);
const viewer=PDFWorker.create({port:worker(assets.viewer)});
const requests=new Map();
let seq=0;
function call(action,args={}) {
  return new Promise((resolve,reject)=>{
    const id=++seq;
    requests.set(id,{resolve,reject});
    const transfer=action==="start"&&args.fonts?Object.values(args.fonts).map(v=>v.buffer):[];
    try { engine.postMessage({seq:id,action,...args},transfer); }
    catch(e){ requests.delete(id);reject(e); }
  });
}
engine.onmessage=({data:reply})=>{
  const p=requests.get(reply.seq);
  requests.delete(reply.seq);
  if (p) reply.ok?p.resolve(reply.value):p.reject(reply.issue);
};
engine.onerror=e=>{
  for(const x of requests.values()) x.reject(Error(e.message||'処理用 Worker を起動できません。'));
  requests.clear();
};
const sample={title:"まちの観察会",paper:{header:"まちの観察会　／　週末の記録",footer:"{page} / {pages}"},
  styles:{heading:{font:"serif",color:"#134344",after:20},intro:{padding:14,fill:"#e9f3ed",size:12}},
  blocks:[
    {kind:"heading",id:"title",text:"雨上がりの散歩道"},
    {kind:"paragraph",id:"intro",text:"水たまりに映る空を記録します。受付は朝9時から。",style:"intro"},
    {kind:"list",id:"plan",ordered:true,items:["橋のたもとで集合","川沿いの遊歩道で観察","気づいたことを持ち寄る"]},
    {kind:"table",id:"items",columns:[{id:"thing",label:"持ち物"},{id:"count",label:"数量"}],
      rows:[{id:"book",cells:{thing:"観察ノート",count:"1冊"}},{id:"pen",cells:{thing:"鉛筆",count:"2本"}}]},
  ]};
const names={heading:"見出し",paragraph:"段落",list:"箇条書き",equation:"数式",image:"画像",
  table:"表",shape:"図形",contents:"目次",break:"改ページ"};
let current, pending, page=1, selected, dirty=false, typing=false, tab="text", busy=false;
let queue=Promise.resolve();
let committing=false;
// A download being requested is not proof that it reached disk. Keep the
// guard until the user deliberately switches documents. No data goes into
// storage, beacons, or unload handlers, including unapproved proposals.
window.addEventListener("beforeunload",event=>{
  if (!(typing || pending || dirty || committing)) return;
  event.preventDefault();
  event.returnValue=true;
});
const display=()=>pending?.candidate??current;
function say(text,error=false) {
  $("message").textContent=text;
  $("message").className=error?"error":"";
}
function controls() {
  const locked=!current||busy, fixed=locked||!!pending;
  $("wait").textContent=busy?"処理中…":"";
  for (const id of ["new","sample","open","save","publish","verify","part","kind","body","json","propose","example","text-tab","ops-tab"]) $(id).disabled=fixed;
  for (const id of ["accept","cancel","ack"]) $(id).disabled=locked;
  $("undo").disabled=fixed||!current.canUndo;
  $("redo").disabled=fixed||!current.canRedo;
  $("prev").disabled=locked||page<=1;
  $("next").disabled=locked||page>=display().layout.pages;
  $("approve").hidden=!pending;
  $("editing").hidden=!!pending;
  if (!pending) {
    $("payload").textContent="";
    $("diff").replaceChildren();
    $("batch").open=false;
  }
  $("kind").disabled=fixed||!!selected;
  const editable=["paragraph","heading","equation"].includes(selected?.kind);
  $("body").disabled=fixed||(selected?!editable:$("kind").value==="break");
  $("propose").disabled=fixed||(tab==="text"&&selected&&!editable);
  if (current) {
    $("count").textContent=page+" / "+display().layout.pages;
    $("version").textContent=(pending?"下見 ":"版 ")+display().revision.slice(0,8);
  }
}
function describe(issue) {
  return [issue.page?issue.page+"ページ":"",issue.id,"",issue.message,issue.next].filter(Boolean).join("  ");
}
function run(f) {
  const next=async()=>{
    busy=true; controls();
    try { return {ok:true,value:await f()}; }
    catch (e) {
      const issue=e?.severity ? e : {severity:"reject",code:"local",message:e?.message??String(e),next:"入力を確認してください。"};
      say(describe(issue),true);
      return {ok:false,issue};
    } finally {busy=false;controls();}
  };
  queue=queue.then(next,next);
  return queue;
}
function chooseTab(key) {
  tab=key;
  for (const name of ["text","ops"]) {
    $(name+"-tab").setAttribute("aria-pressed",String(key===name));
    $(name+"-panel").hidden=key!==name;
  }
  controls();
}
function locate() {
  const candidate=display().layout.parts.find(p=>p.id===selected?.id);
  const f=candidate?.fragments.find(b=>b.page===page);
  const {width,height}=display().layout.sheet;
  $("guide").hidden=!f || !f.height;
  if (f) Object.assign($("guide").style,{
    left:f.x/width*100+"%",top:f.y/height*100+"%",width:f.width/width*100+"%",height:f.height/height*100+"%"});
}
async function draw() {
  const shown=display();
  page=Math.max(1,Math.min(shown.layout.pages,page));
  const requested=page;
  const task=getDocument({data:shown.pdf.slice(), worker:viewer,verbosity:VerbosityLevel.ERRORS,
    useSystemFonts:false,useWasm:false,useWorkerFetch:false,isEvalSupported:false,stopAtErrors:true});
  try {
    const pdf=await task.promise;
    const p=await pdf.getPage(requested);
    const vp=p.getViewport({scale:Math.min(2,2600/Math.max(shown.layout.sheet.width,shown.layout.sheet.height))});
    const surface=document.createElement("canvas");
    surface.width=Math.ceil(vp.width); surface.height=Math.ceil(vp.height);
    await p.render({canvas:surface,canvasContext:surface.getContext("2d"),viewport:vp}).promise;
    const target=$("canvas");
    target.width=surface.width;target.height=surface.height;
    target.getContext("2d").drawImage(surface,0,0);
    target.dataset.revision=shown.revision;
    target.dataset.page=String(requested);
    locate();
  } catch(e) {
    // A stale picture must never impersonate a failed render.
    $("canvas").width=0; $("canvas").dataset.revision="";
    $("guide").hidden=true;
    throw e;
  } finally { await task.destroy(); }
}
async function select(id,go=true) {
  selected=id?await call("read",{id}):null;
  $("part").value=id||"";
  const part=current.layout.parts.find(p=>p.id===id);
  $("position").textContent=part ? part.id+"  /  "+part.fragments.map(f=>f.page).join(", ")+"ページ":"";
  const kind=selected?.kind??"paragraph";
  $("kind").value=["paragraph","heading","equation","break"].includes(kind)?kind:"";
  $("body").value=selected?.text??selected?.latex??"";
  if (part&&go) page=part.fragments[0].page;
  if (go) await draw(); else locate();
}
function hint() {
  $("json").value=JSON.stringify([{op:"insert",block:{kind:"paragraph",text:"注記をここに書きます。"}}],null,2);
}
async function show(result,id="",first=false) {
  current=result;pending=null;typing=false;
  $("part").replaceChildren(new Option("末尾に追加",""),...result.layout.parts.map(p=>
    new Option(names[p.kind]+" / "+p.id+"　"+p.preview.slice(0,30),p.id)));
  if (first) page=1;
  else if (result.diff?.pages.length) page=result.diff.pages[0];
  hint();
  await select(result.layout.parts.some(p=>p.id===id)?id:"",false);
  await draw();
}
function warnings(r) { return r.layout.notices.map(describe).join("\n"); }
function revision(result) {
  const {pdf,...publicPart}=result;
  return structuredClone(publicPart);
}
function confirmLeave() { return !(dirty||typing||pending)||confirm("変更がこのタブにあります。必要な版の保存を確認して、別の文書を開きますか？"); }
async function start(input) {
  if (!confirmLeave()) return;
  const opened=await call("start",input);
  dirty=false;chooseTab("text");
  await show(opened,"",true);
  say(warnings(opened)|| (opened.layout.parts.length?"部品を選んで直せます。":"白紙です。文章を入力するか「見本」を開いてください。"));
}
function blocked(message="下見を反映するか取り消してください。") {
  throw {severity:"reject",code:"pending",message,next:"編集中の内容を先に確認してください。"};
}
const summary=delta=>Object.entries({inserted:"追加",removed:"削除",changed:"変更",moved:"移動",reflowed:"再組版",settings:"設定",pages:"対象ページ"})
  .flatMap(([k,title])=>delta[k].length?[title+"： "+delta[k].join("、")]:[]);
async function preview(batch) {
  if (pending) blocked();
  const candidate=await call("preview",{batch});
  pending={batch,candidate,previousPage:page};
  $("ack").checked=false;
  $("consent").hidden=!candidate.layout.notices.some(n=>n.severity==="warning");
  $("diff").replaceChildren(...summary(candidate.diff).map(line=>{
    const el=document.createElement("li"); el.textContent=line; return el;
  }));
  const labels=layout=>new Map([...layout.parts,...layout.fields].map(p=>[p.id,p.preview]));
  const before=labels(current.layout),after=labels(candidate.layout);
  const ids=[...new Set([...before.keys(),...after.keys()])].filter(k=>before.get(k)!==after.get(k));
  for (const id of ids.slice(0,6)) {
    const el=document.createElement("li");
    el.className="sample";
    el.textContent=id+"\n"+(before.get(id)??"なし")+" → "+(after.get(id)??"なし");
    $("diff").append(el);
  }
  $("payload").textContent=JSON.stringify(batch.ops,null,2);
  page=candidate.diff.pages[0]??page;
  await draw();
  say(warnings(candidate)||"表示中の変更を確認してください。");
  return revision(candidate);
}
async function commit(action,args) {
  if (pending && (action!=="apply" || JSON.stringify(pending.batch)!==JSON.stringify(args.batch))) blocked();
  let result;
  committing=true;
  try {
    result=await call(action,args);
    dirty=true;
  } finally { committing=false; }
  await show(result,result.diff.inserted.at(-1)??selected?.id);
  say([action==="apply"?"反映しました。":action==="undo"?"元に戻しました。":"やり直しました。",warnings(result)].filter(Boolean).join("\n"));
  return revision(result);
}
async function cancel() {
  if (!pending) return;
  page=pending.previousPage; pending=null;
  await draw(); say("下見を取り消しました。原稿は変わっていません。");
}
function ops() {
  if(tab==="ops") return JSON.parse($("json").value);
  const kind=$("kind").value;
  const fields=kind==="break"?{}:kind==="equation"?{latex:$("body").value}:{text:$("body").value};
  if (selected) return [{op:"update",id:selected.id,fields}];
  return [{op:"insert",block:{kind,...fields}}];
}
$("prev").onclick=()=>run(()=>{page--;return draw();});
$("next").onclick=()=>run(()=>{page++;return draw();});
$("new").onclick=()=>run(()=>start({draft:{blocks:[]}}));
$("sample").onclick=()=>run(()=>start({draft:sample}));
$("open").onchange=()=>{
  const file=$("open").files[0]; $("open").value="";
  if(file) run(async()=>{
    if(file.size>128*1024*1024) throw Error("この検証例で開くファイルは128MiBまでです。");
    await start(file.name.toLowerCase().endsWith(".json")?{draft:JSON.parse(await file.text())}:{file:new Uint8Array(await file.arrayBuffer())});
  });
};
for(const id of ["undo","redo"]) $(id).onclick=()=>run(()=>{
  if (typing&&!confirm("未反映の入力を破棄しますか？")) return;
  return commit(id,{base:current.revision});
});
$("verify").onclick=()=>run(async()=>{
  const r=await call("verify");
  say("再読み込み一致。全"+r.layout.pages+"ページの枠に重なり・はみ出しなし。\n"+warnings(r));
});
for(const id of ["save","publish"]) $(id).onclick=()=>run(async()=>{
  if (pending||typing) blocked("未反映の変更があります。");
  const result=await call(id);
  const a=document.createElement("a");
  a.download=(id==="save"?"編集用":"配布用")+".pdf";
  a.href=URL.createObjectURL(new Blob([result.pdf],{type:"application/pdf"}));
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),30000);
  say("ダウンロードを開始しました。保存先を確認してください。");
});
function pick(id,go) {
  if (typing&&!confirm("未反映の入力を破棄しますか？")) { $("part").value=selected?.id??"";return; }
  typing=false;chooseTab("text");hint();return select(id,go);
}
$("part").onchange=()=>run(()=>pick($("part").value,true));
$("canvas").onclick=e=>{
  if (busy||pending) return;
  const area=$("canvas").getBoundingClientRect(), sheet=current.layout.sheet;
  const x=(e.clientX-area.left)/area.width*sheet.width, y=(e.clientY-area.top)/area.height*sheet.height;
  run(async()=>{ const id=await call("hit",{page,x,y}); if(id) await pick(id,false); });
};
$("kind").onchange=controls;
for (const id of ["body","json"]) $(id).oninput=()=>{ typing=true; };
$("example").onclick=()=>{if (!typing||confirm("入力した操作の配列を例に替えますか？")) hint();};
for(const tab of ["ops","text"]) $(tab+"-tab").onclick=()=>{
  if (typing && !confirm("未反映の入力を破棄しますか？")) return;
  run(async()=>{typing=false;hint();await select(selected?.id??"",false);chooseTab(tab);});
};
$("propose").onclick=()=>run(()=>preview({base:current.revision,ops:ops()}));
$("accept").onclick=()=>run(()=>commit("apply",{batch:pending.batch,acceptWarnings:$("ack").checked}));
$("cancel").onclick=()=>run(cancel);

// Explicit calls inside this tab only. No postMessage listener, file handles, network
// or automatic forwarding of text. Mutations require the revision the caller saw.
function local(change,f) {
  return run(()=>{
    if (change && typing) blocked("画面に未反映の入力があります。");
    return f();
  });
}
const api={
  inspect:()=>local(false,()=>call("inspect")), verify:()=>local(false,()=>call("verify")),
  read:id=>local(false,()=>call("read",{id})), copyText:id=>local(false,()=>call("copy",{id})),
  find:query=>local(false,()=>call("find",{query})),
  measure:(block,width)=>local(false,()=>call("measure",{block,width})),
  hit:(page,x,y)=>local(false,()=>call("hit",{page,x,y})),
  preview:batch=>{const b=structuredClone(batch);return local(true,()=>preview(b));},
  apply:batch=>{const b=structuredClone(batch);return local(true,()=>commit("apply",{batch:b}));},
  undo:base=>local(true,()=>commit("undo",{base})), redo:base=>local(true,()=>commit("redo",{base})),
};
const fonts=Object.fromEntries(Object.entries(assets.fonts).map(([k,s])=>[k,bytes(s)]));
for (const name of Object.keys(assets)) delete assets[name];
const first=await run(()=>start({fonts,draft:{blocks:[]}}));
if (first.ok) Object.defineProperty(window,"localAuthor",{value:Object.freeze(api)});
