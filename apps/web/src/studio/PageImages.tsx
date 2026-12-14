import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Opened, PDFDocumentProxy, Reader } from "../view/pdfjs";
import type { Visible } from "./protocol";

type Job = {
  kind: "page" | "near" | "thumbnail";
  page: number;
  canvas: HTMLCanvasElement;
  done: (success: boolean) => void;
  stopped?: boolean;
  cancel?: () => void;
};

/** pdf.js のワーカーを、作成画面の文書が開いているあいだ版をまたいで一つ使い回す（apps/web/CLAUDE.md の
 * 「版をまたいで使うのはワーカーだけ」。src/view/pdfjs.ts の Reader）。版ごとに起こすと、直すたびにワーカーが増える。
 * 壊れたときは Reader が自分を閉じるので、次の版から新しいものを起こす。 */
type Readers = { current?: Reader; closed?: boolean };

/** One pdf.js document for the visualised bytes, not a worker for each small
 * page. The editing surface never waits for the thumbnail queue. A revision
 * owns its jobs and never reuses a previous revision's pixels. */
class PageImages {
  private opening?: Promise<PDFDocumentProxy>;
  private handle?: Opened;
  private version=0;
  private running=new Set<Job>();
  private queue=new Set<Job>();
  private frame?: number;
  constructor(private pdf: Uint8Array,private count: number,private readers: Readers){}

  private async open(version:number):Promise<PDFDocumentProxy>{
    const pdfjs=await import("../view/pdfjs");
    if(version!==this.version)throw Error();
    const readers=this.readers;
    if(!readers.closed&&!readers.current){
      const reader:Reader=new pdfjs.Reader(()=>{if(readers.current===reader)readers.current=undefined;});
      readers.current=reader;
    }
    const handle=this.handle=(readers.closed?pdfjs:readers.current!).open(this.pdf,"");
    try {
      const file=await handle.promise;
      if (file.numPages!==this.count || version!==this.version)throw Error();
      return file;
    } catch(error) {
      if(this.handle===handle){
        this.handle=undefined;
        this.opening=undefined;
        void handle.destroy().catch(()=>{});
      }
      throw error;
    }
  }

  private async paint(job:Job) {
    this.running.add(job);
    try {
      const pdf=await (this.opening??=this.open(this.version));
      if(job.stopped)return;
      const p=await pdf.getPage(job.page);
      if(job.stopped)return;
      const box=p.getViewport({scale:1});
      const scale=job.kind!=="thumbnail"
        ? Math.min(2.5,3040/Math.max(box.width,box.height))
        : Math.min(312/box.width,416/box.height);
      const viewport=p.getViewport({scale});
      const image=document.createElement("canvas");
      image.width=Math.ceil(viewport.width);
      image.height=Math.ceil(viewport.height);
      try {
        const task=p.render({canvas:image,viewport});
        job.cancel=()=>task.cancel();
        await task.promise;
        if(job.stopped)return;
        const target=job.canvas;
        target.width=image.width;
        target.height=image.height;
        target.getContext("2d")!.drawImage(image,0,0);
        job.done(true);
      } finally {
        image.width=image.height=0;
        job.cancel=undefined;
        // Release page operators and PDF.js drawing buffers, even if a reader
        // scrolls through hundreds of pages. Pending renders defer cleanup.
        p.cleanup();
      }
    }catch{
      if(!job.stopped)job.done(false);
    }finally{
      this.running.delete(job);
      this.schedule();
    }
  }

  private schedule(){
    if(this.running.size || !this.queue.size || this.frame!==undefined)return;
    this.frame=requestAnimationFrame(()=>{
      this.frame=undefined;
      if(this.running.size)return;
      const next=this.queue.values().next().value;
      if(!next)return;
      this.queue.delete(next);
      void this.paint(next);
    });
  }

  draw(job:Job) {
    if(job.kind==="page")void this.paint(job);
    else {this.queue.add(job);this.schedule();}
    return ()=>{
      this.queue.delete(job);
      job.stopped=true;
      job.cancel?.();
      job.canvas.width=job.canvas.height=0;
    };
  }

  focus(job:Job){
    if(!this.queue.delete(job))return;
    job.kind="page";
    void this.paint(job);
  }

  dispose(){
    this.version++;
    if(this.frame!==undefined)cancelAnimationFrame(this.frame);
    this.frame=undefined;
    this.queue.clear();
    for(const job of this.running){job.stopped=true;job.cancel?.();}
    this.running.clear();
    void this.handle?.destroy().catch(()=>{});
    this.handle=undefined;
    this.opening=undefined;
  }
}

const Context=createContext<PageImages|null>(null);

/** A committed preview with the same revision is the same PDF. Keep the
 * document open when confirming; page navigation must not reopen it either. */
export function VisualPages({doc,children}:{doc:Visible;children:ReactNode}){
  const readers=useRef<Readers>({});
  useEffect(()=>{
    const box=readers.current;
    box.closed=false;
    return ()=>{box.closed=true;box.current?.close();box.current=undefined;};
  },[]);
  const images=useMemo(()=>new PageImages(doc.pdf,doc.layout.pages,readers.current),[doc.revision]);
  useEffect(()=>()=>images.dispose(),[images]);
  return <Context.Provider value={images}>{children}</Context.Provider>;
}

export function usePageImage(page:number,revision:string,kind:Job["kind"]="thumbnail"){
  const canvas=useRef<HTMLCanvasElement>(null);
  const images=useContext(Context)!;
  const jobs=useRef<Job|null>(null);
  const full=kind!=="thumbnail";
  const [state,set]=useState<"loading"|"ready"|"error">("loading");
  const [attempt,tryAgain]=useState(0);
  useEffect(()=>{
    set("loading");
    const job=jobs.current={
      kind:full?"near" as const:"thumbnail" as const,page,canvas:canvas.current!,
      done:(ok:boolean)=>set(ok?"ready":"error"),
    };
    return images.draw(job);
  },[images,page,revision,full,attempt]);
  // Upgrade a waiting neighbour without repainting a completed one. A page
  // change under an active scroll must not spin up a worker for every sheet.
  useEffect(()=>{
    if(kind==="page"&&jobs.current)images.focus(jobs.current);
  },[images,page,kind,attempt]);
  return {canvas,state,retry:()=>tryAgain(n=>n+1)};
}
