import { useEffect, useRef, useState } from "react";
import type { AuthorMatch } from "@pdf-editor/core";
import { Icon, Tool } from "./Icon";
import { type Studio, type View, title } from "./studio";
import { problem } from "./protocol";

const fields:Record<string,string> = {"@title":"文書名","@header":"ヘッダー","@footer":"フッター"};

export function Outline({studio,s}:{studio:Studio; s:View}) {
  const active=s.current!;
  const [query,setQuery]=useState(""),[replacement,setReplacement]=useState("");
  const [matches,setMatches]=useState<AuthorMatch[]>([]);
  const [seeking,setSeeking]=useState(false);
  const [multi,pickMany]=useState(false);
  const [limit,setLimit]=useState(150);
  const results=useRef<HTMLDivElement>(null);
  const search=!!query.trim();
  useEffect(()=>{
    let obsolete=false;
    setMatches([]);setLimit(150);
    if (!query.trim()) {setSeeking(false);return;}
    setSeeking(true);
    const start=window.setTimeout(()=>{
      void studio.find(query).then(list=>{if(!obsolete)setMatches(list);})
        .catch(e=>{if(!obsolete)studio.warn(e);})
        .finally(()=>{if(!obsolete)setSeeking(false);});
    },95);
    return ()=>{obsolete=true;clearTimeout(start);};
  },[query,active.revision,studio]);
  const all=[...active.layout.parts,...active.layout.fields];
  const include=new Map(matches.map(item=>[item.id,item]));
  const parts=search?all.filter(p=>include.has(p.id)):active.layout.parts;
  const current=search?s.focus?.id??s.selected.at(-1):s.selected.at(-1);
  const count=parts.length;
  const at=parts.findIndex(p=>p.id===current);
  useEffect(()=>{
    if (at<0 || s.drawer==="list") return;
    const box=results.current;
    if (!box) return;
    if(at>=limit){setLimit(at+1);return;}
    const target=box.children[at] as HTMLElement|undefined;
    if(target && (target.offsetTop<box.scrollTop||target.offsetTop+target.offsetHeight>box.scrollTop+box.clientHeight)){
      box.scrollTop=Math.max(0,target.offsetTop-box.clientHeight*.26);
    }
  },[at,limit,s.drawer]);
  const locked=!!s.busy||!!s.pending;
  function select(index:number,multiple=false) {
    const part=parts[index];
    if(!part || locked) return;
    if(fields[part.id]&&multiple)return;
    studio.select(part.id,multiple,!multiple,include.get(part.id));
  }
  function replace(all:boolean) {
    if (!search||locked||s.draft||seeking||!count) return;
    if(!all && at<0)return;
    const here=parts[at]!;
    if(query===replacement){studio.warn(problem("検索する文字と置換する文字が同じです。"));return;}
    void studio.propose({ops:[{op:"replace",find:query,with:replacement,...(all?{all:true}:{id:here.id,all:true})}]});
  }
  function label(id:string,fallback:string) {
    const row=include.get(id);
    if(!row)return fields[id] ?? fallback;
    return <><small>{fields[id] ? fields[id]+" ・ " : ""}{row.field==="hidden"?"説明・非表示　":""}</small>
      {row.left}<mark>{query}</mark>{row.right}</>;
  }
  return <div className="folio-outline-body">
    <div className="folio-search">
      <label>
        <Icon name="search" size={18}/>
        <input id="studio-find" value={query} type="search" placeholder="文書を検索" aria-label="文書を検索"
          onChange={e=>setQuery(e.target.value)} maxLength={8192} disabled={locked}
          onKeyDown={e=>{
            if(e.nativeEvent.isComposing)return;
            if(e.key==="Enter"&&count) { e.preventDefault();select(at<0?0:(at+(e.shiftKey?-1:1)+count)%count); }
          }}/>
        {!query && <kbd>{/Mac|iPhone|iPad/.test(navigator.platform)?"⌘ F":"Ctrl F"}</kbd>}
      </label>
      {search && <details>
        <summary>置換する</summary>
        <input type="text" placeholder="置換後の文字（空欄で削除）" value={replacement} aria-label="置換後の文字" onChange={e=>setReplacement(e.target.value)}/>
        <div className="folio-row"><Tool disabled={locked||s.draft||seeking||at<0} onClick={()=>replace(false)}>選択を下見</Tool>
          <Tool disabled={locked||s.draft||seeking||!count} onClick={()=>replace(true)}>全文で下見</Tool></div>
        <small>{s.draft?"先に入力を反映してください。":"選択した1項目または文書全体を下見します。空欄なら削除です。"}</small>
      </details>}
    </div>
    <div className="folio-section-head">
      <span>{search?(seeking?"検索中":count+"件の項目 ・ "+matches.reduce((n,v)=>n+v.count,0)+"か所"):"文書の構成"}</span>
      <Tool aria-pressed={multi} disabled={locked} onClick={()=>pickMany(!multi)}>{multi?"選択終了":"複数選択"}</Tool>
    </div>
    {multi&&<div className="folio-many">
      <span>{s.selected.length}件を選択</span>
      <Tool disabled={locked||!s.selected.length} onClick={()=>studio.panel("assistant")}>提案を依頼<Icon name="go"/></Tool>
    </div>}
    <div className="folio-results" ref={results}>
      {parts.slice(0,limit).map((part,i)=>
        <button key={part.id} type="button" data-block={part.id}
          className={"folio-node "+part.kind}
          aria-pressed={search&&s.focus?current===part.id:s.selected.includes(part.id)} disabled={locked||!!fields[part.id]&&multi}
          title={(fields[part.id]??title[part.kind])+" · "+part.id+"　"+part.preview}
          onClick={e=>select(i,multi||e.shiftKey||e.ctrlKey||e.metaKey)}>
          {multi && s.selected.includes(part.id) ? <Icon name="check"/> : <Icon name={part.kind} size={15}/>}
          <span>{label(part.id,part.preview||title[part.kind])}</span>
          <small>{part.fragments[0]?.page??"–"}</small>
        </button>)}
      {!count&&!seeking&&<p className="folio-empty">{search?"一致する項目はありません。":"本文や見出しを加えると、ここから選べます。"}</p>}
      {count>limit && <Tool onClick={()=>setLimit(limit+150)}>さらに表示</Tool>}
    </div>
    <div className="folio-outline-end">
      <Tool icon="add" onClick={()=>studio.insert("paragraph")} disabled={locked}>本文を追加</Tool>
      <Tool label="範囲を指定" aria-pressed={s.marking} icon="mark" disabled={locked} onClick={()=>studio.mark()}/>
    </div>
  </div>;
}
