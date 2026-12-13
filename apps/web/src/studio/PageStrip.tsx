import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Icon, Tool } from "./Icon";
import { usePageImage } from "./PageImages";
import type { Visible } from "./protocol";
import type { Studio } from "./studio";

/** A thumbnail has neither an edit overlay nor the approval token of the main
 * page. Blank paper is still a real render; do not infer which pages have ink. */
function Mini({page,revision}:{page:number;revision:string}){
  const {canvas,state,retry}=usePageImage(page,revision);
  return <>
    <canvas aria-hidden="true" ref={canvas} data-picture={state==="ready"?revision:undefined}/>
    {state==="loading"&&<span className="folio-spinner" aria-hidden="true"/>}
    {state==="error"&&<Tool className="folio-mini-retry" onClick={retry} label={page+"ページの縮小表示を再試行"}>再試行</Tool>}
  </>;
}
function reveal(root:HTMLElement,child:HTMLElement) {
  const r=root.getBoundingClientRect(),b=child.getBoundingClientRect();
  if(!r.height)return;
  if(b.height+12>r.height)root.scrollTop+=b.top-r.top-4;
  else root.scrollTop+=Math.min(0,b.top-6-r.top)+Math.max(0,b.bottom+6-r.bottom);
}

type StripProps={
  doc:Visible;
  studio:Studio;
  current:number;
  jumpKey:number;
  disabled:boolean;
  review?:number[];
  selecting:boolean;
};

/** Reserve each page's aspect ratio even when there is no canvas. A fast
 * scroll cannot change the range of the scrollbar or render the entire PDF. */
export const PageStrip=memo(function PageStrip({doc,studio,current,jumpKey,disabled,review,selecting}:StripProps){
  const root=useRef<HTMLElement>(null);
  const {pages,sheet}=doc.layout;
  const [near,keep]=useState<Set<number>>(()=>new Set());
  const breaks=useMemo(()=>{
    const map=new Map<number,string>();
    for(const part of doc.layout.parts) {
      const n=part.fragments[0]?.page;
      if(n && part.kind==="break")map.set(n,part.id);
    }
    return map;
  },[doc]);
  useEffect(()=>{
    const el=root.current!;
    let live=true;
    const visible=new Set<number>();
    const watch=new IntersectionObserver(entries=>{
      if(!live)return;
      for(const entry of entries){
        const n=Number((entry.target as HTMLElement).dataset.preview);
        if(entry.isIntersecting && entry.intersectionRect.width>0 && entry.intersectionRect.height>0)visible.add(n);
        else visible.delete(n);
      }
      keep(new Set(visible));
    },{root:el,rootMargin:"155px 0px"});
    for(const child of el.children)watch.observe(child);
    return ()=>{live=false;watch.disconnect();};
  },[pages]);
  useLayoutEffect(()=>{
    const el=root.current!;
    const node=el.children[current-1] as HTMLElement|undefined;
    if(!node)return;
    const go=()=>reveal(el,node);
    go();
    const size=new ResizeObserver(go);
    size.observe(el);
    return ()=>size.disconnect();
  },[current,jumpKey,doc.revision]);
  const changed=useMemo(()=>new Set(review),[review]);
  return <nav className="folio-strip" aria-label="ページ一覧" ref={root}>
    {Array.from({length:pages},(_,i)=>{
      const page=i+1;
      return <Card key={page} page={page} pages={pages} studio={studio} ratio={sheet.width/sheet.height}
        current={current===page} changed={changed.has(page)} cut={review?undefined:breaks.get(page)}
        revision={near.has(page)?doc.revision:undefined} disabled={disabled} selecting={selecting}/>;
    })}
  </nav>;
});

type CardProps=Pick<StripProps,"studio"|"disabled"|"selecting">&{
  page:number;
  pages:number;
  ratio:number;
  current:boolean;
  changed:boolean;
  cut:string|undefined;
  revision:string|undefined;
};

// Keep every destination keyboard-addressable without rebuilding hundreds
// of identical controls (or painting all those pages) on each scroll.
const Card=memo(function Card({page,pages,ratio,current,changed,cut,studio,disabled,selecting,revision}:CardProps){
  const label=page+"ページを表示"+(changed?"（変更あり）":"");
  function go(){
    if(disabled)return;
    studio.page(page);
    if(studio.get().drawer==="list")studio.drawer(null);
  }
  function key(e:KeyboardEvent<HTMLButtonElement>){
    const to=e.key==="Home"?1:e.key==="End"?pages:
      e.key==="ArrowUp"||e.key==="PageUp"?Math.max(1,page-1):
      e.key==="ArrowDown"||e.key==="PageDown"?Math.min(pages,page+1):null;
    if(to===null || e.altKey || e.metaKey || e.ctrlKey)return;
    e.preventDefault();
    const slots=e.currentTarget.closest("nav")?.children;
    studio.page(to);
    slots?.[to-1]?.querySelector<HTMLElement>(".folio-pick")?.focus({preventScroll:true});
  }
  return <div className="folio-thumb" data-preview={page}>
    <div className="folio-mini" style={{width:Math.min(148,206*ratio),aspectRatio:String(ratio)}}>
      {revision&&<Mini key={revision} page={page} revision={revision}/>}
    </div>
    <button type="button" className="folio-pick" aria-label={label} title={label}
      disabled={disabled} aria-current={current?"page":undefined}
      tabIndex={current?0:-1} onClick={go} onKeyDown={key}>
      <span className="folio-page-no">{page}</span>
      {changed&&<span className="folio-delta">変更</span>}
    </button>
    {cut&&(revision||current)&&<Tool className="folio-cut" label={page+"ページの直前の改ページを編集"}
      tabIndex={current?0:-1} disabled={disabled} onClick={()=>studio.select(cut,selecting,!selecting,undefined,page)}>
      <Icon name="break" size={14}/></Tool>}
  </div>;
});
