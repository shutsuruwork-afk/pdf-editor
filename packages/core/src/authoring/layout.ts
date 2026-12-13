import type { Library } from "./media";
import { sheet } from "./model";
import { face, folio, widthHint, wrap, type Typeset } from "./type";
import type { AuthorBox, AuthorFragment, AuthorIssue, AuthorLayout, AuthorModel, AuthorPart, NamedBlock } from "./types";
import { lineText, units, type Paint, type Pieces } from "./units";
import { AuthorError, context, need } from "./validate";

export interface Frame { owner: string; box: AuthorFragment; draw: Paint[] }
export interface Plan { layout: AuthorLayout; pages: Frame[][] }
const epsilon = .0001;
const heightHint = "高さ・余白・行高を小さくするか、分けられる要素で指定してください。";

function preview(b: NamedBlock): string {
  switch (b.kind) {
    case "paragraph": case "heading": return [...b.text].slice(0,64).join("");
    case "image": return b.alt.slice(0,80);
    case "equation": return b.latex.slice(0,80);
    case "list": return b.items.length + "項目";
    case "table": return b.rows.length + "行 × " + b.columns.length + "列";
    case "shape": return b.label?.slice(0,80) ?? b.shape;
    case "contents": return "目次";
    case "break": return "改ページ";
  }
}

const pad = (g: Pieces) => g.padding * 2 + (g.head?.h ?? 0);
function minimum(g: Pieces): number {
  if (g.atomic) return pad(g) + g.units.reduce((h,u)=>h+u.h,0);
  return pad(g) + (g.units[0]?.h ?? 0);
}

function overlap(a: AuthorBox, b: AuthorBox): boolean {
  return a.x < b.x+b.width-epsilon && b.x < a.x+a.width-epsilon &&
    a.y < b.y+b.height-epsilon && b.y < a.y+a.height-epsilon;
}
export function inspectFrames(plan: Plan): void {
  const {width,height} = plan.layout.sheet;
  for (const entries of plan.pages) {
    const sorted = entries.slice().sort((a,b)=>a.box.y-b.box.y);
    for (const [i,{owner:id,box}] of sorted.entries()) {
      const here = {id,box,page:box.page};
      need(box.x>=-epsilon && box.y>=-epsilon && box.x+box.width<=width+epsilon && box.y+box.height<=height+epsilon,
        id+" が用紙からはみ出します。", "outside", "位置を用紙内に移すか、寸法を小さくしてください。",here);
      for (let j=i+1;j<sorted.length;j++) {
        const next=sorted[j]!;
        if (next.box.y>=box.y+box.height-epsilon) break;
        need(!overlap(box,next.box),id+" と "+next.owner+" の枠が重なります。","overlap",
          "固定枠を移動するか、at を外して本文と一緒に流してください。",{...here,other:next.owner});
      }
    }
  }
}

function place(model: AuthorModel, t: Typeset, lib: Library, scale: number, targets: Map<string, number>): Plan {
  const paper = sheet(model.paper);
  const { width, height, margin: [top,right,bottom,left] } = paper;
  const body = width-left-right, limit = height-bottom;
  const pages: Frame[][] = [[]], notices: AuthorIssue[] = [];
  const parts: AuthorPart[] = [];
  const blocks = model.blocks;
  let y = top, page = 1, count = 0;
  const make = (n: number) => {
    need(n<=512,"512ページを超えました。","limit","原稿を分けてください。");
    while (pages.length<n) pages.push([]);
  };
  const fresh = () => { make(++page); y = top; };
  const piece = (b: NamedBlock) => context({id:b.id},()=>units(model,b,t,lib,b.at?.width ?? body,scale,targets));
  const groups = blocks.map(piece);
  const add = (frame: Frame) => {
    count += frame.draw.length + 1;
    need(count <= 60_000,"描く要素が多すぎます。","limit","表や文書を分けてください。");
    make(frame.box.page);
    pages[frame.box.page-1]!.push(frame);
  };
  for (const [index,b] of blocks.entries()) context({id:b.id},()=>{
    const {id,kind,at} = b;
    const part: AuthorPart = { id, kind, preview:preview(b), fragments:[] };
    parts.push(part);
    if (kind==="break") {
      fresh();
      part.fragments.push({page,x:left,y:top,width:0,height:0});
      return;
    }
    const g=groups[index]!, f=g.style;
    let start=0;
    const w=at?.width ?? body;
    const table=kind==="table", prose=kind==="paragraph";
    const maxY=at ? height : limit;
    if (!at && y>top) {
      let required=minimum(g)+f.before;
      const next=blocks[index+1], group=groups[index+1];
      if (kind==="heading" && next && !next.at && next.kind!=="break" && group) {
        const both=required+f.after+group.style.before+minimum(group);
        if (both-f.before<=limit-top) required=both;
      }
      if (y+required>limit+epsilon) fresh();
      else y+=f.before;
    }
    while (start<g.units.length) {
      const x=at?.x ?? left, pos=at?.y ?? y, n=at?.page ?? page;
      const room=maxY-pos;
      let h=pad(g), end=start;
      while (end<g.units.length && h+g.units[end]!.h<=room+epsilon) h+=g.units[end++]!.h;
      if (g.atomic && end<g.units.length) end=start;
      if (prose && !at && end<g.units.length) {
        if (end-start===1 && y>top && g.units[start+1] &&
            h+g.units[start+1]!.h<=limit-top+epsilon) end=start;
        if (end-start>2 && g.units.length-end===1) h-=g.units[--end]!.h;
      }
      if (end===start) {
        if (!at && y>top) { fresh(); continue; }
        const details={page:n,box:{page:n,x,y:pos,width:w,height:g.atomic?minimum(g):pad(g)+g.units[start]!.h}};
        need(false,table ? "見出しと行を1ページに収められません: "+g.units[start]!.row :
          "要素が縦に収まりません。","height",heightHint,details);
      }
      const take=g.units.slice(start,end);
      if (g.head) take.unshift(g.head);
      const box: AuthorFragment = {page:n,x,y:pos,width:w,height:h};
      const draw: Paint[]=[];
      if (table) box.rows=take.flatMap(u=>u.row?[u.row]:[]);
      if (kind!=="shape" && kind!=="image") box.lines=take.reduce((a,u)=>a+(u.lines??0),0);
      if (!table && f.fill) draw.push({kind:"box",x,y:pos,width:w,height:h,fill:f.fill});
      let offset = pos+g.padding;
      for (const u of take) {
        for (const d of u.draw) draw.push({...d,x:d.x+x+g.padding,y:d.y+offset});
        offset+=u.h;
      }
      add({owner:id,box,draw});
      part.fragments.push(box);
      start=end;
      if (!at) {
        y=pos+h+f.after;
        if (start<g.units.length) fresh();
      }
    }
  });

  for (let i=1;i<=pages.length;i++) for (const key of ["header","footer"] as const) {
    const pattern=model.paper?.[key];
    if (!pattern) continue;
    const label=folio(pattern,model,i,pages.length);
    if (!label.trim()) continue;
    const f=face(model,"folio");
    f.align=model.styles?.folio?.align ?? (key==="header"?"start":"end");
    const lines=wrap(t,f,label,body);
    need(lines.length===1,key+" が1行に収まりません。","width",widthHint,{page:i,id:"@"+key});
    const l=lines[0]!, gap=key==="header"?top:bottom;
    need(l.height<=gap,key+" の余白が足りません。","outside","ヘッダーかフッターの余白を広げてください。",{page:i,id:"@"+key});
    const pos=(key==="header"?0:limit)+(gap-l.height)/2;
    add({owner:"@"+key,box:{page:i,x:left,y:pos,width:body,height:l.height},draw:[lineText(f,l,left,pos,body)]});
  }
  if (scale<1) notices.push({severity:"notice",code:"fit",message:"余白を保ち、流れる組版を "+Math.round(scale*100)+"% に縮めました。",
    next:"本文の大きさと改ページを確認してください。"});
  const fields: AuthorPart[]=[];
  for (const key of ["title","header","footer"] as const) {
    const value=key==="title"?model.title:model.paper?.[key];
    if (!value) continue;
    const id="@"+key;
    const fragments=pages.flatMap(p=>p.filter(f=>key==="title" ?
      (f.owner==="@header" && model.paper?.header?.includes("{title}")) ||
      (f.owner==="@footer" && model.paper?.footer?.includes("{title}")) : f.owner===id).map(f=>f.box));
    fields.push({id,kind:"paragraph",preview:[...value].slice(0,64).join(""),fragments});
  }
  const plan: Plan={ layout:{pages:pages.length,sheet:paper,scale,parts,fields,notices},pages };
  inspectFrames(plan);
  return plan;
}

/** Page references change only the numbers in a reserved lane, not the number of lines. */
export function paginate(model: AuthorModel, t: Typeset, lib: Library): Plan {
  const floor=Math.ceil((model.paper?.minScale ?? 1)*100-1e-8), max=model.paper?.maxPages ?? 512;
  const toc=model.blocks.some(b=>b.kind==="contents");
  const recoverable=new Set(["width","height","overlap","outside","pages"]);
  for (let factor=100;factor>=floor;factor--) {
    try {
      const initial=place(model,t,lib,factor/100,new Map());
      need(initial.pages.length<=max,initial.pages.length+"ページ必要です。指定は最大"+max+"ページです。","pages",
        "本文を短くするか、maxPages または許可する最小倍率 minScale を見直してください。");
      if (!toc) return initial;
      const pageMap=new Map(initial.layout.parts.map(p=>[p.id,p.fragments[0]!.page]));
      const fixed=place(model,t,lib,factor/100,pageMap);
      need(fixed.layout.parts.every(p=>p.fragments[0]!.page===pageMap.get(p.id)), "目次のページ番号が安定しません。","contents");
      return fixed;
    } catch (e) {
      if (factor===floor || !(e instanceof AuthorError) || !recoverable.has(e.issue.code)) throw e;
    }
  }
  throw new AuthorError({ code:"pages",message:"指定の紙面に収まりません。",next:"ページ設定を確認してください。" });
}
