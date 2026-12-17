// 人が見ているタブに AI をつなぐ（タブの側）。橋渡しは packages/core/scripts/bridge/tab.mjs、設計は docs/tab-bridge.md。
// 橋渡しが配ったページ（http://127.0.0.1:PORT/）にだけ、そのページかぎりの鍵が書いてある。鍵のないページ（GitHub Pages など）
// では何もしない。つなぐのも切るのも人だけ：AI は、人が「つなぐ」を押すまで何も頼めない。
import { useState } from "react";
import type { AiEdit, AiEdited } from "./edit/protocol";
import type { SaveHandle } from "./save";

export interface BridgeOffer {
  readonly key: string;
  /** つなぎたい AI が名乗った名前（確かめようがないので、合言葉と並べて見せる） */
  readonly client: string;
  /** AI が人に伝える合言葉。タブに出たものと同じか、人が確かめる */
  readonly code: string;
}

/** 橋渡しが配ったページなら、つなぐための鍵 */
export function bridgeOffer(): BridgeOffer | null {
  if (typeof document === "undefined" || location.hostname !== "127.0.0.1") return null;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="pdf-editor-bridge"]');
  if (!meta || !/^[a-f0-9]{32}$/.test(meta.content)) return null;
  return { key: meta.content, client: meta.dataset.client || "AI", code: meta.dataset.code ?? "" };
}

/** つないだ AI の頼みに答える、今開いている文書 */
export interface BridgeDocument {
  /** 開いたときの文書の情報（BridgeHost.open が返したもの。開き直した文書と取り違えない） */
  readonly opened: object;
  readonly name: string;
  readonly pages: number;
  /** 今見ているページ（0 から） */
  readonly page: number;
  readonly dirty: boolean;
  /** 編集の準備ができて、読める */
  readonly ready: boolean;
  /** ページの文（EditSession.pageText） */
  read(page: number): Promise<string | "copy" | "page">;
  /** 開いたファイルへの上書き保存（別の保存先を選ぶ窓は出さない） */
  save(): Promise<{ status: "saved"; name: string } | { status: "refused"; message: string }>;
  /** AI の直接編集の1回の依頼（EditSession.aiReplace を順に。1回で取り消せる） */
  edit(edits: readonly AiEdit[]): Promise<AiEdited>;
  /** AI の直しの取り消し（版 revision のあとに何も直していないときだけ） */
  undo(revision: number): Promise<boolean>;
  /** 人に知らせる（上の帯） */
  notify(text: string): void;
}

/** 画面の側：今の文書と、ファイルを開くこと */
export interface BridgeHost {
  document(): BridgeDocument | null;
  /** 開く。保存していない変更があれば開かずに "unsaved"。読めなければその理由 */
  open(file: File, handle: SaveHandle): Promise<{ opened: object } | "unsaved" | { error: string }>;
}

type Issue = { code: string; next: string };
class Refusal extends Error {
  constructor(readonly issue: Issue) { super(issue.code); }
}
const refuse = (code: string, next: string) => new Refusal({ code, next });

/**
 * 答えの中身（空でも）を読み終える：読まずに捨てた答えは、ブラウザが読み込みの途中で止めたものとして扱うことがある
 * （手の空いたときに片付けられると、止めた通信に見える）
 */
const settle = (r: Response) => r.arrayBuffer().then(() => {}, () => {});

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until<T>(get: () => T | null | undefined, ms: number): Promise<T | null> {
  for (const end = performance.now() + ms; ; await wait(50)) {
    const v = get();
    if (v) return v;
    if (performance.now() > end) return null;
  }
}

/**
 * 開いたファイルそのもの（FileSystemFileHandle の、保存が使う部分）。読み書きは橋渡しを通る。書くのは、最後に読んだ
 * 中身のままのファイルにだけ（If-Match。間に別のアプリが書いていたら、橋渡しが断る）
 */
class BridgeFile {
  readonly kind = "file";
  private etag = "";
  constructor(readonly name: string, private readonly id: string, private readonly session: () => string) {}

  private async request(init: RequestInit): Promise<Response> {
    const r = await fetch(`/_bridge/file/${this.id}`, { ...init, cache: "no-store", headers: { ...init.headers, "X-Bridge-Session": this.session() } });
    if (init.method === "PUT") await settle(r);
    if (r.status === 403) throw new Error("AI とのつなぎが切れたため、元のファイルに書けません。別名で保存してください。");
    if (r.status === 412) throw new Error("別のアプリでファイルが変わりました。上書きせず、別名で保存してください。");
    if (!r.ok) throw new Error(`ファイルを読み書きできませんでした（${r.status}）。`);
    this.etag = r.headers.get("ETag") ?? this.etag;
    return r;
  }

  async getFile(): Promise<File> {
    const r = await this.request({});
    return new File([await r.arrayBuffer()], this.name, { type: "application/pdf" });
  }

  async isSameEntry(other: unknown): Promise<boolean> {
    return other instanceof BridgeFile && other.id === this.id;
  }

  async createWritable() {
    const parts: BlobPart[] = [];
    return {
      write: async (data: BlobPart) => { parts.push(data); },
      close: async () => { await this.request({ method: "PUT", body: new Blob(parts), headers: { "If-Match": this.etag } }); },
      abort: async () => { parts.length = 0; },
    };
  }
}

type Request = { id: number; op: "status" | "open" | "read" | "save" | "edit" | "undo"; file?: string; name?: string; page?: number; offset?: number; limit?: number; edits?: AiEdit[] };

/** AI の直しが止まった理由を、AI が次の手を決められる言葉に */
const EDIT_ISSUES: Record<string, string> = {
  missing: "その字はそのページにありません（数が多すぎる番目も）。tab_read で今の字を読み直してください。",
  ambiguous: "その字はページに何度もあります。occurrence で何番目かを指してください。",
  boundary: "字の途中（合字の途中など）では切れません。前後の字を含めて指してください。",
  page: "そのページの字は読めませんでした。",
  unwritable: "その直しは文書に書けませんでした（行の終わりの空白だけ、など）。",
  restricted: "この文書は変更が禁じられています。",
  signature: "この文書には署名があります。人が画面で署名の確認をしてから直せます。",
  copy: "この文書は字の書き出しが禁じられているため、字を探して直せません。",
};

/** つないでいるあいだ：橋渡しからの頼みを受け、答える */
class Link {
  private readonly events: EventSource;
  private session = "";
  /** 直接編集を任されているか（人が「直接編集をやめる」を押したら false） */
  direct: boolean;
  /** AI の最後の依頼の後の版（tab_undo が、そのあとに何も直していないかを確かめる） */
  private lastEdit = -1;
  constructor(private readonly offer: BridgeOffer, save: boolean, direct: boolean, private readonly host: () => BridgeHost, onEnd: () => void) {
    this.direct = direct;
    this.events = new EventSource(`/_bridge/events?key=${offer.key}${save ? "&save=1" : ""}${direct ? "&edit=1" : ""}`);
    this.events.addEventListener("hello", (e) => { this.session = (JSON.parse((e as MessageEvent).data) as { session: string }).session; });
    this.events.onmessage = (e) => void this.answer(JSON.parse(e.data) as Request);
    // 切れたら、つなぎ直さない（つなぐのは人だけ。鍵も1回きり）
    this.events.onerror = () => { this.events.close(); onEnd(); };
  }

  /** 切る：橋渡しに流れを閉じてもらってから閉じる（こちらから流れを切ると、読み込みの途中で止めたことになる） */
  close(): void {
    if (!this.session) return this.events.close();
    void fetch("/_bridge/close", { method: "POST", headers: { "X-Bridge-Session": this.session } })
      .then(settle, () => {})
      .finally(() => this.events.close());
  }

  private async answer(m: Request): Promise<void> {
    let body: { id: number; value?: unknown; issue?: Issue };
    try {
      body = { id: m.id, value: await this.run(m) };
    } catch (e) {
      body = { id: m.id, issue: e instanceof Refusal ? e.issue : { code: "local", next: e instanceof Error ? e.message : String(e) } };
    }
    await fetch("/_bridge/answer", { method: "POST", headers: { "X-Bridge-Session": this.session, "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(settle, () => {});
  }

  private summary(d: BridgeDocument | null) {
    return d && { name: d.name, pages: d.pages, pageInView: d.page + 1, unsaved: d.dirty };
  }

  private async run(m: Request): Promise<unknown> {
    const host = this.host();
    switch (m.op) {
      case "status":
        return { document: this.summary(host.document()) };
      case "open": {
        const handle = new BridgeFile(m.name!, m.file!, () => this.session);
        const file = await handle.getFile();
        const opened = await host.open(file, handle as unknown as SaveHandle);
        if (opened === "unsaved") throw refuse("unsaved", "タブに保存していない変更があります。人に保存するか変更を捨ててもらってから開いてください。");
        if ("error" in opened) throw refuse("pdf", `この PDF を開けませんでした：${opened.error}`);
        const doc = await until(() => { const d = host.document(); return d?.opened === opened.opened && d.ready ? d : null; }, 60_000);
        if (!doc) throw refuse("starting", "開きましたが、編集の準備ができていません（パスワード・見るだけで開いた文書など）。人に画面を確かめてもらってください。");
        return { document: this.summary(doc) };
      }
      case "read": {
        const doc = await until(() => { const d = host.document(); return d?.ready ? d : null; }, 30_000);
        if (!doc) throw refuse("document", "タブで文書を開いていないか、編集の準備ができていません。tab_open で開いてください。");
        const page = m.page! - 1;
        if (page >= doc.pages) throw refuse("page", `ページは 1〜${doc.pages} です。`);
        const text = await doc.read(page);
        if (text === "copy") throw refuse("copy", "この文書は作った人が字の書き出しを禁じています。");
        if (text === "page") throw refuse("page", "このページの字は読めませんでした。");
        const offset = m.offset ?? 0, end = Math.min(text.length, offset + (m.limit ?? 8000));
        return { page: m.page, pages: doc.pages, text: text.slice(offset, end), offset, total: text.length, ...(end < text.length && { next: end }) };
      }
      case "edit": {
        if (!this.direct) throw refuse("direct", "人が直接編集をやめました。直してほしい所は人に伝えてください。");
        const doc = host.document();
        if (!doc?.ready) throw refuse("document", "タブで文書を開いていないか、編集の準備ができていません。");
        const edits = m.edits!.map((e) => ({ ...e, page: e.page - 1 }));
        const bad = edits.findIndex((e) => e.page >= doc.pages);
        if (bad >= 0) throw refuse("page", `${bad + 1} 番目の直し：ページは 1〜${doc.pages} です。`);
        const done = await doc.edit(edits);
        if (done.applied > 0) {
          this.lastEdit = done.revision;
          doc.notify(`「${this.offer.client}」が ${done.applied} か所を直しました。「元に戻す」1回で取り消せます。`);
        }
        const r = done.refused;
        // 断った知らせは人の操作と同じ文言なので、AI の直しだったと添えて出し直す
        if (r?.reason) doc.notify(`「${this.offer.client}」の直しは入れませんでした：${r.reason}`);
        const refused = r && { index: r.index + 1, code: r.code, next: r.reason ?? EDIT_ISSUES[r.code] ?? "直せませんでした。", ...(r.count !== undefined && { count: r.count }) };
        return { applied: done.applied, ...(refused && { refused }), ...(done.applied > 0 && { undo: "tab_undo で、この依頼の直しをまとめて取り消せます。" }) };
      }
      case "undo": {
        const doc = host.document();
        if (!doc?.ready || this.lastEdit < 0 || !(await doc.undo(this.lastEdit))) {
          throw refuse("changed", "取り消せる直しがないか、あとで人か AI が直しています。人に「元に戻す」を頼んでください。");
        }
        this.lastEdit = -1;
        doc.notify(`「${this.offer.client}」が直しを取り消しました。`);
        return { undone: true };
      }
      case "save": {
        const doc = host.document();
        if (!doc) throw refuse("document", "タブで文書を開いていません。");
        // 変えていなければ書かない（開いたファイルのバイト列を、書き直しで変えない）
        if (!doc.dirty) return { saved: doc.name, unchanged: true };
        const result = await doc.save();
        if (result.status === "refused") throw refuse("save", result.message);
        // 保存済みの印が今の文書に届いてから答える（すぐ後の tab_status が「保存していない」と言わない）
        await until(() => host.document()?.dirty === false || null, 5_000);
        return { saved: result.name };
      }
    }
  }
}

/** つなぐかを人に聞く窓と、つないでいる間の印（切る） */
export function TabBridge({ offer, host }: { offer: BridgeOffer; host: () => BridgeHost }) {
  const [state, setState] = useState<"asking" | "linked" | "ended">("asking");
  const [save, setSave] = useState(false);
  const [direct, setDirect] = useState(false);
  const [link, setLink] = useState<Link | null>(null);
  if (state === "ended") return null;
  if (state === "linked") {
    return (
      <div className="tab-bridge linked" role="status">
        <span>{direct ? `「${offer.client}」が直接編集中` : `「${offer.client}」とつないでいます`}{save ? "（保存も任せる）" : ""}</span>
        {direct && <button type="button" className="quiet" onClick={() => { if (link) link.direct = false; setDirect(false); }}>直接編集をやめる</button>}
        <button type="button" className="quiet" onClick={() => { link?.close(); setState("ended"); }}>切る</button>
      </div>
    );
  }
  return (
    <div className="tab-bridge" role="dialog" aria-label="AI をこのタブにつなぐ">
      <p>「{offer.client}」がこのタブにつなぎたいと言っています。</p>
      <p>合言葉 <strong className="tab-bridge-code">{offer.code}</strong>：AI が伝えた合言葉と同じときだけ、つないでください。</p>
      <p className="hint">つなぐと、AI はこのタブで、起動した人が許した PDF を開き、字を読めます。読んだ字は AI に渡ります。直すのと保存は、下で選んだときだけです。</p>
      <label className="option">
        <input type="checkbox" checked={direct} onChange={(e) => setDirect(e.target.checked)} />
        字の直しも任せる（直接編集。1回の依頼は「元に戻す」1回で取り消せます）
      </label>
      <label className="option">
        <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
        保存も任せる（開いたファイルへの上書き）
      </label>
      <div className="tab-bridge-actions">
        <button type="button" className="primary" onClick={() => {
          setLink(new Link(offer, save, direct, host, () => setState("ended")));
          setState("linked");
        }}>つなぐ</button>
        <button type="button" className="quiet" onClick={() => setState("ended")}>つながない</button>
      </div>
    </div>
  );
}
