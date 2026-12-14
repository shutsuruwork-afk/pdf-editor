// Check a bounded *real* PDF fragment locally. Unlike the human's full-page
// preview, the client gets no surrounding pixels, text, image data or glyph counts.
import { requireThat as ok, Problem } from "./guard.mjs";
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

// A loaded PDF is never a source of URLs or local paths. Render a bounded
// 1-based *page* in memory. Only aggregate changes cross the process boundary.
async function onPaper(bytes,password,use) {
  const {getDocument,VerbosityLevel}=await import(pathToFileURL(join(root,"legacy/build/pdf.mjs")).href);
  const task=getDocument({
    data:new Uint8Array(bytes),password,verbosity:VerbosityLevel.ERRORS,stopAtErrors:true,
    cMapUrl:join(root,"cmaps")+"/",cMapPacked:true,standardFontDataUrl:join(root,"standard_fonts")+"/",
    iccUrl:join(root,"iccs")+"/",wasmUrl:join(root,"wasm")+"/",disableFontFace:true,useSystemFonts:false,isEvalSupported:false,
    enableXfa:false,useWorkerFetch:false,disableAutoFetch:true,disableStream:true,disableRange:true,
  });
  try { return await use(await task.promise); }
  catch (e) { throw e instanceof Problem ? e : new Problem("evidence"); }
  finally { await task.destroy(); }
}

async function pixels(doc,n) {
  const page=await doc.getPage(n);
  const size=page.getViewport({scale:1});
  const scale=Math.min(2,1920/Math.max(size.width,size.height));
  const viewport=page.getViewport({scale});
  const width=Math.ceil(viewport.width),height=Math.ceil(viewport.height);
  ok(width>=1 && height>=1 && width*height<=1921*1921,"evidence");
  const surface=doc.canvasFactory.create(width,height);
  try {
    const {canvas,context}=surface;
    await page.render({canvas,canvasContext:context,viewport}).promise;
    const rgba=context.getImageData(0,0,width,height).data;
    return {width,height,scale,rgba};
  } finally {doc.canvasFactory.destroy(surface);page.cleanup();}
}

export function paperProof(bytes,password,n) {
  return onPaper(bytes,password,async doc=>{
    const {width,height,scale,rgba}=await pixels(doc,n);
    let ink=0;
    for(let i=0;i<rgba.length;i+=4) if (rgba[i]!==255 || rgba[i+1]!==255 || rgba[i+2]!==255) ink++;
    return {width,height,scale,ink,white:!ink};
  });
}

export function paintDiff(before,after,password,pages) {
  return onPaper(before,password,left=>onPaper(after,password,async right=>{
    const detail=[];
    ok(left.numPages===right.numPages,"evidence");
    for(const page of pages) {
      const a=await pixels(left,page),b=await pixels(right,page);
      const {width,height,scale}=a;
      ok(b.width===width && b.height===height && b.scale===scale,"evidence");
      let changed=0;
      for(let i=0;i<a.rgba.length;i+=4) {
        if(a.rgba[i]!==b.rgba[i] || a.rgba[i+1]!==b.rgba[i+1] ||
          a.rgba[i+2]!==b.rgba[i+2] || a.rgba[i+3]!==b.rgba[i+3]) changed++;
      }
      detail.push({page,width,height,scale,changed});
    }
    return detail;
  }));
}
