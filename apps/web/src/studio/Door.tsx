import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { Icon, Mark } from "./Icon";
import { examples, type Example } from "./templates";
import { flowerImage, garden } from "./art";
import type { StudioInput } from "./protocol";
import type { AuthorIssue } from "@pdf-editor/core";
import "./entry.css";

const Studio = lazy(()=>import("./Workspace"));
/** refused: the studio could not reopen this PDF; open it in the ordinary editor. */
export function StudioDoor({input,onClose,refused}:{input:StudioInput;onClose:()=>void;refused?:(issue:AuthorIssue)=>void}) {
  return <Suspense fallback={<div className="folio-loading" role="status"><Mark />作成画面を開いています…</div>}>
    <Studio initial={input} leave={onClose} refused={refused} />
  </Suspense>;
}
function Painting() {
  const c=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{ if (c.current) garden(c.current); },[]);
  return <canvas width="600" height="282" ref={c} />;
}
function Cover({id}:{id:Example}) {
  return <div className={"folio-cover folio-"+id} aria-hidden="true">
    <div className="folio-mini">
      {id==="garden" && <><em>GARDEN NOTES　/　01</em><b>一輪から、春を見つける。</b><Painting/><s/><s/><s/></>}
      {id==="meeting" && <><em>記録　/　編集部</em><b>月例編集会議　議事録</b><span/><i>01　決定事項</i><s/><s/><i>02　次回までの作業</i><span/></>}
      {id==="study" && <><em>FIELD STUDY　/　03</em><b>木陰では、どれくらい涼しいか</b><i>1　観測の方法</i><s/><s/><span/><i>2　平均値の計算</i><div>x = ( x₁ + x₂ + x₃ ) / 3</div></>}
    </div>
  </div>;
}

interface DoorProps {
  start: (input: StudioInput) => void;
  choose: () => void;
  drop: (file: File) => void;
  dragStart: () => void;
  dragEnd: () => void;
  picker: ReactNode;
}
const cards: [Example,string,string][] = [
  ["garden","季節の展示案内","図版と文章を組み合わせる"],
  ["meeting","会議の議事録","リストや表を編集する"],
  ["study","観測レポート","数式とデータをまとめる"],
];

export function Entrance({start,choose,drop,dragStart,dragEnd,picker}:DoorProps) {
  const [working,setWorking]=useState(false), [err,setErr]=useState("");
  const [over,setOver]=useState(false);
  const dragging=useRef(false);
  const dragTimer=useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clearDrag = () => clearTimeout(dragTimer.current);
  useEffect(() => () => clearTimeout(dragTimer.current), []);
  function finishDrag() { dragging.current=false; clearDrag(); dragEnd(); }
  async function useExample(id: Example) {
    finishDrag();
    setWorking(true);
    try {
      const art = id === "garden" ? await flowerImage() : undefined;
      start({kind:"paper",draft:examples[id],art});
    } catch { setErr("図版を用意できませんでした。");setWorking(false); }
  }
  function openDraft() {
    finishDrag();
    const input = document.createElement("input");
    input.type="file"; input.accept=".json,application/json";
    input.onchange=()=>{ const file=input.files?.[0]; if (file) start({kind:"json",file}); };
    input.click();
  }
  return <div className={"folio-entry" + (over?" over":"")}
    onDragOver={e=>{
      e.preventDefault();setOver(true);
      if(!working && !dragging.current && Array.from(e.dataTransfer.items).some(i=>i.kind==="file"&&i.type==="application/pdf")) {
        dragging.current=true;
        // A brief crossing/drop should not even start empty workers.
        dragTimer.current=setTimeout(dragStart,80);
      }
    }}
    onDragLeave={e=>{ if(!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) { setOver(false); finishDrag(); } }}
    onDrop={e=>{e.preventDefault();setOver(false); clearDrag(); const f=e.dataTransfer.files[0];if(f&&!working) { if(f.name.toLowerCase().endsWith('.json')) start({kind:'json',file:f}); else drop(f);}finishDrag();}}>
    <header><div className="folio-brand"><Mark/>pdf-editor</div>
      <span><Icon name="lock" size={15}/>この端末で処理</span>
    </header>
    <main>
      <h1>文書を始める</h1>
      <section aria-label="作成と読み込み" className="folio-choices">
        <button type="button" disabled={working} onClick={()=>start({kind:"paper",draft:{blocks:[]}})}>
          <Icon name="new" size={26}/><span><b>白紙から作る</b><small>A4・縦で開始。用紙は後から変更できます</small></span><Icon name="go" size={20}/>
        </button>
        <button type="button" disabled={working} aria-label="ファイルを選ぶ" onClick={() => { finishDrag(); choose(); }}>
          <Icon name="open" size={26}/><span><b>PDF を開く</b><small>ファイルを選ぶか、ここにドロップ</small></span><Icon name="go" size={20}/>
        </button>
        {picker}
      </section>
      <div className="folio-sub"><h2>見本から作る</h2><span>内容はすべて書き換えられます</span></div>
      <section aria-label="見本" className="folio-cards">
        {cards.map(([id,label,sub])=><button key={id} type="button" disabled={working} onClick={()=>void useExample(id)}>
          <Cover id={id}/><div><span><b>{label}</b><small>{sub}</small></span><Icon name="go"/></div>
        </button>)}
      </section>
      {err && <p role="alert">{err}</p>}
    </main>
    <footer><button type="button" disabled={working} onClick={openDraft}>原稿 JSON を開く</button><span>原稿や画像はサーバーに送信しません。</span>
      <span>PDF.js · <a href={import.meta.env.BASE_URL+"pdfjs/LICENSE"}>Apache License 2.0</a></span>
    </footer>
  </div>;
}
