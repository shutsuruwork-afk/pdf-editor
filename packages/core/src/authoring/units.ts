import { setFormula } from "./math";
import type { Library } from "./media";
import { aligned, extent, face, listMark, widthError, widthHint, wrap, type Face, type Line, type Typeset } from "./type";
import type { AuthorModel, NamedBlock } from "./types";
import { need } from "./validate";

export type Tag = { row: number; column: number } | { item: number };
export type Paint = { x: number; y: number } & (
  | { kind: "type"; font: string; size: number; color: string; text: string; tag?: Tag; link?: string }
  | { kind: "rule"; dx: number; dy: number; weight: number; color: string }
  | { kind: "box"; width: number; height: number; fill?: string; stroke?: string; weight?: number; ellipse?: boolean }
  | { kind: "image"; asset: string; width: number; height: number }
);
interface Unit { h: number; draw: Paint[]; lines?: number; row?: string }
export interface Pieces {
  units: Unit[];
  head?: Unit;
  style: Face;
  padding: number;
  atomic: boolean;
}

export function glyphs(f: Face, x: number, base: number, text: string, tag?: Tag, link?: string): Paint {
  return { kind: "type", font: f.font, size: f.size, color: f.color, x, y: base, text,
    ...(tag && {tag}), ...(link && {link}) };
}
export function lineText(f: Face, line: Line, x: number, y: number, w: number, tag?: Tag, link?: string): Paint {
  return glyphs(f, aligned(f,x,w,line.width)+line.dx, y+line.baseline, line.text, tag, link);
}
function sum(lines: Line[]): number { return lines.reduce((h,l)=>h+l.height,0); }

function grid(t: Typeset, f: Face, width: number, b: Extract<NamedBlock,{kind:"table"}>): Unit[] {
  const total = b.columns.reduce((a,c)=>a+(c.weight ?? 1),0);
  const p = f.padding;
  const cells = b.columns.map(c=> width * (c.weight ?? 1) / total);
  const out: Unit[] = [];
  for (let i = 0; i <= b.rows.length; i++) {
    const row = b.rows[i-1];
    const cols = b.columns.map((c,j)=>wrap(t, f, row ? String(row.cells[c.id]) : c.label, cells[j]! - 2*p));
    const h = Math.max(...cols.map(sum)) + 2*p;
    const draw: Paint[] = [{ kind:"box", x:0, y:0, width, height:h,
      fill: !row ? f.accent ?? "#183d4d" : (i%2 ? "#ffffff" : f.fill ?? "#edf4f6") }];
    let x = 0;
    for (const [j,lines] of cols.entries()) {
      const cf: Face = { ...f, color: row ? f.color : "#ffffff", align: b.columns[j]!.align ?? f.align };
      let y = p;
      const w = cells[j]!;
      for (const l of lines) {
        if (l.text) draw.push(lineText(cf,l,x+p,y,w-2*p,{row:i,column:j}));
        y += l.height;
      }
      x += w;
    }
    if (row) draw.push({kind:"box",x:0,y:h-.45,width,height:.45,fill:"#cedce1"});
    out.push({ h, draw, lines: Math.max(...cols.map(c=>c.length)), ...(row && {row:row.id}) });
  }
  return out;
}

export function units(model: AuthorModel, b: NamedBlock, t: Typeset, lib: Library,
    width: number, scale: number, locations: Map<string,number>): Pieces {
  const f = face(model,b,scale);
  const padding = b.kind === "table" ? 0 : f.padding;
  const w = width - padding * 2;
  need(w > 0, widthError, "width", widthHint);
  const parts: Unit[] = [];
  const result: Pieces = {style:f, padding, units:parts, atomic:!!b.at || b.kind==="heading"};
  switch (b.kind) {
    case "paragraph": case "heading": {
      for (const line of wrap(t,f,b.text,w)) {
        parts.push({h:line.height,lines:1,draw:line.text ? [lineText(f,line,0,0,w)] : []});
      }
      break;
    }
    case "list": {
      const start = { ...f, align:"start" as const };
      const lane = extent(t,f,listMark(b.ordered,b.items.length-1)).width + f.size*.8;
      b.items.forEach((item,i)=>{
        const mark = listMark(b.ordered,i);
        const ls = wrap(t,f,item,w-lane);
        for (const [j,line] of ls.entries()) {
          const draw: Paint[] = [];
          if (j===0) draw.push(glyphs({...f,color:f.accent ?? f.color},extent(t,f,mark).dx,line.baseline,mark,{item:i}));
          if (line.text) draw.push(lineText(start,line,lane,0,w-lane,{item:i}));
          const gap = j===ls.length-1 && i!==b.items.length-1 ? f.size*.3 : 0;
          parts.push({h:line.height+gap,lines:1,draw});
        }
      });
      break;
    }
    case "table": {
      const [head,...rows] = grid(t,f,width,b);
      result.head = head;
      result.units = rows;
      break;
    }
    case "contents": {
      const reserve = Math.max(...[..."0123456789"].map(c=>extent(t,f,c).width))*3+f.size;
      for (const h of model.blocks) {
        if (h.kind !== "heading" || (h.level ?? 1) > (b.depth ?? 3)) continue;
        const ind = f.size*((h.level ?? 1)-1);
        const label = String(locations.get(h.id) ?? 1);
        const ls = wrap(t,f,h.text,w-reserve-ind);
        const draw: Paint[] = [];
        let y = 0;
        for (const l of ls) {
          if (l.text) draw.push(lineText({...f,align:"start"},l,ind,y,w-reserve-ind,undefined,h.id));
          y += l.height;
        }
        const m = extent(t,f,label);
        draw.push(glyphs({...f,color:f.accent ?? f.color},w-m.width+m.dx,ls[0]!.baseline,label,undefined,h.id));
        parts.push({ h:y, draw, lines:ls.length });
      }
      need(parts.length, "目次に載せる見出しがありません。", "contents", "見出しを作るか目次の深さを変更してください。");
      break;
    }
    case "equation": {
      const box = setFormula(t.equations.get(b.id)!, f.size, (s,n)=>extent(t,f,s,n));
      need(box.width <= w+.0001, widthError, "width", widthHint);
      const x = aligned(f,0,w,box.width);
      const draw: Paint[] = box.glyphs.map(g=>glyphs({...f,size:g.size},x+g.x,box.above+g.base,g.text));
      for (const r of box.rules) draw.push({kind:"rule",x:x+r.x,y:box.above+r.y,
        dx:r.u-r.x,dy:r.v-r.y,weight:r.weight,color:f.color});
      parts.push({h:box.above+box.below,lines:1,draw});
      break;
    }
    case "shape": case "image": {
      let span: number, h: number;
      const draw: Paint[] = [];
      if (b.kind === "image") {
        const img=lib.pictures.get(b.asset);
        need(img,"画像がありません: "+b.asset,"asset","ローカルの画像を同じ名前で渡してください。");
        const ratio=(img.orientation ?? 1)>4 ? img.height/img.width : img.width/img.height;
        span=b.width ?? (b.height ? b.height*ratio : w);
        h=b.height ?? span/ratio;
        draw.push({kind:"image",asset:b.asset,x:aligned(f,0,w,span),y:0,width:span,height:h});
      } else {
        span=b.width ?? w;
        h=b.height;
        const x=aligned(f,0,w,span);
        if (b.shape==="line") {
          const weight=b.thickness ?? h;
          need(weight<=h, "線は指定した高さの中に収めてください。", "height");
          draw.push({kind:"rule",x,y:h/2,dx:span,dy:0,weight,color:b.stroke ?? b.fill ?? f.color});
        } else {
          const weight=b.stroke ? b.thickness ?? 1 : 0;
          need(weight<Math.min(span,h), "輪郭が図形より太くなっています。");
          draw.push({kind:"box",x,y:0,width:span,height:h,ellipse:b.shape==="ellipse",
            ...(b.stroke ? {stroke:b.stroke,weight}:{}), ...(b.fill || !b.stroke ? {fill:b.fill ?? f.color}:{})});
        }
      }
      need(span <= w+.0001, widthError, "width", widthHint);
      parts.push({h,draw});
      break;
    }
    case "break": break;
  }
  return result;
}
