import { describe, expect, it } from "vitest";
import { pasteGrid } from "../src/studio/Grid";

const rows=[{id:"one",cells:{name:"mountain",n:12}},{id:"two",cells:{name:"hill",n:48}}];
const table={columns:[{id:"name",label:"Name"},{id:"n",label:"Height"}],rows};
describe("table input",()=>{
  it("changes just the pasted rectangle, preserving IDs, untouched numbers and leading zeros",()=>{
    const next=pasteGrid(table,1,0,"north\t0012\r\nsouth\t=1+1\r\n");
    expect(next.rows[1]).toEqual({id:"two",cells:{name:"north",n:"0012"}});
    expect(next.rows[0]).toEqual(rows[0]);
    expect(next.rows[2]!.cells).toEqual({name:"south",n:"=1+1"});
    expect(table.rows.length).toBe(2);
    expect(table.rows[1]!.cells.n).toBe(48);
  });
  it("rejects a ragged grid, ambiguous quoted cell, or excessive work without a partial edit",()=>{
    for(const data of ["top\tright\nbottom",'"two\nlines"\t1',"\t".repeat(48),"a\tb\n".repeat(5001)]) {
      expect(()=>pasteGrid(table,0,0,data)).toThrow();
    }
    expect(table.rows).toEqual(rows);
  });
});
