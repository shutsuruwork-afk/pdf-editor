// Read pixels and glyphs from the bytes to be saved. No browser or server is required.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const root = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

/** Render a whole page or just the selected fragment(s), not a screenshot of a layout model. */
export async function render(bytes, layout, { part, pages }, emit) {
  const selected = part === undefined ? undefined : [...layout.parts,...layout.fields].find(b => b.id === part);
  if (part !== undefined && (!selected || selected.kind === "break" || !selected.fragments.length)) {
    throw new Error("指定した絵のある部品が見つかりません。inspect で名前を確認してください。");
  }
  const { getDocument, VerbosityLevel, OPS } = await import(pathToFileURL(join(root, "legacy/build/pdf.mjs")).href);
  const task = getDocument({
    data: new Uint8Array(bytes), verbosity: VerbosityLevel.ERRORS,
    cMapUrl: join(root, "cmaps") + "/", cMapPacked: true,
    standardFontDataUrl: join(root, "standard_fonts") + "/", wasmUrl: join(root, "wasm") + "/",
    useSystemFonts: false, isEvalSupported: false, stopAtErrors: true,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages !== layout.pages) throw new Error("再読込したページ数が違います。");
    const report = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const boxes = selected?.fragments.filter(b => b.page === n) ?? [];
      const frame = boxes.length===0 ? undefined : boxes.reduce((a,b)=>{
        const x=Math.min(a.x,b.x), y=Math.min(a.y,b.y);
        return {page:n,x,y,width:Math.max(a.x+a.width,b.x+b.width)-x,height:Math.max(a.y+a.height,b.y+b.height)-y};
      });
      if (selected ? !frame : pages && !pages.includes(n)) continue;
      const page = await doc.getPage(n);
      const scale = Math.min(selected ? 2 : 4/3, 3200 / Math.max(layout.sheet.width, layout.sheet.height));
      const viewport = page.getViewport({ scale });
      const left = frame ? Math.max(0, Math.floor((frame.x-6)*scale)) : 0;
      const top = frame ? Math.max(0, Math.floor((frame.y-6)*scale)) : 0;
      const right = Math.ceil(frame ? Math.min(viewport.width, (frame.x+frame.width+6)*scale) : viewport.width);
      const bottom = Math.ceil(frame ? Math.min(viewport.height, (frame.y+frame.height+6)*scale) : viewport.height);
      const width = right-left, height = bottom-top;
      const surface = doc.canvasFactory.create(width, height);
      try {
        const {canvas,context} = surface;
        await page.render({canvas, canvasContext:context, viewport, transform:[1,0,0,1,-left,-top]}).promise;
        const {fnArray,argsArray} = await page.getOperatorList();
        let glyphs=0, missing=0;
        for (let i=0;i<fnArray.length;i++) if (fnArray[i] === OPS.showText) {
          for (const g of argsArray[i][0]) if (g && typeof g === "object" && g.unicode?.trim()) {
            glyphs++;
            if (g.isInFont === false) missing++;
          }
        }
        if (missing) throw new Error("pdf.js で書体に欠けている字が見つかりました: "+n+"ページ、"+missing+"字");
        const rgba = context.getImageData(0,0,width,height).data;
        let ink = 0;
        for (let i=0;i<rgba.length;i+=4) if (rgba[i]<255 || rgba[i+1]<255 || rgba[i+2]<255) ink++;
        if (glyphs && !frame && !ink) throw new Error(n+"ページの文字が再表示されませんでした。");
        const file = (frame?"part-":"page-") + String(n).padStart(3,"0") + ".png";
        const row = {page:n, file, width, height, ink, pageGlyphs:glyphs, missing, scale, left, top};
        if (!ink && frame) row.warning = "切り出した範囲は白紙です。画像や図形の内容を確認してください。";
        emit(file, canvas.toBuffer("image/png"));
        report.push(row);
      } finally {
        doc.canvasFactory.destroy(surface);
        page.cleanup();
      }
    }
    return report;
  } finally {
    await task.destroy();
  }
}
