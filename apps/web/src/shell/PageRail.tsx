// The paper and the rail share one reader and the same displayed revision.
// Reuse the paper canvas when possible; only offscreen thumbnails need rendering.
import { memo,useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState } from "react";
import { observeColumn } from "../view/column";
import type { ShownDocument } from "../view/PdfView";

const WIDTH=104;
// Drawing an off-screen extra copy must never compete with a burst of typing.
// On-screen pages are already pixels: copy once the very same revision is ready.
const IDLE_DELAY=350;
const EMPTY:ShownDocument["pages"]=[];

type RailProps={
  doc:ShownDocument|null;current:number;onGo:(page:number)=>void;busy?:boolean;
};

// A caret press or a worker acknowledgement does not change the document on
// the rail. In a long book that used to reconcile every button for every key.
export const PageRail=memo(function PageRail({doc,current,onGo,busy=false}:RailProps){
  const rail=useRef<HTMLElement>(null);
  const pages=doc?.pages??EMPTY;
  const [near,setNear]=useState(new Set<number>());
  const [focus,setFocus]=useState<number|null>(null);
  useLayoutEffect(()=>observeColumn(rail.current!,true,setNear),[pages]);
  useLayoutEffect(()=>{
    if(focus!==null)return;
    const el=rail.current!,item=el.children[current];
    if(!item)return;
    const a=el.getBoundingClientRect(),b=item.getBoundingClientRect();
    el.scrollTop+=Math.min(0,b.top-a.top-6)+Math.max(0,b.bottom-a.bottom+6);
  },[current,focus]);

  // React owns the permanent buttons; only the visible previews own a
  // canvas. Never leave a previous revision behind a new page number.
  const shown=doc?.revision??null;
  const previews=useMemo(()=>new Map<number,HTMLCanvasElement>(),[pages,shown]);
  useLayoutEffect(()=>()=>{
    for(const canvas of previews.values())canvas.remove();
    previews.clear();
  },[previews]);
  useLayoutEffect(()=>{
    const el=rail.current!;
    for(const [n,canvas] of previews)if(!near.has(n)){canvas.remove();previews.delete(n);}
    if(shown!==null)for(const n of near){
      if(previews.has(n))continue;
      const slot=el.children[n]?.querySelector(".page-rail-preview");
      if(!slot)continue;
      const canvas=document.createElement("canvas");
      canvas.setAttribute("aria-hidden","true");
      slot.append(canvas);previews.set(n,canvas);
    }
  },[previews,near,shown]);

  useEffect(()=>{
    const el=rail.current;
    if(!el||!doc||busy||near.size===0)return;
    const revision=String(doc.revision);
    let stopped=false,cancel=()=>{},timer=0,idle=0;
    const draw=async(copyOnly=false)=>{
      let waitingForPaper=false;
      for(const n of near){
        if(stopped)return;
        const target=el.children[n]?.querySelector("canvas");
        const info=doc.pages[n];
        if(!target||!info||target.dataset.thumbRevision===revision)continue;
        const paper=doc.paper(n);
        const canvas=paper?.querySelector<HTMLCanvasElement>('[role="img"] > canvas');
        if(canvas&&canvas.width>0&&canvas.dataset.paperRevision===revision&&paper?.dataset.renderedRevision===revision){
          if(copy(canvas,target)){target.dataset.thumbRevision=revision;delete target.dataset.thumbError;}
          continue;
        }
        if(copyOnly)continue;
        if(info.index===null){target.dataset.thumbError="true";delete target.dataset.thumbRevision;continue;}
        const r=paper?.getBoundingClientRect();
        // Don't compete with a visible page that is still being painted.
        if(r&&r.top<2*window.innerHeight&&r.bottom> -window.innerHeight&&paper?.dataset.state!=="error"){
          waitingForPaper=true;
          continue;
        }
        const spare=document.createElement("canvas");
        try{
          const p=await doc.page(n);
          if(stopped||!p)return;
          const view=p.getViewport({scale:Math.min(WIDTH*ratio()/info.width,248/info.height,1)});
          spare.width=Math.max(1,Math.round(view.width));
          spare.height=Math.max(1,Math.round(view.height));
          const job=p.render({canvas:spare,viewport:view});
          cancel=()=>job.cancel();
          await job.promise;
          if(stopped)return;
          if(copy(spare,target)){target.dataset.thumbRevision=revision;delete target.dataset.thumbError;}
        }catch{
          if(!stopped){target.dataset.thumbError="true";delete target.dataset.thumbRevision;}
        }finally{
          cancel=()=>{};
          spare.width=spare.height=0;
        }
        await new Promise<void>(r=>setTimeout(r,0));
      }
      if(waitingForPaper&&!stopped)timer=window.setTimeout(start,400);
    };
    const start=()=>{
      if(stopped)return;
      if(typeof requestIdleCallback==="function")idle=requestIdleCallback(()=>void draw(),{timeout:600});
      else void draw();
    };
    const quick=window.setTimeout(()=>void draw(true),50);
    timer=window.setTimeout(start,IDLE_DELAY);
    return ()=>{
      stopped=true;clearTimeout(timer);clearTimeout(quick);
      if(idle&&typeof cancelIdleCallback==="function")cancelIdleCallback(idle);
      cancel();
    };
  },[doc,near,busy]);

  const focusAt=useCallback((n:number)=>{
    setFocus(n);
    (rail.current?.children[n] as HTMLElement|undefined)?.focus();
  },[]);
  const buttons=useMemo(()=>pages.map((p,i)=><PageButton key={i} index={i} count={pages.length} width={p.width} height={p.height}
    current={i===current} tabbable={i===(focus??current)}
    onGo={onGo} focusAt={focusAt}/>),[pages,current,focus,onGo,focusAt]);
  return <nav className="page-rail" ref={rail} aria-label="ページ一覧"
    onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setFocus(null);}}>
    {buttons}
  </nav>;
});

// Moving between pages changes the current button and its predecessor.
// A thumbnail belongs to one displayed revision, including when revisiting it.
const PageButton=memo(function PageButton({index:i,count,width,height,current,tabbable,onGo,focusAt}:{
  index:number;count:number;width:number;height:number;current:boolean;tabbable:boolean;
  onGo:RailProps["onGo"];focusAt:(n:number)=>void;
}){
  return <button type="button" data-paper-number={i} data-thumb={i+1}
    aria-current={current?"page":undefined} aria-label={`${i+1} ページへ移る`} tabIndex={tabbable?0:-1}
    onMouseDown={e=>e.preventDefault()} onClick={()=>onGo(i)} onKeyDown={e=>{
      if(e.altKey||e.metaKey||e.ctrlKey||e.nativeEvent.isComposing)return;
      const next=e.key==="Home"?0:e.key==="End"?count-1:e.key==="ArrowUp"?i-1:e.key==="ArrowDown"?i+1:null;
      if(next===null)return;
      e.preventDefault();
      focusAt(Math.max(0,Math.min(count-1,next)));
    }}>
    <span className="page-rail-preview" style={{width:Math.min(WIDTH,130*width/height),aspectRatio:String(width/height)}}/>
    <span aria-hidden="true">{i+1}</span>
  </button>;
});

const ratio=()=>Math.min(window.devicePixelRatio||1,2);
function copy(from:HTMLCanvasElement,to:HTMLCanvasElement){
  const k=Math.min(WIDTH*ratio()/from.width,248/from.height,1);
  to.width=Math.max(1,Math.round(k*from.width));to.height=Math.max(1,Math.round(k*from.height));
  const g=to.getContext("2d");
  if(!g)return false;
  g.imageSmoothingQuality="high";g.fillStyle="#fff";g.fillRect(0,0,to.width,to.height);
  g.drawImage(from,0,0,to.width,to.height);
  return true;
}

/** 今読んでいるページ（0 から）：画面の上から 3 分の 1 の高さにあるページ */
export function useCurrentPage(count: number, doc: ShownDocument | null): number {
  const [current, setCurrent] = useState(0);
  const paper=doc?.paper;
  useEffect(() => {
    if (!paper || count === 0) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      // Jump and current-page detection use the same ordered paper slots.
      // Avoid a document-wide selector scan on each scroll frame.
      if (!paper(0)) return;
      const line = window.innerHeight / 3;
      // ページは上から順に並ぶ：線より上で始まる最後のページ
      let lo = 0;
      let hi = count - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        const slot = paper(mid);
        if (!slot) return;
        if (slot.getBoundingClientRect().top <= line) lo = mid;
        else hi = mid - 1;
      }
      setCurrent(lo);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    schedule();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [count, paper, doc?.pages]);
  return current;
}

/** 左の一覧を出せる広さか（狭い画面では、紙面に場所を譲る） */
export function useWide(min = 1000): boolean {
  const query = `(min-width: ${min}px)`;
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return wide;
}
