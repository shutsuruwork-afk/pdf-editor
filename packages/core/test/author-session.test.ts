import { expect, it } from "vitest";
import { AuthorSession, PdfDocument, PdfDict, PdfRef, PdfStream, type AuthorResult, type AuthorBatch } from "../src";
import { proofFace } from "./helpers/author";

const fonts={body:proofFace()};
const img=Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAYAAACbU/80AAAANUlEQVR42mMUeWD3n4ECcMKiajIl+pkYBhiMOmDUAaMOGHXAqANGHTDqgFEHjDpg1AGjDgAA8GkEbjN6XjcAAAAASUVORK5CYII=","base64"));
function ok<T>(r:AuthorResult<T>):T {
  if (!r.ok) throw Error(JSON.stringify(r.issue));
  return r.value;
}
function example(){
  return ok(AuthorSession.create({title:"Test",paper:{width:240,height:264,margin:26,footer:"{page}/{pages}"},
    blocks:[
      {kind:"heading",id:"head",text:"Intro"},
      {kind:"paragraph",id:"name",text:"Japanese 日本"},
      {kind:"equation",id:"rule",latex:"z=\\frac{x_1^2}{2}"},
      {kind:"image",id:"image",asset:"photo",width:80,alt:"Some image"},
      {kind:"break",id:"new"},
      {kind:"table",id:"cost",columns:[{id:"v",label:"Price"}],rows:[{id:"jan",cells:{v:5}}]},
    ]},{fonts,images:{photo:img}}));
}

it("starts on an actual blank PDF without assets or phantom ink",()=>{
  const s=ok(AuthorSession.create());
  const doc=PdfDocument.load(s.save());
  expect(doc.getPages()).toHaveLength(1);
  expect(ok(s.verify()).layout.parts).toEqual([]);
  expect(ok(AuthorSession.open(s.save())).model()).toEqual({blocks:[]});
});

it("reopens from the final PDF and the local typeface, no original image or extraction needed",()=>{
  const s=example(), out=s.save();
  const doc=PdfDocument.load(out);
  expect(doc.catalog?.get("StructTreeRoot")).toBeTruthy();
  expect(doc.catalog?.get("Outlines")).toBeTruthy();
  expect(doc.getPages()).toHaveLength(2);
  const restored=ok(AuthorSession.open(out,{fonts}));
  expect(restored.inspect()).toEqual(s.inspect());
  expect(restored.model()).toEqual(s.model());
  expect(ok(restored.copyText("rule"))).toBe("z=\\frac{x_1^2}{2}");
  expect(ok(restored.copyText("cost"))).toBe("Price\n5");
  expect(ok(restored.find("日本")).map(p=>p.id)).toEqual(["name"]);
  expect(ok(restored.measure({kind:"paragraph",text:"ABC DEF"},20)).lines).toBeGreaterThan(1);
  const box=ok(restored.find("Intro"))[0]!.fragments[0]!;
  expect(restored.hit(box.page,box.x+2,box.y+2)).toBe("head");
  expect(ok(restored.verify()).revision).toBe(s.revision);
  expect(AuthorSession.open(out)).toMatchObject({ok:false,issue:{code:"asset"}});
  expect(AuthorSession.open(out,{fonts:{body:proofFace("",480)}}).ok).toBe(false);
  const published=ok(s.publish());
  expect(PdfDocument.load(published).catalog!.get("PieceInfo")).toBeUndefined();
  expect(AuthorSession.open(published,{fonts})).toMatchObject({ok:false,issue:{code:"foreign"}});
});

it("previews precisely the committed bytes; implements atomic rollback, concurrency, undo, redo and branching",()=>{
  const s=example();
  const first=s.revision,original=s.model();
  const batch:AuthorBatch={base:first,ops:[
    {op:"replace",id:"name",find:"Japanese",with:"New"},
    {op:"cell",id:"cost",row:"jan",column:"v",value:89},
    {op:"insert",after:"head",block:{id:"lead",kind:"paragraph",text:"A lead"}},
    {op:"move",id:"rule",after:"cost"},
  ]};
  const bad=s.apply({base:first,ops:[...batch.ops,{op:"update",id:"lead",fields:{text:"☃"}}]});
  expect(bad).toMatchObject({ok:false,issue:{code:"glyph"}});
  expect(s.model()).toEqual(original);
  expect(s.canUndo).toBe(false);
  const plan=ok(s.preview(batch)),expected=plan.pdf.slice();
  expect(plan.diff).toMatchObject({inserted:["lead"],changed:["name","cost"],moved:["rule"]});
  expect(s.revision).toBe(first);
  plan.pdf.fill(0);plan.layout.parts.length=0;
  const applied=ok(s.apply(batch));
  expect(applied.pdf).toEqual(expected);
  expect(s.save()).toEqual(expected);
  expect(applied.layout.parts.length).toBeGreaterThan(0);
  expect(s.apply(batch)).toMatchObject({ok:false,issue:{code:"stale"}});
  expect(ok(s.copyText("cost"))).toBe("Price\n89");
  expect(ok(s.undo(s.revision)).revision).not.toBe(first);
  expect(s.model()).toEqual(original);
  expect(s.redo(first).ok).toBe(false);
  ok(s.redo(s.revision));
  expect(ok(s.copyText("name"))).toBe("New 日本");
  ok(s.undo(s.revision));
  ok(s.apply({base:s.revision,ops:[{op:"remove",id:"image"}]}));
  expect(s.canRedo).toBe(false);
  expect(ok(s.verify()).layout.parts.some(p=>p.id==="image")).toBe(false);
});

it("never retains previous text, commands or images in the rewritten PDF",()=>{
  const s=example();
  ok(s.apply({base:s.revision,ops:[
    {op:"remove",id:"image"},{op:"remove",id:"name"},
    {op:"update",id:"head",fields:{text:"Final"}},
  ]}));
  const bytes=s.save();
  const doc=PdfDocument.load(bytes);
  const src=doc.catalog!.get("PieceInfo") as PdfDict;
  const privateSource=doc.resolve((src.get("PDFEditor") as PdfDict).get("Private")) as PdfStream;
  const source=new TextDecoder().decode(doc.decodeStream(privateSource));
  expect(source).toContain("Final");
  expect(source).not.toMatch(/photo|Japanese|Intro|Some image|update|remove|history/);
  expect(new TextDecoder().decode(bytes)).not.toContain("/Subtype /Image");
  expect(new TextDecoder().decode(bytes).match(/%%EOF/g)).toHaveLength(1);
  expect(ok(AuthorSession.open(bytes,{fonts})).model()).toEqual(s.model());
});

it("will not overwrite a third-party edit even when the private model is intact",()=>{
  const s=example();
  const altered=PdfDocument.load(s.save());
  const {ref,dict}=altered.getPages()[0]!;
  const next=new PdfDict(new Map(dict.map));
  next.map.set("Rotate",90);
  altered.setObject(ref!,next);
  expect(AuthorSession.open(altered.rewrite(),{fonts})).toMatchObject({ok:false,issue:{code:"changed"}});
  const appended=new Uint8Array(s.save().length+1);
  appended.set(s.save());appended[appended.length-1]=10;
  expect(AuthorSession.open(appended,{fonts})).toMatchObject({ok:false,issue:{code:"changed"}});
});

it("changes a named style for every user but leaves unrelated content intact",()=>{
  const session=ok(AuthorSession.create({styles:{lead:{size:12}},blocks:[
    {id:"one",kind:"paragraph",text:"One",style:"lead"},
    {id:"two",kind:"paragraph",text:"Two",style:"lead"},
    {id:"three",kind:"paragraph",text:"Three",at:{page:2,x:45,y:45,width:210}},
  ]},{fonts}));
  const v=ok(session.apply({base:session.revision,ops:[{op:"style",name:"lead",fields:{size:25}}]}));
  expect(v.diff).toMatchObject({changed:[],reflowed:["one","two"],pages:[1],settings:["styles"]});
  const m=session.model();m.blocks.pop();
  expect(session.model().blocks).toHaveLength(3);
  const bad=session.apply({base:v.revision,ops:[{op:"style",name:"lead",fields:{color:"#FFFFFF"}}]});
  expect(bad).toMatchObject({ok:false,issue:{code:"contrast"}});
  expect(session.revision).toEqual(v.revision);
});

it("distinguishes a warning from an error and points at the part that needs a different typeface",()=>{
  const s=example(), base=s.revision;
  const batch:AuthorBatch={base,ops:[{op:"style",name:"paragraph",fields:{color:"#dddddd"}}]};
  expect(ok(s.preview(batch)).layout.notices).toMatchObject([{severity:"warning",code:"faint",id:"name",page:1}]);
  expect(s.apply(batch)).toMatchObject({ok:false,issue:{severity:"warning",code:"faint"}});
  expect(s.revision).toBe(base);
  ok(s.apply(batch,{acceptWarnings:true}));
  expect(s.apply({base:s.revision,ops:[{op:"style",name:"paragraph",fields:{color:"#ffffff"}}]},
    {acceptWarnings:true})).toMatchObject({ok:false,issue:{severity:"reject",code:"contrast"}});
  expect(s.apply({base:s.revision,ops:[{op:"insert",block:{id:"missing",kind:"paragraph",text:"🪿"}}]}))
    .toMatchObject({ok:false,issue:{severity:"reject",code:"glyph",id:"missing"}});
});

it("does not write through a signed page tree or revive removed metadata",()=>{
  const s=example(), d=PdfDocument.load(s.save());
  const root=d.trailer.get("Root");
  if (!(root instanceof PdfRef)) throw new Error("missing catalog");
  const signed=new PdfDict(new Map(d.catalog!.map));
  signed.map.set("Perms",new PdfDict(new Map([["DocMDP",new PdfDict()]])));
  d.setObject(root,signed);
  expect(AuthorSession.open(d.rewrite(),{fonts})).toMatchObject({ok:false,issue:{code:"signed"}});
  ok(s.apply({base:s.revision,ops:[{op:"remove",id:"image"},{op:"replace",id:"name",find:"Japanese",with:"Edited"}]}));
  const reopened=ok(AuthorSession.open(s.save(),{fonts}));
  expect(reopened.canUndo).toBe(false);
  expect(reopened.read("image").ok).toBe(false);
  expect(ok(reopened.copyText("name"))).toBe("Edited 日本");
  const output=PdfDocument.load(s.save());
  for (const page of output.getPages()) {
    const resources=output.resolve(page.dict.get("Resources"));
    if (!(resources instanceof PdfDict)) throw new Error("missing resources");
    const pics=output.resolve(resources.get("XObject"));
    expect(pics instanceof PdfDict && pics.map.size===0).toBe(true);
  }
});

it("reserves explicit part numbers across removal, reopening, undo and a new branch",()=>{
  const s=ok(AuthorSession.create({blocks:[{kind:"paragraph",id:"part-1",text:"Old"}]},{fonts}));
  const base=s.revision;
  for (const fields of [{txt:null},{typo:null,text:"Next"}]) {
    expect(s.apply({base,ops:[{op:"update",id:"part-1",fields}]})).toMatchObject({ok:false,issue:{code:"input"}});
  }
  const r=ok(s.apply({base,ops:[{op:"remove",id:"part-1"},{op:"insert",block:{kind:"paragraph",text:"Other"}}]}));
  expect(r.diff).toMatchObject({inserted:["part-2"],removed:["part-1"],changed:[]});
  const u=ok(AuthorSession.open(r.pdf,{fonts}));
  expect(u.read("part-1").ok).toBe(false);
  expect(u.apply({base:u.revision,ops:[{op:"insert",block:{kind:"break",id:"part-1"}}]})).toMatchObject({ok:false,issue:{code:"duplicate"}});
  ok(s.undo(r.revision));
  const fresh=ok(s.apply({base:s.revision,ops:[{op:"insert",block:{kind:"paragraph",text:"More"}}]}));
  expect(fresh.diff.inserted).toEqual(["part-3"]);
  const a=example();
  expect(a.apply({base:a.revision,ops:[{op:"remove",id:"name"},{op:"insert",block:{kind:"break",id:"name"}}]}))
    .toMatchObject({ok:false,issue:{code:"duplicate"}});
});

it("redraws every sheet on a MediaBox-only change and measures a real table of contents",()=>{
  const s=ok(AuthorSession.create({blocks:[{kind:"heading",text:"First"},{kind:"break"},{kind:"heading",text:"Second"}]},{fonts}));
  expect(ok(s.measure({kind:"contents"},420))).toMatchObject({lines:2});
  const r=ok(s.apply({base:s.revision,ops:[{op:"paper",fields:{height:920}}]}));
  expect(r.diff.pages).toEqual([1,2]);
  expect(ok(AuthorSession.open(r.pdf,{fonts})).inspect().layout.sheet.height).toBe(920);
});

const secret="INTERNAL_CODE_5821";
function privateExample(printed:boolean) {
  return ok(AuthorSession.create({
    title:secret,paper:printed?{header:"{title}",footer:secret+" {page}"}:{footer:"{page}"},
    blocks:[
      {kind:"paragraph",id:"p",text:secret},
      {kind:"shape",shape:"line",label:"A "+secret+" B",height:2,id:"bar"},
      {kind:"image",asset:"art",alt:secret,width:36,id:"pic"},
      {kind:"table",id:"table",columns:[{id:"col",label:secret}],rows:[{id:"r",cells:{col:123}}]},
      {kind:"list",id:"options",items:["Visible "+secret]},
    ],
  },{fonts,images:{art:img}}));
}
it("matches and replaces the same fields, including template literals, names, Alt, labels and numeric cells",()=>{
  const s=privateExample(true),base=s.revision;
  expect(ok(s.find(secret)).map(p=>p.id)).toEqual(["p","bar","pic","table","options","@title","@footer"]);
  expect(ok(s.find("title"))).toEqual([]);
  expect(ok(s.find("123")).map(p=>p.id)).toEqual(["table"]);
  expect(s.apply({base,ops:[{op:"replace",find:secret,with:"OK"}]})).toMatchObject({ok:false,issue:{code:"ambiguous"}});
  const r=ok(s.apply({base,ops:[{op:"replace",find:secret,with:"OK",all:true},{op:"replace",find:"123",with:"029"}]}));
  expect(r.diff.changed).toEqual(["p","bar","pic","table","options"]);
  const t=ok(AuthorSession.open(r.pdf,{fonts}));
  expect(ok(t.find(secret))).toEqual([]);
  expect(ok(t.copyText("@title"))).toBe("OK");
  expect(ok(t.copyText("@footer"))).toBe("OK {page}");
  expect(ok(t.copyText("table"))).toBe("OK\n029");
  expect(ok(t.copyText("pic"))).toBe("OK");
  expect(ok(t.copyText("bar"))).toBe("A OK B");
  expect(JSON.stringify(t.model())).not.toContain(secret);
});
it("cleans hidden copies and reports visible copies for a targeted change or removal without saving the warning",()=>{
  for (const op of [{op:"update",id:"p",fields:{text:"Public"}},{op:"remove",id:"p"},
    {op:"replace",id:"p",find:secret,with:"Public"}] as const) {
    const s=privateExample(false),base=s.revision;
    const r=ok(s.apply({base,ops:[op]}));
    const collect=(code:string)=>r.layout.notices.filter(v=>v.code===code).map(n=>n.id);
    expect(collect("hidden-cleaned")).toEqual(["@title","bar","pic"]);
    expect(collect("visible-copy")).toEqual(["table","options"]);
    expect(ok(AuthorSession.open(r.pdf,{fonts})).inspect().layout.notices).toEqual([]);
    expect(ok(s.find(secret)).map(p=>p.id)).toEqual(["table","options"]);
    expect(ok(s.copyText("pic"))).toBe(op.op==="remove"?"画像":"Public");
    ok(s.undo(r.revision));
    expect(ok(s.copyText("pic"))).toBe(secret);
    ok(s.redo(s.revision));
    expect(ok(s.find(secret)).map(p=>p.id)).toEqual(["table","options"]);
  }
});
it("does not mutate references or turn a short numeral into a global edit",()=>{
  const s=ok(AuthorSession.create({styles:{[secret]:{size:14}},blocks:[
    {kind:"paragraph",text:secret,id:"p"}, {kind:"paragraph",text:"1"},
    {kind:"shape",shape:"line",height:2,label:"Line 21",id:"pic"}]},{fonts}));
  expect(s.apply({base:s.revision,ops:[{op:"remove",id:"p"}]})).toMatchObject({ok:false,issue:{code:"hidden-reference"}});
  ok(s.apply({base:s.revision,ops:[{op:"update",id:"part-1",fields:{text:"4"}}]}));
  expect(ok(s.copyText("pic"))).toBe("Line 21");
});

it("recognizes a surname inside a nonprinting label, without treating unrelated digits and words as duplicates",()=>{
  for (const [old,after] of [["山田","匿名"],["田中","匿名"],["AB","XY"]] as const) {
    const suffix=old==="AB"?"":"さんの写真";
    const s=ok(AuthorSession.create({blocks:[
      {kind:"paragraph",text:old,id:"p"},
      {kind:"shape",shape:"line",height:3,label:"担当者："+old+suffix,id:"pic"}]},
      {fonts:{body:proofFace("山田中匿名")}}));
    ok(s.apply({base:s.revision,ops:[{op:"update",id:"p",fields:{text:after}}]}));
    expect(ok(s.copyText("pic"))).toBe("担当者："+after+suffix);
  }
  const s=ok(AuthorSession.create({blocks:[
    {kind:"paragraph",text:"1"},{kind:"paragraph",text:"Jan"},
    {kind:"shape",shape:"line",height:3,label:"January 2021年11月",id:"pic"}]},{fonts}));
  ok(s.apply({base:s.revision,ops:[{op:"update",id:"part-1",fields:{text:"2"}},{op:"update",id:"part-2",fields:{text:"Feb"}}]}));
  expect(ok(s.copyText("pic"))).toBe("January 2021年11月");
});
it("removes a running field and does not hide the old printed title in the editing copy",()=>{
  const s=ok(AuthorSession.create({title:"Name",paper:{header:"{title}",footer:"{page}"},blocks:[]},{fonts}));
  ok(s.apply({base:s.revision,ops:[{op:"paper",fields:{header:null,footer:null}}]}));
  const r=ok(AuthorSession.open(s.save()));
  expect(r.model().title).toBeUndefined();
  expect(r.inspect().layout.fields).toEqual([]);
  expect(r.apply({base:r.revision,ops:[{op:"paper",fields:{head:null}} as never]}).ok).toBe(false);
});
