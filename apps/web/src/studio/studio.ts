import type {
  AuthorBatch, AuthorBlock, AuthorBox, AuthorDiff, AuthorIssue, AuthorMatch, AuthorOperation, NamedBlock,
} from "@pdf-editor/core";
import { StudioClient } from "./client";
import {
  checkImpact, decodeProposal, envelope, grant, valid, type Grant, type Permission, type ProposalAPI, type Scope,
} from "./grant";
import { problem, toIssue, type Candidate, type Job, type Snapshot, type StudioInput } from "./protocol";

export type Panel = "write" | "page" | "assistant";
export type Kind = AuthorBlock["kind"];
export interface Pending {
  next: Candidate;
  batch: AuthorBatch;
  source: "person" | "agent";
  previousPage: number;
}
export interface View {
  current?: Snapshot;
  pending?: Pending;
  previous?: { from: Snapshot["model"]; diff: AuthorDiff; source: Pending["source"] };
  busy?: string;
  issue?: AuthorIssue;
  status?: string;
  name: string;
  page: number;
  selected: string[];
  range?: Extract<Scope, { kind: "range" }>;
  area?: AuthorBox;
  focus?: AuthorMatch;
  newKind?: Kind;
  panel: Panel;
  editEpoch: number;
  draft: boolean;
  changed: boolean;
  receipt?: string;
  grant?: Grant;
  marking: boolean;
  multiple: boolean;
  jump: number;
  drawer: "list" | "inspector" | null;
  before: boolean;
  rendered?: string;
}
export interface LocalInput {
  ops: AuthorOperation[];
  attachment?: Job["preview"][0]["attachment"];
}
export const viewKey = (rev: string, page: number) => rev + ":" + page;
export const shown = (s: View) => s.before ? s.current : s.pending?.next ?? s.current;

export const title: Record<Kind, string> = {
  heading: "見出し", paragraph: "本文", list: "リスト", table: "表", image: "画像",
  shape: "図形", equation: "数式", contents: "目次", break: "改ページ",
};

function download(bytes: Uint8Array, name: string) {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], {type:"application/pdf"}));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.hidden = true;
  document.body.append(link);
  try { link.click(); }
  finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}
function filename(name: string) {
  return name.replace(/\.(pdf|json)$/i,"").replace(/_(編集用|配布用)$/,"").replace(/[\\/<>:"|?*\p{Cc}]/gu,"_").trim().slice(0,96) || "無題";
}
function location(s: Snapshot, id: string | undefined, fallback: number) {
  return s.layout.parts.find(v => v.id === id)?.fragments[0]?.page ?? Math.min(fallback,s.layout.pages);
}

/** A single authority for both human and optional same-tab proposal paths.
 * UI callbacks and local API calls consult this synchronous snapshot, not a
 * React render from a previous revision. No edit or authority is persisted. */
export class Studio {
  private client?: StudioClient;
  private disposed = false;
  private generation = 0;
  private listeners = new Set<() => void>();
  private expiry?: number;
  private api?: ProposalAPI;
  private state: View = {
    name: "無題", page:1, panel:"write", selected:[], drawer:null, editEpoch:0,
    changed:false, draft:false, marking:false, multiple:false, jump:0, before:false,
  };
  get = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private set(change: Partial<View>) {
    if (this.disposed) return;
    const old=this.state;
    this.state = { ...old, ...change };
    // A previously painted ticket is not proof that a remounted canvas is
    // visible. Keep paint credit only while viewing the exact same sheet.
    if (shown(old)?.revision!==shown(this.state)?.revision || old.page!==this.state.page) {
      this.state.rendered=undefined;
    }
    for (const listener of this.listeners) listener();
  }

  /** refused: a PDF the studio cannot reopen (its source no longer matches the
   * pages, an unknown source version, a broken file…). The caller opens it in
   * the ordinary editor instead, so a person never loses access to their PDF. */
  bind(input: StudioInput, refused?: (issue: AuthorIssue) => void) {
    this.disposed = false;
    const generation = ++this.generation;
    const c = this.client = new StudioClient();
    this.set({busy:"原稿と書体を準備中", issue:undefined});
    void c.ask("start",input).then(current => {
      if (generation !== this.generation) return;
      this.set({
        current, busy:undefined,
        name:input.kind === "paper" ? filename(input.draft.title || "無題") : filename(input.file.name),
        selected:current.model.blocks.length ? [current.model.blocks[0]!.id] : [],
        newKind: current.model.blocks.length ? undefined : "paragraph",
        changed:input.kind !== "pdf" && !!current.model.blocks.length,
        status: input.kind === "pdf" ? "元の原稿と保存内容の一致を確認しました。" : undefined,
      });
    }).catch(e => {
      if (generation !== this.generation) return;
      const issue = toIssue(e);
      if (input.kind === "pdf" && refused) {
        this.set({busy:"通常の編集画面で開いています"});
        refused(issue);
      } else this.set({busy:undefined,issue});
    });
    return () => {
      this.generation++;
      this.disposed = true;
      this.clearAccess();
      c.dispose();
    };
  }

  private async run<T>(what: string, action: (client: StudioClient, s: Snapshot) => Promise<T>) {
    const { current, busy } = this.state;
    if (!this.client || !current || busy || this.disposed) return;
    this.set({busy:what, issue:undefined, status:undefined});
    try { return await action(this.client, current); }
    catch (err) { this.set({issue:toIssue(err)}); }
    finally { this.set({busy:undefined}); }
  }
  warn(e: unknown) { this.set({issue:toIssue(e),status:undefined}); }
  say(status?: string) { this.set({issue:undefined,status}); }
  get leaving() {
    const s = this.state;
    return !!(s.changed || s.draft || s.pending || (s.current && s.busy));
  }
  mayLeave() {
    return !this.leaving || confirm("未保存の原稿や入力、下見があれば失われます。作成画面を閉じますか？");
  }
  private resetInput() {
    const s = this.state;
    if (s.busy || s.pending || !s.current || (s.draft && !confirm("反映していない入力を破棄しますか？"))) return false;
    this.clearAccess();
    this.set({draft:false, grant:undefined, editEpoch:s.editEpoch+1, focus:undefined, range:undefined, issue:undefined, status:undefined, marking:false, multiple:false});
    return true;
  }
  /** Revoke synchronously even while an input method is composing text. */
  type() {
    if (this.state.draft) return;
    this.clearAccess();
    this.set({draft:true,grant:undefined,range:undefined,status:undefined,issue:undefined});
  }
  resetDraft() {
    if (this.state.busy || this.state.pending) return;
    this.clearAccess();
    this.set({ draft:false, grant:undefined, editEpoch:this.state.editEpoch+1, issue:undefined, status:undefined });
  }
  rename(name: string) { this.set({name}); }
  drawer(drawer: View["drawer"]) { this.set({drawer}); }
  page(page: number, scrolling=false) {
    const s = this.state;
    const target = shown(s);
    if (!target || page < 1 || page > target.layout.pages || !Number.isInteger(page) || (s.busy&&!scrolling)) return;
    if (!scrolling || page!==s.page) this.set({page,jump:s.jump+(scrolling?0:1)});
  }
  painted(key: string) {
    const s = this.state;
    if (key === viewKey(shown(s)?.revision ?? "",s.page)) this.set({rendered:key});
  }
  /** Multiple selection changes only the scope, never the document. */
  pickMany(start:boolean) {
    if(!this.resetInput())return;
    this.set({multiple:start,area:undefined,selected:start?[]:this.state.selected,
      panel:"assistant",newKind:undefined,drawer:start?null:"inspector"});
  }
  select(id: string, multi = false, open = true, focus?: AuthorMatch, sheet?:number) {
    const picking=this.state.multiple && multi;
    if (!this.resetInput()) return;
    const { selected, current, page } = this.state;
    const ids = multi ? (selected.includes(id) ? selected.filter(n => n!==id) : [...selected,id]) : [id];
    const fields=id.startsWith("@");
    const part=focus||sheet ? current!.layout.parts.find(p=>p.id===id) : undefined;
    const row=part?.kind==="table" ? focus?.key.split("/")[0] : undefined;
    const hit=row ? part?.fragments.find(f=>f.rows?.includes(row)) : part?.fragments.find(f=>f.page===sheet);
    if (fields) {
      this.set({focus,area:undefined,newKind:undefined,panel:"page",drawer:"inspector"});
      return;
    }
    this.set({
      multiple:picking, focus:multi?undefined:focus, page:hit?.page ?? location(current!, id, page), area:undefined, selected:ids, newKind:undefined,
      panel:multi ? "assistant" : "write", drawer:open ? "inspector" : this.state.drawer,
    });
  }
  insert(kind: Kind) {
    if (!this.resetInput()) return;
    this.set({newKind:kind,panel:"write",drawer:"inspector"});
  }
  panel(panel: Panel) {
    if (this.state.panel !== panel && !this.resetInput()) return;
    this.set({panel, multiple:false, drawer:"inspector"});
  }
  mark() {
    if (this.state.marking) { this.set({marking:false}); return; }
    if (!this.resetInput()) return;
    this.set({area:undefined, selected:[], marking:true, newKind:undefined, drawer:null});
  }
  rectangle(area: AuthorBox, typed = false) {
    const doc=this.state.current;
    if (!doc||!this.state.marking&&!typed) return;
    const {width,height}=doc.layout.sheet;
    if (!Number.isInteger(area.page) || area.page<1 || area.page>doc.layout.pages ||
        ![area.x,area.y,area.width,area.height].every(Number.isFinite) ||
        area.x<0 || area.y<0 || area.width<10 || area.height<9 || area.x+area.width>width || area.y+area.height>height) {
      this.warn(problem("指定枠が小さすぎるか、用紙からはみ出します。","area","左上からの距離と幅・高さを確認してください。"));
      return;
    }
    if (!this.resetInput()) return;
    this.set({area, page:area.page, selected:[], marking:false, newKind:undefined, panel:"assistant", drawer:"inspector"});
  }
  selectText(id: string, from: number, to: number) {
    if (this.state.draft || !this.resetInput()) return;
    this.set({range:{kind:"range",id,from,to}, area:undefined, selected:[id], panel:"assistant", drawer:"inspector"});
  }
  async find(query: string) {
    if (!this.client || !this.state.current || !query.trim()) return [];
    return this.client.ask("find",{base:this.state.current.revision,query});
  }
  scope(): Scope | null {
    const {range,area,selected,current} = this.state;
    if (range) return range;
    if (area) return {kind:"area",box:area};
    if (selected.length) return {kind:"selection",ids:selected};
    return current && !current.model.blocks.length ? {kind:"document"} : null;
  }

  private present(next: Candidate, batch: AuthorBatch, source: Pending["source"]) {
    const {page} = this.state;
    const target = next.diff.pages.find(n => n <= next.layout.pages);
    this.set({
      pending:{next,batch,source,previousPage:page},
      drawer:"inspector", before:false,page: target ?? Math.min(page,next.layout.pages),
    });
  }
  compare(before: boolean) {
    if (!this.state.pending) return;
    const view = before ? this.state.current! : this.state.pending.next;
    this.set({before, page:Math.min(this.state.page,view.layout.pages)});
  }
  private finish(current: Snapshot, p?: Pending) {
    const {page,selected,editEpoch} = this.state;
    const diff = p?.next.diff;
    const id = diff?.inserted.at(-1) ?? diff?.changed[0] ?? selected[0];
    const at = this.state.current!.model.blocks.findIndex(b => b.id===id);
    // Undoing an insertion (or deleting the current block) removes the
    // selected ID. Keep the inspector on a surviving neighbour, not on an
    // empty new paragraph that looks like the restored text was erased.
    const blocks = current.model.blocks;
    const focus = blocks.find(b => b.id===id)?.id ??
      blocks[Math.min(blocks.length-1,Math.max(0,at))]?.id;
    this.clearAccess();
    this.set({
      current, pending:undefined, grant:undefined, issue:undefined, changed:true,
      previous: p ? {from:this.state.current!.model,diff:p.next.diff,source:p.source} : undefined,
      selected:focus ? [focus] : [], page:location(current,focus,diff?.pages[0] ?? page),
      focus:undefined, range:undefined, area:undefined, newKind: current.model.blocks.length ? undefined : "paragraph",
      draft:false, multiple:false, before:false, drawer:null, panel:"write", receipt:undefined, editEpoch:editEpoch+1,
      status:p ? (p.source==="agent" ? "提案を一括反映しました。" : "反映しました。") : "履歴を反映しました。",
    });
  }
  private async commit(c: StudioClient, snap: Snapshot, p: Pending, acknowledge: boolean) {
    const result = await c.ask("commit",{base:snap.revision,ticket:p.next.ticket,acknowledge});
    this.finish(result,p);
  }
  async propose(input: LocalInput, previewOnly = true) {
    if (this.state.pending) return;
    this.revoke();
    return this.run("組版を確認中",async(c,s) => {
      const batch = {base:s.revision,ops:input.ops};
      const next = await c.ask("preview",{batch,attachment:input.attachment});
      if (!previewOnly && !next.layout.notices.length) {
        return this.commit(c,s,{next,batch,source:"person",previousPage:this.state.page},false);
      }
      this.present(next,batch,"person");
    });
  }
  accept(acknowledge: boolean) {
    const {pending:p,before,rendered,page} = this.state;
    if (!p || before || rendered !== viewKey(p.next.revision,page)) return;
    return this.run("反映中",(c,s) => this.commit(c,s,p,acknowledge));
  }
  cancel() {
    const p = this.state.pending;
    if (!p) return;
    return this.run("下見を終了中", async c => {
      await c.ask("cancel",{ticket:p.next.ticket});
      this.set({pending:undefined, before:false, page:p.previousPage, status:"下見を取り消しました。"});
    });
  }
  history(direction:"undo"|"redo") {
    if (!this.resetInput()) return;
    return this.run("履歴を確認中", async(c,s) => {
      this.finish(await c.ask("history",{base:s.revision,direction}));
    });
  }
  async check() {
    if (this.state.pending || this.state.draft) return;
    return this.run("全ページを検査中",async(c,s) => {
      const checked = await c.ask("verify",{base:s.revision});
      this.say("原稿と保存結果が一致。全" + checked.layout.pages + "ページの組版枠を確認しました。");
    });
  }

  async save(publish: boolean) {
    if (this.state.pending || this.state.draft) {
      this.warn(problem("まだ反映されていない変更があります。","draft","先に反映するか、入力を取り消してください。"));
      return;
    }
    this.revoke();
    return this.run("保存用PDFを確認中",async(c,s) => {
      const bytes = await c.ask("export",{base:s.revision,publish});
      const base = filename(this.state.name);
      const file = base + (publish ? "_配布用.pdf" : "_編集用.pdf");
      download(bytes,file);
      this.set({receipt:publish ? this.state.receipt : s.revision,
        status:publish ? "配布用のダウンロードを開始。再編集には編集用も保存してください。" : "編集用をダウンロード中。保存先を確認してください。"});
    });
  }
  confirmDownload() {
    if (this.state.receipt && this.state.receipt === this.state.current?.revision) this.set({changed:false,receipt:undefined,status:"保存の確認済み"});
  }

  private clearAccess() {
    clearTimeout(this.expiry);
    if (this.api && window.pdfEditorProposal === this.api) delete window.pdfEditorProposal;
    this.api = undefined;
  }
  revoke(message?: string) {
    if (!this.state.grant) return;
    this.clearAccess();
    this.set({grant:undefined, status:message});
  }
  allow(scope: Scope, mode: Permission) {
    const {current:s,draft,pending,busy} = this.state;
    if (!s || draft || pending || busy || this.disposed) return;
    this.revoke();
    if ("pdfEditorProposal" in window) {
      this.warn(problem("同名の連携が有効です。","busy","他の連携を閉じてください。")); return;
    }
    try {
      const g = grant(s,scope,mode);
      const matches = () => this.state.grant === g && !this.disposed && this.state.current?.revision === g.base &&
        Date.now() < g.expiresAt;
      const api: ProposalAPI = Object.freeze({
        read: () => matches() ? envelope(s,g) : null,
        propose: async (packet: unknown) => matches() ? this.submit(g,packet) : {ok:false as const,code:"expired"},
      });
      Object.defineProperty(window,"pdfEditorProposal",{value:api,configurable:true});
      this.api = api;
      this.set({multiple:false,grant:g,issue:undefined,status:"このタブで一度だけ提案を受け取れます。"});
      this.expiry = window.setTimeout(() => this.revoke("許可が切れました。"), Math.max(1,g.expiresAt-Date.now()));
    } catch (e) { this.warn(e); }
  }
  async submit(g: Grant, packet: unknown): ReturnType<ProposalAPI["propose"]> {
    if (this.state.grant !== g || this.state.draft || this.state.pending || this.state.busy || this.disposed) {
      return {ok:false,code:"busy"};
    }
    const blocked = {ok:false as const,code:"rejected"};
    const result = await this.run("提案を検査中", async(c,s) => {
      let candidate: Candidate | undefined;
      let retained = false;
      try {
        const batch = decodeProposal(s,g,packet);
        candidate = await c.ask("preview",{batch});
        if (this.state.grant !== g || this.disposed) return blocked;
        valid(g,s);
        checkImpact(g,candidate);
        this.revoke();
        if (g.mode === "apply" && !candidate.layout.notices.length) {
          await this.commit(c,s,{next:candidate,batch,source:"agent",previousPage:this.state.page},false);
          return {ok:true as const,status:"applied" as const};
        }
        this.present(candidate,batch,"agent");
        retained = true;
        return {ok:true as const,status:"preview" as const};
      } finally {
        if (this.state.grant === g) this.revoke();
        if (candidate && !retained && !this.disposed) {
          await c.ask("cancel",{ticket:candidate.ticket}).catch(()=>{});
        }
      }
    });
    return result ?? blocked;
  }
}

export function selectedBlock(s: View): NamedBlock | undefined {
  return s.newKind ? undefined : s.current?.model.blocks.find(b => b.id === s.selected.at(-1));
}
