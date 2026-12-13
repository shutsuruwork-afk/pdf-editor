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
    wasmUrl:join(root,"wasm")+"/",useSystemFonts:false,isEvalSupported:false,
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
