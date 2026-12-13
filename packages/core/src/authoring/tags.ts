import { dict, name } from "../add/primitives";
import type { PdfDocument } from "../document";
import { PdfDict, PdfRef, PdfString, type PdfObject } from "../objects";
import type { AuthorLayout, AuthorModel, NamedBlock } from "./types";
import type { Tag } from "./units";

export function unicode(value: string): PdfString {
  const b = new Uint8Array(2 + value.length * 2);
  b[0] = 254; b[1] = 255;
  for (let i=0; i<value.length; i++) {
    const n=value.charCodeAt(i);
    b[2+i*2]=n>>8; b[3+i*2]=n&255;
  }
  return new PdfString(b,true);
}

interface Node {
  ref: PdfRef; parent: PdfRef; role: string; children: PdfObject[]; details: Record<string,PdfObject>;
}
function role(b: NamedBlock): string {
  switch (b.kind) {
    case "heading": return "H"+(b.level??1);
    case "table": return "Table";
    case "list": return "L";
    case "contents": return "TOC";
    case "image": case "shape": return "Figure";
    case "equation": return "Formula";
    default: return "P";
  }
}

/** ISO 32000-2 §14.7–14.8. Reading order is the authored order, not geometrical sorting.
 * Each marked sequence has a reverse mapping in the parent tree. */
export class Tags {
  private readonly root: PdfRef;
  private readonly document: Node;
  private readonly nodes=new Map<string,Node>();
  private readonly parents: PdfRef[][];
  private readonly first=new Map<string,number>();

  constructor(private readonly doc: PdfDocument, private readonly pages: PdfRef[], model: AuthorModel) {
    this.root=doc.createObject(new PdfDict());
    this.parents=pages.map(()=>[]);
    this.document=this.create("@document","Document");
    for (const b of model.blocks) {
      if (b.kind==="break") continue;
      const element=this.create(b.id,role(b),this.document);
      if (b.kind==="table") {
        // An empty cell has an address and a column. Do not drop it from reading order.
        for (let i=0; i<=b.rows.length; i++) {
          const key=b.id+":"+i;
          const row=this.create(key,"TR",element);
          for (let j=0; j<b.columns.length; j++) {
            const cell=this.create(key+":"+j,i===0?"TH":"TD",row);
            if (i===0) cell.details.A=dict({O:name("Table"),Scope:name("Column")});
          }
        }
      }
      if (b.kind==="image") element.details.Alt=unicode(b.alt);
      if (b.kind==="shape" && b.label) element.details.Alt=unicode(b.label);
      if (b.kind==="equation") element.details.Alt=unicode(b.latex);
      if (b.kind==="heading") element.details.T=unicode(b.text);
    }
  }
  private create(k: string, role: string, parent?: Node): Node {
    const old=this.nodes.get(k);
    if (old) return old;
    const ref=this.doc.createObject(new PdfDict());
    const node={ ref,role,parent:parent?.ref??this.root,children:[],details:{} };
    parent?.children.push(ref);
    this.nodes.set(k,node);
    return node;
  }
  start(owner: string, index: number, mark?: Tag, link?: string): string {
    let node=this.nodes.get(owner);
    if (!node) return "/Artifact BMC";
    if (!this.first.has(owner)) this.first.set(owner,index);
    if (mark && "row" in mark) {
      if (mark.row===0 && this.first.get(owner)!==index) return "/Artifact BMC";
      node=this.nodes.get(owner+":"+mark.row+":"+mark.column)!;
    } else if (mark && "item" in mark) {
      const k=owner+":"+mark.item;
      const item=this.create(k,"LI",node);
      node=item.children.length===0?this.create(k+":mark","Lbl",item):this.create(k+":body","LBody",item);
    } else if (node.role==="TOC") {
      node=this.create(owner+":"+link,"TOCI",node);
    }
    const mcid=this.parents[index]!.length;
    this.parents[index]!.push(node.ref);
    node.children.push(dict({Type:name("MCR"),Pg:this.pages[index]!,MCID:mcid}));
    return "/"+node.role+" <</MCID "+mcid+">> BDC";
  }
  finish(): PdfRef {
    for (const n of this.nodes.values()) {
      this.doc.setObject(n.ref,dict({Type:name("StructElem"),S:name(n.role),P:n.parent,K:n.children,...n.details}));
    }
    const parentTree=this.doc.createObject(dict({Nums:this.parents.flatMap((refs,i):PdfObject[]=>[i,refs])}));
    this.doc.setObject(this.root,dict({Type:name("StructTreeRoot"),K:[this.document.ref],
      ParentTree:parentTree,ParentTreeNextKey:this.pages.length}));
    return this.root;
  }
}

/** §12.3.3. Make every authored heading a real bookmark. */
export function bookmarks(doc: PdfDocument, model: AuthorModel, layout: AuthorLayout, pages: PdfRef[]): Record<string,PdfObject> {
  const targets=destinations(layout,pages);
  const headings=model.blocks.flatMap(b=>b.kind==="heading"?[{id:b.id,text:b.text}]:[]);
  if (!headings.length) return {};
  const root=doc.createObject(new PdfDict());
  const entries=headings.map(()=>doc.createObject(new PdfDict()));
  for (const [i,h] of headings.entries()) {
    doc.setObject(entries[i]!,dict({Title:unicode(h.text),Parent:root,Dest:targets.get(h.id)!,
      ...(i>0?{Prev:entries[i-1]!}:{}),...(i+1<entries.length?{Next:entries[i+1]!}:{})}));
  }
  doc.setObject(root,dict({Type:name("Outlines"),Count:entries.length,First:entries[0]!,Last:entries.at(-1)!}));
  return {Outlines:root};
}
export function destinations(layout: AuthorLayout, pages: PdfRef[]) {
  const map=new Map<string,PdfObject[]>();
  for (const b of layout.parts) if (b.kind==="heading") {
    const first=b.fragments[0]!;
    map.set(b.id,[pages[first.page-1]!,name("XYZ"),null,layout.sheet.height-first.y,null]);
  }
  return map;
}
