import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DocumentEditor, OrdinarySession, PdfDocument, typedText, type OrdinaryOperation } from "../src";
import { PdfBuilder, enc } from "./helpers/build";

const fixture=(file="plain")=>new Uint8Array(readFileSync(new URL("./fixtures/"+file+".pdf",import.meta.url)));
const change=(find="Hello",value="World"):OrdinaryOperation=>({op:"replace",id:"p1",find,with:value});
const put:OrdinaryOperation={op:"add",id:"p1",item:{kind:"square",rect:[60,500,180,546],width:2}};
const opts={pages:[1]};
function sample(extra="",text="CODE CODE",shared=false) {
  const b=new PdfBuilder();
  b.obj(1,"<< /Type /Catalog /Pages 2 0 R "+extra+" >>");
  b.obj(2,"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 360 480] /Resources << /Font << /T 5 0 R >> >> >>");
  b.obj(3,"<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>");
  b.obj(4,"<< /Type /Page /Parent 2 0 R /Contents "+(shared?"6":"7")+" 0 R >>");
  b.obj(5,"<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  b.stream(6,"",enc("BT /T 14 Tf 36 420 Td ("+text+") Tj 0 -60 Td (a+b=c) Tj 3 Tr 0 -80 Td (HIDDEN) Tj ET"));
  b.stream(7,"",enc("BT /T 14 Tf 36 420 Td (PRIVATE) Tj ET"));
  b.xrefTable("<< /Root 1 0 R /Size 8 >>");
  return b.bytes();
}

describe("existing paper, not inferred source",()=>{
  it("refuses oversized paper and invalid drawing resources before starting a renderer",async()=>{
    const paper=(units:string,shade:string)=>{
      const b=new PdfBuilder();
      b.obj(1,"<< /Type /Catalog /Pages 2 0 R >>");
      b.obj(2,"<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 420 550] /Resources << "+shade+" >> >>");
      b.obj(3,"<< /Type /Page /Parent 2 0 R "+units+" >>");
      b.xrefTable("<< /Root 1 0 R /Size 4 >>");
      return b.bytes();
    };
    const large=await OrdinarySession.open(paper("/UserUnit 240",""),opts);
    expect(()=>large.read("p1")).toThrow("limit");
    const missing=await OrdinarySession.open(paper("","/Shading << /Tint << /ShadingType 4 >> >>"),opts);
    expect(()=>missing.read("p1")).toThrow("damaged");
  });

  it("opens only authorized pages; keeps non-printing text out of read, find and math",async()=>{
    const s=await OrdinarySession.open(sample(),opts);
    expect(s.ids).toEqual(["p1"]);
    const x=s.read("p1");
    expect(x.text).toContain("CODE CODE");
    expect(JSON.stringify(x)).not.toMatch(/PRIVATE|HIDDEN/);
    expect(x.text).toContain("\ufffc");
    expect(()=>s.read("p2")).toThrow("scope");
    expect(()=>s.math("p1",{from:x.text.indexOf("\ufffc"),to:x.text.length})).toThrow("scope");
    const from=x.text.indexOf("a+b=c");
    expect(s.math("p1",{from,to:from+5})).toMatchObject({latex:"a+b=c"});
    expect(()=>s.math("p1",{box:[-1,0,1,8]})).toThrow("scope");
    expect(()=>s.math("p1",{box:[0,0,359,479]})).toThrow("scope");
    await expect(s.preview(s.revision,[{...change(),id:"p2"}])).rejects.toMatchObject({code:"scope",operation:0});
    await expect(s.preview(s.revision,[change("HIDDEN")])).rejects.toMatchObject({code:"missing"});
  });

  it("requires a unique match or an exact occurrence and confirms surviving duplicates",async()=>{
    const s=await OrdinarySession.open(sample(),opts),a=s.revision;
    const op={op:"replace",id:"p1",find:"CODE",with:"TEST"} as const;
    await expect(s.preview(a,[op])).rejects.toMatchObject({code:"ambiguous"});
    const r=await s.preview(a,[{...op,occurrence:2}]);
    expect(s.read("p1",r.target).text).toContain("CODE TEST");
    expect(s.read("p1").text).toContain("CODE CODE");
    expect(r.notices).toContainEqual({code:"review-removal",severity:"warning"});
    expect(()=>s.commit(a,r.target)).toThrow("warning");
    expect(()=>s.history(a,"undo")).toThrow("proposal");
    const old=r.target;
    const all=await s.preview(a,[{...op,all:true}]);
    expect(s.read("p1",all.target).text).toContain("TEST TEST");
    expect(()=>s.commit(a,old,true)).toThrow("proposal");
    s.commit(a,all.target,true);
    expect(()=>s.commit(a,all.target,true)).toThrow("stale");
  });

  it("resolves each offset against one snapshot; failed partial work is not observable",async()=>{
    const bytes=fixture(), s=await OrdinarySession.open(bytes,opts),base=s.revision;
    bytes.fill(0);
    const end={op:"splice",id:"p1",from:22,to:22,expect:"",text:"!"} as const;
    await expect(s.preview(base,[{...end,from:21}])).rejects.toMatchObject({code:"mismatch"});
    await expect(s.preview(base,[change(),change("ello")])).rejects.toMatchObject({code:"overlap"});
    await expect(s.preview(base,[change("Hello","猫"),end])).rejects.toMatchObject({code:"glyph",operation:0});
    expect(s.bytes()).toEqual(fixture());
    expect(s.canUndo).toBe(false);
    const p=await s.preview(base,[change("Hello","Hi"),end,put]);
    expect(p).toMatchObject({edits:2,additions:1,pages:[1]});
    expect(s.read("p1",p.target).text).toBe("Hi, encrypted world!");
    const expected=p.bytes.slice();
    p.bytes.fill(0);
    s.commit(base,p.target,true);
    expect(s.bytes()).toEqual(expected);
    expect(PdfDocument.load(expected).trailer.get("Prev")).toBeUndefined();
    expect(s.history(p.target,"undo")).toBe(base);
    expect(s.bytes()).toEqual(fixture());
    expect(s.history(base,"redo")).toBe(p.target);
    expect(s.bytes()).toEqual(expected);
    s.history(p.target,"undo");
    const second=await s.preview(base,[change("Hello, ","")]);
    s.commit(base,second.target,true);
    expect(s.read("p1").text).toBe("encrypted world");
    expect(s.canRedo).toBe(false);
    expect(typedText("a\r\nb\tc\u2029d")).toBe("a\nb c\nd");
  });

  it("a late draft cannot revive a discarded or replaced proposal",async()=>{
    const s=await OrdinarySession.open(fixture(),opts);
    const pending=s.preview(s.revision,[change()]);
    s.discard();
    await expect(pending).rejects.toMatchObject({code:"stale"});
    const current=await s.preview(s.revision,[change()]);
    await expect(s.preview(s.revision,[change("missing")])).rejects.toMatchObject({code:"missing"});
    expect(()=>s.commit(s.revision,current.target)).toThrow("proposal");
  });

  it("refuses signed, malformed, authored, out-of-scope and unrecognized edits",async()=>{
    for(const [ext,code] of [
      ["/Perms << /DocMDP << >> >>","signed"],
      ["/Hidden << /Type /DocTimeStamp >>","signed"],
      ["/PieceInfo << /PDFEditor << >> >>","authored"],
    ]) await expect(OrdinarySession.open(sample(ext),opts)).rejects.toMatchObject({code});
    for (const pages of [[],[1,1],[0],[2.5],[3]]) await expect(OrdinarySession.open(sample(),{pages})).rejects.toMatchObject({code:"scope"});
    await expect(OrdinarySession.open(enc("not a document"),opts)).rejects.toMatchObject({code:"source"});
    const s=await OrdinarySession.open(fixture(),opts);
    await expect(s.preview(s.revision,[Object.assign(change(),{path:"file"})])).rejects.toMatchObject({code:"input"});
    await expect(s.preview(s.revision,[{op:"add",id:"p1",item:{kind:"image",asset:"../file",x:0,y:0,width:20,height:20}}])).rejects.toMatchObject({code:"asset"});
    await expect(s.preview(s.revision,[{op:"add",id:"p1",item:{kind:"note",x:-100,y:10,contents:"note"}}])).rejects.toMatchObject({code:"addition"});
  });

  it("a page referenced twice is either detached by the editor or rejected; never changed by accident",async()=>{
    const s=await OrdinarySession.open(sample("","CODE",true),{pages:"all"});
    const action=s.preview(s.revision,[change("CODE","TEST")]);
    const candidate=await action.catch((e)=>{expect(e).toMatchObject({code:"shared"});return null;});
    if(candidate) expect(s.read("p2",candidate.target).text).toContain("CODE");
    expect(s.read("p2").text).toContain("CODE");
  });

  it("keeps passwords and separates annotation, text and read permissions",async()=>{
    const b=fixture("aes-128-user");
    await expect(OrdinarySession.open(b,opts)).rejects.toMatchObject({code:"locked"});
    const s=await OrdinarySession.open(b,{...opts,password:"secret"});
    const p=await s.preview(s.revision,[change()]);
    expect(PdfDocument.load(p.bytes).needsPassword).toBe(true);
    expect(s.read("p1",p.target).text).toContain("World");
    const sealed=p.bytes.slice(),oldBase=s.revision;
    s.commit(oldBase,p.target,true);
    const next=await s.preview(s.revision,[change("World","Hello")]);
    s.commit(p.target,next.target,true);
    expect(s.history(next.target,"undo")).toBe(p.target);
    expect(s.bytes()).toEqual(sealed);
    expect(s.history(p.target,"undo")).toBe(oldBase);
    expect(s.bytes()).toEqual(b);
    expect(s.history(oldBase,"redo")).toBe(p.target);
    expect(s.bytes()).toEqual(sealed);
    expect(s.history(p.target,"redo")).toBe(next.target);
    expect(s.bytes()).toEqual(next.bytes);
    const restricted=await OrdinarySession.open(fixture("aes-128-annotate-only"),opts);
    expect(restricted.permissions).toEqual({text:false,annotations:true});
    await expect(restricted.preview(restricted.revision,[change()])).rejects.toMatchObject({code:"permission"});
    await expect(restricted.preview(restricted.revision,[put])).resolves.toMatchObject({additions:1});
    const readonly=await OrdinarySession.open(fixture("aes-256-no-modify"),opts);
    await expect(readonly.preview(readonly.revision,[put])).rejects.toMatchObject({code:"permission"});
  });
});

describe("one exact selection in a live editor",()=>{
  const a={line:0,index:5},b={line:0,index:9};
  it("previews separately, reuses the proven objects and preserves manual undo/redo",async()=>{
    const editor=new DocumentEditor(PdfDocument.load(sample()));
    expect(editor.page(0).edit({line:0,index:0},{line:0,index:1},"Z").changed).toBe(true);
    const grant=await OrdinarySession.selected(editor,0,a,b);
    expect(grant.text).toBe("CODE");
    const {proposal}=await grant.prepare("TEST");
    expect(editor.page(0).fullText().text).toContain("ZODE CODE");
    expect(()=>grant.accept("invalid")).toThrow("proposal");
    grant.accept(proposal.target);
    expect(editor.page(0).fullText().text).toContain("ZODE TEST");
    const final=await OrdinarySession.open(editor.doc.rewrite(),opts);
    expect(final.read("p1").text).toContain("ZODE TEST");
    expect(()=>grant.accept(proposal.target)).toThrow("stale");
    expect(editor.undo()).toBe(true);
    expect(editor.page(0).fullText().text).toContain("ZODE CODE");
    expect(editor.undo()).toBe(true);
    expect(editor.page(0).fullText().text).toContain("CODE CODE");
    expect(editor.redo() && editor.redo()).toBe(true);
    expect(editor.page(0).fullText().text).toContain("ZODE TEST");
  });
  it("retains review requirements, does not reselect a repeated word, refuses stale objects",async()=>{
    const editor=new DocumentEditor(PdfDocument.load(sample()));
    const grant=await OrdinarySession.selected(editor,0,a,b);
    const {proposal}=await grant.prepare("TEST");
    await expect(grant.prepare("HACK")).rejects.toMatchObject({code:"proposal"});
    expect(()=>grant.accept(proposal.target)).toThrow("warning");
    grant.accept(proposal.target,true);
    expect(editor.page(0).fullText().text).toContain("CODE TEST");
    const stale=await OrdinarySession.selected(editor,0,a,b);
    const p=await stale.prepare("NEW");
    editor.undo();
    expect(()=>stale.accept(p.proposal.target,true)).toThrow("stale");
    expect(editor.canRedo).toBe(true);
    expect(editor.page(0).fullText().text).toContain("CODE CODE");
  });
  it("preserves a password and refuses signed or masked material before granting",async()=>{
    const bytes=fixture("aes-128-user");
    const locked=new DocumentEditor(PdfDocument.load(bytes,{password:"secret"}));
    const grant=await OrdinarySession.selected(locked,0,{line:0,index:0},{line:0,index:5},"secret");
    const {proposal}=await grant.prepare("Hi");
    grant.accept(proposal.target,true);
    expect(PdfDocument.load(locked.doc.rewrite()).needsPassword).toBe(true);
    expect(locked.page(0).fullText().text).toContain("Hi");
    await expect(OrdinarySession.selected(new DocumentEditor(PdfDocument.load(sample("/Perms << /DocMDP << >> >>"))),0,a,b)).rejects.toMatchObject({code:"signed"});
    await expect(OrdinarySession.selected(new DocumentEditor(PdfDocument.load(sample())),0,{line:2,index:0},{line:2,index:4})).rejects.toMatchObject({code:"scope"});
  });
});

it("uses the actual Backspace and Delete commands and refuses a stronger command than the caret allows",async()=>{
  const s=await OrdinarySession.open(fixture(),opts);
  for (const direction of ["forward","backward"] as const) {
    const at=direction==="backward"?2:1;
    const keyboard=new DocumentEditor(PdfDocument.load(fixture()));
    expect(keyboard.page(0).erase({line:0,index:at},at===2?-1:1).changed).toBe(true);
    const preview=await s.preview(s.revision,[{op:"erase",id:"p1",direction,at,expect:"e"}]);
    expect(s.read("p1",preview.target).text).toBe(keyboard.page(0).fullText().text);
    expect(s.read("p1").text).toContain("Hello");
  }
  await expect(s.preview(s.revision,[{op:"erase",id:"p1",direction:"forward",at:0,expect:"He"}]))
    .rejects.toMatchObject({code:"mismatch"});
});
