import { useEffect, useMemo, useState } from "react";
import { schema, share, type Grant, type Scope } from "./grant";
import { Field, Scalar, Tick, type Props } from "./Fields";
import { Icon, Tool } from "./Icon";
import { problem } from "./protocol";

function scopeName(scope:Scope) {
  switch(scope.kind) {
    case "selection": return "選んだ"+scope.ids.length+"項目";
    case "range": return "選んだ文字のみ";
    case "area": return scope.box.page+"ページの指定枠";
    case "document": return "文書全体";
  }
}
function note(scope:Scope) {
  switch(scope.kind) {
    case "document": return "全文の編集・追加・並び替え・削除と、用紙や書式の変更を含みます。";
    case "selection": return "選んだ項目の変更・削除と、その後への追加ができます。後続の改ページが変わることがあります。";
    case "range": return "この箇所だけを置き換えます。同じ言葉が数か所あっても、他の箇所は対象外です。";
    case "area": return "渡すのは枠の座標だけです。既存の内容は含みません。枠内への新規追加に限ります。";
  }
}
function save(text:string) {
  const url=URL.createObjectURL(new Blob([text],{type:"application/json"}));
  const a=document.createElement("a");
  a.download="pdf-editor-request.json";
  a.href=url;
  document.body.append(a);
  try {a.click();} finally {a.remove();setTimeout(()=>URL.revokeObjectURL(url),60_000);}
}

function Active({studio,s,g}:{g:Grant}&Props) {
  const [input,setInput]=useState("");
  const [time,tick]=useState(Date.now);
  const [fallback,show]=useState(false);
  const current=s.current!;
  const text=useMemo(()=>{
    const {request,base,expiresAt,mode}=g;
    return JSON.stringify({schema,request,base,expiresAt,mode,...share(current,g.scope)});
  },[current,g]);
  useEffect(()=>{
    const timer=window.setInterval(()=>tick(Date.now()),1000);
    return ()=>clearInterval(timer);
  },[]);
  const sec=Math.max(0,Math.ceil((g.expiresAt-time)/1000));
  const open=()=>studio.get().grant===g&&Date.now()<g.expiresAt;
  async function copy() {
    if(!open())return;
    try {await navigator.clipboard.writeText(text);if(open())studio.say("依頼をコピーしました。連携先にだけ渡してください。");}
    catch {show(true);}
  }
  async function read(file:File) {
    try {
      if(file.size>1_048_576) throw problem("提案ファイルは 1 MiB 以内です。");
      const v=await file.text();if(open())setInput(v);
    } catch(e){ if(open())studio.warn(e); }
  }
  function receive(){
    if (!open())return;
    try {void studio.submit(g,JSON.parse(input));}
    catch {studio.warn(problem("提案の形式が違います。","json","依頼ではなく、返信の JSON を貼り付けてください。"));}
  }
  return <div className="folio-fields">
    <div className={"folio-grant "+g.mode}>
      <div className="folio-between"><strong>{g.mode==="apply"?"直接反映を許可中":"下見のみ許可中"}</strong>
        <span><Icon name="clock" size={15}/> {Math.floor(sec/60)}:{String(sec%60).padStart(2,"0")}</span>
      </div>
      <p>{scopeName(g.scope)} ・ あと1回</p>
      <Tool icon="close" onClick={()=>studio.revoke("連携を終了しました。")}>許可を取り消す</Tool>
    </div>
    <p>このタブの連携口を開きました。外部に送信はしません。別のツールを使う場合だけ、依頼を手渡します。</p>
    <div className="folio-two">
      <Tool icon="copy" onClick={()=>void copy()} disabled={!sec}>依頼をコピー</Tool>
      <Tool icon="save" onClick={()=>{if(open())save(text);}} disabled={!sec}>依頼を保存</Tool>
    </div>
    {fallback&&<Field label="依頼を選んでコピー"><textarea readOnly value={text} rows={4} onFocus={e=>e.target.select()}/></Field>}
    <small>依頼には選択内容を含みます。コピーや保存したファイルは、許可が切れても残ります。</small>
    <Field label="返信を貼り付ける"><textarea rows={5} spellCheck={false} maxLength={1_048_576}
      placeholder="提案 JSON" className="folio-code" value={input} onChange={e=>setInput(e.target.value)}/></Field>
    <Field label="または返信ファイルを選ぶ"><input type="file" accept=".json,application/json" onChange={e=>{
      const file=e.target.files?.[0];e.target.value="";if(file)void read(file);
    }}/></Field>
    <Tool className="primary" icon="change" onClick={receive} disabled={!input.trim()||!!s.busy||!sec}>
      {g.mode==="apply"?"検査して直接反映":"提案を下見"}
    </Tool>
  </div>;
}

function Coordinates({studio,s}:Props){
  const {width,height,margin}=s.current!.layout.sheet;
  const [box,setBox]=useState(s.area??{
    x:margin[3],y:margin[0],page:s.page,width:Math.floor(width-margin[1]-margin[3]),
    height:Math.floor((height-margin[0]-margin[2])/4),
  });
  return <details className="folio-more">
    <summary>数値で枠を指定する</summary>
    <form className="folio-fields" onSubmit={e=>{ e.preventDefault();studio.rectangle(box,true); }}>
      <small>用紙の左上からの距離です。用紙は {width} × {height} pt です。</small>
      <Scalar label="対象ページ" unit="ページ" step={1} min={1} max={s.current!.layout.pages}
        value={box.page} change={page=>setBox({...box,page})}/>
      <div className="folio-two">
        <Scalar label="左から" max={width} value={box.x} change={x=>setBox({...box,x})}/>
        <Scalar label="上から" max={height} value={box.y} change={y=>setBox({...box,y})}/>
        <Scalar label="枠の幅" min={10} max={width} value={box.width} change={width=>setBox({...box,width})}/>
        <Scalar label="枠の高さ" min={9} max={height} value={box.height} change={height=>setBox({...box,height})}/>
      </div>
      <Tool type="submit" icon="focus" disabled={!!s.busy}>この枠を選ぶ</Tool>
    </form>
  </details>;
}

function Request({studio,s}:Props){
  const [full,setFull]=useState(false);
  const [direct,setDirect]=useState(false);
  const [confirmed,confirmDirect]=useState(false);
  const narrow=studio.scope();
  const scope=full?{kind:"document" as const}:narrow;
  const current=s.current!;
  let expose="",ok=false;
  if(scope) {
    try {
      expose=JSON.stringify(share(current,scope),null,2);
      ok=true;
    } catch {
      expose="ここは指定できません。文字を選び直してください。";
    }
  }
  return <div className="folio-fields">
    <p>連携先に渡す場所を選びます。許可するまでは、提案の受け口を開きません。</p>
    {narrow?.kind!=="document" && <Field label="対象">
      <select value={full?"all":"part"} onChange={e=>{setFull(e.target.value==="all");setDirect(false);confirmDirect(false);}}>
        <option value="part">{narrow?scopeName(narrow):"項目を選んでください"}</option>
        <option value="all">文書全体</option>
      </select>
    </Field>}
    {scope&&<>
      {narrow?.kind==="document"&&<b>白紙から作成 ・ 文書全体</b>}
      <div className="folio-exposure">
        {scope.kind==="range"&&<blockquote>{current.model.blocks.filter(b=>b.id===scope.id)
          .map(b=>("text" in b?b.text.slice(scope.from,scope.to):""))}</blockquote>}
        {scope.kind==="selection"&&<ul>{scope.ids.slice(0,8).map(id=>
          <li key={id}>{current.layout.parts.find(p=>p.id===id)?.preview || id}</li>)}
          {scope.ids.length>8&&<li>ほか{scope.ids.length-8}件</li>}</ul>}
        {scope.kind==="area"&&<p>{scope.box.width} × {scope.box.height} pt</p>}
        <p>{note(scope)}</p>
        <details><summary>渡す内容を確認</summary>
          <pre>{expose}</pre><small>このほか、文書の版・依頼番号・有効期限・反映方法を付けます。</small>
        </details>
      </div>
    </>}
    {current.model.blocks.length>1&&<Tool icon="check" disabled={!!s.busy} onClick={()=>studio.pickMany(!s.multiple)}>
      {s.multiple?"複数選択を終える":"紙面で複数選択"}</Tool>}
    <Tool icon="mark" disabled={!!s.busy} onClick={()=>studio.mark()}>用紙に枠を描いて指定</Tool>
    <Coordinates key={s.page} studio={studio} s={s}/>
    <fieldset className="folio-mode"><legend>受け取り方</legend>
      <label><input type="radio" name="method" checked={!direct} onChange={()=>{setDirect(false);confirmDirect(false);}}/>
        <span><b>下見してから反映</b><small>差分を確認して自分で採用</small></span></label>
      <label><input type="radio" name="method" checked={direct} onChange={()=>setDirect(true)}/>
        <span><b>1回だけ直接反映</b><small>検査後にそのまま変更。取り消し可</small></span></label>
    </fieldset>
    {scope&&direct&&<div className="folio-caution"><Tick value={confirmed} change={confirmDirect}
      label={scopeName(scope)+"の変更を事前確認なしで許可する"}/>
      <small>注意事項が見つかれば、必ず下見で止まります。</small>
    </div>}
    <p className="folio-note"><Icon name="lock" size={16}/>このタブのみ・5分以内・1回。PDF 本体や画像ファイルは渡しません。保存は手動です。</p>
    <Tool icon="lock" className="primary" disabled={!scope||!ok||!!s.busy||(direct&&!confirmed)}
      onClick={()=>{if(scope)studio.allow(scope,direct?"apply":"preview");}}>{direct?"直接反映を許可":"下見を許可"}</Tool>
    <details><summary>ローカル連携のしくみ</summary>
      <small>許可すると、同じタブで動く連携ツールが対象を読めます。外部の AI サービスには接続しません。信頼できるツールだけを使ってください。</small>
      <pre>{"window.pdfEditorProposal.read()\nwindow.pdfEditorProposal.propose(packet)"}</pre>
      <small>選択や版が変わると無効になります。再読み込み後に許可は残りません。</small>
    </details>
  </div>;
}

export function AgentPanel(props:Props) {
  const {s}=props;
  return <div className="folio-agent">
    <h2><Icon name="change"/>AI と編集</h2>
    {s.grant?<Active {...props} g={s.grant} key={s.grant.request}/>:<Request {...props} key={s.editEpoch}/>}
  </div>;
}
