import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DocWorker, SessionClient } from "./client";
import type { Snapshot, Selection } from "./session";
import type { Box } from "@pdf-editor/core";
import type { Packet, Candidate, Command } from "./paper-transfer";
import { nonce } from "../studio/grant";
import { samePosition } from "./lines";
import "./selection-transfer.css";

type Props={worker:DocWorker;password:string;session:SessionClient|null;snapshot:Snapshot};
type Anchor={revision:number;selection:Selection;text:string};

export function SelectionTransfer({worker,password,session,snapshot}:Props) {
  const [source,setSource]=useState<Anchor>();
  const {selection,revision}=snapshot;
  function open() {
    if(!session || !selection)return;
    const text=session.selectedText();
    if(!text.trim())return session.notify("依頼したい文字を選んでください。");
    if(text.length>8192)return session.notify("依頼する文は8,192文字以内で選んでください。");
    setSource({revision,selection,text});
  }
  // Keep the control in the toolbar when inactive: drawing a selection must
  // not move the paper, especially in a narrow, wrapped toolbar.
  const anchor=source?.selection;
  const here=selection && anchor && revision===source.revision && selection.page===anchor.page &&
    samePosition(selection.anchor,anchor.anchor) && samePosition(selection.focus,anchor.focus);
  useEffect(()=>{if (source && !here)setSource(undefined);},[source,here]);
  return <>
    <button type="button" className="desk-ai" aria-haspopup="dialog" onMouseDown={e=>e.preventDefault()} onClick={open}
      disabled={!session || !!snapshot.readOnly || !selection || samePosition(selection.anchor,selection.focus)}>選択をAIへ</button>
    {source && here && createPortal(<Review worker={worker} password={password} anchor={source}
      close={()=>setSource(undefined)}/>,document.body)}
  </>;
}

function download(text:string) {
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([text],{type:"application/json"}));
  a.download="selection-request.json";
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),10000);
}

// Use the same PDF renderer as the main paper. Only local pixels cross from
// here to the two preview canvases. They never enter a proposal or response.
async function draw(bytes:Uint8Array,n:number,password:string) {
  const pdf=await import("../view/pdfjs");
  const handle=pdf.open(bytes,password);
  try {
    const page=await (await handle.promise).getPage(n);
    const {width,height}=page.getViewport({scale:1});
    const viewport=page.getViewport({scale:Math.min(2,1850/Math.max(width,height))});
    const canvas=document.createElement("canvas");
    canvas.width=Math.ceil(viewport.width);
    canvas.height=Math.ceil(viewport.height);
    if (!canvas.width || !canvas.height || canvas.width*canvas.height>1851**2)throw Error("範囲を描けません。");
    await page.render({canvas,viewport}).promise;
    page.cleanup();
    return {canvas,matrix:viewport.transform};
  } finally {await handle.destroy();}
}
export async function proof(p:Candidate,password:string,within?:Box) {
  const {canvas:a,matrix:m}=await draw(p.before,p.page,password);
  const {canvas:b}=await draw(p.after,p.page,password);
  const {width:w,height:h}=a;
  if(w!==b.width || h!==b.height)throw Error("用紙の大きさが変わるため、反映しません。");
  const pixels=(c:HTMLCanvasElement)=>new Uint32Array(c.getContext("2d")!.getImageData(0,0,w,h).data.buffer);
  const left=pixels(a),right=pixels(b);
  let x=w,y=h,r=-1,t=-1;
  for(let n=0;n<left.length;n++){
    if(left[n]===right[n])continue;
    const i=n%w,j=Math.floor(n/w);
    x=Math.min(i,x);y=Math.min(j,y);r=Math.max(r,i);t=Math.max(t,j);
  }
  if(r<0)throw Error("画面に変化がないので、変更を見送ります。");
  if(within){
    const [l,d,h,t]=within;
    const points=[l,h].flatMap(x=>[d,t].map(y=>[m[0]!*x+m[2]!*y+m[4]!,m[1]!*x+m[3]!*y+m[5]!]));
    const X=points.map(p=>p[0]!),Y=points.map(p=>p[1]!);
    // Rounding and edge antialiasing by the renderer may consume 2 pixels.
    if(x<Math.floor(Math.min(...X))-2||r>Math.ceil(Math.max(...X))+2||
      y<Math.floor(Math.min(...Y))-2||t>Math.ceil(Math.max(...Y))+2)
      throw Error("指定した枠の外にも画面の差があるため、書き足しません。");
  }
  // Keep a short phrase readable in context. On a wider page only the area
  // around the changed pixels needs to be shown; no neighbouring pixels
  // are sent to a tool.
  const pad=Math.max(36,Math.ceil((448-(r-x+1))/2));
  x=Math.max(x-pad,0);y=Math.max(y-26,0);r=Math.min(w,r+pad+1);t=Math.min(h,t+27);
  if(x<40)x=0;
  if(w-r<40)r=w;
  function crop(c:HTMLCanvasElement) {
    const out=document.createElement("canvas");
    out.width=r-x;out.height=t-y;
    out.getContext("2d")!.drawImage(c,x,y,r-x,t-y,0,0,r-x,t-y);
    return out;
  }
  return {before:crop(a),after:crop(b)};
}

type Proof=Awaited<ReturnType<typeof proof>>;
export function Comparison({preview}:{preview:Proof}) {
  const before=useRef<HTMLDivElement>(null),after=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    before.current?.replaceChildren(preview.before);
    after.current?.replaceChildren(preview.after);
  },[preview]);
  return <div className="paper-compare" aria-label="PDFの変更箇所">
    <figure><figcaption>変更前</figcaption><div ref={before}/></figure>
    <figure><figcaption>変更後</figcaption><div ref={after}/></figure>
  </div>;
}
export const warnings:Record<string,string>={
  "annotation-overlap":"先にある注釈と重なっています。書き足すものが見えるか確かめてください。",
  coverage:"書き足すものが元の文字に重なります。置き直すことができ、元の文字は消えません。",
  "review-removal":"同じ文がほかにもあるか、消した文字の残りを確認しきれません。墨消しには使えません。",
  reflow:"行の組み直しで、周りの位置も変わります。",
  similar:"似た書体を使った箇所があります。",
  invisible:"見えない記号を含みます。文字とその順を確認してください。",
};

type ReviewProps={worker:DocWorker;password:string;anchor:Anchor;close:()=>void};
function Review({worker,password,anchor,close}:ReviewProps) {
  const dialog=useRef<HTMLDialogElement>(null);
  const current=useRef("");
  const reading=useRef(0);
  const [direct,allow]=useState(false);
  const [permitLocal,permit]=useState(false);
  const [packet,show]=useState<Packet>();
  const [review,showReview]=useState<{preview:Proof;text:string;target:string;warnings:string[]}>();
  const [raw,setRaw]=useState("");
  const [error,problem]=useState("");
  const [notice,say]=useState("");
  const [busy,wait]=useState(false);
  const [failed,stop]=useState(false);
  const send=<T,>(command:Command)=>worker.ask<T>(id=>({type:"paperTransfer",id,command}));
  useEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    return ()=>{
      node.close();
      if(current.current)void send({action:"cancel",request:current.current}).catch(()=>{});
      current.current="";
    };
  },[worker]);
  useEffect(()=>{
    if(!packet)return;
    const timer=setTimeout(()=>{
      problem("5分経ったため、この依頼は失効しました。");
      stop(true);
    },Math.max(0,packet.expiresAt-Date.now()));
    return ()=>clearTimeout(timer);
  },[packet]);
  useEffect(()=>{
    if (packet || failed) dialog.current?.querySelector<HTMLElement>("#transfer-title")?.focus();
  },[packet,review,failed]);
  const wire=packet && JSON.stringify(packet);
  async function attempt(action:()=>Promise<void>) {
    if(busy || failed)return;
    wait(true);problem("");say("");
    try {await action();}
    catch(e){stop(true);problem(e instanceof Error ? e.message : "変更できませんでした。");}
    finally {wait(false);}
  }
  function issue() {
    const request=nonce();
    current.current=request;
    const {selection,revision,text}=anchor;
    void attempt(async()=>{
      const packet=await send<Packet>({action:"issue",revision,selection,request,password,permitLocal,mode:direct?"apply":"preview"});
      if(packet.blocks[0].text!==text)throw Error("選択した文字を確認できません。選び直してください。");
      show(packet);
    });
  }
  async function apply(target:string,manual:boolean) {
    if(!current.current)return;
    await send({action:"accept",request:current.current,target,manual});
    close();
  }
  function check() {
    void attempt(async()=>{
      const change=await send<Candidate>({action:"prepare",request:current.current,raw});
      if(!current.current)return;
      const preview=await proof(change,password);
      if(!current.current)return;
      if(!change.manual && !change.warnings.length)return apply(change.target,false);
      showReview({preview,text:change.text,target:change.target,warnings:change.warnings});
      setRaw("");
    });
  }
  const active=packet && !review && !failed;
  return <dialog ref={dialog} className="selection-transfer" aria-labelledby="transfer-title" data-overlay=""
    onCancel={e=>{e.preventDefault();close();}} onKeyDown={e=>{
      if((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==="s")e.preventDefault();
      e.stopPropagation();
    }}>
    <div className="paper-top"><h2 id="transfer-title" tabIndex={-1}>{review?"提案の確認":"選択した文字をAIへ"}</h2>
      <button type="button" onClick={close} aria-label="依頼を閉じる">閉じる</button></div>
    <p>{anchor.selection.page+1}ページ · 選んだ1か所のみ</p>
    <blockquote><bdi>{anchor.text}</bdi></blockquote>
    {review && <>
      <p>置き換える文</p><blockquote><bdi>{review.text||"（削除）"}</bdi></blockquote>
      <Comparison preview={review.preview}/>
      {review.warnings.map(w=><p className="paper-warning" key={w}>{warnings[w]??"変更箇所を確認してください。"}</p>)}
      <p>反映したあとは「元に戻す」で取り消せます。保存は別です。</p>
      <button type="button" className="paper-main" disabled={busy||failed} onClick={()=>void attempt(()=>apply(review.target,true))}>確認して反映</button>
    </>}
    {!packet && !failed && <>
      <p>依頼用のJSONに入れるのは、この文字と受け渡し用の番号だけです。PDFや前後の文は渡しません。自動送信はありません。</p>
      <label className="paper-direct"><input type="checkbox" checked={direct} disabled={busy} onChange={e=>allow(e.target.checked)}/>
        警告がなければ、読み込んだ提案を確認なしで反映</label>
      {typeof (globalThis as {queryLocalFonts?:unknown}).queryLocalFonts==="function" &&
        <label className="paper-direct"><input type="checkbox" checked={permitLocal} disabled={busy}
          onChange={e=>permit(e.target.checked)}/>足りない字は、この端末にある同じ書体も探す</label>}
      <p>この文書の今回だけ。5分間有効です。保存は別です。</p>
      <button type="button" className="paper-main" disabled={busy} onClick={issue}>依頼を用意</button>
    </>}
    {active && wire && <>
      <p>手元のAIに依頼を渡して、返ってきたJSONを読み込みます。5分以内に1回だけ使えます。</p>
      <div className="paper-actions">
        <button type="button" onClick={()=>download(wire)}>依頼をダウンロード</button>
        <button type="button" onClick={async()=>{
          try{await navigator.clipboard.writeText(wire);say("依頼をコピーしました。");}
          catch{say("コピーできない場合はダウンロードを使ってください。");}
        }}>依頼をコピー</button>
      </div>
      <label>提案のファイル<input type="file" accept=".json,application/json" disabled={busy} onChange={async e=>{
        const seq=++reading.current;
        const file=e.currentTarget.files?.[0];
        if(!file)return;
        setRaw("");say("");
        if(file.size>180000)return say("180 KB までの提案を選んでください。");
        try {
          const json=new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
          if(seq===reading.current)setRaw(json);
        } catch {if(seq===reading.current)say("ファイルの中身を読めません。");}
      }}/></label>
      <label>または提案のJSONを貼り付け<textarea value={raw} readOnly={busy} maxLength={180000} rows={3}
        autoCapitalize="off" spellCheck={false} autoComplete="off" onChange={e=>{++reading.current;setRaw(e.target.value);}}/></label>
      <button type="button" className="paper-main" disabled={busy || !raw.trim()} onClick={check}>{direct?"検査して反映":"提案を下見"}</button>
    </>}
    {(busy||notice) && <p role="status">{busy?"確認しています…":notice}</p>}
    {error && <p role="alert" className="paper-warning">{error}</p>}
  </dialog>;
}

/** A human's literal replacement uses the same two real PDF renders and the
 * same worker proof, without handing out a proposal or granting access. */
export function LocalPaperReview({worker,password,anchor,text,close}:ReviewProps&{text:string}){
  const ref=useRef<HTMLDialogElement>(null);
  const [result,show]=useState<{candidate:Candidate;preview:Proof}>();
  const [error,problem]=useState("");
  const [applying,apply]=useState(false);
  const request=useRef("");
  const send=<T,>(command:Command)=>worker.ask<T>(id=>({type:"paperTransfer",id,command}));
  useEffect(()=>{
    const node=ref.current!;
    node.showModal();
    const key=nonce();
    request.current=key;
    void(async()=>{
      try{
        await send({action:"issue",local:true,mode:"preview",request:key,revision:anchor.revision,
          selection:anchor.selection,password,permitLocal:false});
        if(request.current!==key)return;
        const candidate=await send<Candidate>({action:"prepareLocal",request:key,text});
        if(request.current!==key)return;
        const preview=await proof(candidate,password);
        if(request.current===key)show({candidate,preview});
      }catch(e){if(request.current===key)problem(e instanceof Error?e.message:"下見できませんでした。");}
    })();
    return ()=>{
      node.close();request.current="";
      void send({action:"cancel",request:key}).catch(()=>{});
    };
  },[worker,password,anchor,text]);
  async function finish(){
    if(!result||applying)return;
    apply(true);
    try{
      await send({action:"accept",request:request.current,target:result.candidate.target,manual:true});
      close();
    }catch(e){if(request.current)problem(e instanceof Error?e.message:"反映できませんでした。");}
    finally{apply(false);}
  }
  return createPortal(<dialog ref={ref} className="selection-transfer" data-overlay=""
    aria-labelledby="local-paper-title" onCancel={e=>{e.preventDefault();close();}}>
    <div className="paper-top"><h2 id="local-paper-title">置換の下見</h2>
      <button type="button" onClick={close}>閉じる</button></div>
    <p>{anchor.selection.page+1}ページ · 選んだ1か所のみ</p>
    <blockquote><bdi>{anchor.text}</bdi></blockquote>
    <p>置き換える文</p>
    <blockquote><bdi>{result?.candidate.text||text||"（削除）"}</bdi></blockquote>
    {result && <>
      <Comparison preview={result.preview}/>
      {result.candidate.warnings.map(w=><p className="paper-warning" key={w}>{warnings[w]??"変更箇所を確認してください。"}</p>)}
    </>}
    {error?<p role="alert">{error}</p>:!result&&<p role="status">保存するPDFを作り、見え方を確認しています…</p>}
    <div className="paper-actions">
      <button type="button" onClick={close}>反映せずに閉じる</button>
      <button type="button" className="paper-main" onClick={()=>void finish()} disabled={!result||!!error||applying}>この1か所を反映</button>
    </div>
  </dialog>,document.body);
}
