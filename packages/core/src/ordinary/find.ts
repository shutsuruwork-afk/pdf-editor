import type { DocumentEditor, PageEditor } from "../edit/editor";
import { linePoint } from "../edit/view";
import type { Position } from "../edit/paragraph";
import type { Box } from "../text/extract";
import { marker, readPage, selection } from "./page";
import { checkDrawing } from "./integrity";
import { requirePdf as ok, type OrdinaryPage } from "./types";

/** Literal matches with the same offsets for the paper and MCP. Unicode
 * folding would change selected offsets and could replace different text. */
export function* literalPdfMatches(text:string,query:string) {
  ok(typeof query==="string" && query.length>0 && query.length<=8_192 && !query.includes(marker),"scope");
  let occurrence=0;
  for(let i=text.indexOf(query);i>=0;i=text.indexOf(query,i+1)){
    yield {from:i,to:i+query.length,occurrence:++occurrence};
  }
}
export type SearchMatch = {page:number;from:number;to:number;left:string;right:string;box:Box};
export type PaperMatches = {matches:SearchMatch[];total:number};

// Keep only the masked search reading, private to this exact page instance.
// Text, held gaps and line boundaries all invalidate the instance. Hits own
// their boxes; activation still re-reads the page and checks the selection.
const searchReadings=new WeakMap<PageEditor,OrdinaryPage>();
function pageText(editor:DocumentEditor,page:number,search=false) {
  ok(!editor.doc.isEncrypted||editor.doc.security?.allows(5),"permission");
  if(!search)return readPage(editor,page+1);
  const active=editor.peek(page);
  const reading=active && searchReadings.get(active);
  if(reading) {
    checkDrawing(editor,page+1);
    return reading;
  }
  const fresh=readPage(editor,page+1);
  searchReadings.set(editor.page(page),fresh);
  return fresh;
}
export function findPaperPage(editor:DocumentEditor,page:number,query:string,limit:number):PaperMatches {
  ok(Number.isSafeInteger(page)&&page>=0&&page<editor.pageCount,"scope");
  const {text,rows}=pageText(editor,page,true);
  const matches:SearchMatch[]=[];
  let total=0,line=0;
  for(const {from,to} of literalPdfMatches(text,query)){
    total++;
    if(matches.length>=limit)continue;
    while(line+1<rows.length&&rows[line]!.end<=from)line++;
    const row=rows[line];
    if(!row||row.masked)continue;
    matches.push({page,from,to,box:[...row.bounds],
      left:text.slice(Math.max(0,from-24),from).replaceAll(marker,"…"),
      right:text.slice(to,to+36).replaceAll(marker,"…")});
  }
  return {matches,total};
}

/** Re-read the exact match at activation. Old geometry never grants authority
 * to select or alter a larger region. */
export function locatePaperMatch(editor:DocumentEditor,hit:SearchMatch,query:string,writable=false) {
  const {page,from,to}=hit;
  ok(Number.isSafeInteger(page)&&page>=0&&page<editor.pageCount,"scope");
  const reading=pageText(editor,page),p=editor.page(page);
  const row=reading.rows.find(row=>row.end>from);
  ok(row && row.bounds.every((n,i)=>n===hit.box[i]) &&
    reading.text.slice(from,to)===query && query.length>0,"stale");
  const make=(start:Position,end:Position):Box[]=>{
    const boxes:Box[]=[];
    for(let i=start.line;i<=end.line;i++){
      const row=p.lines[i]!;
      const a=row.stops[i===start.line?start.index:0]!,
        b=row.stops[i===end.line?end.index:row.stops.length-1]!;
      if(a===b)continue;
      const c=row.baseline-row.ascent,d=row.baseline+row.descent;
      const pts=[linePoint(row,a,c),linePoint(row,b,c),linePoint(row,a,d),linePoint(row,b,d)];
      const x=pts.map(v=>v[0]),y=pts.map(v=>v[1]);
      boxes.push([Math.min(...x),Math.min(...y),Math.max(...x),Math.max(...y)]);
    }
    return boxes;
  };
  try {
    const selected=selection(p,reading.text,from,to,writable);
    return {selection:selected,boxes:make(selected.from,selected.to),writable:
      editor.doc.mayModify && p.lines.slice(selected.from.line,selected.to.line+1).every(row=>!row.locked)};
  }catch(e) {
    if(writable)throw e;
    // Inside a ligature may appear in the text but have no precise caret.
    // Indicate its row without claiming that the match can be replaced.
    const rows=reading.rows.filter(row=>row.end>from&&row.start<to&&!row.masked);
    return {selection:null,boxes:rows.map(row=>row.bounds),writable:false};
  }
}
