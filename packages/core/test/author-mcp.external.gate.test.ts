import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync,existsSync,readFileSync,statSync,symlinkSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect,it } from "vitest";
import { AuthorSession } from "../src";
import { approve,client,invoke,temp } from "./helpers/author-mcp";

const gate={timeout:180_000};
const corpus=process.env.PDF_CORPUS_DIR ?? fileURLToPath(new URL("../../../.corpus",import.meta.url));
const face=join(corpus,"fonts/bizudgothic/BIZUDGothic-Regular.ttf");
const fonts=["--font","body="+face];
const digest=(b:Uint8Array)=>createHash("sha256").update(b).digest("hex");
const page=(file:string,n:number)=>execFileSync("pdftoppm",["-f",String(n),"-l",String(n),"-singlefile","-scale-to","1024",file],{maxBuffer:4_000_000});
const update={op:"update",id:"note",fields:{text:"集合は午後三時"}};
function fixture(file:string,hidden="PUBLIC_TITLE",paragraph="集合は午後二時") {
  const result=AuthorSession.create({title:hidden,blocks:[
    {kind:"heading",id:"hiddenID",text:"PRIVATE_9230"}, {id:"next",kind:"break"},
    {kind:"paragraph",id:"note",text:paragraph},
    {kind:"table",id:"grid",columns:[{id:"a",label:"停留所"},{id:"b",label:"時刻"}],
      rows:[{id:"row1",cells:{a:"灯台",b:"14:00"}},{id:"row2",cells:{a:"岬",b:"14:25"}}]},
    {kind:"shape",id:"shape",shape:"line",height:1,label:"PRIVATE_ALT_5879"},
  ]},{fonts:{body:readFileSync(face)}});
  if (!result.ok) throw new Error(result.issue.code);
  const data=result.value.save();
  writeFileSync(file,data);
  return data;
}

it("proves pixels in a local fragment, commits selected cells atomically, undoes and redoes; no raw bytes or hidden content in stdio",gate,()=>temp(async f=>{
  const source=fixture(f("a.pdf"));
  const choices=["--document",f("a.pdf"),"--only","note","--only","grid",...fonts];
  await client([...choices,"--apply","--publish",f("new.pdf")],async({call,start,context,wire})=>{
    expect(start.base).toBe(digest(source));
    const first=context();
    expect(await call("find",{query:"PRIVATE"})).toMatchObject({total:0});
    expect(await call("find",{query:"灯台"})).toMatchObject({items:[{firstCells:[{row:"row1",column:"a"}]}]});
    expect(await call("read",{id:"grid",row:"row1",column:"b"})).toMatchObject({value:"14:00"});
    expect((await call("read",{id:"grid",offset:1,limit:1})).block.rows).toHaveLength(1);
    expect((await call("measure",{block:{kind:"paragraph",text:"新しい段落"},width:280})).measure.lines).toBe(1);
    expect((await call("read",{id:"note",geometry:true})).block.fragments[0].page).toBe(2);
    await call("read",{id:"hiddenID"},"scope");
    await call("check",{id:"hiddenID"},"scope");
    await call("preview",{ops:[update,{op:"remove",id:"hiddenID"}]},"scope");
    await call("preview",{ops:[update,{op:"cell",id:"grid",row:"typo",column:"b",value:"14:10"}]},"missing");
    expect((await call("read",{id:"note"})).block.text).toBe("集合は午後二時");
    expect(context()).toEqual(first);
    const ops=[update,{op:"cell",id:"grid",row:"row1",column:"b",value:"15:00"}];
    const p=await call("preview",{ops});
    expect(p).toMatchObject({layoutChecked:true,needsReview:false,diff:{changed:["note","grid"]}});
    const key={proposal:p.proposal};
    expect((await call("read",{...key,id:"note"})).block.text).toBe("集合は午後三時");
    const proof=await call("check",{...key,id:"note"});
    expect(proof.rendering.ink).toBeGreaterThan(10);
    expect(proof.rendering.lumaRange).toBeGreaterThan(100);
    await call("save",{},"proposal");
    await call("commit",{...key,confirm:true},"input");
    expect((await call("commit",key)).base).toBe(p.target);
    await call("commit",{...first,...key},"stale");
    await call("commit",key,"proposal");
    await call("history",{direction:"undo"});
    expect((await call("read",{id:"note"})).block.text).toBe("集合は午後二時");
    expect((await call("read",{id:"grid",row:"row1",column:"b"})).value).toBe("14:00");
    await call("history",{direction:"redo"});
    await call("save",{path:f("else.pdf")},"input");
    expect((await call("save")).sha256).toBe(digest(readFileSync(f("new.pdf"))));
    await call("save",{},"consumed");
    expect(wire()).not.toMatch(/PRIVATE_|hiddenID|%PDF-|JVBERi0|iVBORw0KG|\.ttf|\.pdf\b/);
  },true);
  expect(existsSync(f("else.pdf"))).toBe(false);
  expect(readFileSync(f("a.pdf")).equals(source)).toBe(true);
  expect(page(f("a.pdf"),1).equals(page(f("new.pdf"),1))).toBe(true);
  expect(page(f("a.pdf"),2).equals(page(f("new.pdf"),2))).toBe(false);
  execFileSync("qpdf",["--check",f("new.pdf")]);
  const body=execFileSync("pdftotext",["-raw",f("new.pdf"),"-"],{encoding:"utf8"});
  expect(body).toContain("集合は午後三時");
  expect(body).toContain("15:00");
  expect(body).not.toContain("14:00");
  expect(body).toContain("PRIVATE_9230");
  expect(invoke(["--document",f("new.pdf"),"--whole",...fonts]).status).toBe(2);
}));

it("uses an independent, exact human review and a one-use save destination",gate,()=>temp(async f=>{
  const root=f("reviews");
  const args=["--blank",...fonts,"--review",root,"--editable",f("accepted.pdf")];
  await client(args,async({call})=>{
    const ops=[{op:"insert",block:{kind:"paragraph",id:"note",text:"初稿"}}];
    const old=await call("preview",{ops});
    const fresh=await call("preview",{ops});
    await call("review",{proposal:old.proposal},"proposal");
    const key={proposal:fresh.proposal};
    await call("commit",key,"approval");
    expect(existsSync(root)).toBe(false);
    await call("review",key);
    const here=join(root,key.proposal);
    const candidate=readFileSync(join(here,"preview.pdf"));
    expect(digest(candidate)).toBe(fresh.target);
    expect(statSync(join(here,"preview.pdf")).mode&0o777).toBe(0o600);
    await call("commit",key,"approval");
    expect(invoke([here,"--approve","0".repeat(16)],"",approve).status).toBe(2);
    const hint=invoke([here],"",approve);
    expect(hint.status).toBe(0);
    const code=hint.stdout.match(/--approve ([a-f0-9]{16})/)![1]!;
    expect(invoke([here,"--approve",code],"",approve).status).toBe(0);
    writeFileSync(join(here,"preview.pdf"),"not the approved file");
    await call("commit",key,"changed");
    writeFileSync(join(here,"preview.pdf"),candidate);
    expect((await call("commit",key)).base).toBe(fresh.target);
    await call("history",{direction:"undo"},"mode");
    expect(existsSync(f("accepted.pdf"))).toBe(false);
    await call("save");
    expect(readFileSync(f("accepted.pdf")).equals(candidate)).toBe(true);
    await call("save",{},"consumed");
  });
  expect(invoke(["--blank",...fonts,"--apply","--editable",f("accepted.pdf")]).status).toBe(2);
}));

it("a source, asset or destination replacement cannot redirect an approved operation",gate,()=>temp(async f=>{
  fixture(f("source.pdf"));
  copyFileSync(face,f("font.ttf"));
  const args=["--document",f("source.pdf"),"--whole","--font","body="+f("font.ttf"),"--apply","--editable",f("out.pdf")];
  await client(args,async({call})=>{
    const {proposal}=await call("preview",{ops:[update]});
    writeFileSync(f("font.ttf"),"an unrelated asset");
    await call("commit",{proposal},"source");
    expect(existsSync(f("out.pdf"))).toBe(false);
  });
  copyFileSync(face,f("font.ttf"));
  await client(args,async({call})=>{
    const {proposal}=await call("preview",{ops:[update]});
    await call("commit",{proposal});
    symlinkSync(f("other"),f("out.pdf"));
    await call("save",{},"output");
    expect(existsSync(f("other"))).toBe(false);
    writeFileSync(f("source.pdf"),"external edit");
    await call("save",{},"source");
    expect(readFileSync(f("source.pdf"),"utf8")).toBe("external edit");
  });
}));
it("keeps out-of-scope hidden data unchanged, surfaces low contrast, and refuses unresolved layout",gate,()=>temp(async f=>{
  fixture(f("doc.pdf"),"集合は午後二時");
  await client(["--document",f("doc.pdf"),"--only","note",...fonts,"--apply"],async({call,start})=>{
    await call("preview",{ops:[update]},"scope");
    expect((await call("connect")).base).toBe(start.base);
  });
  await client(["--blank",...fonts,"--apply"],async({call})=>{
    const block={kind:"paragraph",id:"p",text:"淡い文字"};
    const ops=[{op:"style",name:"body",fields:{color:"#e6e6e6"}},{op:"insert",block}];
    const p=await call("preview",{ops});
    expect(p).toMatchObject({needsReview:true,notices:[{code:"faint",severity:"warning"}]});
    await call("commit",{proposal:p.proposal},"warning");
    const pin={page:1,x:95,y:120,width:180};
    await call("preview",{ops:[{op:"insert",block:{...block,at:pin}},{op:"insert",block:{...block,id:"second",at:pin}}]},"overlap");
    await call("commit",{proposal:p.proposal},"proposal");
    expect((await call("connect")).parts).toBe(0);
  });
}));

it("pins the input version at launch; a duplicate in another field forces human review even in direct mode",gate,()=>temp(async f=>{
  const data=fixture(f("schedule.pdf"),"Public title","14:00");
  const args=["--document",f("schedule.pdf"),"--only","note",...fonts];
  expect(invoke([...args,"--expect","0".repeat(64)]).status).toBe(2);
  await client([...args,"--expect",digest(data),"--apply"],async({call,wire})=>{
    await call("measure",{width:200,block:{kind:"paragraph",style:"private",text:"x"}},"scope");
    const p=await call("preview",{ops:[{op:"update",id:"note",fields:{text:"15:00"}}]});
    expect(p.needsReview).toBe(true);
    expect(p.notices.some((n:any)=>n.code==="visible-copy")).toBe(true);
    await call("commit",{proposal:p.proposal},"warning");
    expect((await call("read",{id:"note"})).block.text).toBe("14:00");
    expect(wire()).not.toContain("grid");
  });
  execFileSync("qpdf",["--encrypt","","test-owner","256","--",f("schedule.pdf"),f("locked.pdf")]);
  for(const file of [f("locked.pdf"),join(corpus,"pdfjs/test/pdfs/signed_verified.pdf")]) {
    expect(statSync(file).size).toBeGreaterThan(0);
    const attempt=invoke(["--document",file,"--whole",...fonts,"--apply"]);
    expect(attempt.status).toBe(2);
    expect(attempt.stdout).toBe("");
    expect(attempt.stderr).not.toContain(file);
  }
}));
it("manual mode can opt into undo without authorizing any unreviewed change or permanent save",gate,()=>temp(async f=>{
  const root=f("reviews");
  await client(["--blank",...fonts,"--review",root,"--history"],async({call,start})=>{
    expect(start.permissions).toMatchObject({history:true,undo:false,direct:false,save:"none"});
    const {proposal}=await call("preview",{ops:[{op:"insert",block:{kind:"paragraph",text:"承認する文書"}}]});
    await call("review",{proposal});
    const here=join(root,proposal);
    const code=invoke([here],"",approve).stdout.match(/--approve ([a-f0-9]{16})/)![1]!;
    expect(invoke([here,"--approve",code],"",approve).status).toBe(0);
    await call("commit",{proposal});
    expect((await call("history",{direction:"undo"})).parts).toBe(0);
    expect((await call("history",{direction:"redo"})).parts).toBe(1);
    await call("save",{},"mode");
    const newer=await call("preview",{ops:[{op:"insert",block:{kind:"paragraph",text:"確認前"}}]});
    await call("commit",{proposal:newer.proposal},"approval");
    await call("history",{direction:"undo"},"proposal");
    await call("discard",{proposal:newer.proposal});
    expect((await call("history",{direction:"undo"})).parts).toBe(0);
  });
}));
it("asks before changing even generated page totals outside a narrow selection",gate,()=>temp(async f=>{
  const result=AuthorSession.create({paper:{footer:"{page} / {pages}"},
    blocks:[{id:"note",kind:"paragraph",text:"お知らせ"}]},{fonts:{body:readFileSync(face)}});
  if(!result.ok) throw new Error(result.issue.code);
  writeFileSync(f("note.pdf"),result.value.save());
  await client(["--document",f("note.pdf"),"--only","note",...fonts,"--apply"],async({call})=>{
    const ops=[
      {op:"insert",after:"note",block:{kind:"paragraph",id:"extra",text:"追伸"}},
      {op:"insert",after:"note",block:{kind:"break",id:"next"}},
    ];
    const p=await call("preview",{ops});
    expect(p).toMatchObject({needsReview:true,diff:{outsideReflow:true,reflowed:[]}});
    await call("commit",{proposal:p.proposal},"warning");
    expect((await call("connect")).parts).toBe(1);
  });
}));
