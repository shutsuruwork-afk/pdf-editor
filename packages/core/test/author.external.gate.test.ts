// Exercise the public command, not just plan geometry; requires the repository's pinned BIZ fonts.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { AuthorSession, PdfDocument } from "../src";

const tool=fileURLToPath(new URL("../scripts/author.mjs",import.meta.url));
const corpus=process.env.PDF_CORPUS_DIR ?? fileURLToPath(new URL("../../../.corpus",import.meta.url));
const fonts={body:readFileSync(join(corpus,"fonts/bizudgothic/BIZUDGothic-Regular.ttf"))};
const command = (args:string[]) => spawnSync(process.execPath,["--experimental-transform-types",tool,...args],
  {encoding:"utf8",timeout:90_000,env:{...process.env,PDF_CORPUS_DIR:corpus}});
function success(...args:string[]) {
  const result=command(args);
  expect(result.status,result.stderr+"\n"+result.stdout).toBe(0);
  return JSON.parse(result.stdout);
}
function pixels(path:string,page:string) {
  return execFileSync("pdftoppm",["-f",page,"-l",page,"-singlefile","-scale-to","980",path],{maxBuffer:5_000_000});
}

it("creates, rejects an invalid edit and verifies the actual successor with pdf.js, poppler and qpdf", {timeout:300_000},()=>{
  const tmp=mkdtempSync(join(tmpdir(),"author-check-"));
  try {
    const file=(name:string)=>join(tmp,name);
    const json=(name:string,v:unknown)=>{ writeFileSync(file(name),JSON.stringify(v)); return file(name); };
    const data=json("draft.json",{paper:{footer:"{page} / {pages}"},blocks:[
      {kind:"heading",id:"title",text:"運行計画"},
      {kind:"equation",id:"time",latex:"t=\\frac{60d}{v}+t_0"},
      {kind:"contents",id:"index"},{kind:"break"},
      {kind:"heading",id:"section",text:"時刻表"},
      {kind:"table",id:"grid",columns:[{id:"a",label:"駅名"},{id:"b",label:"時刻"}],rows:[]},
      {kind:"paragraph",id:"note",text:"旧時刻のメモ"},
    ]});
    writeFileSync(file("values.csv"),"id,a,b\np1,港,06:00\np2,灯台,06:36");
    const old=success("create",data,file("v1"),"--rows","grid="+file("values.csv"),"--render");
    expect(old.pages).toBe(2);
    const first=file("v1/document.pdf"),second=file("v2/document.pdf");
    const op={op:"cell",id:"grid",row:"p2",column:"b",value:"06:45"};
    const bad=json("bad.json",{base:old.revision,ops:[op,{op:"remove",id:"typo"}]});
    const no=command(["apply",first,bad,file("none")]);
    expect(no.status).toBe(1);
    expect(JSON.parse(no.stdout)).toMatchObject({ok:false,issue:{code:"missing",operation:1}});
    expect(existsSync(file("none"))).toBe(false);
    const edit=json("batch.json",{base:old.revision,ops:[op,{op:"remove",id:"note"}]});
    const current=success("apply",first,edit,file("v2"),"--render");
    expect(current.diff).toMatchObject({pages:[2],removed:["note"],changed:["grid"]});
    for (const report of [old,current]) {
      expect(report.rendered).toHaveLength(2);
      for (const p of report.rendered) {
        expect(p.pageGlyphs).toBeGreaterThan(0);
        expect(p.missing).toBe(0);
        expect(p.ink).toBeGreaterThan(100);
      }
    }
    for (const path of [first,second]) {
      expect(spawnSync("qpdf",["--check",path]).status).toBe(0);
      const body=execFileSync("pdftotext",["-raw",path,"-"],{encoding:"utf8"});
      expect(body).toContain("運行計画");
      expect(body).toContain("灯台");
      expect(body).toContain(path===first?"06:36":"06:45");
      expect(body.includes("旧時刻のメモ")).toBe(path===first);
    }
    for (const n of ["1","2"]) {
      expect(pixels(first,n).equals(pixels(second,n))).toBe(n==="1");
      const name="/page-00"+n+".png";
      expect(readFileSync(file("v1"+name)).equals(readFileSync(file("v2"+name)))).toBe(n==="1");
    }
    const s=AuthorSession.open(readFileSync(second),{fonts});
    if (!s.ok) throw Error(s.issue.message);
    expect(s.value.revision).toBe(current.revision);
    expect(JSON.stringify(s.value.model())).not.toContain("旧時刻のメモ");
    const published=s.value.publish();
    if (!published.ok) throw Error(published.issue.message);
    expect(PdfDocument.load(published.value).catalog!.get("PieceInfo")).toBeUndefined();
    writeFileSync(file("publication.pdf"),published.value);
    expect(spawnSync("qpdf",["--check",file("publication.pdf")]).status).toBe(0);
    for (const n of ["1","2"]) expect(pixels(file("publication.pdf"),n).equals(pixels(second,n))).toBe(true);
  } finally {
    rmSync(tmp,{recursive:true,force:true});
  }
});
it("keeps live proposals byte-identical and detects changed CSV between two separate processes",{timeout:180_000},()=>{
  const tmp=mkdtempSync(join(tmpdir(),"author-live-"));
  try {
    const file=(name:string)=>join(tmp,name);
    const src=AuthorSession.create({title:"Code-5821",blocks:[
      {kind:"paragraph",id:"p",text:"Code-5821"},
      {kind:"table",id:"t",columns:[{id:"c",label:"Value"}],rows:[{id:"q",cells:{c:"10"}}]},
    ]},{fonts});
    if (!src.ok) throw Error(src.issue.message);
    const base=src.value.revision;
    writeFileSync(file("v1.pdf"),src.value.save());
    const ops=[{op:"update",id:"p",fields:{text:"Public"}}];
    const line=(action:string,args:object)=>JSON.stringify({action,...args});
    const child=spawnSync(process.execPath,["--experimental-transform-types",tool,"pipe",file("v1.pdf"),file("out")],{
      encoding:"utf8",env:{...process.env,PDF_CORPUS_DIR:corpus},timeout:60_000,input:[
        line("preview",{base,ops}),line("apply",{base,ops}),line("undo",{base}),line("copy",{id:"@title"}),
      ].join("\n")+"\n",
    });
    expect(child.status,child.stderr).toBe(0);
    const [start,preview,change,stale,title]=child.stdout.trim().split("\n").map(s=>JSON.parse(s));
    expect(start.revision).toBe(base);
    expect(preview).toMatchObject({ok:true,revision:base,notices:[{code:"hidden-cleaned"}]});
    expect(change).toMatchObject({ok:true,revision:preview.target,notices:preview.notices});
    expect(stale).toMatchObject({ok:false,issue:{code:"stale"},revision:change.revision});
    expect(title).toMatchObject({ok:true,text:"Public"});
    expect(existsSync(file("out"))).toBe(false);

    writeFileSync(file("ops.json"),JSON.stringify({base,ops}));
    const args=(name:string)=>[file("v1.pdf"),file("ops.json"),file(name),"--rows","t="+file("t.csv")];
    writeFileSync(file("t.csv"),"id,c\nq,21");
    const shown=success("preview",...args("seen"));
    expect(shown.review).toMatch(/^[a-f0-9]{64}$/);
    writeFileSync(file("t.csv"),"id,c\nq,22");
    const no=command(["apply",...args("declined"),"--expect",shown.review]);
    expect(no.status).toBe(1);
    expect(JSON.parse(no.stdout)).toMatchObject({ok:false,issue:{code:"review"}});
    expect(existsSync(file("declined"))).toBe(false);
    writeFileSync(file("t.csv"),"id,c\nq,21");
    const accepted=success("apply",...args("accepted"),"--expect",shown.review);
    expect(accepted).toMatchObject({review:shown.review,notices:[{code:"hidden-cleaned"}]});
  } finally {
    rmSync(tmp,{recursive:true,force:true});
  }
});
