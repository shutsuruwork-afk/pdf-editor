import { useState, type ClipboardEvent } from "react";
import type { AuthorBlock, AuthorRow, Column } from "@pdf-editor/core";
import { Tool } from "./Icon";
import { problem } from "./protocol";
import { nonce } from "./grant";
import type { Studio } from "./studio";

type Grid = Extract<AuthorBlock,{kind:"table"}>;
type Content = Pick<Grid,"columns"|"rows">;
const group = 16;
const row = (cols:Column[]):AuthorRow=>({
  id:"r-"+nonce().slice(0,12),
  cells:Object.fromEntries(cols.map(col=>[col.id,""])),
});

/** Plain spreadsheet rectangles only. Preserve untouched row and column ids,
 * leading zeros, numeric cells outside the pasted rectangle and cell formulas as text. */
export function pasteGrid({columns,rows}:Content, line:number, start:number, source:string):Content {
  const error = () => problem("この表を貼り付けられません。","grid",
    "同じ列数のタブ区切りで貼り付けてください。引用符を使った複数行のセルには対応していません。");
  if(source.length>1_000_000 || line<0 || start<0 || line>=rows.length || start>=columns.length)throw error();
  const lines=source.replace(/\r\n?/g,"\n").replace(/\n$/,"").split("\n");
  if(line+lines.length>5000 || /(^|[\n\t])"/.test(source)) throw error();
  const values=lines.map(s=>s.split("\t"));
  const width=values[0]!.length;
  if (start+width>48 || values.some(v=>v.length!==width) ||
      Math.max(columns.length,start+width)*Math.max(rows.length,line+lines.length)>100_000) throw error();
  const cols=[...columns];
  while (cols.length<start+width) cols.push({id:"c-"+nonce().slice(0,12),label:"列"+(cols.length+1)});
  const extra=Object.fromEntries(cols.slice(columns.length).map(c=>[c.id,""]));
  const out=cols.length===columns.length?[...rows]:rows.map(r=>({...r,cells:{...r.cells,...extra}}));
  while(out.length<line+values.length) out.push(row(cols));
  values.forEach((v,k)=>{
    const r=out[line+k]!;
    const cells={...r.cells};
    v.forEach((value,i)=>{cells[cols[start+i]!.id]=value;});
    out[line+k]={...r,cells};
  });
  return {columns:cols,rows:out};
}

export function GridEdit({value,update,studio}:{value:Grid;update:(x:Partial<Content>)=>void;studio:Studio}) {
  const {columns,rows}=value;
  const [view,setView]=useState(()=>{
    const id=studio.get().focus?.key.split("/")[0];
    return id?Math.max(0,Math.floor(rows.findIndex(r=>r.id===id)/group)):0;
  });
  const page=Math.min(view,Math.floor((rows.length-1)/group));
  const first=page*group;
  function column(c:Column, label:string) {
    update({columns:columns.map(x=>x===c?{...x,label}:x)});
  }
  function add() {
    const id="c-"+nonce().slice(0,12);
    update({columns:[...columns,{id,label:"列"+(columns.length+1)}],
      rows:rows.map(r=>({...r,cells:{...r.cells,[id]:""}}))});
  }
  function remove(id:string) {
    if(!confirm("この列と、列に入っている値を削除しますか？")) return;
    update({columns:columns.filter(c=>c.id!==id),
      rows:rows.map(r=>{const cells={...r.cells};delete cells[id];return {...r,cells};})});
  }
  function cell(r:AuthorRow,c:Column,x:string) {
    update({rows:rows.map(n=>n===r?{...n,cells:{...n.cells,[c.id]:x}}:n)});
  }
  function paste(e:ClipboardEvent<HTMLTextAreaElement>,i:number,j:number) {
    const source=e.clipboardData.getData("text/plain");
    if(!source.includes("\t")) return;
    e.preventDefault();
    try {update(pasteGrid(value,i,j,source));} catch(error) {studio.warn(error);}
  }
  return <div className="folio-grid">
    <div className="folio-between"><strong>{rows.length}行 × {columns.length}列</strong>
      <span><Tool onClick={()=>{update({rows:[...rows,row(columns)]});setView(Math.floor(rows.length/group));}} disabled={rows.length>=5000} icon="add">行</Tool>
      <Tool icon="add" onClick={add} disabled={columns.length>=48}>列</Tool></span>
    </div>
    <div className="folio-grid-scroll">
      <table>
        <thead><tr><th scope="col">#</th>{columns.map((c,i)=><th scope="col" key={c.id}>
          <input data-match={c.id} value={c.label} required aria-label={"列名 "+(i+1)} onChange={e=>column(c,e.target.value)}/>
        </th>)}<th/></tr></thead>
        <tbody>{rows.slice(first,first+group).map((r,i)=>
          <tr key={r.id}>
            <th scope="row">{i+first+1}</th>
            {columns.map((c,j)=><td key={c.id}>
              <textarea data-match={r.id+"/"+c.id} rows={1} value={r.cells[c.id]} aria-label={(i+first+1)+"行目 "+c.label}
                onPaste={e=>paste(e,i+first,j)} onChange={e=>cell(r,c,e.target.value)}/>
            </td>)}
            <td><Tool icon="minus" label={i+first+1+"行目を削除"} disabled={rows.length===1}
              onClick={()=>update({rows:rows.filter(n=>n!==r)})}/></td>
          </tr>)}</tbody>
        <tfoot><tr><td/>{columns.map(c=><td key={c.id}>
          <Tool disabled={columns.length===1} icon="minus" label={c.label+"列を削除"} onClick={()=>remove(c.id)}/>
        </td>)}<td/></tr></tfoot>
      </table>
    </div>
    {rows.length>group&&<div className="folio-between"><Tool icon="prev" label="前の行" onClick={()=>setView(page-1)} disabled={!page}/>
      <span>{first+1}〜{Math.min(first+group,rows.length)}行</span>
      <Tool icon="next" label="次の行" onClick={()=>setView(page+1)} disabled={first+group>=rows.length}/></div>}
    <small>左上のセルを選んで、表計算ソフトの複数列を貼り付けられます。</small>
  </div>;
}
