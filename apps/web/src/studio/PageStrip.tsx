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
const distance=(n:number,top:number,bottom:number)=>n<top?n-top:n>bottom?n-bottom:0;
function reveal(root:HTMLElement,child:HTMLElement) {
  const r=root.getBoundingClientRect(),b=child.getBoundingClientRect();
  if(!r.height)return;
  if(b.height+12>r.height)root.scrollTop+=b.top-r.top-4;
  else root.scrollTop+=distance(b.top-6,r.top,Infinity)+distance(b.bottom+6,-Infinity,r.bottom);
}

type StripProps={
  doc:Visible;
  studio:Studio;
  current:number;
  disabled:boolean;
  review?:number[];
  selecting:boolean;
};

/** Reserve each page's aspect ratio even when there is no canvas. A fast
 * scroll cannot change the range of the scrollbar or render the entire PDF. */
export const PageStrip=memo(function PageStrip({doc,studio,current,disabled,review,selecting}:StripProps){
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
  },[current,doc.revision]);
  const jump=(page:number,close:boolean)=>{
    if(disabled)return;
    studio.page(page);
    if(close&&studio.get().drawer==="list")studio.drawer(null);
  };
  function key(e:KeyboardEvent<HTMLButtonElement>,page:number){
    const to=e.key==="Home"?1:e.key==="End"?pages:
      e.key==="ArrowUp"||e.key==="PageUp"?Math.max(1,page-1):
      e.key==="ArrowDown"||e.key==="PageDown"?Math.min(pages,page+1):null;
    if(to===null || e.altKey || e.metaKey || e.ctrlKey)return;
    e.preventDefault();
    jump(to,false);
    root.current?.children[to-1]?.querySelector<HTMLElement>(".folio-pick")?.focus({preventScroll:true});
  }
  const ratio=sheet.width/sheet.height;
  const style={width:Math.min(148,206*ratio),aspectRatio:String(ratio)};
  return <nav className="folio-strip" aria-label="ページ一覧" ref={root}>
    {Array.from({length:pages},(_,i)=>{
      const page=i+1,changed=review?.includes(page);
      const cut=breaks.get(page);
      const label=page+"ページを表示"+(changed?"（変更あり）":"");
      return <div key={page} className="folio-thumb" data-preview={page}>
        <div className="folio-mini" style={style}>
          {near.has(page)&&<Mini key={doc.revision} page={page} revision={doc.revision}/>}
        </div>
        <button type="button" className="folio-pick" aria-label={label} title={label}
          disabled={disabled} aria-current={current===page?"page":undefined}
          tabIndex={current===page?0:-1}
          onClick={()=>jump(page,true)} onKeyDown={e=>key(e,page)}>
          <span className="folio-number">{page}</span>
          {changed&&<span className="folio-delta">変更</span>}
        </button>
        {cut&&!review&&<Tool className="folio-cut" label={page+"ページの直前の改ページを編集"}
          disabled={disabled} onClick={()=>studio.select(cut,selecting,!selecting,undefined,page)}>
          <Icon name="break" size={14}/></Tool>}
      </div>;
    })}
  </nav>;
});
