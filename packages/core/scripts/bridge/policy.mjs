// pdf-editor.proposal/1 is deliberately smaller than an AuthorModel. Never
// forward an unfiltered model, fields, Alt text, labels, image keys or PDF data.
import { requireThat as ok, exact, record, own, hex, id, Problem } from "./guard.mjs";
import { initialize, edited } from "./core.mjs";

export const schema="pdf-editor.proposal/1";
const kinds=["heading","paragraph","list","table","equation","shape","image","break","contents"];
const fields={heading:"text",paragraph:"text",equation:"latex",table:"columns rows",list:"items"};
const control=/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
function box(b) {
  exact(b,"page x y width height","page x y width height");
  ok(Number.isInteger(b.page) && b.page>=1 && b.page<=512
     && [b.x,b.y,b.width,b.height].every(n=>Number.isFinite(n) && n>=0 && n<=4000));
}
function checkBlock(b) {
  ok(record(b) && kinds.includes(b.kind) && id(b.id));
  const names="id kind fragments"+(fields[b.kind]?" "+fields[b.kind]:"");
  exact(b,names,names);
  ok(Array.isArray(b.fragments) && b.fragments.length<=512);
  b.fragments.forEach(box);
  if (b.kind==="table") {
    ok(Array.isArray(b.columns) && Array.isArray(b.rows));
    for (const c of b.columns) exact(c,"id label","id label");
    for (const row of b.rows) exact(row,"id cells","id cells");
  }
  if (b.text!==undefined) ok(typeof b.text==="string" && !control.test(b.text));
}
function standIn(b) {
  const {fragments,...part}=b;
  if (b.kind==="image") return {id:b.id,kind:b.kind,asset:"image",alt:"画像"};
  if (b.kind==="shape") return {id:b.id,kind:b.kind,shape:"rectangle",height:1};
  return part;
}
export function uiInput(raw) {
  const names="schema request base expiresAt mode scope blocks";
  exact(raw,names,names);
  const {request,base,expiresAt,mode,scope,blocks}=raw;
  ok(raw.schema===schema && hex(request,32) && hex(base,64) && ["preview","apply"].includes(mode));
  ok(Number.isSafeInteger(expiresAt) && expiresAt>Date.now() && expiresAt<=Date.now()+300_000,"expiry");
  ok(Array.isArray(blocks) && blocks.length<=4000 && record(scope));
  ok(Buffer.byteLength(JSON.stringify({scope,blocks}))<=1_000_000,"limit");
  blocks.forEach(checkBlock);
  const known=new Set(blocks.map(b=>b.id));
  ok(known.size===blocks.length);
  switch (scope.kind) {
    case "document": exact(scope,"kind"); break;
    case "selection":
      exact(scope,"kind ids");
      ok(Array.isArray(scope.ids) && scope.ids.length>0 && scope.ids.length===blocks.length
        && new Set(scope.ids).size===known.size && scope.ids.every(k=>known.has(k)));
      break;
    case "range":
      exact(scope,"kind id");
      ok(blocks.length===1 && known.has(scope.id) && ["heading","paragraph"].includes(blocks[0].kind)
        && blocks[0].text.trim().length>0 && blocks[0].fragments.length===0);
      return raw;
    case "area":
      exact(scope,"kind box"); box(scope.box);
      ok(!blocks.length && scope.box.width>0 && scope.box.height>0);
      break;
    default: ok(false);
  }
  initialize({blocks:blocks.map(standIn)}); // IDs, column keys, values and counts
  return raw;
}

export function visible(model,layout,selected) {
  const frames=new Map(layout.parts.map(t=>[t.id,t.fragments]));
  return model.blocks.filter(b=>!selected || selected.has(b.id)).map(b=>{
    const part={id:b.id,kind:b.kind,fragments:(frames.get(b.id)??[]).map(
      ({page,x,y,width,height})=>({page,x,y,width,height}))};
    for (const k of fields[b.kind]?.split(" ")??[]) {
      part[k]=k==="columns" ? b.columns.map(({id,label})=>({id,label})) : b[k];
    }
    return part;
  });
}

export function restrict(ops,scope,blocks,images={},descriptions=false,local=false) {
  ok(Array.isArray(ops) && ops.length>=1 && ops.length<=100 && Buffer.byteLength(JSON.stringify(ops))<=1024*1024,"limit");
  const parts=new Map(blocks.map(b=>[b.id,b]));
  const selected=scope.kind==="selection";
  if (scope.kind==="range") {
    ok(ops.length===1,"scope");
    const a=ops[0];
    exact(a,"op id find with","op id find with");
    ok(a.op==="replace" && a.id===scope.id && a.find===blocks[0].text && typeof a.with==="string"
       && a.with.length<=8192 && !control.test(a.with),"scope");
    return;
  }
  for (const [operation,a] of ops.entries()) {
    const permitted=v=>ok(v,"scope",{operation});
    permitted(record(a));
    if (scope.kind==="area") {
      const {box:b}=scope;
      permitted(a.op==="insert" && !own(a,"after") && record(a.block?.at));
      const {page,x,y,width}=a.block.at;
      permitted(page===b.page && [x,y,width].every(Number.isFinite) && x>=b.x && y>=b.y &&
        width>0 && x+width<=b.x+b.width+1e-7 && y<b.y+b.height &&
        (a.block.height===undefined || (Number.isFinite(a.block.height) && y+a.block.height<=b.y+b.height+1e-7)));
    }
    if (a.op==="replace") {
      const field=scope.kind==="document" && local && (["@header","@footer"].includes(a.id) ||
        (descriptions && (a.id==="@title" || (a.id===undefined && a.all===true))));
      permitted(field || (parts.has(a.id) && (descriptions || !["shape","image"].includes(parts.get(a.id).kind))));
    }
    if (scope.kind!=="document") {
      permitted(a.block?.kind!=="contents");
      if (a.op==="update") permitted(!own(a.fields??{},"style") && !own(a.fields??{},"depth"));
      if (a.op==="insert") permitted(!own(a.block??{},"style"));
    }
    if (selected) {
      permitted(["update","remove","cell","rows","replace","move","insert"].includes(a.op) ||
        (local && ["format","duplicate"].includes(a.op)));
      if (a.op!=="insert") permitted(parts.has(a.id));
      if (a.op==="move" || a.op==="insert") permitted(parts.has(a.after));
      permitted(!record(a.fields) || !own(a.fields,"at"));
      permitted(!record(a.block) || !own(a.block,"at"));
    }
    // Only images explicitly picked at launch can be (re)used. Never guess
    // a name that might refer to an embedded picture in an unselected part.
    if (a.op==="insert") {
      permitted(record(a.block));
      if (a.block.kind==="image") permitted(typeof a.block.asset==="string" && own(images,a.block.asset));
      else permitted(!own(a.block,"asset"));
    }
    if (a.op==="update") {
      permitted(record(a.fields));
      if (own(a.fields,"asset")) permitted(parts.get(a.id)?.kind==="image" &&
        typeof a.fields.asset==="string" && own(images,a.fields.asset));
      if (!descriptions) permitted(!own(a.fields,"alt") && !own(a.fields,"label"));
    }
  }
}

// For UI-only grants the server has no PDF, private model, font or offset.
// Validate the operation vocabulary and visible fields here. Never infer the
// final layout, validity or identity of a range from truncated text.
export function validateUi(ops,{scope,blocks}) {
  if (scope.kind==="range") return;
  const styles=Object.create(null);
  for (const op of ops) {
    const name=op.op==="insert" ? op.block.style : op.op==="update" ? op.fields.style : undefined;
    if (id(name)) styles[name]={};
  }
  try {
    const state=initialize({blocks:blocks.map(standIn),styles});
    edited(state,ops);
  } catch (e) { throw new Problem("input",{
    ...(Number.isInteger(e?.issue?.operation)?{operation:e.issue.operation}:{}),
    next:"操作と表示されている項目を確認してください。非表示の項目は画面で直接直してください。",
  }); }
}

export function summary(blocks,{offset=0,limit=25}) {
  return {total:blocks.length,offset,items:blocks.slice(offset,offset+limit).map(b=>({
    id:b.id,kind:b.kind,fragments:b.fragments.length,first:b.fragments[0],last:b.fragments.at(-1)?.page,
    ...(b.rows && {rows:b.rows.length}),...(b.items && {items:b.items.length}),
    ...(b.text && {length:b.text.length}),
  }))};
}
export function readPart(blocks,args) {
  const b=blocks.find(b=>b.id===args.id);
  ok(b,"scope");
  const a={id:b.id,kind:b.kind};
  if (args.row!==undefined || args.column!==undefined) {
    ok(b.kind==="table" && !args.geometry && args.row!==undefined && !own(args,"offset") && !own(args,"limit"));
    const row=b.rows.find(r=>r.id===args.row);
    ok(row,"missing");
    if (args.column!==undefined) {
      ok(own(row.cells,args.column),"missing");
      return {id:b.id,row:row.id,column:args.column,value:row.cells[args.column]};
    }
    ok(Buffer.byteLength(JSON.stringify(row))<=192*1024,"limit");
    return {id:b.id,row};
  }
  const {offset=0}=args;
  const key=args.geometry ? "fragments" : fields[b.kind]==="columns rows" ? "rows" : fields[b.kind]??"fragments";
  const value=b[key], string=typeof value==="string";
  const limit=args.limit ?? (string ? 6000 : 15);
  const end=Math.min(value.length,offset+Math.min(limit,string ? 24_000 : 100));
  ok(offset<=value.length && (!string || !/[\uDC00-\uDFFF]/.test(value[offset]??"")));
  if (key==="rows") a.columns=b.columns;
  const advance=string && /[\uD800-\uDBFF]/.test(value[end-1]??"") ? 1 : 0;
  a[key]=value.slice(offset,end+advance);
  let next=end+advance;
  while (Buffer.byteLength(JSON.stringify(a))>192*1024) {
    ok(!string && a[key].length>1,"limit"); a[key].pop(); next--;
  }
  return {block:a,total:value.length,offset,...(next<value.length?{next}:{})};
}
export function search(blocks,{query,offset,limit}) {
  ok(query.trim());
  const hit=x=>String(x).includes(query);
  const found=summary(blocks.filter(b=>[b.text,b.latex].some(v=>v && hit(v))
    || b.items?.some(hit) || b.columns?.some(c=>hit(c.label))
    || b.rows?.some(r=>Object.values(r.cells).some(hit))),{offset,limit});
  for (const item of found.items) {
    const b=blocks.find(b=>b.id===item.id);
    if (b.rows) {
      const cells=[];
      for (const row of b.rows) {
        for (const [column,v] of Object.entries(row.cells)) {
          if (hit(v) && cells.length<5) cells.push({row:row.id,column});
        }
        if (cells.length>=5) break;
      }
      item.firstCells=cells;
    }
  }
  return found;
}
