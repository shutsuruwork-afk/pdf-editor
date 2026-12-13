import { spawn,spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

export const tool=fileURLToPath(new URL("../../scripts/author-mcp.mjs",import.meta.url));
export const approve=fileURLToPath(new URL("../../scripts/author-approve.mjs",import.meta.url));
export const flags=["--experimental-transform-types"];
export const modern="2026-07-28";
export const legacy="2025-11-25";
export const meta=(v=modern)=>({"io.modelcontextprotocol/protocolVersion":v,"io.modelcontextprotocol/clientCapabilities":{}});
export const hello={protocolVersion:legacy,clientInfo:{name:"local-check",version:"1.0"},capabilities:{}};
export const line=(request:unknown)=>JSON.stringify(request)+"\n";
export const issue=(code:string)=>({issue:{code}});
export const packet=(scope:unknown,blocks:unknown[],mode="preview")=>({
  schema:"pdf-editor.proposal/1",request:"f1".repeat(16),base:"34".repeat(32),expiresAt:Date.now()+290_000,mode,scope,blocks,
});
export async function temp(work:(file:(name:string)=>string)=>Promise<void>) {
  const dir=mkdtempSync(join(tmpdir(),"author-mcp-"));
  try { await work(name=>join(dir,name)); } finally { rmSync(dir,{force:true,recursive:true}); }
}
export function invoke(args:string[],input="",script=tool) {
  return spawnSync(process.execPath,[...flags,script,...args],{input,encoding:"utf8",timeout:30_000,maxBuffer:8*1024*1024});
}

// A fresh client using the actual public stdio process, not its dispatcher.
export async function client(args:string[],work:(options:{
  call:(name:string,inputs?:object,expectCode?:string)=>Promise<any>;
  rpc:(method:string,params?:object)=>Promise<any>;
  start:any;
  context:()=>{handle:string;base:string};
  wire:()=>string;
})=>Promise<void>,handshake=false) {
  const c=spawn(process.execPath,[...flags,tool,...args],{stdio:["pipe","pipe","pipe"]});
  const lines=createInterface({input:c.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  const closed=once(c,"close");
  let seq=0,wire="";
  c.stderr.setEncoding("utf8").on("data",(s:string)=>{wire+=s;});
  c.stdin.on("error",()=>{});
  const rpc=async(method:string,params:object={})=>{
    const id=++seq;
    c.stdin.write(line({jsonrpc:"2.0",id,method,params:handshake?params:{_meta:meta(),...params}}));
    const value=await lines.next();
    expect(value.done,wire).not.toBe(true);
    const answer=JSON.parse(value.value);
    expect(answer).toMatchObject({jsonrpc:"2.0",id});
    wire+=value.value+"\n";
    if (!handshake && answer.result) expect(answer.result).toMatchObject({resultType:"complete"});
    return answer;
  };
  let ctx={handle:"",base:""};
  const call=async(name:string,inputs:object={},code?:string)=>{
    const answer=await rpc("tools/call",{name:"pdf_"+name,arguments:name==="connect"?inputs:{...ctx,...inputs}});
    expect(answer.error).toBeUndefined();
    const r=answer.result,payload=r.structuredContent;
    expect(r.content).toHaveLength(1);
    expect(JSON.parse(r.content[0].text)).toEqual(payload);
    expect(r.isError,JSON.stringify(payload).slice(0,300)).toBe(!!code);
    if (code) expect(payload).toMatchObject(issue(code));
    else if (["connect","commit","history"].includes(name)) ctx={base:payload.base,handle:payload.handle};
    return payload;
  };
  try {
    if (handshake) {
      expect((await rpc("initialize",hello)).result).toMatchObject({protocolVersion:legacy});
      c.stdin.write(line({jsonrpc:"2.0",method:"notifications/initialized"}));
    } else {
      const discovery=(await rpc("server/discover")).result;
      expect(discovery).toMatchObject({capabilities:{tools:{}},supportedVersions:[modern,legacy],cacheScope:"private"});
    }
    const list=(await rpc("tools/list")).result;
    expect(list.tools.map((t:{name:string})=>t.name)).toContain("pdf_preview");
    const start=await call("connect");
    await work({call,rpc,start,context:()=>ctx,wire:()=>wire});
  } finally {
    c.stdin.end();
    const timer=setTimeout(()=>{c.kill();},5_000);
    try {expect((await closed)[0],wire.slice(-500)).toBe(0);} finally { clearTimeout(timer); }
  }
}
