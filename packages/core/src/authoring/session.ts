import { matches } from "./fields";
import { inspectFrames } from "./layout";
import { library, withPictures, type Library } from "./media";
import { edited, initialize, lookup, type State } from "./model";
import { blank, compile, restore, type Compiled } from "./pdf";
import { prepare } from "./type";
import type {
  AuthorAssets, AuthorBatch, AuthorBlock, AuthorDiff, AuthorDraft, AuthorIssue, AuthorMatch, AuthorModel, AuthorOptions, AuthorPart, AuthorPreview,
  AuthorResult, AuthorRevision, NamedBlock,
} from "./types";
import { units } from "./units";
import { AuthorError, attempt, canonical, copy, keys, need, number, text } from "./validate";

interface Change { state: State; moved: string[]; weight: number }
interface Proposal { key: string; next: Compiled; moved: string[]; notices: AuthorIssue[] }
export interface AuthorMeasurement {
  width: number; lines: number; height: number; heightMm: number; before: number; after: number;
}
function strength(x: Compiled): Map<string,string> {
  const all=new Map<string,string>();
  for (const p of x.plan.pages) for (const f of p) all.set(f.owner,(all.get(f.owner)??"")+JSON.stringify(f));
  return all;
}

function diff(a: Compiled, b: Compiled, moves: string[]): AuthorDiff {
  const from=a.state.model, to=b.state.model;
  const left=new Map(from.blocks.map(t=>[t.id,t])), right=new Map(to.blocks.map(t=>[t.id,t]));
  const retained=from.blocks.filter(t=>right.has(t.id)).map(t=>t.id);
  const end=to.blocks.filter(t=>left.has(t.id)).map(t=>t.id);
  const visuals=strength(a), output=strength(b);
  const delta:AuthorDiff={
    inserted:to.blocks.filter(t=>!left.has(t.id)).map(t=>t.id),
    removed:from.blocks.filter(t=>!right.has(t.id)).map(t=>t.id),
    changed:[],moved:[...new Set(moves.filter(k=>retained.includes(k) && retained.indexOf(k)!==end.indexOf(k)))],
    reflowed:[], pages:[],settings:[],
  };
  for (const k of ["title","paper","styles","language"] as const) {
    if (JSON.stringify(from[k])!==JSON.stringify(to[k])) delta.settings.push(k);
  }
  for (const k of retained) {
    if (JSON.stringify(left.get(k))!==JSON.stringify(right.get(k))) delta.changed.push(k);
    else if (visuals.get(k)!==output.get(k) && !delta.moved.includes(k)) delta.reflowed.push(k);
  }
  const sheet=a.plan.layout.sheet, target=b.plan.layout.sheet;
  const resized=sheet.width!==target.width || sheet.height!==target.height;
  for (let i=0;i<Math.max(a.plan.pages.length,b.plan.pages.length);i++) {
    if (resized || JSON.stringify(a.plan.pages[i])!==JSON.stringify(b.plan.pages[i])) delta.pages.push(i+1);
  }
  return delta;
}

function content(b: NamedBlock): string {
  switch (b.kind) {
    case "paragraph": case "heading": return b.text;
    case "table": {
      const quote=(s: string | number) => String(s).replace(/\n/g," ");
      return [b.columns.map(c=>quote(c.label)).join("\t"),
        ...b.rows.map(r=>b.columns.map(c=>quote(r.cells[c.id]!)).join("\t"))].join("\n");
    }
    case "list": return b.items.join("\n");
    case "image": return b.alt;
    case "shape": return b.label??"";
    case "equation": return b.latex;
    default: return "";
  }
}
function confirm(c: Compiled, options?: AuthorOptions) {
  const warning=c.plan.layout.notices.find(n=>n.severity==="warning");
  if (warning && options?.acceptWarnings!==true) throw new AuthorError(warning);
}

function summary(c: Compiled): AuthorRevision {
  return { source:"authored",revision:c.revision,layout:copy(c.plan.layout) };
}
function preview(a: Compiled, b: Compiled, moved: string[], notices: AuthorIssue[]=[]): AuthorPreview {
  const proposal=summary(b);
  proposal.layout.notices.push(...copy(notices));
  return { ...proposal,base:a.revision,diff:diff(a,b,moved),pdf:b.pdf.slice() };
}

function push(stack: Change[], c: Compiled, moved: string[]) {
  // Keep sources, not full copies of all previous PDFs and their assets.
  stack.push({state:c.state,moved,weight:JSON.stringify(c.state).length*2});
  let n=0;
  for (let i=stack.length-1;i>=0;i--) {
    n+=stack[i]!.weight;
    if (n>16*1024*1024 || stack.length-i>32) { stack.splice(0,i+1);break; }
  }
}

/** One local editing surface for UI actions and structured commands. A preview is
 * derived from the exact saved file and can be committed without a second render. */
export class AuthorSession {
  private readonly past: Change[]=[];
  private readonly future: Change[]=[];
  private proposal?: Proposal;
  private constructor(private current: Compiled,private readonly lib: Library) {}

  static create(draft: AuthorDraft={blocks:[]}, assets: AuthorAssets={}, options?: AuthorOptions): AuthorResult<AuthorSession> {
    return attempt(()=>{
      const state=initialize(draft);
      const lib=library(assets);
      const first=compile(state,lib,1);
      confirm(first,options);
      return new AuthorSession(first,lib);
    });
  }
  static open(pdf: Uint8Array, assets: AuthorAssets={}): AuthorResult<AuthorSession> {
    return attempt(()=>{
      const {current,lib}=restore(pdf,assets);
      return new AuthorSession(current,lib);
    });
  }

  /** Stage a local pick for a proposal. Dropping the returned session cancels
   * the pick. A successful apply on this branch continues the same history. */
  withImages(base: string, images: NonNullable<AuthorAssets["images"]>): AuthorResult<AuthorSession> {
    return attempt(() => {
      this.same(base);
      const keep = new Set<string>();
      for (const {state} of [this.current, ...this.past, ...this.future]) {
        for (const b of state.model.blocks) if (b.kind === "image") keep.add(b.asset);
      }
      const fork = new AuthorSession(this.current, withPictures(this.lib, images, keep));
      fork.past.push(...this.past);
      fork.future.push(...this.future);
      return fork;
    });
  }
  /** Detailed comparison (including non-drawn fields), before any consent. */
  previewModel(batch: AuthorBatch): AuthorResult<AuthorModel> {
    return attempt(() => copy(this.propose(batch).next.state.model));
  }

  get revision(): string { return this.current.revision; }
  get canUndo(): boolean { return !!this.past.length; }
  get canRedo(): boolean { return !!this.future.length; }
  inspect(): AuthorRevision { return summary(this.current); }
  model(): AuthorModel { return copy(this.current.state.model); }
  read(id: string): AuthorResult<NamedBlock> { return attempt(()=>copy(lookup(this.current.state.model,id))); }
  /** Exact author-provided equation, never recovered by text heuristics. */
  copyText(id: string): AuthorResult<string> {
    return attempt(()=>{
      const m=this.current.state.model;
      if (id==="@title" && m.title) return m.title;
      if (id==="@header" && m.paper?.header) return m.paper.header;
      if (id==="@footer" && m.paper?.footer) return m.paper.footer;
      return content(lookup(m,id));
    });
  }
  /** Counts and leading context, in document order, without materialising
   * an individual result for every occurrence in a very long document. */
  findDetails(query: string): AuthorResult<AuthorMatch[]> {
    return attempt(()=>{
      const hits=matches(this.current.state.model,query);
      const {parts,fields}=this.current.plan.layout;
      return [...parts,...fields].flatMap(p=>hits.has(p.id)?[hits.get(p.id)!]:[]);
    });
  }
  find(query: string): AuthorResult<AuthorPart[]> {
    return attempt(()=>{
      const {parts,fields}=this.current.plan.layout;
      const names=matches(this.current.state.model,query);
      return copy([...parts,...fields].filter(b=>names.has(b.id)));
    });
  }
  hit(page: number, x: number, y: number): string | null {
    return this.current.plan.layout.parts.find(p=>p.fragments.some(b=>b.page===page &&
      x>=b.x && y>=b.y && x<b.x+b.width && y<b.y+b.height))?.id ?? null;
  }
  /** Natural height before page breaks, without outside spacing or repeated table headings. */
  measure(block: AuthorBlock,width: number): AuthorResult<AuthorMeasurement> {
    return attempt(()=>{
      number(width,1,4000,"列幅");
      const { styles,blocks }=this.current.state.model;
      const source=copy(block);
      const headings=source?.kind==="contents" ? blocks.filter(b=>b.kind==="heading") : [];
      const m=initialize({blocks:[...headings,source],...(styles && {styles})}).model;
      const t=prepare(blank(),m,this.lib.fonts);
      const {parts,scale}=this.current.plan.layout;
      const targets=new Map(parts.map(p=>[p.id,p.fragments[0]!.page]));
      const g=units(m,m.blocks.at(-1)!,t,this.lib,width,scale,targets);
      const height=g.units.reduce((n,u)=>n+u.h,2*g.padding+(g.head?.h??0));
      const lines=g.units.reduce((n,u)=>n+(u.lines??0),g.head?.lines??0);
      return {width,height,lines,heightMm:height*25.4/72,before:g.style.before,after:g.style.after};
    });
  }
  /** Editable by default. Distribution drops the private source and its counters. */
  save(): Uint8Array { return this.current.pdf.slice(); }
  publish(): AuthorResult<Uint8Array> {
    return attempt(()=>compile(this.current.state,this.lib,this.current.epoch,true).pdf);
  }
  verify(): AuthorResult<AuthorRevision> {
    return attempt(()=>{
      inspectFrames(this.current.plan);
      const {current}=restore(this.current.pdf,{fonts:Object.fromEntries(this.lib.fonts)});
      return summary(current);
    });
  }
  private same(base: string): void {
    need(typeof base==="string" && base===this.revision,"文書の版が変わりました。","stale",
      "inspect で現在版と対象の名前を読み、変更を組み直してください。");
  }
  private propose(batch: AuthorBatch): Proposal {
    const request=copy(batch);
    keys(request,"base ops");
    this.same(request.base);
    const key=JSON.stringify(request);
    if (this.proposal?.key===key) return this.proposal;
    const notices:AuthorIssue[]=[];
    const state=edited(this.current.state,request.ops,notices);
    need(canonical(state.model)!==canonical(this.current.state.model),"前と同じ内容です。","unchanged","変更は必要ありません。");
    const next=compile(state,this.lib,this.current.epoch+1);
    const moved=request.ops.flatMap(op=>op.op==="move"?[op.id]:[]);
    return this.proposal={key,next,moved,notices};
  }
  preview(batch: AuthorBatch): AuthorResult<AuthorPreview> {
    return attempt(()=>{
      const p=this.propose(batch);
      return preview(this.current,p.next,p.moved,p.notices);
    });
  }
  apply(batch: AuthorBatch, options?: AuthorOptions): AuthorResult<AuthorPreview> {
    return attempt(()=>{
      const p=this.propose(batch);
      confirm(p.next,options);
      const result=preview(this.current,p.next,p.moved,p.notices);
      push(this.past,this.current,p.moved);
      this.current=p.next;
      this.future.length=0;
      this.proposal=undefined;
      return result;
    });
  }
  undo(base: string): AuthorResult<AuthorPreview> { return this.history(base,this.past,this.future); }
  redo(base: string): AuthorResult<AuthorPreview> { return this.history(base,this.future,this.past); }
  private history(base: string, from: Change[], to: Change[]): AuthorResult<AuthorPreview> {
    return attempt(()=>{
      this.same(base);
      const entry=from.at(-1);
      need(entry,"このセッションではこれ以上戻せません。","history","現在の文書を確認してください。");
      const state={model:entry.state.model,next:Math.max(this.current.state.next,entry.state.next)};
      const candidate=compile(state,this.lib,this.current.epoch+1);
      const result=preview(this.current,candidate,entry.moved);
      from.pop();
      push(to,this.current,entry.moved);
      this.current=candidate;
      this.proposal=undefined;
      return result;
    });
  }
}
