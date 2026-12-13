import { useRef, useState } from "react";
import type { AuthorOperation, Paper } from "@pdf-editor/core";
import { Field, FormBar, Scalar, shortcut, useHit, type Props } from "./Fields";
import { Icon, Tool } from "./Icon";

const sheets:[string,number,number][]=[
  ["A4",595.28,841.89],["A5",419.53,595.28],["B5",515.91,728.5],["Letter",612,792],
];

export function PageForm({studio,s}:Props) {
  const {model,layout}=s.current!;
  const sheet=layout.sheet;
  const [title,name]=useState(model.title??"");
  const [changes,set]=useState<Extract<AuthorOperation,{op:"paper"}>["fields"]>({});
  const form=useRef<HTMLFormElement>(null);
  useHit(form,s.focus);
  function change(values:typeof changes) {
    studio.type();set(old=>({...old,...values}));
  }
  function apply(preview:boolean) {
    if(!form.current?.reportValidity())return;
    const ops:AuthorOperation[]=[];
    if ((model.title??"")!==title)ops.push({op:"title",text:title||null});
    const fields=Object.fromEntries(Object.entries(changes).filter(([k,v])=>
      v!==null || Object.hasOwn(model.paper??{},k)));
    if(Object.keys(fields).length)ops.push({op:"paper",fields});
    if(!ops.length) {studio.resetDraft();return;}
    void studio.propose({ops},preview);
  }
  const paper:Paper={...model.paper,...Object.fromEntries(Object.entries(changes).map(([k,v])=>[k,v??undefined]))};
  const w=paper.width??sheet.width,h=paper.height??sheet.height;
  const margin=Array.isArray(changes.margin)?changes.margin:sheet.margin;
  return <form className="folio-form" ref={form} onKeyDown={shortcut} onSubmit={e=>{e.preventDefault();apply(false);}}>
    <fieldset className="folio-fields" disabled={!!s.busy}>
      <div className="folio-between"><h2><Icon name="paper"/>文書と用紙</h2>
        <Tool icon="verify" disabled={s.draft||!!s.busy} onClick={()=>void studio.check()}>全ページを検査</Tool>
      </div>
      <Field label="文書名" note="編集用にも残ります"><input data-match="@title" value={title} maxLength={256}
        onChange={e=>{studio.type();name(e.target.value);}} placeholder="無題"/></Field>
      <div className="folio-sheets">
        {sheets.map(([label,width,height])=><Tool key={label} aria-pressed={Math.min(w,h)===width&&Math.max(w,h)===height}
          onClick={()=>change(w>h?{width:height,height:width}:{width,height})}>{label}</Tool>)}
      </div>
      <div className="folio-two">
        <Scalar label="用紙幅" value={w} min={72} change={width=>change({width})}/>
        <Scalar label="用紙の高さ" value={h} min={72} change={height=>change({height})}/>
      </div>
      <Tool icon="change" onClick={()=>change({width:h,height:w})}>縦・横を入れ替え</Tool>
      <div className="folio-two">
        {["上","右","下","左"].map((side,i)=><Scalar key={i} value={margin[i]} label={side+"余白"}
          change={v=>{const m:[number,number,number,number]=[...margin];m[i]=v;change({margin:m});}}/>)}
      </div>
      <Field label="ヘッダー"><input data-match="@header" maxLength={240} value={paper.header??""} onChange={e=>change({header:e.target.value||null})}/></Field>
      <Field label="フッター"><input data-match="@footer" maxLength={240} value={paper.footer??""} placeholder="{page} / {pages}"
        onChange={e=>change({footer:e.target.value||null})}/></Field>
      <small>ページ番号は <code>{"{page}"}</code>、総ページ数は <code>{"{pages}"}</code>、文書名は <code>{"{title}"}</code> と入力します。</small>
      <details className="folio-more"><summary>ページ数の制限</summary>
        <div className="folio-fields">
          <Scalar label="ページ上限" min={1} max={512} step={1} unit="枚" optional value={paper.maxPages} change={v=>change({maxPages:Number.isFinite(v)?v:null})}/>
          <Scalar label="許可する縮小の下限" value={Math.round((paper.minScale??1)*100)} min={60} max={100} unit="%" step={1}
            change={v=>change({minScale:v/100})}/>
          <small>通常は縮小しません。指定したページ数に収まらない場合だけ、本文をこの倍率まで縮めます。</small>
        </div>
      </details>
    </fieldset>
    {s.draft&&<FormBar s={s} studio={studio} can={!s.busy} preview={()=>apply(true)}/>}
  </form>;
}
