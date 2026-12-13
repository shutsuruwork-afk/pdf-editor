import { expect, it } from "vitest";
import { AuthorSession, importAuthorRows } from "../src";
import { proofFace } from "./helpers/author";

it("imports local tables without coercing strings, evaluating cells or losing commas and newlines", () => {
  const rows = importAuthorRows('\uFEFFid,name,value\r\nx,"A,""B""",001\r\ny,"C\r\nD",=3+2\r\n');
  expect(rows).toEqual({ok:true, value:[
    {id:"x",cells:{name:'A,"B"',value:"001"}},
    {id:"y",cells:{name:"C\nD",value:"=3+2"}},
  ]});
  expect(importAuthorRows("id,v\nx,")).toEqual({ok:true,value:[{id:"x",cells:{v:""}}]});
  if (!rows.ok) throw Error(rows.issue.message);
  const s=AuthorSession.create({blocks:[{kind:"table",id:"t",
    columns:[{id:"name",label:"Name"},{id:"value",label:"Value"}],rows:rows.value}]},{fonts:{body:proofFace()}});
  if (!s.ok) throw Error(s.issue.message);
  expect(s.value.copyText("t")).toEqual({ok:true,value:'Name\tValue\nA,"B"\t001\nC D\t=3+2'});
});

it("rejects an invalid row before issuing any change", () => {
  for (const value of ["", "a,b\nx,4", "id,c", "id,c\nx", 'id,c\nx,"', 'id,c\nx,"z"b',
    "id,c\nx,1\nx,2", "id,c,c\nx,1,2", "id,__proto__\nx,1", "id,c\nx,"+"0".repeat(4097)]) {
    expect(importAuthorRows(value)).toMatchObject({ok:false,issue:{severity:"reject"}});
  }
});
