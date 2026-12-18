// 人が見ているタブに AI をつなぐ（タブの側）。橋渡しは packages/core/scripts/bridge/tab.mjs、設計は docs/tab-bridge.md。
// 橋渡しが配ったページ（http://127.0.0.1:PORT/）にだけ、そのページかぎりの鍵が書いてある。鍵のないページ（GitHub Pages など）
// では何もしない。つなぐのも切るのも人だけ：AI は、人が「つなぐ」を押すまで何も頼めない。
import { useState } from "react";
import type { AiEdit, AiEdited } from "./edit/protocol";
import type { EditSession, ProposalState } from "./edit/session";
import type { SaveHandle } from "./save";
import type { FillRefusal } from "@pdf-editor/core";
import { FILL_REFUSED } from "./edit/fill-refusals";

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
  /**
   * ページ page（0 から）の範囲 region（左上 0・右下 1 の [左, 上, 右, 下]）を、幅 width px の PNG（base64）に。画面に
   * 描いている、今の版のバイト列で描く（描き終えるのを待つ）。字の書き出しを禁じた文書は "copy"、描けないページは "page"
   */
  shot(page: number, region: readonly [number, number, number, number], width: number): Promise<{ width: number; height: number; png: string } | "copy" | "page">;
  /**
   * ページ page（0 から）の部品（EditSession.pageParts）。box は shot の region と同じ測り方（左上 0・右下 1）。字の書き出しを
   * 禁じた文書は "copy"、読めないページは "page"
   */
  parts(page: number): Promise<{ version: number; parts: { text: string; box: readonly [number, number, number, number]; locked?: string; why?: string }[] } | "copy" | "page">;
  /** ページ page（0 から）の上のユーザー空間の矩形を、shot の region と同じ測り方に（描けないページは null） */
  regions(page: number, rects: readonly (readonly [number, number, number, number])[]): Promise<(readonly [number, number, number, number])[] | null>;
  /** 記入欄の一覧（EditSession.fields。page は 0 から） */
  fields(page?: number): Promise<ReturnType<EditSession["fields"]>>;
  /** 開いたファイルへの上書き保存（別の保存先を選ぶ窓は出さない） */
  save(): Promise<{ status: "saved"; name: string } | { status: "refused"; message: string }>;
  /** AI（by）の直接編集の1回の依頼（EditSession.aiReplace を順に。1回で取り消せる。注意の要る直しから後は提案に回す） */
  /** version：部品の名前で指す直し（AiPartChange）を読んだ版 */
  edit(edits: readonly AiEdit[], by: string, version?: number): Promise<AiEdited>;
  /** AI の直しの取り消し（版 revision のあとに何も直していないときだけ） */
  undo(revision: number): Promise<boolean>;
  /** AI の1回の依頼を提案として帳面に載せる（文書は変えない） */
  propose(by: string, edits: readonly AiEdit[], version?: number): Promise<{ request: number; ids: number[]; order?: number[] } | { refused: { index: number; code: string; count?: number } }>;
  /** 依頼 request の、まだ残っている提案を取り下げる。取り下げた数 */
  withdraw(request: number): Promise<number>;
  /** まだ反映も捨ても済んでいない提案の数 */
  readonly proposals: number;
  /** 提案の行方（並んだ順） */
  states(ids: readonly number[]): Promise<ProposalState[]>;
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
export async function until<T>(get: () => T | null | undefined, ms: number): Promise<T | null> {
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

/** AI の直しの受け方：提案（人が反映する。既定）・直接・直させない */
type EditMode = "proposal" | "direct" | "off";
/** tab_status で行方を返す、AI の提案の依頼の数（新しいものから） */
const REQUESTS = 10;

/** tab_fill の1か所：value（文字の欄・一つ選ぶ選択・ラジオ）、checked（チェック）、values（複数選べる選択）のどれか1つ */
type Fill = { name: string; value?: string; checked?: boolean; values?: string[] };
type Request = { id: number; op: "status" | "open" | "read" | "save" | "edit" | "undo" | "fields" | "fill" | "shot" | "parts"; file?: string; name?: string; page?: number; offset?: number; limit?: number; region?: [number, number, number, number]; width?: number; edits?: { page?: number; part?: string; find?: string; replace: string; occurrence?: number }[]; version?: number; fills?: Fill[] };

/** AI の直しが止まった理由を、AI が次の手を決められる言葉に */
const EDIT_ISSUES: Record<string, string> = {
  missing: "その字はそのページ（部品の名前で指したときは、その段落）にありません（数が多すぎる番目も）。tab_read で今の字を読み直してください。",
  ambiguous: "その字はページ（部品の名前で指したときは、その段落）に何度もあります。occurrence で何番目かを指してください。",
  boundary: "字の途中（合字の途中など）では切れません。前後の字を含めて指してください。",
  page: "そのページの字は読めませんでした。",
  unwritable: "その直しは文書に書けませんでした（行の終わりの空白だけ、など）。",
  restricted: "この文書は変更が禁じられています。",
  signature: "この文書には署名があります。人の画面に署名の確認を出しました。人が「確認して編集する」を押したら、もう一度頼んでください。",
  copy: "この文書は字の書き出しが禁じられているため、字を探して直せません。",
  stale: "読んだ後で文書が変わったため、部品の名前が古くなりました。tab_parts で読み直し、その version で頼んでください。",
  part: "その部品はページにありません。tab_parts の name を使ってください。",
  overlap: "同じ所に重なる直しがあります。1つにまとめてください。",
  mixed: "部品の名前で指す直しと、page と find で指す直しは、別の依頼にしてください。",
  version: "部品の名前で指すときは、tab_parts の version を一緒に渡してください。",
};

/** 記入欄に入れられない理由を、AI が次の手を決められる言葉に：人への知らせと同じ文（`FILL_REFUSED`）に、次の手を足す */
const FILL_NEXT: Partial<Record<FillRefusal, string>> = {
  missing: "tab_fields の name をそのまま使ってください。",
  "signature-field": "署名は記入とは別の操作です。",
  xfa: "人に伝えてください。",
  value: "文字の欄・一つ選ぶ選択・ラジオは value、チェックは checked、複数選べる選択は values を1つだけ渡してください。",
  option: "tab_fields の options から選んでください。",
  length: "tab_fields の maxLength までにしてください。",
  font: "reason の字を書ける字にするか、人に伝えてください。",
  appearance: "人に伝えてください。",
};
const FILL_ISSUES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(FILL_REFUSED).map(([k, v]) => [k, v + (FILL_NEXT[k as FillRefusal] ?? "")])),
  recovery: "前の復旧用コピーを消せなかったため、入れていません。",
  restricted: "この文書は変更が禁じられています。",
  signature: "この文書には署名があります。人の画面に署名の確認を出しました。人が「確認して編集する」を押したら、もう一度頼んでください。",
  copy: "この文書は字の書き出しが禁じられているため、欄を読めません。",
};

/** 欄を AI に見せる形（false の印・空の値は省く。選択肢は、書き出し値と表示名が同じなら文字列だけ） */
function fieldForAi(f: Exclude<Awaited<ReturnType<BridgeDocument["fields"]>>, "copy">[number], box: readonly number[] | null) {
  const page = f.widgets.find((w) => w.page !== null)?.page;
  return {
    name: f.name, kind: f.kind,
    ...(f.label && { label: f.label }), ...(f.caption && { caption: f.caption }),
    value: f.value,
    ...(f.options && { options: f.options.map((o) => (o.label === o.value ? o.value : o)) }),
    ...(page !== undefined && page !== null && { page: page + 1 }),
    ...(box && { box }),
    ...(f.required && { required: true }), ...(f.multiline && { multiline: true }),
    ...(f.maxLength !== undefined && { maxLength: f.maxLength }),
    ...(f.multiple && { multiple: true }), ...(f.editable && { editable: true }),
    ...(f.scripted && { scripted: true }),
    ...(f.refusal && { fillable: false, why: FILL_ISSUES[f.refusal] ?? f.refusal }),
  };
}

/** tab_parts の部品の文の見本の長さ（字） */
const PART_SAMPLE = 80;

/** つないでいるあいだ：橋渡しからの頼みを受け、答える */
class Link {
  private readonly events: EventSource;
  private session = "";
  /** 直接編集を任されているか（人が「直接編集をやめる」を押したら false） */
  mode: EditMode;
  /** AI の最後の依頼：直接なら、その後の版（tab_undo が、そのあとに何も直していないかを確かめる）。提案なら、依頼の番号 */
  private last: { kind: "direct"; revision: number } | { kind: "proposal"; request: number } | null = null;
  /** この AI の出した提案（新しい順に REQUESTS まで。開いた文書ごと）：行方を tab_status で返す */
  private requests: { opened: object; ids: number[] }[] = [];
  constructor(private readonly offer: BridgeOffer, save: boolean, mode: EditMode, private readonly host: () => BridgeHost, onEnd: () => void) {
    this.mode = mode;
    this.events = new EventSource(`/_bridge/events?key=${offer.key}${save ? "&save=1" : ""}${mode !== "off" ? "&edit=1" : ""}`);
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
    return d && { name: d.name, pages: d.pages, pageInView: d.page + 1, unsaved: d.dirty, proposals: d.proposals };
  }

  /**
   * 今の文書に、この AI が出した提案の行方（新しい依頼から）。requests[i].edits[j] は、その依頼の j 番目の直しが
   * pending（まだ一覧にある）・applied（人が反映した）・dropped（人が捨てた）・withdrawn（tab_undo で取り下げた）か
   */
  private async outcomes(doc: BridgeDocument) {
    const mine = this.requests.filter((r) => r.opened === doc.opened);
    if (mine.length === 0 || !doc.ready) return {};
    const states = await doc.states(mine.flatMap((r) => r.ids));
    let at = 0;
    return { requests: mine.map((r) => ({ edits: states.slice(at, (at += r.ids.length)) })) };
  }

  private async run(m: Request): Promise<unknown> {
    const host = this.host();
    switch (m.op) {
      case "status": {
        const doc = host.document();
        return { document: doc && { ...this.summary(doc), ...(await this.outcomes(doc)) }, edit: this.mode };
      }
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
      case "shot": {
        const doc = await until(() => { const d = host.document(); return d?.ready ? d : null; }, 30_000);
        if (!doc) throw refuse("document", "タブで文書を開いていないか、編集の準備ができていません。tab_open で開いてください。");
        const page = m.page! - 1;
        if (page >= doc.pages) throw refuse("page", `ページは 1〜${doc.pages} です。`);
        const region = m.region ?? [0, 0, 1, 1];
        if (!(region[0] < region[2] && region[1] < region[3])) throw refuse("region", "region は [左, 上, 右, 下]（ページの左上を 0、右下を 1）で、左 < 右・上 < 下にしてください。");
        const shot = await doc.shot(page, region, m.width ?? 1000);
        if (shot === "copy") throw refuse("copy", "この文書は作った人が字の書き出しを禁じているため、画像でも見せられません。");
        if (shot === "page") throw refuse("page", "このページは描けませんでした。");
        return { page: m.page, region, width: shot.width, height: shot.height, image: shot.png };
      }
      case "fields": {
        const doc = await until(() => { const d = host.document(); return d?.ready ? d : null; }, 30_000);
        if (!doc) throw refuse("document", "タブで文書を開いていないか、編集の準備ができていません。tab_open で開いてください。");
        if (m.page !== undefined && m.page > doc.pages) throw refuse("page", `ページは 1〜${doc.pages} です。`);
        const list = await doc.fields(m.page !== undefined ? m.page - 1 : undefined);
        if (list === "copy") throw refuse("copy", FILL_ISSUES.copy!);
        const offset = m.offset ?? 0, end = Math.min(list.length, offset + (m.limit ?? 50));
        const shown = list.slice(offset, end);
        // 欄の場所（tab_shot の region と同じ測り方）：載せる欄の、最初の場所の
        const boxes = await Promise.all(shown.map((f) => {
          const w = f.widgets.find((x) => x.page !== null);
          return w ? doc.regions(w.page!, [w.rect]).then((r) => r?.[0] ?? null) : null;
        }));
        return {
          fields: shown.map((f, i) => fieldForAi(f, boxes[i]!)), offset, total: list.length, ...(end < list.length && { next: end }),
          ...(list.length > 0 && { note: "tab_fill の name には name をそのまま。label は文書の付けた欄の名前、caption は欄の左か上に印刷された字（推定）。box は欄の場所（tab_shot の region と同じ測り方）。" }),
        };
      }
      case "parts": {
        const doc = await until(() => { const d = host.document(); return d?.ready ? d : null; }, 30_000);
        if (!doc) throw refuse("document", "タブで文書を開いていないか、編集の準備ができていません。tab_open で開いてください。");
        if (m.page! > doc.pages) throw refuse("page", `ページは 1〜${doc.pages} です。`);
        const read = await doc.parts(m.page! - 1);
        if (read === "copy") throw refuse("copy", "この文書は作った人が字の書き出しを禁じているため、読めません。");
        if (read === "page") throw refuse("page", "このページは読めませんでした。");
        const parts = read.parts;
        const offset = m.offset ?? 0, end = Math.min(parts.length, offset + (m.limit ?? 100));
        return {
          page: m.page, pages: doc.pages, version: read.version,
          parts: parts.slice(offset, end).map((p, i) => ({
            name: `p${m.page}.b${offset + i + 1}`, kind: "text", box: p.box,
            text: [...p.text].length > PART_SAMPLE ? [...p.text].slice(0, PART_SAMPLE).join("") + "…" : p.text, length: p.text.length,
            ...(p.locked && { editable: false, why: p.locked === "annotation" ? `${p.why} 記入欄は tab_fields・tab_fill で。` : p.why }),
          })),
          offset, total: parts.length, ...(end < parts.length && { next: end }),
          note: "部品はページの段落（読む順）。name は version の版の中だけの名前（tab_edit に part と version で渡すと、その段落の中を直せる。find を省くと段落の文の全体）。box は場所（tab_shot の region と同じ測り方）。text は頭だけ：全文は tab_read（段落は改行で分かれ、同じ順）。",
        };
      }
      case "fill":
      case "edit": {
        if (this.mode === "off") throw refuse("direct", "人が直しを任せていません。直してほしい所は人に伝えてください。");
        const doc = host.document();
        if (!doc?.ready) throw refuse("document", "タブで文書を開いていないか、編集の準備ができていません。");
        const filling = m.op === "fill";
        const ISSUES = filling ? FILL_ISSUES : EDIT_ISSUES;
        const noun = filling ? "記入" : "直し";
        let edits: AiEdit[];
        if (filling) {
          edits = m.fills!.map((f) => ({ field: f.name, value: (f.checked ?? f.values ?? f.value)! }));
          const bad = m.fills!.findIndex((f) => [f.value, f.checked, f.values].filter((v) => v !== undefined).length !== 1);
          if (bad >= 0) throw refuse("value", `${bad + 1} 番目：${FILL_ISSUES.value}`);
        } else {
          // 部品の名前（p3.b12）は、ページと段落の番号に（どちらも 0 から）。名前で指すなら、読んだ版が要る
          edits = m.edits!.map((e) => {
            const named = e.part !== undefined ? /^p(\d+)\.b(\d+)$/.exec(e.part) : null;
            return named
              ? { page: +named[1]! - 1, part: +named[2]! - 1, ...(e.find !== undefined && { find: e.find }), replace: e.replace, ...(e.occurrence !== undefined && { occurrence: e.occurrence }) }
              : { page: e.page! - 1, find: e.find!, replace: e.replace, ...(e.occurrence !== undefined && { occurrence: e.occurrence }) };
          });
          const bad = edits.findIndex((e) => "page" in e && e.page >= doc.pages);
          if (bad >= 0) throw refuse("page", `${bad + 1} 番目の直し：ページは 1〜${doc.pages} です。`);
          if (edits.some((e) => "part" in e) && m.version === undefined) throw refuse("version", EDIT_ISSUES.version!);
        }
        // 部品の名前で指した直しを直した順（1 から。ページごとに後ろから）
        const ordered = (order: readonly number[] | undefined) => order && { order: order.map((i) => i + 1) };
        if (this.mode === "proposal") {
          // 提案：帳面に載せるだけ。反映するのは人
          const put = await doc.propose(this.offer.client, edits, m.version);
          if ("refused" in put) {
            const r = put.refused;
            return { proposed: 0, refused: { index: r.index + 1, code: r.code, next: ISSUES[r.code] ?? "提案できませんでした。", ...(r.count !== undefined && { count: r.count }) } };
          }
          this.last = { kind: "proposal", request: put.request };
          // 行方（document.requests の edits）は、AI の渡した順に（部品の名前で指したら、直す順と違う）
          const ids = put.order ? put.ids.map((_, i) => put.ids[put.order!.indexOf(i)]!) : put.ids;
          this.requests = [{ opened: doc.opened, ids }, ...this.requests].slice(0, REQUESTS);
          doc.notify(`「${this.offer.client}」から ${put.ids.length} か所の${noun}の提案があります。右の一覧で反映するか捨ててください。`);
          return { proposed: put.ids.length, ...ordered(put.order), note: "人が反映するまで文書は変わりません。tab_status の document.requests[0].edits が、この依頼の直しごとの行方（pending・applied・dropped・withdrawn）です。tab_undo で、残っている提案を取り下げられます。" };
        }
        const done = await doc.edit(edits, this.offer.client, m.version);
        const turned = done.proposed;
        if (done.applied > 0) this.last = { kind: "direct", revision: done.revision };
        if (turned) {
          // 注意の要る直しから後は、直さずに提案に回した（設計 §6）。AI の tab_undo は、直接直した分を戻す
          this.requests = [{ opened: doc.opened, ids: [...turned.ids] }, ...this.requests].slice(0, REQUESTS);
          if (done.applied === 0) this.last = { kind: "proposal", request: turned.request };
          doc.notify(`「${this.offer.client}」の直し${done.applied > 0 ? `（${done.applied} か所は直しました）` : ""}のうち、注意の要る ${turned.ids.length} か所を提案に回しました。右の一覧で確かめてください。`);
        } else if (done.applied > 0) {
          doc.notify(`「${this.offer.client}」が ${done.applied} か所を${filling ? "記入" : "直"}しました。「元に戻す」1回で取り消せます。`);
        }
        const r = done.refused;
        // 断った知らせは人の操作と同じ文言なので、AI の直しだったと添えて出し直す
        if (r?.reason && !filling) doc.notify(`「${this.offer.client}」の直しは入れませんでした：${r.reason}`);
        const refused = r && { index: r.index + 1, code: r.code, next: (filling ? ISSUES[r.code] : r.reason ?? ISSUES[r.code]) ?? "直せませんでした。", ...(filling && r.reason && { reason: r.reason }), ...(r.count !== undefined && { count: r.count }) };
        return {
          applied: done.applied, ...ordered(done.order), ...(refused && { refused }),
          // 組み直しが何をしたか（行を足した・後ろを送った・似た書体で補った…）。字を入れ替えただけの直しは載せない
          ...(done.effects && { effects: done.effects.map((e) => ({ edit: e.index + 1, ...e.effect })) }),
          ...(turned && { proposed: turned.ids.length, caution: { index: turned.index + 1, reason: turned.reason, next: "注意の要る直しなので、そこから後は直さずに提案に回しました。人が反映するまで文書は変わりません。行方は tab_status の document.requests[0].edits です。" } }),
          ...(done.applied > 0 && { undo: "tab_undo で、この依頼の直しをまとめて取り消せます。" }),
        };
      }
      case "undo": {
        const doc = host.document();
        const last = this.last;
        if (doc?.ready && last?.kind === "proposal") {
          const withdrawn = await doc.withdraw(last.request);
          this.last = null;
          if (withdrawn === 0) throw refuse("changed", "その提案は、人がもう反映したか捨てました。反映した直しを戻すのは人の「元に戻す」です。");
          doc.notify(`「${this.offer.client}」が提案を取り下げました。`);
          return { withdrawn };
        }
        if (!doc?.ready || last?.kind !== "direct" || !(await doc.undo(last.revision))) {
          throw refuse("changed", "取り消せる直しがないか、あとで人か AI が直しています。人に「元に戻す」を頼んでください。");
        }
        this.last = null;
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
  const [mode, setMode] = useState<EditMode>("proposal");
  const [link, setLink] = useState<Link | null>(null);
  if (state === "ended") return null;
  if (state === "linked") {
    return (
      <div className="tab-bridge linked" role="status">
        <span>
          {mode === "direct" ? `「${offer.client}」が直接編集中` : `「${offer.client}」とつないでいます${mode === "proposal" ? "（直しは提案）" : ""}`}
          {save ? "（保存も任せる）" : ""}
        </span>
        {mode === "direct" && <button type="button" className="quiet" onClick={() => { if (link) link.mode = "proposal"; setMode("proposal"); }}>提案に戻す</button>}
        <button type="button" className="quiet" onClick={() => { link?.close(); setState("ended"); }}>切る</button>
      </div>
    );
  }
  return (
    <div className="tab-bridge" role="dialog" aria-label="AI をこのタブにつなぐ">
      <p>「{offer.client}」がこのタブにつなぎたいと言っています。</p>
      <p>合言葉 <strong className="tab-bridge-code">{offer.code}</strong>：AI が伝えた合言葉と同じときだけ、つないでください。</p>
      <p className="hint">つなぐと、AI はこのタブで、起動した人が許した PDF を開き、字を読めます。読んだ字は AI に渡ります。直し方と保存は、下で選んだとおりです。</p>
      <fieldset className="tab-bridge-mode">
        <legend>AI の直し</legend>
        <label className="option">
          <input type="radio" name="tab-bridge-mode" checked={mode === "proposal"} onChange={() => setMode("proposal")} />
          提案として出す（人が見て反映する）
        </label>
        <label className="option">
          <input type="radio" name="tab-bridge-mode" checked={mode === "direct"} onChange={() => setMode("direct")} />
          直接直す（1回の依頼は「元に戻す」1回で取り消せます）
        </label>
        <label className="option">
          <input type="radio" name="tab-bridge-mode" checked={mode === "off"} onChange={() => setMode("off")} />
          直させない（読むだけ）
        </label>
      </fieldset>
      <label className="option">
        <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
        保存も任せる（開いたファイルへの上書き）
      </label>
      <div className="tab-bridge-actions">
        <button type="button" className="primary" onClick={() => {
          setLink(new Link(offer, save, mode, host, () => setState("ended")));
          setState("linked");
        }}>つなぐ</button>
        <button type="button" className="quiet" onClick={() => setState("ended")}>つながない</button>
      </div>
    </div>
  );
}

/** 提案の一覧の1か所（EditSession の Proposal から、一覧に要るものだけ）：字の直しか、記入欄に入れること */
export type LedgerEntry = TextEntry | FieldEntry;

/** 記入欄に入れる提案：欄の名前（人に見せる名前があればそれ）、今の値（was）と入れる値（shown） */
export interface FieldEntry {
  readonly kind: "field";
  readonly id: number;
  readonly request: number;
  readonly by: string;
  /** 欄の最初の場所のページ（0 から）。欄がない・入れられなくなったなら null */
  readonly page: number | null;
  readonly name: string;
  readonly shown: string;
  readonly was: string;
  readonly found: boolean;
}

export interface TextEntry {
  readonly kind: "text";
  readonly id: number;
  readonly request: number;
  readonly by: string;
  readonly page: number;
  readonly find: string;
  readonly replace: string;
  /** find と replace の、頭と終わりの同じ字の数（見せるのは、その間の変わる所。前後は薄く添える） */
  readonly head: number;
  readonly tail: number;
  /** 今の文書で当たる所があるか（前の提案を当てた後でないと見つからない・字が変わった、なら false） */
  readonly found: boolean;
}

/** 反映が止まった理由を、人に */
const ACCEPT_ISSUES: Record<string, string> = {
  missing: "今の字には当たりませんでした（字が変わったか、同じ依頼の前の直しが先です）。",
  ambiguous: "同じ字がページにいくつもあり、どこか決められませんでした。",
  boundary: "字の途中（合字の途中など）に当たるため、反映できませんでした。",
  unwritable: "文書に書けない直しでした（行の終わりの空白だけ、など）。",
};

/**
 * つないだ AI の提案の一覧（docs/tab-bridge.md「提案」）。依頼ごとにまとめ、1か所ずつか依頼ごとに、反映する・捨てる。
 * 反映は AI の直接編集と同じ入口（人が選んで打ち替えたのと同じ判定）で、押した1回が1回の取り消しの単位
 */
export function ProposalLedger({ entries, accept, drop, go }: {
  entries: readonly LedgerEntry[];
  accept(ids: readonly number[]): Promise<AiEdited>;
  drop(ids: readonly number[]): Promise<number>;
  /** そのページを見せる */
  go(page: number): void;
}) {
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const requests = [...new Set(entries.map((e) => e.request))].map((r) => entries.filter((e) => e.request === r));
  const run = (task: () => Promise<unknown>) => {
    setBusy(true);
    setIssue(null);
    void task().finally(() => setBusy(false));
  };
  const apply = (ids: readonly number[]) => run(async () => {
    const r = await accept(ids);
    // 断った理由（"refused"）は上の帯にも出ている
    if (r.refused) setIssue((r.applied > 0 ? `${r.applied}か所を反映し、そこで止めました。` : "") + (r.refused.reason ?? ACCEPT_ISSUES[r.refused.code] ?? "反映できませんでした。"));
  });
  return (
    <aside className="proposal-ledger" aria-label="AI の提案">
      <h2>AI の提案 <span className="count">{entries.length}</span></h2>
      <p className="hint">反映するまで文書は変わりません。反映は「元に戻す」1回で戻せます。</p>
      {issue && <p className="issue" role="status">{issue}</p>}
      {requests.map((list) => (
        <section key={list[0]!.request} className="proposal-request" aria-label={`${list[0]!.by} の提案`}>
          <header>
            <span className="by">{list[0]!.by}</span>
            <button type="button" className="quiet" disabled={busy} onClick={() => apply(list.map((e) => e.id))}>すべて反映</button>
            <button type="button" className="quiet" disabled={busy} onClick={() => run(() => drop(list.map((e) => e.id)))}>すべて捨てる</button>
          </header>
          <ol>
            {list.map((e) => (
              <li key={e.id} data-proposal-entry={e.id} className={e.found ? undefined : "unplaced"}>
                {e.kind === "field" ? (
                  <button type="button" className="proposal-where" onClick={() => e.page !== null && go(e.page)} title={e.page !== null ? `${e.page + 1}ページを見る` : undefined}>
                    {e.page !== null && <span className="page">{e.page + 1}ページ</span>}
                    <span className="field">欄「{e.name}」</span>
                    {e.was && <del>{e.was}</del>}
                    {e.was && e.shown && <span className="arrow" aria-hidden="true">→</span>}
                    {e.shown ? <ins>{e.shown}</ins> : <span className="note">空にする</span>}
                    {!e.found && <span className="note">この欄には今は入れられません（欄がないか、入れられない値です）</span>}
                  </button>
                ) : (
                <button type="button" className="proposal-where" onClick={() => go(e.page)} title={`${e.page + 1}ページを見る`}>
                  <span className="page">{e.page + 1}ページ</span>
                  <span className="context">{e.find.slice(0, e.head)}</span>
                  {e.find.length > e.head + e.tail && <del>{e.find.slice(e.head, e.find.length - e.tail)}</del>}
                  {e.find.length > e.head + e.tail && e.replace.length > e.head + e.tail && <span className="arrow" aria-hidden="true">→</span>}
                  {e.replace.length > e.head + e.tail && <ins>{e.replace.slice(e.head, e.replace.length - e.tail)}</ins>}
                  <span className="context">{e.find.slice(e.find.length - e.tail)}</span>
                  {!e.found && <span className="note">今の字には当たりません（同じ依頼の前の直しの後に当たるか、字が変わりました）</span>}
                </button>
                )}
                <span className="proposal-actions">
                  <button type="button" disabled={busy || !e.found} onClick={() => apply([e.id])}>反映</button>
                  <button type="button" className="quiet" disabled={busy} onClick={() => run(() => drop([e.id]))}>捨てる</button>
                </span>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </aside>
  );
}
