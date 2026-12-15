import { checkDocument } from "../add/permissions";
import { CannotAdd } from "../add/primitives";
import { PdfDocument, type ChangeMark, type PageEntry } from "../document";
import { DocumentEditor } from "../edit/editor";
import { embeddingPermission, forbidsEditing } from "../font/license";
import { loadPredefined, predefinedResources } from "../font/predefined";
import { parseSfnt } from "../font/sfnt";
import { SimilarFont, similarSignature } from "../font/similar";
import { PdfDict, PdfName, PdfRef, PdfStream, type PdfObject } from "../objects";
import { inherited } from "../text/extract";
import { OrdinaryError, requirePdf as ok, type OrdinaryOptions } from "./types";

export function openDocument(bytes:Uint8Array,opts:OrdinaryOptions):PdfDocument {
  const doc=PdfDocument.load(bytes,{password:opts.password,maxOutput:64*1024*1024});
  assertSource(doc);
  return doc;
}

export function assertSource(doc:PdfDocument):void {
  ok(!doc.securityError && !doc.needsPassword,"locked");
  // §7.6.4.2: reading text through a tool requires copy permission, independently
  // of authority to edit the page (bit 4) or an annotation (bit 6).
  ok(!doc.isEncrypted || doc.security?.allows(5),"permission");
  const info=doc.resolve(doc.catalog?.get("PieceInfo"));
  ok(!(info instanceof PdfDict && info.get("PDFEditor")!==undefined),"authored");
  const pages=doc.getPages();
  const root=doc.resolve(doc.catalog?.get("Pages"));
  ok(!doc.recovered && root instanceof PdfDict && pages.length>0 && pages.length<=10_000 &&
    doc.resolve(root.get("Count"))===pages.length && pages.every(p=>p.ref) &&
    new Set(pages.map(p=>p.ref!.num)).size===pages.length,"damaged");
  // §12.8: no silent invalidation, including a timestamp or a signature
  // dictionary reached through the field hierarchy.
  try { checkDocument(doc); }
  catch (e) { throw new OrdinaryError(e instanceof CannotAdd && e.reason==="signed"?"signed":"source"); }
  ok(!doc.recovered,"damaged");
}

export async function start(doc:PdfDocument):Promise<DocumentEditor> {
  await loadPredefined(predefinedResources(doc));
  const editor=new DocumentEditor(doc);
  ok(!doc.recovered,"damaged");
  return editor;
}

export function supply(editor:DocumentEditor,o:OrdinaryOptions) {
  const index=[];
  for (const [alias,bytes] of Object.entries(o.fonts??{})) {
    // The same-family source uses core's checks on each face. Approximation is
    // separately opt-in and limited to an approved, embeddable TrueType face.
    if (!editor.addFontSource(bytes) || !o.similar) continue;
    try {
      const sfnt=parseSfnt(bytes);
      const os=sfnt.table("OS/2");
      const grant=os && os.length>=10?embeddingPermission(os[8]!*256+os[9]!):null;
      if(forbidsEditing(grant) || grant?.noSubsetting || grant?.bitmapOnly) continue;
      const signature=similarSignature(new SimilarFont(alias,alias,sfnt));
      if(editor.addSimilarFont(alias,alias,bytes)) index.push(signature);
    } catch { /* no comparable face; never silently substitute a system font */ }
  }
  if (index.length) editor.setSimilarIndex(index);
}

// §7.7.3, §7.8.3: a page may inherit resources or execute a shared form. A
// change to one of those objects would not show up as an edit of its parent.
// Follow references from unrequested pages, stopping at page-tree boundaries.
// Never disclose the outside page number or the shared object in an error.
export function checkShared(doc:PdfDocument,requested:ReadonlySet<number>,prior?:ChangeMark):void {
  const changes=new Set([...doc.changeMark().changes].filter(([num,v])=>prior?.changes.get(num)!==v).map(([num])=>num));
  const stack:PdfObject[]=[];
  const seen=new Set<PdfObject>();
  for(const [i,{dict,ref}] of doc.getPages().entries()) {
    if(requested.has(i+1)) continue;
    ok(ref && !changes.has(ref.num),"shared");
    for(const [k,v] of dict.map) if (k!=="Parent") stack.push(v);
    const resource=inherited(doc,dict,"Resources");
    if(resource) stack.push(resource);
  }
  let budget=2_000_000;
  while(stack.length) {
    ok(--budget>=0,"limit");
    const item=stack.pop()!;
    if(!item || typeof item!=="object" || seen.has(item)) continue;
    seen.add(item);
    if(item instanceof PdfRef) {
      const o=doc.getObject(item.num,item.gen);
      if(o instanceof PdfDict) {
        const t=doc.resolve(o.get("Type"));
        if (t instanceof PdfName && (t.name==="Page" || t.name==="Pages")) continue;
      }
      ok(!changes.has(item.num),"shared");
      stack.push(o);
    } else if(item instanceof PdfDict) {
      for(const v of item.map.values()) stack.push(v);
    } else if(item instanceof PdfStream) stack.push(item.dict);
    else if(Array.isArray(item)) for(const v of item) stack.push(v);
    ok(stack.length<=2_000_000,"limit");
  }
  ok(!doc.recovered,"damaged");
}

// Looking up a single page by walking the whole tree, once per page, made
// a document search quadratic. Share only the ordered list, never the result
// of a drawing check. A detached preview can also change the PDF independently
// of editor.revision: compare the actual object bindings, not the edit count.
const drawingTree=new WeakMap<PdfDocument,{mark:ChangeMark|null,pages:PageEntry[]}>();
function drawingPages(doc:PdfDocument) {
  const mark=doc.hasChanges ? doc.changeMark() : null;
  const known=drawingTree.get(doc);
  if(known) {
    const prior=known.mark;
    if(!mark && !prior)return known.pages;
    if(mark && prior && mark.next===prior.next && mark.changes.size===prior.changes.size) {
      let same=true;
      for(const [id,value] of mark.changes) if(prior.changes.get(id)!==value){same=false;break;}
      if(same)return known.pages;
    }
  }
  const pages=doc.getPages();
  drawingTree.set(doc,{mark,pages});
  return pages;
}

// Reject impossible mesh records before a preview asks a graphics library
// to read them (§8.7.4.5–8). With zero bits a record would not advance.
// Traverse only the page's resources and appearance streams, including those
// inherited through the page tree. A refusal cannot opt into a weaker proof.
export function checkDrawing(editor:DocumentEditor,n:number):void {
  const {doc}=editor;
  const page=drawingPages(doc)[n-1]!;
  const [l,b,r,t]=editor.page(n-1).bounds;
  const raw=doc.resolve(page.dict.get("UserUnit"));
  const unit=raw===undefined || raw===null ? 1 : raw;
  ok(typeof unit==="number" && unit>0 && (r-l)*(t-b)*unit*unit<=96_000_000,"limit");
  const stack=[inherited(doc,page.dict,"Resources"),page.dict.get("Annots")];
  const seen=new Set<PdfObject>();
  let budget=1_000_000;
  while(stack.length) {
    ok(--budget>=0,"limit");
    const obj=doc.resolve(stack.pop());
    if(!obj || typeof obj!=="object" || seen.has(obj)) continue;
    seen.add(obj);
    const d=obj instanceof PdfStream ? obj.dict : obj;
    if(Array.isArray(d)) {
      for(const x of d)stack.push(x);
    } else if(d instanceof PdfDict) {
      const ty=doc.resolve(d.get("Type"));
      if(ty instanceof PdfName && ["Page","Pages","Catalog"].includes(ty.name)) continue;
      const mesh=doc.resolve(d.get("ShadingType"));
      if(typeof mesh==="number" && mesh>=4 && mesh<=7) {
        const value=(key:string)=>doc.resolve(d.get(key));
        const allowed=(key:string,nums:number[])=>nums.some(v=>v===value(key));
        ok(allowed("BitsPerCoordinate",[1,2,4,8,12,16,24,32]) &&
          allowed("BitsPerComponent",[1,2,4,8,12,16]) &&
          (mesh===5 ? Number.isInteger(value("VerticesPerRow")) && Number(value("VerticesPerRow"))>=2 :
            allowed("BitsPerFlag",[2,4,8])),"damaged");
      }
      for (const value of d.map.values()) stack.push(value);
    }
    ok(stack.length<=1_000_000,"limit");
  }
  ok(!doc.recovered,"damaged");
}
