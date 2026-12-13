import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import type { AuthorBox } from "@pdf-editor/core";
import { Icon, Tool } from "./Icon";
import { shown, title, viewKey, type Studio, type View } from "./studio";
import type { Visible } from "./protocol";

/** Never stretch an old revision over a newly loaded page. pdf.js receives
 * exactly the worker's verified bytes; selection and marks are HTML overlays. */
function Rendered({doc,page,studio}:{doc:Visible;page:number;studio:Studio}) {
  const canvas=useRef<HTMLCanvasElement>(null);
  const [state,setState]=useState<"loading"|"ready"|"error">("loading");
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    let ended=false;
    let destroy: (()=>Promise<void>) | undefined;
    let cancel: (()=>void) | undefined;
    setState("loading");
    void (async()=>{
      try {
        const pdfjs=await import("../view/pdfjs");
        if (ended) return;
        const open=pdfjs.open(doc.pdf,"");
        destroy=open.destroy;
        const file=await open.promise;
        if (ended) return;
        if (file.numPages!==doc.layout.pages) throw Error();
        const p=await file.getPage(page);
        if (ended) return;
        const {width,height}=doc.layout.sheet;
        const vp=p.getViewport({scale:Math.min(2.5,3040/Math.max(width,height))});
        const image=document.createElement("canvas");
        image.width=Math.ceil(vp.width);image.height=Math.ceil(vp.height);
        const task=p.render({canvas:image,viewport:vp});
        cancel=()=>task.cancel();
        await task.promise;
        cancel=undefined;
        if (ended || !canvas.current) return;
        const target=canvas.current;
        target.width=image.width;target.height=image.height;
        target.getContext("2d")!.drawImage(image,0,0);
        setState("ready");
        studio.painted(viewKey(doc.revision,page));
      } catch {
        if (!ended) setState("error");
      } finally {
        await destroy?.().catch(()=>{});
        destroy=undefined;
      }
    })();
    return ()=>{ended=true;cancel?.();const stop=destroy;destroy=undefined;void stop?.().catch(()=>{});};
  },[doc.revision,page,studio,attempt]);
  return <>
    <canvas ref={canvas} data-revision={state==="ready"?doc.revision:undefined} data-sheet={page} aria-label={"原稿の"+page+"ページ"} />
    {state==="loading"&&<div className="folio-cover-state" role="status">ページを描画中…</div>}
    {state==="error"&&<div className="folio-cover-state" role="alert">ページを表示できません。<Tool onClick={()=>retry(attempt+1)}>再試行</Tool></div>}
  </>;
}

type Position = {x:number;y:number};
const clip=(n:number,max:number)=>Math.max(0,Math.min(n,max));
const frame=(a:Position,b:Position,page:number):AuthorBox=>({
  x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(a.x-b.x),height:Math.abs(a.y-b.y),page,
});
function position(box:AuthorBox,w:number,h:number) {
  return {left:100*box.x/w+"%",width:100*box.width/w+"%",top:100*box.y/h+"%",height:100*box.height/h+"%"};
}

function Sheet({studio,s,doc}:{studio:Studio;s:View;doc:Visible}) {
  const surface=useRef<HTMLDivElement>(null);
  // A gesture used to mark a frame is not a native fling. Cancelling its
  // touchstart (only while marking) lets the very next tap reach the inspector.
  useLayoutEffect(()=>{
    const el=surface.current;
    if (!el || !s.marking) return;
    const drawing=(event:TouchEvent)=>{if(event.cancelable)event.preventDefault();};
    el.addEventListener("touchstart",drawing,{passive:false});
    return ()=>el.removeEventListener("touchstart",drawing);
  },[s.marking]);
  const pointer=useRef<{id:number;start:Position}|null>(null);
  const [drag,setDrag]=useState<AuthorBox>();
  const {page}=s;
  const {width:w,height:h}=doc.layout.sheet;
  const area=drag??s.area;
  const ready=s.rendered===viewKey(doc.revision,page);
  const issue=s.issue?.box;
  const delta=s.pending?.next.diff;
  const changed=new Set([...(delta?.inserted??[]),...(delta?.changed??[]),...(delta?.removed??[]),...(delta?.moved??[])]);
  const toPoint=(e:PointerEvent<HTMLDivElement>)=>{
    const r=e.currentTarget.getBoundingClientRect();
    return {x:clip((e.clientX-r.left)*w/r.width,w),y:clip((e.clientY-r.top)*h/r.height,h)};
  };
  function begin(e:PointerEvent<HTMLDivElement>){
    if (!s.marking || !e.isPrimary || e.button!==0 || !ready) return;
    pointer.current={id:e.pointerId,start:toPoint(e)};
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function move(e:PointerEvent<HTMLDivElement>){
    if (pointer.current?.id!==e.pointerId) return;
    setDrag(frame(pointer.current.start,toPoint(e),page));
  }
  function finish(e:PointerEvent<HTMLDivElement>){
    if (pointer.current?.id!==e.pointerId) return;
    const b=frame(pointer.current.start,toPoint(e),page);
    pointer.current=null;
    setDrag(undefined);
    if (!s.marking) return;
    if (b.width<12 || b.height<10) {studio.say("もう少し大きな枠をドラッグしてください。");return;}
    // Round inward, never expand the permission beyond the selected box.
    const x=Math.ceil(b.x*10)/10,y=Math.ceil(b.y*10)/10;
    studio.rectangle({page,x,y,width:Math.floor((b.width+b.x-x)*10)/10,height:Math.floor((b.height+b.y-y)*10)/10});
  }
  return <div ref={surface} className={"folio-sheet"+(s.marking?" is-marking":"")} style={{aspectRatio:w+" / "+h}}
    onPointerDown={begin} onPointerMove={move} onPointerUp={finish}
    onPointerCancel={()=>{pointer.current=null;setDrag(undefined);}}>
    <Rendered studio={studio} doc={doc} page={page}/>
    {ready && doc.layout.parts.map(p=>p.fragments.filter(r=>r.page===page).map((r,i)=>
      <button type="button" key={p.id+":"+i} data-part={p.id}
        className={"folio-frame"+(s.pending&&changed.has(p.id)?" has-change":"")+(s.selected.includes(p.id)&&!s.pending?" is-picked":"")}
        disabled={!!s.pending||s.marking||!!s.busy} style={position(r,w,h)}
        onClick={e=>studio.select(p.id,e.shiftKey||e.ctrlKey||e.metaKey)}
        aria-label={title[p.kind]+"を編集："+p.preview.slice(0,36)}
        aria-pressed={s.selected.includes(p.id)} />))}
    {ready && area?.page===page && !s.pending && <div className="folio-area" style={position(area,w,h)}/>}
    {ready && issue?.page===page && <div className="folio-area invalid" style={position(issue,w,h)}/>}
    {ready && !doc.layout.parts.length && !area && !s.pending && !s.marking &&
      <button className="folio-begin" type="button" onClick={()=>{
        if (s.draft) studio.drawer("inspector"); else studio.insert("paragraph");
        requestAnimationFrame(()=>document.getElementById("studio-text")?.focus());
      }}><Icon name="edit"/>{s.draft?"入力に戻る":"ここから書く"}</button>}
  </div>;
}

export function Paper({studio,s}:{studio:Studio;s:View}) {
  const doc=shown(s)!;
  const canvasArea=useRef<HTMLDivElement>(null);
  const [size,resize]=useState({w:520,h:680});
  const [zoom,setZoom]=useState<"page"|"width"|number>("width");
  useEffect(()=>{
    const el=canvasArea.current!;
    const watch=new ResizeObserver(()=>resize({w:el.clientWidth,h:el.clientHeight}));
    watch.observe(el);
    return ()=>watch.disconnect();
  },[]);
  useEffect(()=>{
    const root=canvasArea.current;
    if (!root) return;
    const id=s.pending?.next.diff.inserted[0]??s.pending?.next.diff.changed[0]??s.selected[0];
    const match=[...root.querySelectorAll<HTMLElement>("[data-part]")].find(node=>node.dataset.part===id);
    if (!match) return;
    const a=match.getBoundingClientRect(),r=root.getBoundingClientRect();
    if (a.top<r.top+12 || a.bottom>r.bottom-12) root.scrollTop+=a.top-r.top-Math.min(120,r.height*.2);
    if (a.left<r.left || a.right>r.right) root.scrollLeft+=a.left-r.left-20;
  },[s.rendered,s.selected,s.pending]);
  useEffect(()=>{canvasArea.current?.scrollTo(0,0);},[s.page]);
  const {width,height}=doc.layout.sheet;
  const pad=size.w<500?28:60;
  const fit=Math.max(.04,Math.min((size.w-pad)/width,(size.h-pad)/height));
  const scale=typeof zoom==="number"?zoom:zoom==="page"?fit:Math.max(.04,Math.min(1.45,(size.w-pad)/width));
  const adjust=(k:number)=>setZoom(Math.max(.08,Math.min(4,Math.round(scale*k*100)/100)));
  return <section className="folio-document" aria-label="用紙">
    <div className="folio-scroll" ref={canvasArea}>
      <div className="folio-desk" style={{width:width*scale}}>
        <Sheet key={viewKey(doc.revision,s.page)} studio={studio} s={s} doc={doc}/>
      </div>
    </div>
    {s.marking&&<div className="folio-markhelp">用紙をドラッグして範囲を指定<Tool icon="close" label="範囲指定を終了" onClick={()=>studio.mark()}/></div>}
    <div className="folio-viewbar">
      <Tool icon="prev" label="前のページ" disabled={s.page===1||!!s.busy} onClick={()=>studio.page(s.page-1)}/>
      <label>
        <input key={s.page} type="number" min={1} max={doc.layout.pages} defaultValue={s.page} aria-label="ページ番号"
          onKeyDown={e=>{if(e.key==="Enter")e.currentTarget.blur()}}
          onBlur={e=>{studio.page(e.currentTarget.valueAsNumber);e.currentTarget.value=String(studio.get().page);}} />
        <span>/ {doc.layout.pages}</span>
      </label>
      <Tool icon="next" label="次のページ" disabled={s.page===doc.layout.pages||!!s.busy} onClick={()=>studio.page(s.page+1)}/>
      <i/>
      <Tool icon="minus" label="縮小" onClick={()=>adjust(.8)}/>
      <button type="button" className="folio-scale" aria-label="実寸に戻す" onClick={()=>setZoom(1)}>{Math.round(scale*100)}%</button>
      <Tool icon="add" label="拡大" onClick={()=>adjust(1.25)}/>
      <Tool icon="focus" label={zoom==="page"?"幅に合わせる":"全体を表示"} aria-pressed={zoom==="page"} onClick={()=>setZoom(zoom==="page"?"width":"page")}/>
    </div>
  </section>;
}
