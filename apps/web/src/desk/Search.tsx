import { useEffect,useRef,useState } from "react";
import type { PaperMatches,SearchMatch } from "@pdf-editor/core";
import { resultCap as cap, searchPages, type MatchesSoFar } from "./search-pages";
import { Icon,Tool } from "../studio/Icon";
import type { DocWorker } from "../edit/client";
import type { PageBox,PageGeometry } from "../view/PdfView";

export type PageFind = {hit:SearchMatch;query:string;revision:number};
export type Light = {page:number;revision:number;boxes:readonly PageBox[]};
export const searchId="desk-find";

interface Results extends MatchesSoFar { revision:number; query:string }
const binding=(h:SearchMatch)=>h.page+":"+h.from+":"+h.to;
type Picked={hit:SearchMatch;writable:boolean;query:string;revision:number};

export function PaperSearch({pageCount,jump,paperAction,ready,worker,revision,wide,open,close,onLight,replace,select}:{
  pageCount:number;jump:(page:number,target?:PageBox)=>void;ready:boolean;worker:DocWorker;revision:number;wide:boolean;open:boolean;
  paperAction:()=>number;
  close:()=>void;onLight:(light:Light|null)=>void;replace:(match:PageFind,text:string)=>Promise<void>;
  select:(match:PageFind,signal:AbortSignal)=>Promise<unknown>;
}) {
  const [input,setInput]=useState("");
  const [editing,compose]=useState(false);
  const [found,setFound]=useState<Results>();
  const [selected,pick]=useState<Picked>();
  const [message,inform]=useState("");
  const [replacement,setReplacement]=useState("");
  const [working,wait]=useState(false);
  const [showMore,limit]=useState(80);
  const ticket=useRef(0);
  const selecting=useRef<AbortController | undefined>(undefined);
  useEffect(()=>()=>{ticket.current++;selecting.current?.abort();},[open,worker]);
  const set=()=>{
    ticket.current++;
    selecting.current?.abort();
    onLight(null);
    pick(undefined);inform("");limit(80);
  };
  const query=input.trim()?input:"";
  const correct=found?.revision===revision && found.query===query ? found : undefined;
  const item=selected?.revision===revision&&selected?.query===query?selected:undefined;
  const hits=correct?.hits??[];
  const live=useRef({revision,query,open});
  live.current={revision,query,open};

  useEffect(()=>{
    if(!query||!ready||!open||editing)return;
    let active=true;
    void searchPages(pageCount,
      (page,limit)=>worker.ask<PaperMatches>(id=>({type:"findPaper",id,page,revision,query,limit})),
      ()=>active && live.current.open && live.current.revision===revision && live.current.query===query,
      result=>setFound({...result,revision,query}),
    );
    return ()=>{active=false;};
  },[pageCount,query,revision,worker,ready,open,editing]);
  const at=item?hits.findIndex(h=>binding(h)===binding(item.hit)):-1;
  const list=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(at<0||!open)return;
    if(at>=showMore){limit(at+1);return;}
    const el=list.current;
    const target=el?.children[at];
    if(!el||!target)return;
    const a=el.getBoundingClientRect(),b=target.getBoundingClientRect();
    el.scrollTop+=Math.min(0,b.top-a.top)+Math.max(0,b.bottom-a.bottom);
  },[at,open,showMore]);

  const go=async(hit:SearchMatch,autoClose=false)=>{
    selecting.current?.abort();
    const key=++ticket.current;
    const action=paperAction();
    // Verifying a match can outlast a page click, scroll, or a new attempt
    // to edit. A match is not permission to undo a later user action.
    const current=()=>live.current.open && key===ticket.current &&
      live.current.revision===revision && live.current.query===query &&
      action===paperAction();
    inform("");
    try{
      const r=await worker.ask<{boxes:PageBox[];writable:boolean}>(id=>({type:"findLocation",id,hit,query,revision,select:false}));
      if(!current())return;
      pick({hit,writable:r.writable,query,revision});
      onLight({page:hit.page,revision,boxes:r.boxes});
      jump(hit.page,r.boxes[0]??hit.box);
      if(autoClose&&!wide)close();
    }catch{
      if(current())inform("位置を確かめられませんでした。検索し直してください。");
    }
  };
  function step(direction:1|-1,autoClose=false) {
    if(!hits.length)return;
    const index=at<0?(direction===1?0:hits.length-1):(at+direction+hits.length)%hits.length;
    void go(hits[index]!,autoClose);
  }
  async function review(){
    if(!item?.writable||working)return;
    wait(true);inform("");
    try{await replace(item,replacement);}
    catch(e){inform(e instanceof Error?e.message:"この箇所を置換できません。");}
    finally{wait(false);}
  }
  async function selectShown(){
    if(!item?.writable||working)return;
    wait(true);inform("");
    const active=new AbortController();
    selecting.current=active;
    try {
      await select(item,active.signal);
      if(active.signal.aborted)return;
      onLight(null);
      if(!wide)close();
    }catch(e){
      if(!active.signal.aborted)inform(e instanceof Error?e.message:"この場所の文字を選べません。検索し直してください。");
    }finally{if(selecting.current===active)selecting.current=undefined;wait(false);}
  }
  function clear(){
    setInput("");setReplacement("");set();
  }

  return <aside className="desk-search-pane" id="desk-search-panel" aria-label="文書の検索" role="dialog" aria-modal={!wide||undefined} hidden={!open} inert={!open}>
    <div className="desk-drawer-title"><strong>文書の検索</strong><Tool icon="close" label="検索を閉じる" onClick={close}/></div>
    <div className="desk-find">
      <label><Icon name="search" size={18}/>
        <input type="search" id={searchId} placeholder="文書を検索" aria-label="文書を検索" maxLength={256}
          disabled={!ready} value={input}
          onChange={e=>{setInput(e.target.value);set();}}
          onCompositionStart={()=>{ticket.current++;selecting.current?.abort();compose(true);}} onCompositionEnd={()=>compose(false)}
          onKeyDown={e=>{
            if(e.nativeEvent.isComposing || editing || e.keyCode===229)return;
            if(e.key==="Escape"&&input){e.stopPropagation();e.preventDefault();clear();}
            if(e.key==="Enter"){e.preventDefault();step(e.shiftKey?-1:1);}
          }}/>
        {!input&&<kbd>{/Mac|iPhone|iPad/.test(navigator.platform)?"⌘ F":"Ctrl F"}</kbd>}
      </label>
      {query && !editing && <>
        <div className="desk-search-tools">
          <span role="status">
            {correct?.searching ? "検索中… "+correct.pages+"/"+pageCount+" ページ" :
              correct ? (at>=0?(at+1)+" / ":"")+correct.total+" 件" : "検索中…"}
          </span>
          <Tool icon="up" label="前の一致" disabled={!hits.length} onClick={()=>step(-1)}/>
          <Tool icon="down" label="次の一致" disabled={!hits.length} onClick={()=>step(1)}/>
          <Tool icon="close" label="検索語を消す" onClick={clear}/>
        </div>
        {item?.writable && <Tool className="desk-pick-text" icon="mark" onClick={()=>void selectShown()}
          disabled={working}>紙面で選択</Tool>}
        <details className="desk-replace">
          <summary>選んだ箇所を置換</summary>
          <label>置換後の文字
            <input maxLength={8192} value={replacement}
              placeholder="空欄なら削除" onChange={e=>setReplacement(e.target.value)}/>
          </label>
          <Tool icon="eye" onClick={()=>void review()} disabled={!item?.writable||working||query===replacement}>変更を下見</Tool>
          {item&&!item.writable&&<p>この箇所は読めますが、正確に選び直せないか、編集できません。</p>}
          {!item&&<p>先に検索結果を一つ選んでください。</p>}
        </details>
      </>}
    </div>
    {query&&!editing?<div className="desk-find-results">
      {message&&<p role="alert">{message}</p>}
      {correct?.unreadable ? <p>検索できなかったページ：{correct.unreadable}</p>:null}
      {correct&&!correct.searching&&!hits.length&&<p>一致する文字は見つかりませんでした。</p>}
      <div className="desk-result-list" ref={list}>
        {hits.slice(0,showMore).map((hit,i)=><button key={binding(hit)} type="button" className="desk-result"
          aria-pressed={at===i} data-page-match={hit.page+1} onClick={()=>void go(hit,true)}>
          <span>{hit.page+1}<small>ページ</small></span>
          <bdi>{hit.left}<mark>{query}</mark>{hit.right}</bdi>
        </button>)}
        {hits.length>showMore&&<Tool onClick={()=>limit(showMore+80)}>さらに表示</Tool>}
        {correct&&correct.total>cap&&<p>最初の{cap}件を表示。検索する文字を長くすると絞り込めます。</p>}
      </div>
    </div>:open&&<>
      <div className="desk-strip-title"><h2>ページ</h2><span>{pageCount} 枚</span></div>
    </>}
  </aside>;
}
export function SearchLight({boxes,geometry}: {boxes:readonly PageBox[];geometry:PageGeometry}){
  const [a,b,c,d,e,f]=geometry.toView;
  return <svg aria-hidden="true" className="desk-light">
    {boxes.map(([l,r,t,m],i)=><polygon key={i} data-search-light="" points={[[l,r],[l,m],[t,m],[t,r]].map(([x,y])=>
      (a*x!+c*y!+e)+","+(b*x!+d*y!+f)).join(" ")}/>)}
  </svg>;
}
