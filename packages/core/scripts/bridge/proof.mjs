// Check a bounded *real* PDF fragment locally. Unlike the human's full-page
// preview, the client gets no surrounding pixels, text, image data or glyph counts.
import { requireThat as ok, Problem } from "./guard.mjs";
import { fork } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const root=dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

export async function prove(bytes,b) {
  const {getDocument,VerbosityLevel}=await import(pathToFileURL(join(root,"legacy/build/pdf.mjs")).href);
  const task=getDocument({
    data:new Uint8Array(bytes),verbosity:VerbosityLevel.ERRORS,stopAtErrors:true,
    cMapUrl:join(root,"cmaps")+"/",cMapPacked:true,standardFontDataUrl:join(root,"standard_fonts")+"/",
    iccUrl:join(root,"iccs")+"/",wasmUrl:join(root,"wasm")+"/",disableFontFace:true,useSystemFonts:false,isEvalSupported:false,
  });
  try {
    const doc=await task.promise;
    const page=await doc.getPage(b.page);
    const scale=Math.min(2,2048/Math.max(b.width,b.height));
    const viewport=page.getViewport({scale});
    // Round inwards so we never include a neighbour in the measurement.
    const x=Math.ceil(b.x*scale),y=Math.ceil(b.y*scale);
    const w=Math.floor((b.x+b.width)*scale)-x, h=Math.floor((b.y+b.height)*scale)-y;
    ok(w>0 && h>0,"evidence");
    const surface=doc.canvasFactory.create(w,h);
    try {
      const {canvas,context}=surface;
      await page.render({canvas,canvasContext:context,viewport,transform:[1,0,0,1,-x,-y]}).promise;
      const rgba=context.getImageData(0,0,w,h).data;
      let ink=0,low=255,high=0;
      for(let i=0;i<rgba.length;i+=4) {
        if(rgba[i]!==255 || rgba[i+1]!==255 || rgba[i+2]!==255) ink++;
        const gray=(54*rgba[i]+183*rgba[i+1]+19*rgba[i+2])>>>8;
        low=Math.min(low,gray);high=Math.max(high,gray);
      }
      // A tinted background alone would otherwise look like 100% "ink".
      return {page:b.page,width:w,height:h,scale,ink,white:ink===0,lumaRange:high-low};
    } finally {doc.canvasFactory.destroy(surface);page.cleanup();}
  } catch { throw new Problem("evidence"); }
  finally { await task.destroy(); }
}

// An unstructured input can exercise a native decoder or have a huge
// intermediate surface even when the final crop is small. Never put that
// decoder on the MCP process's own heap. Start one short-lived reader per
// comparison. The pipe is private, neither a network endpoint nor a new
// tool. A crash, timeout, memory limit or malformed report vetoes the draft.
function isolate(before,after,password,pages) {
  return new Promise((resolve,reject)=>{
    const child=fork(new URL("./paper-render.mjs",import.meta.url),[],{
      execArgv:["--max-old-space-size=448"],serialization:"advanced",
      stdio:["ignore","ignore","ignore","ipc"],
      env:process.platform==="win32"?{SystemRoot:process.env.SystemRoot}:{},
    });
    const until=setTimeout(fail,Math.min(90000,30000+2000*pages.length));
    // JS heap limit alone does not cover native images. A Linux host may
    // withhold procfs; in that case time/heap bounds still apply.
    const watch=process.platform==="linux"?setInterval(()=>{
      if (!child.pid) return;
      try {
        const rss=/VmRSS:\s+(\d+)/.exec(readFileSync("/proc/"+child.pid+"/status","ascii"));
        if(rss && Number(rss[1])>960*1024)fail();
      } catch { /* not Linux procfs or already terminated */ }
    },125):undefined;
    let answer,done=false;
    function finish() { done=true;clearTimeout(until);clearInterval(watch); }
    function fail() {
      if(done)return;
      finish();
      if(child.pid && child.exitCode===null && child.signalCode===null)child.kill("SIGKILL");
      reject(new Problem("evidence"));
    }
    child.on("error",fail);
    child.once("message",data=>{answer=data;});
    child.once("close",code=>{
      if(done)return;
      if(code!==0 || !answer)return fail();
      finish();resolve(answer);
    });
    try {child.send({before,after,password,pages},err=>{if(err)fail();});}
    catch {fail();}
  });
}
function dimensions(record) {
  const {width,height,scale}=record;
  ok(Number.isInteger(width) && Number.isInteger(height) && width>0 && height>0 &&
    width*height<=1921**2 && Number.isFinite(scale) && scale>0 && scale<=2,"evidence");
  return {width,height,scale};
}
export async function paperProof(bytes,password,n) {
  const result=await isolate(bytes,null,password,[n]);
  const size=dimensions(result);
  ok(Number.isInteger(result.ink) && result.ink>=0 && result.ink<=size.width*size.height,"evidence");
  return {...size,ink:result.ink,white:!result.ink};
}
export async function paintDiff(before,after,password,pages) {
  const result=await isolate(before,after,password,pages);
  ok(Array.isArray(result) && result.length===pages.length,"evidence");
  return result.map((item,i)=>{
    const size=dimensions(item);
    ok(item.page===pages[i] && Number.isInteger(item.changed) && item.changed>=0 &&
      item.changed<=size.width*size.height,"evidence");
    return {page:pages[i],...size,changed:item.changed};
  });
}
