// The paper and the rail share one reader and the same displayed revision.
// Reuse the paper canvas when possible; only offscreen thumbnails need rendering.
import { memo,useEffect,useLayoutEffect,useMemo,useRef,useState } from "react";
import { observeColumn } from "../view/column";
import type { ShownDocument } from "../view/PdfView";
import { THUMB_WIDTH as WIDTH, thumbnail, thumbnailScale } from "../view/thumbnail";

// Drawing an off-screen extra copy must never compete with a burst of typing.
// On-screen pages are already pixels: copy once the very same revision is ready.
const IDLE_DELAY=350;
const HEIGHT=130;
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
  // すべての行に同じ操作を委ねる。位置だけを持つボタンにも一つずつ名前を残す。
  useLayoutEffect(()=>{
    const root=rail.current!;
    const rows=root.children;
    while(rows.length>pages.length)root.lastElementChild!.remove();
    const extra=document.createDocumentFragment();
    const present=rows.length;
    for(let i=0;i<pages.length;i++){
      const p=pages[i]!;
      const button=i<present?rows[i] as HTMLButtonElement:document.createElement("button");
      if(i>=present){
        button.type="button";
        button.dataset.thumb=String(i+1);
        button.setAttribute("aria-label",`${i+1} ページへ移る`);
        button.tabIndex=-1;
        extra.append(button);
      }
      button.style.setProperty("--preview-height",Math.min(WIDTH*p.height/p.width,HEIGHT)+"px");
    }
    root.append(extra);
  },[pages]);
  useLayoutEffect(()=>observeColumn(rail.current!,true,setNear),[pages]);
  useLayoutEffect(()=>{
    if(focus!==null)return;
    const el=rail.current!,item=el.children[current];
    if(!item)return;
    const a=el.getBoundingClientRect(),b=item.getBoundingClientRect();
    el.scrollTop+=Math.min(0,b.top-a.top-6)+Math.max(0,b.bottom-a.bottom+6);
  },[current,focus,pages]);

  // Every page keeps a real, labelled button. Only the current and focused
  // buttons change when the reader moves; only the near ones need a canvas.
  useLayoutEffect(()=>{
    const buttons=rail.current!.children;
    const active=buttons[current],tab=buttons[focus??current] as HTMLElement|undefined;
    active?.setAttribute("aria-current","page");
    if(tab)tab.tabIndex=0;
    return ()=>{
      active?.removeAttribute("aria-current");
      if(tab)tab.tabIndex=-1;
    };
  },[pages,current,focus]);
  // Never leave a previous revision behind a new page number.
  const shown=doc?.revision??null;
  const previews=useMemo(()=>new Map<number,Element>(),[pages,shown]);
  useLayoutEffect(()=>()=>{
    for(const button of previews.values())button.replaceChildren();
    previews.clear();
  },[previews]);
  useLayoutEffect(()=>{
    const el=rail.current!;
    for(const [n,button] of previews)if(!near.has(n)){button.replaceChildren();previews.delete(n);}
    if(shown!==null)for(const n of near){
      if(previews.has(n))continue;
      const button=el.children[n];
      if(!button)continue;
      const slot=document.createElement("span");
      slot.className="page-rail-preview";
      const canvas=document.createElement("canvas");
      canvas.setAttribute("aria-hidden","true");
      const p=pages[n]!;
      slot.style.width=Math.min(WIDTH,HEIGHT*p.width/p.height)+"px";
      slot.style.aspectRatio=String(p.width/p.height);
      const label=document.createElement("span");
      label.setAttribute("aria-hidden","true");
      label.textContent=String(n+1);
      slot.append(canvas);
      button.replaceChildren(slot,label);
      previews.set(n,button);
    }
  },[previews,near,shown,pages]);

  useEffect(()=>{
    const el=rail.current;
    if(!el||!doc||busy||near.size===0)return;
    const revision=String(doc.revision);
    let stopped=false,cancel=()=>{},timer=0,idle=0;
    const pending=new Set<HTMLCanvasElement>();
    const draw=async(copyOnly=false)=>{
      let waitingForPaper=false;
      for(const n of near){
        if(stopped)return;
        const target=el.children[n]?.querySelector("canvas");
        const info=doc.pages[n];
        if(!target||!info||target.dataset.thumbRevision===revision||pending.has(target))continue;
        const paper=doc.paper(n);
        const canvas=paper?.querySelector<HTMLCanvasElement>('[role="img"] > canvas');
        if(canvas&&canvas.width>0&&canvas.dataset.paperRevision===revision&&paper?.dataset.renderedRevision===revision){
          pending.add(target);
          try{
            const copied=await thumbnail(canvas,target,()=>!stopped);
            if(stopped)return;
            if(copied){target.dataset.thumbRevision=revision;delete target.dataset.thumbError;}
            else if(!canvas.width||!canvas.height)waitingForPaper=true;
            else target.dataset.thumbError="true";
          }finally{pending.delete(target);}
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
          const view=p.getViewport({scale:thumbnailScale(info.width,info.height)});
          spare.width=Math.max(1,Math.round(view.width));
          spare.height=Math.max(1,Math.round(view.height));
          const job=p.render({canvas:spare,viewport:view});
          cancel=()=>job.cancel();
          await job.promise;
          if(stopped)return;
          if(await thumbnail(spare,target,()=>!stopped)&&!stopped){target.dataset.thumbRevision=revision;delete target.dataset.thumbError;}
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

  function at(target:EventTarget){
    if(!(target instanceof Element))return;
    const button=target.closest<HTMLButtonElement>("button[data-thumb]");
    if(button&&button.parentElement===rail.current)return Number(button.dataset.thumb)-1;
  }
  return <nav className="page-rail" ref={rail} aria-label="ページ一覧"
    onMouseDown={e=>{if(at(e.target)!==undefined)e.preventDefault();}}
    onClick={e=>{const i=at(e.target);if(i!==undefined)onGo(i);}}
    onKeyDown={e=>{
      if(e.altKey||e.metaKey||e.ctrlKey||e.nativeEvent.isComposing)return;
      const i=at(e.target),last=pages.length-1;
      if(i===undefined)return;
      const next=e.key==="Home"?0:e.key==="End"?last:e.key==="ArrowUp"?i-1:e.key==="ArrowDown"?i+1:null;
      if(next===null)return;
      e.preventDefault();
      const n=Math.max(0,Math.min(last,next));
      setFocus(n);
      (rail.current?.children[n] as HTMLElement|undefined)?.focus();
    }}
    onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))setFocus(null);}} />;
});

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
