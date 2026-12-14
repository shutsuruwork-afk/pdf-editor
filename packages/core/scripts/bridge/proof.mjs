// Check a bounded *real* PDF fragment locally. Unlike the human's full-page
// preview, the client gets no surrounding pixels, text, image data or glyph counts.
import { requireThat as ok, Problem } from "./guard.mjs";
import { openPdf } from "../pdfjs-node.mjs";

export async function prove(bytes,b) {
  const {task}=await openPdf(bytes);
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
