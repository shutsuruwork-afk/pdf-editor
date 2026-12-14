import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Icon, Mark, Tool, type SymbolName } from "./Icon";
import { Studio, shown, title, type Kind, type Panel, type View } from "./studio";
import type { StudioInput } from "./protocol";
import type { AuthorIssue } from "@pdf-editor/core";
import { Paper } from "./Paper";
import { VisualPages } from "./PageImages";
import { Outline } from "./Outline";
import { EditPanel } from "./EditPanel";
import { PageForm } from "./PageForm";
import { Difference, Message, Review } from "./Review";
import { AgentPanel } from "./AgentPanel";
import type { Props } from "./Fields";
import "./workspace.css";

function Modal({dismiss,label,children}:{dismiss:()=>void;label:string;children:ReactNode}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{const el=ref.current!;el.showModal();return ()=>el.close();},[]);
  return <dialog ref={ref} className="folio-modal" aria-label={label} onCancel={dismiss}
    onClick={e=>{if(e.currentTarget===e.target)dismiss();}}>
    <div><div className="folio-between"><h2>{label}</h2><Tool icon="close" label="閉じる" onClick={dismiss}/></div>{children}</div>
  </dialog>;
}

function Header({studio,s,back,save,history}:{back:()=>void;save:()=>void;history:()=>void}&Props){
  const busy=!!s.busy||!!s.pending;
  const locked=busy || s.draft;
  return <header className="folio-top">
    <button type="button" onClick={back} className="folio-back" title="開始画面へ" aria-label="開始画面へ"><Icon name="left"/><Mark/></button>
    <div className="folio-filename">
      <input aria-label="ファイル名" title="保存するファイル名" maxLength={96} value={s.name}
        placeholder="無題" onChange={e=>studio.rename(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)e.currentTarget.blur();}}/>
      {(s.changed||s.draft)&&<span title={s.draft?"未反映の入力":"保存未確認"}>●</span>}
    </div>
    <div className="folio-history">
      <Tool icon="undo" label="元に戻す" disabled={busy||!s.current?.canUndo} onClick={()=>void studio.history("undo")}/>
      <Tool icon="redo" label="やり直す" disabled={busy||!s.current?.canRedo} onClick={()=>void studio.history("redo")}/>
    </div>
    <div className="folio-top-spacer"/>
    {s.grant&&<Tool icon="lock" className="folio-access" onClick={()=>studio.panel("assistant")}>{s.grant.mode==="apply"?"直接反映可":"許可中"}</Tool>}
    <Tool className="folio-top-log" icon="clock" disabled={!s.previous} label="直前の変更" onClick={history}/>
    <Tool icon="verify" className="folio-top-check" label="組版を検査" disabled={locked} onClick={()=>void studio.check()}>検査</Tool>
    <Tool icon="save" className="primary" disabled={locked} onClick={save} label="保存">保存<Icon name="down" size={13}/></Tool>
  </header>;
}
const add:Kind[]=["paragraph","heading","list","table","image","shape","equation","contents","break"];
function Insert({s,studio}:Props) {
  return <nav className="folio-insert" aria-label="項目を追加">
    <span>追加</span>
    {add.map(kind=><Tool key={kind} icon={kind} disabled={!!s.busy||!!s.pending||s.marking}
      label={title[kind]+"を挿入"} aria-pressed={s.newKind===kind && s.panel==="write"} onClick={()=>studio.insert(kind)}>
      <span>{title[kind]}</span></Tool>)}
  </nav>;
}

const panes:[Panel,SymbolName,string][]=[["write","edit","編集"],["page","paper","用紙"],["assistant","change","AI 連携"]];
function Inspector({s,studio}:Props){
  const scroller=useRef<HTMLDivElement>(null);
  useEffect(()=>{scroller.current?.scrollTo(0,0);},[s.editEpoch,s.pending]);
  return <>
    <div className="folio-tabs">
      {s.pending?<h2>下見</h2>:panes.map(([tab,icon,label])=><Tool key={tab} icon={icon}
        disabled={!!s.busy} aria-pressed={s.panel===tab} onClick={()=>studio.panel(tab)}>{label}</Tool>)}
      <Tool className="folio-close" icon="close" label="用紙に戻る" onClick={()=>studio.drawer(null)}/>
    </div>
    <div className="folio-inspect-scroll" ref={scroller}>
      <div hidden={!!s.pending} key={"form:"+s.editEpoch}>
        {s.panel==="page"?<PageForm s={s} studio={studio}/>:s.panel==="assistant"?<AgentPanel s={s} studio={studio}/>:
          <EditPanel studio={studio} s={s}/>}
      </div>
      {s.pending&&<Review key={"preview:"+s.pending.next.ticket} studio={studio} s={s}/>}
    </div>
  </>;
}

function Status({s,studio,history}:{history:()=>void}&Props) {
  const ready=s.current!;
  const issue=s.issue;
  if(issue)return <div className="folio-error" role="alert">
    <Message issue={issue}/>
    <div>
      {issue.page && issue.page<=ready.layout.pages && <Tool icon="focus" label="問題のページへ"
        onClick={()=>{studio.page(issue.page!);studio.drawer(null);}}/>}
      <Tool icon="close" label="警告を閉じる" onClick={()=>studio.say()}/>
    </div>
  </div>;
  const last=s.previous;
  const text=s.busy || (s.pending?"下見中 ・ まだ反映していません":s.status)
    ||(s.draft?"未反映の入力があります":s.changed?"未保存の原稿":"この端末で編集");
  return <div className="folio-status">
    <span className="folio-status-message" role="status">{s.busy?<span className="folio-spinner"/>:<Icon name={s.draft?"edit":s.changed?"paper":"lock"} size={14}/>}{text}</span>
    {s.receipt===ready.revision ? <Tool onClick={()=>studio.confirmDownload()}>保存先を確認した</Tool> :
      last && !s.pending && !s.draft && <Tool onClick={history}>{last.source==="agent"?"AI の差分":"直前の差分"}</Tool>}
    <span>{ready.layout.pages}ページ　{ready.layout.parts.length}項目{ready.layout.scale!==1?"　縮小 "+Math.round(ready.layout.scale*100)+"%":""}</span>
  </div>;
}
function SmallNav({s,studio,search,pages}:{search:()=>void;pages:()=>void}&Props){
  return <nav className="folio-small-nav" aria-label="編集ツール">
    <Tool icon="pages" className="folio-menu" onClick={pages}>ページ</Tool>
    <Tool icon="search" className="folio-menu" disabled={!!s.pending} onClick={search}>検索</Tool>
    {s.pending?
      <Tool icon="eye" className="primary" onClick={()=>studio.drawer("inspector")}>下見を確認</Tool>
    :<>
      <Tool icon="edit" onClick={()=>studio.panel("write")}>編集</Tool>
      <Tool icon="paper" onClick={()=>studio.panel("page")}>用紙</Tool>
      <Tool icon="change" onClick={()=>studio.panel("assistant")}>AI 連携</Tool>
    </>}
  </nav>;
}

function sizeMode(){
  return window.matchMedia("(max-width: 799px)").matches?"small":window.matchMedia("(max-width: 1079px)").matches?"mid":"wide";
}
function useDrawer(studio:Studio,s:View) {
  const [size,measure]=useState(sizeMode);
  useEffect(()=>{
    const listener=()=>measure(sizeMode());
    window.addEventListener("resize",listener);
    return ()=>window.removeEventListener("resize",listener);
  },[]);
  const drawer=size==="small"||size==="mid"&&s.drawer==="list"?s.drawer:null;
  useEffect(()=>{
    if(!drawer)return;
    const last=document.activeElement instanceof HTMLElement?document.activeElement:null;
    const box=document.getElementById("studio-"+drawer);
    if(box&&!box.contains(last))box.focus({preventScroll:true});
    return ()=>{if(studio.get().drawer===null)last?.focus({preventScroll:true});};
  },[drawer,studio]);
  return drawer;
}
type Dialog="save"|"history"|null;

export default function Workspace({initial,leave,refused}:{initial:StudioInput;leave:()=>void;refused?:(issue:AuthorIssue)=>void}) {
  const [studio]=useState(()=>new Studio());
  const input=useRef(initial), fallback=useRef(refused);
  const s=useSyncExternalStore(studio.subscribe,studio.get);
  const [modal,open]=useState<Dialog>(null);
  const drawer=useDrawer(studio,s);
  const [query,setQuery]=useState("");
  const pages=()=>{setQuery("");studio.drawer("list");};
  const back=()=>{if(studio.mayLeave())leave();};
  const history=()=>{studio.revoke();open("history");};
  const search=()=>{
    if(studio.get().pending)return;
    // Keep focus in the initiating gesture. Waiting for the next frame
    // loses the first key on desktop and won't summon some touch keyboards.
    flushSync(()=>studio.drawer("list"));
    const box=document.querySelector<HTMLInputElement>("#studio-find");
    box?.focus();box?.select();
  };
  useEffect(()=>studio.bind(input.current,fallback.current),[studio]);
  useEffect(()=>{
    const guard=(e:BeforeUnloadEvent)=>{if(studio.leaving){e.preventDefault();e.returnValue=true;}};
    const key=(e:KeyboardEvent)=>{
      if(e.defaultPrevented || e.isComposing || modal) return;
      const v=studio.get();
      if(!v.current)return;
      const cmd=e.ctrlKey||e.metaKey;
      const key=e.key.toLowerCase();
      const native=e.target instanceof Element && !!e.target.closest("input,textarea,select,[contenteditable]");
      if(cmd&&key==="f"&&!v.pending){e.preventDefault();search();}
      if(cmd&&key==="s"){e.preventDefault();if(!v.busy)void studio.save(false);}
      if(cmd&&!native&&(key==="z"||key==="y")&&!v.pending&&!v.busy) {
        e.preventDefault();
        const redo=key==="y"||e.shiftKey;
        if(redo?v.current.canRedo:v.current.canUndo)void studio.history(redo?"redo":"undo");
      }
      if(key==="escape"){
        if(drawer)studio.drawer(null);
        else if(v.marking)studio.mark();
        else if(v.multiple)studio.pickMany(false);
        else if(v.pending)void studio.cancel();
      }
      if(!cmd&&!native&&!drawer&&!e.altKey&&(key==="pagedown"||key==="pageup")) {
        e.preventDefault();studio.page(v.page+(key==="pageup"?-1:1));
      }
    };
    window.addEventListener("beforeunload",guard);
    window.addEventListener("keydown",key);
    return ()=>{window.removeEventListener("beforeunload",guard);window.removeEventListener("keydown",key);};
  },[studio,modal,drawer]);
  if(!s.current)return <main className="folio-loading">
    <Mark/>{s.issue?<><Message issue={s.issue}/><button type="button" onClick={back}>開始画面へ</button></>:<span role="status">{s.busy||"作成画面を準備中…"}</span>}
  </main>;
  const props={studio,s};
  const dismiss=()=>open(null);
  const save=(publish:boolean)=>{dismiss();void studio.save(publish);};
  return <VisualPages doc={shown(s)!}><main className="folio" data-drawer={drawer??"none"} data-wide-panel={s.panel==="write"&&
      (s.newKind==="table"||!s.newKind&&s.current.model.blocks.some(b=>b.kind==="table"&&b.id===s.selected.at(-1)))} data-studio={s.current.revision}>
    <div inert={!!drawer}><Header {...props} back={back} save={()=>{studio.revoke();open("save");}} history={history}/></div>
    <div className="folio-main">
      {drawer&&<button type="button" tabIndex={-1} aria-label="パネルを閉じる" className="folio-backdrop" onClick={()=>studio.drawer(null)}/>}
      <aside id="studio-list" className="folio-outline" tabIndex={-1} inert={drawer==="inspector"} aria-label="ページと検索">
        <div className="folio-list-head"><h2>ページと検索</h2><Tool icon="close" label="一覧を閉じる" onClick={()=>studio.drawer(null)}/></div>
        <Outline {...props} query={query} setQuery={setQuery}/>
      </aside>
      <div className="folio-center" inert={!!drawer}>
        <Insert {...props}/>
        <Paper {...props}/>
        <SmallNav {...props} search={search} pages={pages}/>
      </div>
      <aside id="studio-inspector" className="folio-inspector" tabIndex={-1} aria-label="編集パネル" inert={drawer==="list"}>
        <Inspector {...props}/>
      </aside>
    </div>
    <Status {...props} history={history}/>
    {modal==="save"&&<Modal label="PDF を保存" dismiss={dismiss}>
      <p>元ファイルを上書きせず、別名で保存します。</p>
      <button type="button" className="folio-export" onClick={()=>save(false)}>
        <Icon name="edit" size={22}/><span><b>編集用を保存</b><small>この画面で編集を再開。原稿・識別子・画像素材を含みます。</small></span><Icon name="save"/>
      </button>
      <button type="button" className="folio-export" onClick={()=>save(true)}>
        <Icon name="export" size={22}/><span><b>配布用を保存</b><small>編集原稿を含めません。見えている文字の検索・コピーは可能です。</small></span><Icon name="save"/>
      </button>
      <small>取り消し履歴はどちらにも保存されません。</small>
    </Modal>}
    {modal==="history"&&s.previous&&<Modal label={s.previous.source==="agent"?"直前の AI の変更":"直前の変更"} dismiss={dismiss}>
      <Difference from={s.previous.from} to={s.current.model} diff={s.previous.diff}/>
      <Tool icon="undo" disabled={!!s.busy||!!s.pending||!s.current.canUndo} onClick={()=>{dismiss();void studio.history("undo");}}>この変更を元に戻す</Tool>
    </Modal>}
  </main></VisualPages>;
}
