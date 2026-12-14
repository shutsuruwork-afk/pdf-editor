import { useEffect,useRef,useState } from "react";
import type { PaperMatches,SearchMatch } from "@pdf-editor/core";
import { Icon,Tool } from "../studio/Icon";
import type { DocWorker } from "../edit/client";
import type { PageBox,PageGeometry } from "../view/PdfView";

export type PageFind = {hit:SearchMatch;query:string;revision:number};
export type Light = {page:number;revision:number;boxes:readonly PageBox[]};
export const searchId="desk-find";
const cap=600;

interface Results {
  revision:number; query:string; hits:SearchMatch[]; total:number; pages:number; unreadable:number; searching:boolean;
}
const binding=(h:SearchMatch)=>h.page+":"+h.from+":"+h.to;
type Picked={hit:SearchMatch;writable:boolean;query:string;revision:number};

export function PaperSearch({pageCount,jump,ready,worker,revision,wide,open,close,onLight,replace,select}:{
  pageCount:number;jump:(page:number,target?:PageBox)=>void;ready:boolean;worker:DocWorker;revision:number;wide:boolean;open:boolean;
  close:()=>void;onLight:(light:Light|null)=>void;replace:(match:PageFind,text:string)=>Promise<void>;
  select:(match:PageFind)=>Promise<unknown>;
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
  const set=()=>{
    ticket.current++;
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
    const timer=window.setTimeout(()=>{
      const r:Results={revision,query,hits:[],total:0,pages:0,unreadable:0,searching:true};
      let last=performance.now();
      const render=()=>{last=performance.now();setFound({...r,hits:r.hits.slice()});};
      render();
      void(async()=>{
        for(let page=0;page<pageCount&&active;page++){
          let response:PaperMatches|undefined;
          try {response=await worker.ask<PaperMatches>(id=>({type:"findPaper",id,page,revision,query,limit:cap-r.hits.length}));}
          catch {r.unreadable++;}
          if(!active)return;
          r.pages++;
          if(response){r.total+=response.total;r.hits.push(...response.matches);}
          if(performance.now()-last>90 || r.pages===1)render();
          // Release the thread between pages. Both the worker and the input
          // must be able to switch revision before requesting another page.
          await new Promise<void>(done=>window.setTimeout(done,0));
        }
        if(active){r.searching=false;render();}
      })();
    },130);
    return ()=>{active=false;clearTimeout(timer);};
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
    const key=++ticket.current;
    inform("");
    try{
      const r=await worker.ask<{boxes:PageBox[];writable:boolean}>(id=>({type:"findLocation",id,hit,query,revision,select:false}));
      if(!live.current.open||key!==ticket.current||live.current.revision!==revision||live.current.query!==query)return;
      pick({hit,writable:r.writable,query,revision});
      onLight({page:hit.page,revision,boxes:r.boxes});
      jump(hit.page,r.boxes[0]??hit.box);
      if(autoClose&&!wide)close();
    }catch{
      if(key===ticket.current)inform("位置を確かめられませんでした。検索し直してください。");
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
    try {
      await select(item);
      onLight(null);
      if(!wide)close();
    }catch(e){inform(e instanceof Error?e.message:"この場所の文字を選べません。");}
    finally{wait(false);}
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
          onCompositionStart={()=>compose(true)} onCompositionEnd={()=>compose(false)}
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
