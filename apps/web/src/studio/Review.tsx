import { memo, useState } from "react";
import { changedSpan } from "./changes";
import type { AuthorDiff, AuthorIssue, AuthorModel, NamedBlock } from "@pdf-editor/core";
import { Tick, type Props } from "./Fields";
import { Icon, Tool } from "./Icon";
import { title, viewKey } from "./studio";

export function Message({issue}:{issue:AuthorIssue}) {
  const where=[issue.operation!==undefined?"操作 "+(issue.operation+1):"",issue.id,issue.other,
    issue.page?issue.page+"ページ":""].filter(Boolean).join(" ・ ");
  return <div className={"folio-message "+issue.severity}>
    <strong>{issue.message}</strong>
    {where&&<small>{where}</small>}
    <span>{issue.next}</span>
  </div>;
}

function preview(b:NamedBlock) {
  switch(b.kind) {
    case "paragraph":case "heading":return b.text;
    case "table":return [b.columns.map(c=>c.label).join(" ｜ "),...b.rows.map(r=>b.columns.map(c=>r.cells[c.id]).join(" ｜ "))].join("\n");
    case "list":return b.items.join("\n");
    case "shape":return b.label??"図形";
    case "image":return b.alt;
    case "equation":return b.latex;
    default:return title[b.kind];
  }
}
const Pair=memo(function Pair({old,value}:{old?:string;value?:string}) {
  if (old===value)return null;
  const delta=old&&value?changedSpan(old,value):undefined;
  const show=(parts:readonly [string,string,string])=>
    <>{parts[0]}{parts[1]&&<mark>{parts[1]}</mark>}{parts[2]}</>;
  return <div className="folio-pair">
    {old!==undefined&&<del><b>前</b>{delta?show(delta.was):old}</del>}
    {value!==undefined&&<ins><b>後</b>{delta?show(delta.next):value}</ins>}
  </div>;
});
const sections:Record<string,string>={paper:"用紙",title:"文書名",styles:"書式",language:"言語"};
const json=(value:unknown)=>JSON.stringify(value,null,2);
export function Difference({from,to,diff}:{from:AuthorModel;to:AuthorModel;diff:AuthorDiff}) {
  const [limit,show]=useState(24);
  const entries=[
    ...diff.inserted.map(id=>({id,label:"追加"})),...diff.removed.map(id=>({id,label:"削除"})),
    ...diff.changed.map(id=>({id,label:"変更"})),...diff.moved.map(id=>({id,label:"移動"})),
  ];
  const data=(model:AuthorModel)=>new Map(model.blocks.map((b,i)=>[b.id,{b,n:i+1}]));
  const before=data(from),after=data(to);
  return <div className="folio-diff">
    {diff.settings.map(key=>{
      const k=key as keyof AuthorModel;
      return <details key={key}><summary>{sections[key]??key} の設定を変更</summary>
        <Pair old={json(from[k])} value={json(to[k])}/></details>;
    })}
    {entries.slice(0,limit).map(({id,label})=>{
      const a=before.get(id),b=after.get(id);
      const block=b?.b??a?.b;
      if(!block)return null;
      return <div className="folio-change" key={label+":"+id}>
        <div><b>{label}</b> {title[block.kind]} <code>{id}</code></div>
        {a && b && a.n!==b.n && <small>位置 {a.n} → {b.n}</small>}
        <Pair old={a&&preview(a.b)} value={b&&preview(b.b)}/>
        {label!=="移動"&&<details><summary>すべての値</summary><Pair old={json(a?.b)} value={json(b?.b)}/></details>}
      </div>;
    })}
    {limit<entries.length&&<Tool onClick={()=>show(limit+24)}>次の変更を表示</Tool>}
    {!!diff.reflowed.length&&<details><summary>再配置・表示が変わる項目 {diff.reflowed.length}件</summary>
      <p>{diff.reflowed.join("、")}</p></details>}
  </div>;
}

export function Review({s,studio}:Props) {
  const {next,batch,source}=s.pending!;
  const [accepted,accept]=useState(false);
  const notices=next.layout.notices;
  const warnings=notices.some(n=>n.severity==="warning");
  const ready=!s.before&&s.rendered===viewKey(next.revision,s.page)&&!s.busy&&(!warnings||accepted);
  return <div className="folio-review">
    <div className="folio-fields">
      <h2><Icon name="eye"/>{source==="agent"?"AI の提案":"変更の下見"}</h2>
      <div className="folio-compare">
        <Tool aria-pressed={s.before} onClick={()=>studio.compare(true)}>変更前</Tool>
        <Tool aria-pressed={!s.before} onClick={()=>studio.compare(false)}>変更後</Tool>
      </div>
      <div className="folio-between"><b>{batch.ops.length}操作</b><span>全{s.current!.layout.pages} → {next.layout.pages}ページ</span></div>
      {!!next.diff.pages.length&&<div className="folio-jump">変更ページ
        {next.diff.pages.map(page=>{
          const removed=page>next.layout.pages;
          return <Tool key={page} aria-pressed={page===s.page} onClick={()=>{
            studio.compare(removed);studio.page(page);studio.drawer(null);
          }}>{removed?"削除 ":""}{page}</Tool>;
        })}
      </div>}
      {notices.map((issue,i)=><Message issue={issue} key={i}/>)}
      <Difference from={s.current!.model} to={next.model} diff={next.diff}/>
      <details><summary>操作の内容</summary><pre>{json(batch.ops)}</pre></details>
    </div>
    <div className="folio-review-end">
      {warnings&&<Tick value={accepted} change={accept} label="注意事項を確認しました"/>}
      <div className="folio-two">
        <Tool disabled={!!s.busy} onClick={()=>void studio.cancel()}>下見を破棄</Tool>
        {s.before?<Tool icon="eye" onClick={()=>studio.compare(false)}>変更後を見る</Tool>:
          <Tool className="primary" icon="check" disabled={!ready} onClick={()=>void studio.accept(accepted)}>一括反映</Tool>}
      </div>
    </div>
  </div>;
}
