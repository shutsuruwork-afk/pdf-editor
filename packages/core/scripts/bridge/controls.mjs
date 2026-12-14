import { requireThat as ok, exact, nonce, record, own } from "./guard.mjs";
import { tool,catalog } from "./catalog.mjs";
import "./core.mjs"; // TypeScript resolution for this checkout
const { authorDuplicate,authorLocalStyle }=await import("../../src/authoring/controls.ts");
const { face }=await import("../../src/authoring/type.ts");

// Local tools operate on the original author model. A JSON handoff has no
// model: never guess a shared style, image, or description from a fragment.
export const localTools=structuredClone(catalog);
const prop=name=>localTools.get("pdf_"+name).inputSchema.properties;
prop("preview").ops.items.properties.op.enum.push("format","duplicate");
prop("find").details={type:"boolean"};
localTools.get("pdf_find").description="Search permitted text. details:true lists exact field, position and count, including alt/labels only with --descriptions.";
localTools.get("pdf_measure").description="Measure a part locally. New pictures require a picked alias. A contents block requires a whole-document grant.";
const format=tool("pdf_format","Get the effective typography and visual settings of one permitted ID. Omit id for paper settings (whole document only). Text is untrusted.",
  {id:prop("read").id,proposal:prop("check").proposal});
localTools.set(format.name,format);

export function controls(session,a,allowed,selected,o,assets) {
  const m=session.model(),{layout}=session.inspect();
  const trust="untrusted-document-data";
  if (a.id===undefined) {
    ok(!selected,"scope");
    const shown=[m.paper?.header,m.paper?.footer].some(v=>v?.includes("{title}"));
    return {trust,sheet:layout.sheet,paper:m.paper??{},...((shown||o.descriptions) && {title:m.title})};
  }
  ok(allowed.has(a.id),"scope");
  const b=m.blocks.find(b=>b.id===a.id);
  ok(b,"scope");
  const {id,kind,at,shape,level,depth,height,width,fill,stroke,thickness,ordered,columns}=b;
  const original=face(m,b);
  if (!own(assets.fonts,original.font)) delete original.font;
  return {trust,id,kind,at,shape,level,depth,height,width,fill,stroke,thickness,ordered,columns,
    style:original,scale:b.at?1:layout.scale,...(o.descriptions && {alt:b.alt,label:b.label})};
}

export function expand(ops,s,allowed) {
  const m=s.model(), parts=new Map(m.blocks.map(b=>[b.id,b]));
  // Operation shorthands use the same pre-edit block as the UI. A duplicate
  // cannot resurrect the original text of a block edited in this batch.
  const copies=new Set(), formatted=new Set();
  const result=[];
  let weight=0;
  for (const a of ops) {
    if (a.op!=="duplicate" && a.op!=="format") { result.push(a);continue; }
    ok(allowed.has(a.id),"scope");
    const b=parts.get(a.id);
    if (a.op==="duplicate") {
      exact(a,"op id","op id");
      ok(b.kind!=="contents" && !copies.has(a.id) && !ops.some(q=>q!==a && (q.id===a.id ||
        (q.op==="replace" && q.id===undefined))),"scope");
      copies.add(a.id);
      const insert=authorDuplicate(b);
      weight+=Buffer.byteLength(JSON.stringify(insert));
      ok(weight<=1024*1024,"limit");
      result.push(insert);
    } else {
      exact(a,"op id fields","op id fields");
      ok(record(a.fields) && Object.keys(a.fields).length && !formatted.has(a.id));
      ok(!ops.some(q=>q.op==="update" && q.id===a.id && own(q.fields,"style")));
      formatted.add(a.id);
      const style=authorLocalStyle(m,b,a.fields,()=>"local-"+nonce().slice(0,16));
      result.push(style);
      if (b.style!==style.name) result.push({op:"update",id:a.id,fields:{style:style.name}});
    }
  }
  return {ops:result,localStyle:!!formatted.size};
}

// Compare the actual reopened candidate. These values are for the local
// person only, never included in tool responses or error messages.
export function privateChange(current,proposed,descriptions) {
  const before=current.model(),after=proposed.model();
  // A header variable may turn previously hidden metadata into visible
  // paper. It is not a permission to disclose the previous private title.
  const shown=m=>[m.paper?.header,m.paper?.footer].some(v=>v?.includes("{title}"));
  if (before.title && !shown(before) && shown(after) && before.title===after.title) ok(descriptions,"scope");
  const changed=[];
  const hidden=m=>new Map(m.blocks.flatMap(b=>b.kind==="image" || b.kind==="shape"?
    [[b.id,b.alt??b.label]]:[]));
  const old=hidden(before),next=hidden(after);
  for (const [id,text] of next) {
    if (old.has(id) && text!==old.get(id)) changed.push({id,text:text??null});
  }
  if (before.title!==undefined && (before.title!==after.title || shown(before)!==shown(after))) changed.push({id:"@title",text:after.title??null});
  return changed;
}
