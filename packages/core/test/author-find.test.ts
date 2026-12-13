import { describe, expect, it } from "vitest";
import { AuthorSession, authorRoleStyle, type AuthorResult } from "../src";
import { proofFace } from "./helpers/author";

function value<T>(r:AuthorResult<T>):T {
  if(!r.ok)throw Error(r.issue.message);return r.value;
}
describe("local search and typography",()=>{
  it("counts by field, excluding tokens and preserving hidden labels and numeric cells",()=>{
    const s=value(AuthorSession.create({title:"Report",paper:{footer:"the {page} page"},blocks:[
      {id:"lead",kind:"paragraph",text:"page one, page two"},
      {id:"cell",kind:"table",columns:[{id:"c",label:"column"}],
        rows:[{id:"a",cells:{c:"page"}},{id:"b",cells:{c:2000}}]},
      {id:"art",kind:"shape",shape:"rectangle",height:4,label:"page logo"},
    ]},{fonts:{body:proofFace()}}));
    const old=s.revision;
    const hits=value(s.findDetails("page"));
    expect(hits.map(x=>x.id)).toEqual(value(s.find("page")).map(x=>x.id));
    expect(hits.map(x=>x.count)).toEqual([2,1,1,1]);
    expect(hits[0]).toMatchObject({offset:0,length:4,left:"",right:" one, page two"});
    expect(hits[1]).toMatchObject({key:"a/c",field:"text"});
    expect(hits[2]).toMatchObject({field:"hidden"});
    expect(hits[3]).toMatchObject({field:"folio",id:"@footer",offset:11});
    expect(s.findDetails("").ok).toBe(false);
    expect(value(s.findDetails("page2000"))).toHaveLength(0);
    expect(value(s.findDetails("2000"))[0]).toMatchObject({key:"b/c"});
    expect(s.model().blocks[1]).toMatchObject({rows:[{cells:{c:"page"}},{cells:{c:2000}}]});
    expect(s.revision).toBe(old);
  });
  it("shows role-specific defaults without changing shared styles",()=>{
    const model={styles:{body:{color:"#234567"},heading:{font:"bold"},heading2:{size:21}}};
    const face=authorRoleStyle(model,"heading2");
    expect(face).toMatchObject({font:"bold",size:21,color:"#234567"});
    face.size=14;
    expect(model.styles.heading2.size).toBe(21);
  });
});
