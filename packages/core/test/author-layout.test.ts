import { expect, it } from "vitest";
import { PdfDocument } from "../src";
import { basicObjects, PdfBuilder } from "./helpers/build";
import { proofFace } from "./helpers/author";
import { initialize } from "../src/authoring/model";
import { prepare } from "../src/authoring/type";
import { paginate } from "../src/authoring/layout";
import { attempt } from "../src/authoring/validate";
import type { AuthorDraft, AuthorBlock } from "../src/authoring/types";

function layout(blocks: AuthorBlock[], paper: AuthorDraft["paper"]={}) {
  const b=basicObjects(new PdfBuilder());
  b.xrefTable("<< /Root 1 0 R /Size 5 >>");
  const {model}=initialize({blocks,paper:{width:200,height:200,margin:20,...paper}});
  const lib={fonts:new Map([["body",proofFace()]]),pictures:new Map()};
  return paginate(model,prepare(PdfDocument.load(b.bytes()),model,lib.fonts),lib);
}

it("a blank page is blank, explicit page breaks survive and pins are not reflowed",()=>{
  expect(layout([]).pages).toEqual([[]]);
  const {pages}=layout([{kind:"break"},{kind:"paragraph",text:"ABC",at:{page:3,x:18,y:35,width:102}}]);
  expect(pages).toHaveLength(3);
  expect(pages[2]?.[0]?.box).toMatchObject({page:3,x:18,y:35,width:102});
});

it("a multi-page table never splits a row, repeats the head, and keeps row identity",()=>{
  const rows=Array.from({length:32},(_,i)=>({id:"r"+i,cells:{item:"Tea",qty:i}}));
  const b:AuthorBlock={id:"shop",kind:"table",columns:[{id:"item",label:"Product"},{id:"qty",label:"Stock"}],rows};
  const {layout:p,pages}=layout([b],{footer:"{page}/{pages}"});
  expect(p.pages).toBeGreaterThan(2);
  expect(p.parts[0]!.fragments.flatMap(f=>f.rows)).toEqual(rows.map(r=>r.id));
  expect(pages.every(p=>p[0]!.draw.some(d=>d.kind==="type" && d.text==="Product"))).toBe(true);
  expect(pages.at(-1)!.at(-1)!.draw[0]).toMatchObject({text:p.pages+"/"+p.pages});
});

it("identifies both targets in a collision before generating a PDF",()=>{
  const collision=attempt(()=>layout([
    {kind:"paragraph",id:"story",text:"A"},
    {kind:"shape",shape:"ellipse",id:"circle",height:40,at:{page:1,x:32,y:23,width:30}},
  ]));
  expect(collision).toMatchObject({ok:false,issue:{code:"overlap",page:1,id:"story",other:"circle"}});
  expect(attempt(()=>layout([{kind:"shape",shape:"rectangle",height:10,at:{page:1,x:192,y:28,width:20}}])))
    .toMatchObject({ok:false,issue:{code:"outside",page:1}});
});

it("fits only when permitted and reports the largest successful integer scale",()=>{
  const body:AuthorBlock[]=[{kind:"paragraph",text:Array(10).fill("AB").join("\n")}];
  expect(attempt(()=>layout(body,{maxPages:1}))).toMatchObject({ok:false,issue:{code:"pages"}});
  const fitted=layout(body,{maxPages:1,minScale:.7});
  expect(fitted.layout).toMatchObject({scale:.89,pages:1,sheet:{margin:[20,20,20,20]},notices:[{code:"fit"}]});
  expect(attempt(()=>layout(body,{maxPages:1,minScale:.90})).ok).toBe(false);
});

it("resolves the contents from page references, not from guessed coordinates",()=>{
  const {pages}=layout([{kind:"contents"},{kind:"break"},{kind:"heading",id:"target",text:"Tea"}]);
  expect(pages[0]![0]!.draw).toContainEqual(expect.objectContaining({text:"2",link:"target"}));
});
