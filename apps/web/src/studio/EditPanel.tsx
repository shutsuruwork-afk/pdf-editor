import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AuthorBlock, AuthorOperation, TypeStyle } from "@pdf-editor/core";
import { Icon, Tool } from "./Icon";
import { Field, FormBar, Scalar, shortcut, Tick, useHit, type Props } from "./Fields";
import { GridEdit } from "./Grid";
import { selectedBlock, title, type Kind, type LocalInput } from "./studio";
import { nonce } from "./grant";
import { problem } from "./protocol";

function make(kind: Kind): AuthorBlock {
  switch(kind) {
    case "heading":case "paragraph": return {kind,text:""};
    case "table": return {kind,columns:[{id:"a",label:"項目"},{id:"b",label:"内容"}],
      rows:[{id:"first",cells:{a:"",b:""}},{id:"second",cells:{a:"",b:""}}]};
    case "list":return {kind,items:[""]};
    case "shape":return {kind,shape:"rectangle",height:36,fill:"#287766"};
    case "image":return {kind,asset:"",alt:""};
    case "equation":return {kind,latex:""};
    case "contents":case "break":return {kind};
  }
}
function assign<T extends object>(b:T,fields:object):T {
  const result={...b};
  for (const [key,value] of Object.entries(fields)) {
    if(value===undefined)Reflect.deleteProperty(result,key);
    else Reflect.set(result,key,value);
  }
  return result;
}
function changed(before:object,after:object) {
  const a=before as Record<string,unknown>,b=after as Record<string,unknown>;
  const fields:Record<string,unknown>={};
  for(const k of new Set([...Object.keys(a),...Object.keys(b)])){
    if(k==="kind" || k==="id")continue;
    if(JSON.stringify(a[k])!==JSON.stringify(b[k]))fields[k]=b[k]??null;
  }
  return fields;
}
type Levels=1|2|3;
function Depth({label,value,choose}:{label:string;value?:Levels;choose:(v:Levels)=>void}){
  return <Field label={label}><select value={value} onChange={e=>choose(+e.target.value as Levels)}>
    <option value={1}>1　大見出し</option><option value={2}>2　中見出し</option><option value={3}>3　小見出し</option>
  </select></Field>;
}
function Color({label,value,change}:{label:string;value:string;change:(c:string)=>void}){
  return <label className="folio-paint"><input type="color" value={value} aria-label={label}
    onChange={e=>change(e.target.value)}/><span>{label}</span><code>{value}</code></label>;
}

function Appearance({block,f,set}:{block:AuthorBlock;f:TypeStyle;set:(p:TypeStyle)=>void}){
  const text=block.kind!=="shape"&&block.kind!=="image";
  return <details className="folio-more"><summary>{text?"書式と間隔":"配置と間隔"}</summary>
    <div className="folio-fields">
      {text&&<>
        <Field label="書体"><select value={f.font} onChange={e=>set({font:e.target.value})}>
          <option value="body">ゴシック</option><option value="bold">太ゴシック</option><option value="serif">明朝</option>
        </select></Field>
        <div className="folio-two">
          <Scalar label="文字サイズ" min={4} max={300} value={f.size} change={size=>set({size})}/>
          <Scalar label="行の高さ" min={1} max={5} value={f.leading} unit="倍" change={leading=>set({leading})}/>
        </div>
        <Color label="文字色" value={f.color??"#1c2c36"} change={color=>set({color})}/>
      </>}
      <Field label="揃え方"><select value={f.align} onChange={e=>set({align:e.target.value as TypeStyle["align"]})}>
        <option value="start">左揃え</option><option value="center">中央揃え</option><option value="end">右揃え</option>
      </select></Field>
      {!block.at&&<div className="folio-two">
        <Scalar label="前の空き" max={800} value={f.before} change={before=>set({before})}/>
        <Scalar label="後の空き" max={800} value={f.after} change={after=>set({after})}/>
      </div>}
      <Scalar label="内側の空き" max={800} value={f.padding} change={padding=>set({padding})}/>
      {text&&<Color label="背景色" value={f.fill??"#ffffff"} change={fill=>set({fill})}/>}
    </div>
  </details>;
}

export function EditPanel({studio,s}:Props) {
  const current=s.current!, {model}=current, a=selectedBlock(s);
  const at=model.blocks.findIndex(v=>v.id===a?.id);
  const selected=s.selected.at(-1);
  const [b,setBlock]=useState<AuthorBlock>(()=>{
    if (a) return a;
    const fresh=make(s.newKind??"paragraph");
    if(s.area && fresh.kind!=="break"){
      const {page,x,y,width,height}=s.area;
      fresh.at={page,x,y,width};
      if(fresh.kind==="shape")fresh.height=height;
      if(fresh.kind==="image")fresh.width=width;
    }
    return fresh;
  });
  const [style,setStyle]=useState<TypeStyle>({});
  const [where,setWhere]=useState<"first"|"last"|"after">(selected&&!s.area?"after":"last");
  const [attached,attach]=useState<LocalInput["attachment"]>();
  const [range,pick]=useState<[number,number]>();
  const form=useRef<HTMLFormElement>(null);
  const skip=a?.kind==="list" && s.focus
    ? a.items.slice(0,Number(s.focus.key)).reduce((n,line)=>n+line.length+1,0) : 0;
  useHit(form,s.focus && a?.id===s.focus.id ? s.focus : undefined,skip);
  useEffect(()=>{
    const input=form.current?.querySelector<HTMLTextAreaElement>("#studio-text");
    if(!input || !a)return;
    function capture(){
      if(!input || document.activeElement!==input) return;
      const {selectionStart:start,selectionEnd:end}=input;
      pick(start===end?undefined:[start,end]);
    }
    input.addEventListener("select",capture);
    input.addEventListener("selectionchange",capture);
    return ()=>{input.removeEventListener("select",capture);input.removeEventListener("selectionchange",capture);};
  },[a,s.focus]);
  const role=b.kind==="heading"?"heading"+(b.level??1):b.kind;
  const own=b.style?model.styles?.[b.style]:undefined;
  const f={...current.roles?.[role],...own,...style};
  const patch=(fields:object)=>{studio.type();setBlock(old=>assign(old,fields));};
  const format=(p:TypeStyle)=>{studio.type();setStyle(prev=>({...prev,...p}));};
  const act=(op:AuthorOperation,preview=true)=>void studio.propose({ops:[op]},preview);
  function apply(preview:boolean) {
    if(!form.current?.reportValidity() || !can || s.busy)return;
    const ops:AuthorOperation[]=[];
    let block={...b};
    if (Object.keys(style).length){
      const name=b.style && /^local-[a-f0-9]{16}$/.test(b.style) &&
        model.blocks.filter(item=>item.style===b.style).length===1 ? b.style : "local-"+nonce().slice(0,16);
      ops.push({op:"style",name,fields:{...own,...style}});
      block={...block,style:name};
    }
    if(a){
      const fields=changed(a,block);
      if(Object.keys(fields).length)ops.push({op:"update",id:a.id,fields});
    }else{
      ops.push({op:"insert",block,...(where==="first"?{after:null}:where==="after"?{after:selected}:{})});
    }
    if (!ops.length) {studio.resetDraft();studio.say("同じ入力なので変更はありません。");return;}
    void studio.propose({ops,attachment:attached},preview);
  }
  const can=!!(!s.busy && (!a || s.draft) && (b.kind!=="image"||b.asset));
  const sheet=current.layout.sheet;
  const bound=sheet.width-sheet.margin[1]-sheet.margin[3];
  const pages=a?current.layout.parts.find(p=>p.id===a.id)?.fragments.map(b=>b.page):undefined;
  let body:ReactNode;
  switch(b.kind) {
    case "paragraph":case "heading":body=<>{b.kind==="heading"&&<Depth label="階層" value={b.level??1} choose={level=>patch({level})}/>}
      <Field label={b.kind==="heading"?"見出しの文字":"本文の文字"} note={b.text.length+"字"}>
        <textarea data-match="" id="studio-text" required value={b.text} rows={b.kind==="heading"?3:7}
          placeholder={b.kind==="heading"?"見出しを入力":"ここに本文を入力、または貼り付け"}
          maxLength={b.kind==="heading"?2048:100000}
          onChange={e=>patch({text:e.target.value})}
          onSelect={e=>{const el=e.currentTarget;pick(el.selectionStart===el.selectionEnd?undefined:[el.selectionStart,el.selectionEnd]);}} />
      </Field>
      {a&&!s.draft&&range &&<Tool icon="change" onClick={()=>studio.selectText(a.id,range[0],range[1])}>選んだ文字だけを依頼</Tool>}
    </>;break;
    case "table":body=<GridEdit studio={studio} value={b} update={patch}/>;break;
    case "list":body=<>
      <Field label="項目" note="1行に1つ">
        <textarea data-match={s.focus?.key} required value={b.items.join("\n")} rows={6} onChange={e=>patch({items:e.target.value.split("\n")})}/>
      </Field>
      <Tick label="番号を付ける" value={!!b.ordered} change={ordered=>patch({ordered})}/>
    </>;break;
    case "equation":body=<>
      <Field label="数式（LaTeX）"><textarea data-match="" required rows={4} className="folio-code"
        value={b.latex} onChange={e=>patch({latex:e.target.value})} placeholder={String.raw`\frac{a+b}{2}`}/></Field>
      <small>分数、平方根、上付き・下付きなど。数式環境の記号は不要です。</small>
    </>;break;
    case "image":body=<>
      <Field label={b.asset?"画像を変更":"画像を選ぶ"} note="PNG / JPEG">
        <input type="file" accept="image/png,image/jpeg" onChange={e=>{
          const file=e.target.files?.[0];
          if(!file) return;
          if(file.size>32*1024*1024) { studio.warn(problem("画像は32 MiB以内で選んでください。"));e.target.value="";return; }
          const id="photo-"+nonce().slice(0,16);
          attach({id,file});patch({asset:id});
        }}/>
      </Field>
      <Field label="代替テキスト" note="編集用にも残ります"><textarea data-match="" rows={2} required value={b.alt} placeholder="画像を説明する短い言葉" onChange={e=>patch({alt:e.target.value})}/></Field>
      <small>画像の向きとサイズを下見で確認してください。</small>
      <div className="folio-two">
        <Scalar label="幅" value={b.width} min={1} optional change={n=>patch({width:Number.isFinite(n)?n:undefined})}/>
        <Scalar label="高さ" value={b.height} min={1} optional change={n=>patch({height:Number.isFinite(n)?n:undefined})}/>
      </div>
    </>;break;
    case "shape":body=<>
      <Field label="形"><select value={b.shape} onChange={e=>patch({shape:e.target.value})}>
        <option value="rectangle">四角形</option><option value="ellipse">楕円</option><option value="line">線</option>
      </select></Field>
      <div className="folio-two">
        <Scalar label="幅" min={1} optional value={b.width} change={n=>patch({width:Number.isFinite(n)?n:undefined})}/>
        <Scalar label="高さ" min={.1} value={b.height} change={height=>patch({height})}/>
      </div>
      <Color label="塗り" value={b.fill??"#287766"} change={fill=>patch({fill})}/>
      <Tick label="輪郭を付ける" value={!!b.stroke} change={v=>patch({stroke:v?"#202d2b":undefined})}/>
      {b.stroke && <><Color label="輪郭" value={b.stroke} change={stroke=>patch({stroke})}/>
        <Scalar label="線幅" min={.05} max={240} value={b.thickness??1} change={thickness=>patch({thickness})}/></>}
      <Field label="説明（任意）"><input data-match="" value={b.label??""} onChange={e=>patch({label:e.target.value||undefined})}/></Field>
    </>;break;
    case "contents":body=<><Depth label="目次に含める階層" value={b.depth??3} choose={depth=>patch({depth})}/>
      <small>見出しの内容とページ番号から、目次が自動的に更新されます。</small></>;break;
    case "break":body=<p>次の項目から、新しいページを始めます。</p>;break;
  }
  return <form className="folio-form" ref={form} onKeyDown={shortcut} onSubmit={e=>{e.preventDefault();apply(false);}}>
    <fieldset disabled={!!s.busy} className="folio-fields">
      <div className="folio-between"><h2><Icon name={b.kind}/>{title[b.kind]}{!a&&"を追加"}</h2>
        {a?(pages?.length?<small>{pages[0]}{pages.at(-1)!==pages[0]&&"–"+pages.at(-1)}ページ</small>:null):
          selected?<Tool icon="close" label="追加をやめる" onClick={()=>studio.select(selected)}/>:null}</div>
      {pages?.length && !pages.includes(s.page)?<Tool className="folio-source-page" icon="left"
        onClick={()=>{studio.page(pages[0]!);studio.drawer(null);}}>{pages[0]}ページの編集箇所へ戻る</Tool>:null}
      {!a&&model.blocks.length>0&&!b.at&&<Field label="挿入位置">
        <select value={where} onChange={e=>setWhere(e.target.value as typeof where)}>
          {selected&&<option value="after">選択項目の後</option>}<option value="first">文書の先頭</option><option value="last">文書の末尾</option>
        </select></Field>}
      {body}
      {b.kind!=="break"&&<>
        <Appearance block={b} f={f} set={format}/>
        <details className="folio-more" open={b.at?true:undefined}><summary>ページ上の位置</summary>
          <div className="folio-fields"><Tick label="位置を固定する" value={!!b.at} change={v=>patch({at:v?{
            page:s.page,x:sheet.margin[3],y:sheet.margin[0],width:bound,
          }:undefined})}/>
          {b.at&&<div className="folio-two">
            <Scalar label="ページ" min={1} max={512} step={1} value={b.at.page} unit="" change={page=>patch({at:{...b.at,page}})}/>
            <Scalar label="固定幅" min={1} value={b.at.width} change={width=>patch({at:{...b.at,width}})}/>
            <Scalar label="左から" value={b.at.x} change={x=>patch({at:{...b.at,x}})}/>
            <Scalar label="上から" value={b.at.y} change={y=>patch({at:{...b.at,y}})}/>
          </div>}
          <small>固定した項目は本文に続いて移動しません。重なる場合は反映前に止めます。</small></div>
        </details>
      </>}
      {a&&!s.draft&&<div className="folio-move">
        <Tool icon="up" label="上へ移動" disabled={at===0}
          onClick={()=>act({op:"move",id:a.id,after:model.blocks[at-2]?.id??null},false)}/>
        <Tool icon="down" label="下へ移動" disabled={at===model.blocks.length-1}
          onClick={()=>act({op:"move",id:a.id,after:model.blocks[at+1]!.id},false)}/>
        <Tool icon="copy" label="この項目を複製" disabled={a.kind==="contents"}
          onClick={()=>{const {id,at:_at,...block}=a;act({op:"insert",block,after:id});}}>複製</Tool>
        <Tool icon="trash" className="danger" label="この項目を削除" onClick={()=>act({op:"remove",id:a.id})}>削除</Tool>
      </div>}
    </fieldset>
    {(!a||s.draft)&&<FormBar studio={studio} s={s} can={can} preview={()=>apply(true)}/>}
  </form>;
}
