import { checkDrawing } from "./integrity";
import { DocumentEditor, type PageEditor } from "../edit/editor";
import { elementText, invisibleForEditing, type EditableLine } from "../edit/line";
import { offsetOf, positionAt, type Position } from "../edit/paragraph";
import { linePoint } from "../edit/view";
import type { Box } from "../text/extract";
import { toneOf } from "../text/rules";
import { requirePdf as ok, type OrdinaryPage } from "./types";

export const marker="\ufffc";
export const pageId=(n:number)=>"p"+n;

function bounds(row:EditableLine):Box {
  const x=row.stops[0]!, y=row.stops[row.stops.length-1]!;
  const a=row.baseline-row.ascent, b=row.baseline+row.descent;
  const pts=[linePoint(row,x,a),linePoint(row,x,b),linePoint(row,y,a),linePoint(row,y,b)];
  const xs=pts.map(p=>p[0]),ys=pts.map(p=>p[1]);
  const box=[Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)] as const;
  ok(box.every(Number.isFinite),"damaged");
  return box;
}

// The grant is for *extractable page text*, not a claim that this is OCR of the
// final composite. Don't relay known non-painting text or off-page/clip data.
// If in doubt, omit the whole row; never substitute another matching location.
function omitted(page:PageEditor,row:EditableLine):boolean {
  if (["invisible","damaged","incomplete"].includes(row.locked??"")) return true;
  const [l,b,r,t]=page.bounds;
  for (const cell of row.elements) {
    if (cell.kind!=="cell" || !elementText(cell).trim()) continue;
    const char=page.text.chars[cell.chars[0]!];
    if (!char || cell.blank || cell.chars.some(i=>!page.text.chars[i] || invisibleForEditing(page.text.chars[i]!) || !!page.text.chars[i]!.run.mask)) return true;
    const {clip,clipExact}=char.run;
    const x=char.matrix[4]+char.advance[0]/2, y=char.matrix[5]+char.advance[1]/2;
    if (!(x>=l && x<=r && y>=b && y<=t)) return true;
    if (clip && (!clipExact || x<clip[0] || x>clip[2] || y<clip[1] || y>clip[3])) return true;
  }
  return false;
}

// Also withhold paint hidden under later images, filled shapes or thick lines
// and near-equal foreground/background. Bounds over-approximate complex paths:
// a refuse-to-read is preferable to forwarding a plausible covered secret.
// This is screening, not a redaction detector or proof of the final composite.
function coverTest(page:PageEditor) {
  const shapes=page.text.shapes.filter(s=>!s.hidden && ((s.fill?.alpha??0)>.94 ||
    s.stroke && s.stroke.width>1 && s.stroke.alpha>.94));
  const images=page.text.images.filter(i=>!i.hidden && i.alpha>.94);
  const inside=(box:Box|null,x:number,y:number,pad=0)=>!box ||
    x>=box[0]-pad && x<=box[2]+pad && y>=box[1]-pad && y<=box[3]+pad;
  let work=12_000_000;
  return (row:EditableLine,b:Box)=>{
    if ((work-=shapes.length+images.length)<0) return true;
    const near=shapes.filter(s=>{
      const pad=(s.stroke?.width??0)/2;
      return s.box[0]-pad<=b[2] && s.box[2]+pad>=b[0] && s.box[1]-pad<=b[3] && s.box[3]+pad>=b[1];
    });
    for(const e of row.elements) {
      if(e.kind!=="cell" || !elementText(e).trim()) continue;
      for(const index of e.chars) {
        if ((work-=near.length+images.length)<0) return true;
        const c=page.text.chars[index]!;
        const x=c.matrix[4]+c.advance[0]/2+c.matrix[2]*.27;
        const y=c.matrix[5]+c.advance[1]/2+c.matrix[3]*.27;
        if(!inside(page.bounds,x,y) || !inside(c.run.clip,x,y)) return true;
        if(images.some(im=>im.before>index && inside(im.box,x,y) && inside(im.clip,x,y))) return true;
        let paper:readonly number[]=[1,1,1];
        for (const s of near) {
          if(!inside(s.clip,x,y)) continue;
          if(s.stroke && s.stroke.width>(row.ascent+row.descent)*.35 && s.before>index &&
            inside(s.box,x,y,s.stroke.width/2)) return true;
          if(!s.fill || s.fill.alpha<=.94 || !inside(s.box,x,y)) continue;
          if(s.before>index) return true;
          paper=toneOf(s.fill.color);
        }
        const tone=toneOf((c.renderMode&3)===1?c.stroke:c.fill);
        if(tone.every((v,i)=>Math.abs(v-paper[i]!)<.015)) return true;
      }
    }
    return false;
  };
}

export function readPage(editor:DocumentEditor,n:number):OrdinaryPage {
  checkDrawing(editor,n);
  const page=editor.page(n-1);
  const {text,starts}=page.fullText();
  ok(text.length<=2_000_000 && page.lines.length<=100_000,"limit");
  const pieces:string[]=[];
  let previous=0;
  const paragraphs=new Int32Array(page.lines.length);
  page.paragraphs.forEach((rows,i)=>rows.forEach(k=>paragraphs[k]=i+1));
  const covered=coverTest(page);
  const rows=page.lines.map((row,i)=>{
    const start=starts[i]!;
    const end=Math.min(offsetOf(page,starts,{line:i,index:row.elements.length}),starts[i+1]??text.length);
    const box=bounds(row);
    const masked=omitted(page,row) || covered(row,box);
    ok(previous<=start && start<=end,"damaged");
    pieces.push(text.slice(previous,start),masked ? marker.repeat(end-start): text.slice(start,end));
    previous=end;
    return {start,end,paragraph:paragraphs[i]!,bounds:box,masked,locked:row.locked};
  });
  return {id:pageId(n),page:n,bounds:[...page.bounds],text:pieces.join("")+text.slice(previous),rows};
}

/** Reject a split inside a grapheme, a ligature, a gap with no caret, etc.
 * Use both directions: positionAt deliberately rounds for human navigation. */
export function selection(page:PageEditor,visible:string,from:number,to:number,writing=true) {
  ok(Number.isSafeInteger(from) && Number.isSafeInteger(to) && from>=0 && to>=from && to<=visible.length,"boundary");
  ok(!visible.slice(from,to).includes(marker) && (from!==to || visible[from]!==marker && visible[from-1]!==marker),"scope");
  const {text,starts}=page.fullText();
  ok(text.length===visible.length,"mismatch");
  const g=new Intl.Segmenter(undefined,{granularity:"grapheme"}).segment(text);
  const pos=(offset:number,end:boolean):Position=>{
    ok(offset===text.length || g.containing(offset)?.index===offset,"boundary");
    let p=positionAt(page,starts,offset);
    ok(p && offsetOf(page,starts,p)===offset,"boundary");
    if (end && p.index===0 && p.line>0) {
      const prev={line:p.line-1,index:page.lines[p.line-1]!.elements.length};
      if (offsetOf(page,starts,prev)===offset) p=prev;
    }
    return p;
  };
  const a=pos(from,false), b=from===to?a:pos(to,true);
  ok(a.line<=b.line && (a.line!==b.line || a.index<=b.index),"boundary");
  for (let i=a.line;i<=b.line;i++) {
    const row=page.lines[i]!;
    ok(!omitted(page,row),"scope");
    if (writing) ok(!row.locked,row.locked==="license"?"license":"line");
  }
  // Page-wide reading may remove a hyphen based on vocabulary. Do not
  // authorize deletion of an extra hyphen the caller has never selected.
  ok(page.textBetween(a,b)===visible.slice(from,to),"boundary");
  return {from:a,to:b};
}
