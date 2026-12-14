import {describe, expect, it} from "vitest";
import {proposalRefusal, type AuthorDiff, type AuthorLayout, type AuthorModel} from "@pdf-editor/core";
import { judgeImpact, decodeProposal, envelope, grant, share, type Grant, type Scope } from "../src/studio/grant";
import type { Candidate, Snapshot } from "../src/studio/protocol";

const base = "a".repeat(64);
const box = {page:1,x:36,y:80,width:200,height:60};
const model:AuthorModel = {
  title:"Not in lease", blocks:[
    {id:"body",kind:"paragraph",text:"南口で集合。南口で解散。"},
    {id:"other",kind:"paragraph",text:"渡さない"},
    {id:"photo",kind:"image",asset:"internal-id",alt:"hidden-label"},
  ],
};
const layout:AuthorLayout = {
  pages:1, sheet:{width:595,height:842,margin:[40,40,40,40]}, scale:1, notices:[], fields:[],
  parts:model.blocks.map(b=>({ id:b.id,kind:b.kind,fragments:[box],preview:"private-preview" })),
};
const s:Snapshot={source:"authored",revision:base,model,layout,canUndo:false,canRedo:false,pdf:new Uint8Array([34,15,7])};
const selection:Scope={kind:"selection",ids:["body"]};
function lease(scope:Scope=selection) { return grant(s,scope,"preview"); }
function batch(g:Grant,...ops:unknown[]) {return decodeProposal(s,g,{base,request:g.request,ops});}
const diff:AuthorDiff={inserted:[],removed:[],changed:[],moved:[],reflowed:[],pages:[1],settings:[]};
function impact(g:Grant,d:Partial<AuthorDiff>,after:Partial<AuthorLayout>={}) {
  return judgeImpact(g,{base,layout:{...layout,...after},diff:{...diff,...d}} as Candidate,s);
}

describe("an explicit, bounded, one-turn request",()=>{
  it("contains only visible content from the permitted selection",()=>{
    const g=lease();
    const x=envelope(s,g);
    expect(x.request).toMatch(/^[a-f0-9]{32}$/);
    expect(x.request).not.toBe(lease().request);
    expect(x.blocks.map(b=>b.id)).toEqual(["body"]);
    expect(JSON.stringify(x)).not.toMatch(/private|渡さない|pdf":|Not in lease/);
    x.blocks.length=0;
    expect(envelope(s,g).blocks).toHaveLength(1);
    expect(JSON.stringify(share(s,{kind:"document"}))).not.toMatch(/hidden-label|internal-id|Not in lease|private-preview/);
  });
  it("binds the exact selected occurrence, even when another looks the same",()=>{
    const g=lease({kind:"range",id:"body",from:6,to:8});
    expect(share(s,g.scope)).toEqual({scope:{kind:"range",id:"body"},blocks:[{id:"body",kind:"paragraph",text:"南口",fragments:[]}]});
    const op={op:"replace",id:"body",find:"南口",with:"北口"};
    expect(batch(g,op).ops).toEqual([{op:"update",id:"body",fields:{text:"南口で集合。北口で解散。"}}]);
    for (const other of [{...op,all:true},{...op,find:"で"},{...op,id:"other"}]) expect(()=>batch(g,other)).toThrow();
    expect(()=>batch(g,op,op)).toThrow();
  });
  it("rejects other revisions and expired or wrong receipts",()=>{
    const g=lease(), op={op:"remove",id:"body"};
    expect(()=>batch({...g,expiresAt:Date.now()},op)).toThrow();
    expect(()=>batch({...g,base:"old"},op)).toThrow();
    expect(()=>decodeProposal(s,g,{base,ops:[op],request:lease().request})).toThrow();
    expect(()=>decodeProposal(s,g,{base,ops:[op],request:g.request,mode:"apply"})).toThrow();
  });
  it("guards actual side effects, not just command names",()=>{
    const g=lease();
    for (const op of [
      {op:"remove",id:"other"}, {op:"insert",block:{kind:"paragraph",text:"end"}}, {op:"style",name:"body",fields:{size:12}},
      {op:"move",id:"body",after:"other"}, {op:"replace",find:"南口",with:"出口"}, {op:"update",id:"body",fields:{at:null}},
    ]) expect(()=>batch(g,op)).toThrow();
    expect(()=>impact(g,{changed:["body","other"]})).toThrow();
    expect(()=>impact(g,{settings:["title"]})).toThrow();
    expect(()=>impact(g,{changed:["body"],reflowed:["other"]})).not.toThrow();
    for(const op of [{op:"insert",block:{kind:"image",asset:"old"}},{op:"update",id:"photo",fields:{asset:"old"}}]) {
      expect(()=>batch(lease({kind:"document"}),op)).toThrow();
    }
  });
  it("does not export what lies under a marked area or accept an overflowing placement",()=>{
    const g=lease({kind:"area",box});
    expect(envelope(s,g).blocks).toEqual([]);
    const op = {op:"insert",block:{kind:"paragraph",text:"ここ",at:{page:1,x:36,y:80,width:200}}};
    expect(batch(g,op).ops).toEqual([op]);
    expect(()=>batch(g,{...op,after:"other"})).toThrow();
    expect(()=>impact(g,{inserted:["body"]})).not.toThrow();
    expect(()=>impact({...g,scope:{kind:"area",box:{...box,height:30}}},{inserted:["body"]})).toThrow();
  });
  it("applies no change the local bridge would refuse (one rule in core)",()=>{
    // The tab is the side that writes to the document. It used to let these through.
    const doc=lease({kind:"document"});
    for (const op of [
      {op:"update",id:"photo",fields:{alt:"別の説明"}},
      {op:"update",id:"photo",fields:{label:"x"}},
      {op:"replace",id:"photo",find:"a",with:"b"},
      {op:"replace",find:"南口",with:"北口"},
    ]) expect(()=>batch(doc,op),JSON.stringify(op)).toThrow();
    const cases:[Scope,unknown][]=[];
    const ops=[
      {op:"update",id:"body",fields:{text:"x"}}, {op:"update",id:"body",fields:{style:"big"}},
      {op:"update",id:"photo",fields:{alt:"x"}}, {op:"remove",id:"other"}, {op:"remove",id:"body"},
      {op:"replace",id:"body",find:"南口",with:"北口"}, {op:"replace",find:"南口",with:"北口"},
      {op:"insert",after:"body",block:{kind:"paragraph",text:"x"}},
      {op:"insert",after:"body",block:{kind:"contents"}},
      {op:"insert",block:{kind:"paragraph",text:"x",at:{page:1,x:36,y:80,width:200}}},
      {op:"insert",block:{kind:"paragraph",text:"x",at:{page:1,x:36,y:139,width:200},height:5}},
      {op:"move",id:"body",after:"other"}, {op:"style",name:"body",fields:{size:12}},
    ];
    for (const scope of [{kind:"document"},selection,{kind:"area",box}] as Scope[]) for (const op of ops) cases.push([scope,op]);
    for (const [scope,op] of cases) {
      const g=lease(scope);
      const bridge=proposalRefusal([op],scope as never,share(s,scope).blocks);
      if (bridge) expect(()=>batch(g,op),JSON.stringify([scope,op])).toThrow();
      else expect(batch(g,op).ops,JSON.stringify([scope,op])).toEqual([op]);
    }
  });
});

describe("the same judgment as the local bridge (core proposalImpact)",()=>{
  const direct=(scope:Scope=selection)=>grant(s,scope,"apply");
  it("applies directly only within the grant, with no notice, reflow beyond it, or new page count",()=>{
    expect(impact(direct(),{changed:["body"]})).toBe("apply");
    expect(impact(lease(),{changed:["body"]})).toBe("preview");
    expect(impact(direct(),{changed:["body"],reflowed:["other"]})).toBe("preview");
    expect(impact(direct(),{changed:["body"]},{pages:2})).toBe("preview");
    expect(impact(direct(),{changed:["body"]},{scale:0.9})).toBe("preview");
    expect(impact(direct(),{changed:["body"]},{notices:[{severity:"notice",code:"fit",message:"",next:""}]})).toBe("preview");
  });
  it("refuses hidden text cleaned outside the grant",()=>{
    expect(()=>impact(direct(),{changed:["body"]},{notices:[{severity:"notice",code:"hidden-cleaned",id:"other",message:"",next:""}]})).toThrow();
  });
});

