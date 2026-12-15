import { useCallback,useEffect,useRef,useState,type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { Box } from "@pdf-editor/core";
import type { DocWorker } from "../edit/client";
import type { Candidate } from "../edit/paper-transfer";
import type { MarkCommand,MarkInput,MarkKind,Placement } from "../edit/page-marks";
import { Comparison,proof,warnings } from "../edit/SelectionTransfer";
import { Area,SelectedArea } from "../math/Area";
import { Icon,Tool,type SymbolName } from "../studio/Icon";
import { nonce } from "../studio/grant";
import type { PageGeometry } from "../view/PdfView";

const modes:[MarkKind,SymbolName,string][]=[
  ["text","paragraph","文字"],["image","image","画像"],["note","note","付箋"],
  ["highlight","edit","蛍光ペン"],["square","shape","四角"],
];
const label=(k:MarkKind)=>modes.find(m=>m[0]===k)![2];

type Fractions=[left:number,top:number,width:number,height:number];
const defaultBox:Fractions=[.42,.42,.27,.12];
function fromFractions(geometry:PageGeometry,cell:HTMLElement,[x,y,w,h]:Fractions):Box {
  const [a,b,c,d,e,f]=geometry.toView;
  const det=a*d-b*c;
  const u=(left:number,top:number)=>[(d*(left-e)-c*(top-f))/det,(a*(top-f)-b*(left-e))/det] as const;
  const p=u(x*cell.clientWidth,y*cell.clientHeight),q=u((x+w)*cell.clientWidth,(y+h)*cell.clientHeight);
  return [Math.min(p[0],q[0]),Math.min(p[1],q[1]),Math.max(p[0],q[0]),Math.max(p[1],q[1])];
}

function PlacementPad({page,geometry,finish}:{page:number;geometry:PageGeometry;finish:(box:Box)=>void}){
  const root=useRef<HTMLDivElement>(null);
  const [fraction,set]=useState<Fractions>(defaultBox);
  const [keyFrame,show]=useState(false);
  const loc=()=>{
    if(root.current)finish(fromFractions(geometry,root.current,fraction));
  };
  return <div ref={root} className="desk-placement" tabIndex={0}
    role="group" aria-label={(page+1)+"ページの書き足し位置。矢印で移動、Shiftと矢印で大きさ、Enterで決定。"}
    onFocus={()=>show(true)} onBlur={()=>show(false)}
    onKeyDown={e=>{
      if(e.nativeEvent.isComposing||e.keyCode===229||e.ctrlKey||e.altKey||e.metaKey)return;
      if(e.key==="Enter"){e.preventDefault();loc();return;}
      const x=e.key==="ArrowLeft"?-.035:e.key==="ArrowRight"?.035:0;
      const y=e.key==="ArrowUp"?-.035:e.key==="ArrowDown"?.035:0;
      if(x||y){
        e.preventDefault();
        const clamp=(value:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,value));
        set(([l,t,w,h])=>e.shiftKey?[l,t,clamp(w+x,.05,1-l),clamp(h+y,.05,1-t)]:
          [clamp(l+x,0,1-w),clamp(t+y,0,1-h),w,h]);
      }
    }}>
    {keyFrame&&root.current&&<SelectedArea geometry={geometry} box={fromFractions(geometry,root.current,fraction)}/>}
    <Area geometry={geometry} onFinish={finish}/>
  </div>;
}

interface Props{worker:DocWorker;password:string;at:Placement;close:()=>void}
function Review({worker,password,at,close}:Props){
  const modal=useRef<HTMLDialogElement>(null);
  const request=useRef("");
  const [text,setText]=useState("");
  const [size,setSize]=useState(12);
  const [file,setFile]=useState<File>();
  const [candidate,ready]=useState<{result:Candidate;preview:Awaited<ReturnType<typeof proof>>}>();
  const [waiting,busy]=useState(false);
  const [error,tell]=useState("");
  const hasText=at.kind==="text"||at.kind==="note";
  const send=<T,>(command:MarkCommand)=>worker.ask<T>(id=>({type:"pageMarks",id,command}));
  useEffect(()=>{
    const d=modal.current!;
    d.showModal();
    return ()=>{
      d.close();
      const key=request.current;request.current="";
      if(key)void send({action:"cancel",request:key}).catch(()=>{});
    };
  },[worker]);
  async function review(e:FormEvent){
    e.preventDefault();
    if(waiting||candidate)return;
    const input:MarkInput={text,file,size};
    const key=nonce();
    request.current=key;
    busy(true);tell("");
    try {
      const result=await send<Candidate>({action:"prepare",request:key,at,input,password});
      if(request.current!==key)return;
      const preview=await proof(result,password,at.rect);
      if(request.current===key)ready({result,preview});
    }catch(e){if(request.current===key)tell(e instanceof Error?e.message:"書き足せませんでした。");}
    finally {if(request.current===key)busy(false);}
  }
  async function finish(){
    if(!candidate||waiting)return;
    busy(true);
    try{
      await send({action:"accept",request:request.current,target:candidate.result.target});
      close();
    }catch(e){if(request.current)tell(e instanceof Error?e.message:"反映できませんでした。");}
    finally{busy(false);}
  }
  function revise(){
    const key=request.current;
    request.current="";
    if(key)void send({action:"cancel",request:key}).catch(()=>{});
    ready(undefined);tell("");
  }
  return createPortal(<dialog ref={modal} data-overlay="" className="selection-transfer"
    aria-labelledby="desk-mark-title" onCancel={e=>{e.preventDefault();close();}}>
    <div className="paper-top"><h2 id="desk-mark-title">{label(at.kind)}を書き足す</h2>
      <button type="button" onClick={close}>閉じる</button>
    </div>
    <p>{at.page+1}ページ · 指定した枠だけ</p>
    {error&&<p role="alert">{error}</p>}
    {!candidate&&<form onSubmit={e=>void review(e)}>
      {hasText&&<label>{at.kind==="note"?"付箋の内容":"入れる文字"}
        <textarea rows={4} value={text} disabled={waiting} onChange={e=>setText(e.target.value)} maxLength={8192}
          required placeholder={at.kind==="note"?"注釈としてPDFに残ります":"文字の大きさや行数が枠に収まることを確認します。"}/>
      </label>}
      {at.kind==="text"&&<label>文字の大きさ（pt）
        <input type="number" min={7} max={72} value={size} disabled={waiting} required
          onChange={e=>setSize(Number(e.target.value))}/>
      </label>}
      {at.kind==="image"&&<label>入れる画像（PNG・JPEG）
        <input type="file" accept="image/png,image/jpeg" disabled={waiting} required onChange={e=>setFile(e.target.files?.[0])}/>
        <small>縦横比を保って枠に収めます。画像はこの端末だけで読みます。</small>
      </label>}
      {at.kind==="highlight"||at.kind==="square"?<p>注釈を一つ追加します。元の文字や図は消しません。</p>:null}
      <div className="paper-actions">
        <button type="button" onClick={close}>やめる</button>
        <button type="submit" className="paper-main" disabled={waiting}>{waiting?"下見を準備中…":"書き足しを下見"}</button>
      </div>
    </form>}
    {candidate&&<>
      <Comparison preview={candidate.preview}/>
      {candidate.result.warnings.map(k=><p className="paper-warning" key={k}>{warnings[k]??"書き足す箇所を確認してください。"}</p>)}
      <p>{at.kind==="note"?"付箋のアイコンを追加します。内容はPDFの注釈に残ります。":"範囲を確認して反映します。保存は別です。"}</p>
      <div className="paper-actions">
        <button type="button" disabled={waiting} onClick={revise}>内容を直す</button>
        <button type="button" className="paper-main" disabled={waiting||!!error} onClick={()=>void finish()}>枠に書き足す</button>
      </div>
    </>}
  </dialog>,document.body);
}

export function usePaperMarks({worker,password,revision,disabled}:{worker:DocWorker;password:string;revision:number;disabled:boolean}){
  const [tool,choose]=useState<MarkKind>();
  const [place,setPlace]=useState<Placement>();
  const picker=useRef<HTMLDetailsElement>(null);
  const isFresh=place?.revision===revision;
  const close=()=>{choose(undefined);setPlace(undefined);};
  useEffect(()=>{
    if(!tool)return;
    const esc=(e:KeyboardEvent)=>{
      if(!place&&(e.key==="Escape")&&!e.isComposing){e.preventDefault();close();picker.current?.querySelector("summary")?.focus();}
    };
    window.addEventListener("keydown",esc);
    return ()=>window.removeEventListener("keydown",esc);
  },[tool,place]);
  useEffect(()=>{if(place&&!isFresh)close();},[place,isFresh]);

  const controls=<details className="desk-zoom desk-mark-tools" ref={picker}>
    <summary aria-label="書き足し" title="書き足し" aria-disabled={disabled} onClick={e=>{if(disabled)e.preventDefault();}}>
      <Icon name="add"/><span>書き足し</span>
    </summary>
    <div className="desk-zoom-choices">
      {modes.map(([k,icon,title])=><Tool key={k} icon={icon} onClick={()=>{
        choose(k);setPlace(undefined);
        if(picker.current)picker.current.open=false;
      }}>{title}を追加</Tool>)}
    </div>
  </details>;
  const guidance=tool&&!place&&<div className="desk-mark-help" role="status">
    <span>{label(tool)}の位置を紙面で囲んでください。</span>
    <Tool icon="close" onClick={close}>終了</Tool>
  </div>;
  const layer=useCallback((page:number,geometry:PageGeometry)=>{
    if(!tool||geometry.rendered!==revision)return null;
    return place?(place.page===page&&isFresh?<SelectedArea geometry={geometry} box={place.rect}/>:null):
      <PlacementPad key={page+":"+revision+":"+tool} page={page} geometry={geometry}
        finish={rect=>setPlace({page,rect,kind:tool,revision})}/>;
  },[tool,place,isFresh,revision]);
  return {active:!!tool,controls,guidance,layer,review:place&&isFresh?<Review worker={worker} password={password} at={place} close={close}/>:null};
}
