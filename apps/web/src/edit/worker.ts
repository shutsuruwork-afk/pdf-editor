/// <reference lib="webworker" />
// 文書を持つ流れ（Web Worker）。文書の読み込み・字と行の解析・編集・書き出しを、すべてここで行う：どれも、大きな
// 文書・字や図形の多いページでは 0.1〜0.5 秒かかり、画面の流れで行うと、そのあいだ画面が固まる（入力にも応えない）。
// 編集の状態（EditSession）も、ここに置く。画面の流れ（client.ts）は、操作を送り、編集の状態とページの写しを受け取る。
import { OutlineTable, PdfDocument, PdfError, loadPredefined, pageView, predefinedResources, sameViewLine, type EditableLine, type PageViewData } from "@pdf-editor/core";
import { setOnMeasure, timed } from "../perf";
import { lineKey } from "./lines";
import type { DocInfo, FromWorker, LocalFontInfo, SentView, ToWorker } from "./protocol";
import { EditSession } from "./session";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const post = (message: FromWorker, transfer: Transferable[] = []) => scope.postMessage(message, transfer);

// 計測の印は、画面の流れにも写す（時刻は、両方に共通の、エポックからの ms で送る）
setOnMeasure((name, start, end) => {
  performance.measure(name, { start, end });
  post({ type: "measure", name, start: start + performance.timeOrigin, end: end + performance.timeOrigin });
});

let doc: PdfDocument | null = null;
let session: EditSession | null = null;
let similar = true;
/** 行った操作の番号（画面が送った順）と、いま行っている操作で、編集の状態を送ったか */
let seq = 0;
let published = false;
/**
 * 画面に送ったページの写しと、それを作ったページの編集器（PageEditor）。編集器が作り直されたら（文書・読み方・覚えた
 * 隙間が変わった。版が変わらないこともある）、写しは古い
 */
const sent = new Map<number, { editor: object; view: PageViewData; lines: ReadonlySet<number> }>();
/** 字形の輪郭の表（画面は、送った輪郭を番号で覚えている：同じ輪郭を送り直さない） */
const outlines = new OutlineTable();
/** ページごとに、画面に最後に送った写しの行と版（次の写しは、その行との違いで送る） */
const delivered = new Map<number, { version: number; lines: readonly EditableLine[] }>();
let versions = 0;

/** 写しを、前に送った写しとの違いにして送る形にする（full なら、すべての行） */
function deliver(view: PageViewData, full = false): SentView {
  const before = full ? undefined : delivered.get(view.index);
  const version = ++versions;
  delivered.set(view.index, { version, lines: view.lines });
  if (!before) return { ...view, version, base: null };
  const keyOf = (l: EditableLine) => `${l.baseline}|${l.stops[0]}|${l.stops[l.stops.length - 1]}|${l.line.text}`;
  const old = new Map<string, number[]>();
  before.lines.forEach((l, i) => {
    const k = keyOf(l);
    const list = old.get(k);
    if (list) list.push(i);
    else old.set(k, [i]);
  });
  const lines = view.lines.map((l) => {
    const list = old.get(keyOf(l));
    const at = list?.findIndex((i) => sameViewLine(before.lines[i]!, l)) ?? -1;
    if (at < 0) return l;
    return list!.splice(at, 1)[0]!;
  });
  return { ...view, lines, version, base: before.version };
}

function info(d: PdfDocument): DocInfo {
  let pages: DocInfo["pages"] = null;
  try {
    pages = d.getPages().map((p) => ({ ref: p.ref ? { num: p.ref.num, gen: p.ref.gen } : null }));
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
  }
  const security = d.security;
  return {
    version: d.version ?? null,
    pages,
    recovered: d.recovered,
    isEncrypted: d.isEncrypted,
    securityError: d.securityError ?? null,
    needsPassword: d.needsPassword,
    security: security ? { revisionNumber: security.revisionNumber, isOwner: security.isOwner } : null,
  };
}

/**
 * ページの今の写し（読めないページは null）。字は、映し（Snapshot.echo）で描く行の字だけ：画面が字を使うのは
 * 映しだけで、大きなページ（1万字）の字を編集のたびに送ると、受け取るだけで画面が固まる
 */
function viewOf(index: number): PageViewData | null {
  const page = session!.page(index);
  if (!page) {
    sent.delete(index);
    return null;
  }
  const echo = session!.getSnapshot().echo;
  const fresh = echo?.page === index ? echo.fresh : null;
  const only = fresh ? page.lines.flatMap((l, i) => (fresh.has(lineKey(l)) ? [i] : [])) : [];
  const known = sent.get(index);
  // 同じ編集器の写しに、要る行の字が入っていれば、送り直さない
  if (known && known.editor === page && only.every((l) => known.lines.has(l))) return known.view;
  const view = timed("view", () => pageView(page, only, outlines));
  sent.set(index, { editor: page, view, lines: new Set(only) });
  return view;
}

/**
 * 編集の状態が変わった：画面に送る。送った写しのうち古くなったものは、キャレット・映しのあるページなら今の写しを
 * 一緒に送り、ほかは古いと知らせる（画面が要るときに取り直す）
 */
function publish(): void {
  const snapshot = session!.getSnapshot();
  const interest = new Set([snapshot.selection?.page, snapshot.ghost?.page, snapshot.echo?.page].filter((p): p is number => p !== undefined));
  const out: SentView[] = [];
  const stale: number[] = [];
  for (const [index, known] of [...sent]) {
    if (session!.editor.peek(index) === known.editor) continue;
    if (interest.has(index)) continue;
    stale.push(index);
    sent.delete(index);
  }
  for (const index of interest) {
    const before = sent.get(index)?.view;
    const view = viewOf(index);
    if (view && view !== before) out.push(deliver(view));
    else if (!view && before) stale.push(index);
  }
  published = true;
  post({ type: "snapshot", snapshot, views: out, stale, seq });
}

// パソコンのフォント（Local Font Access）は画面の流れにしかない：画面に問い合わせる形を、ここの queryLocalFonts に置く
// （EditSession は、ここでも画面の流れと同じに呼ぶ）
let asked = 0;
const waiting = new Map<number, (value: unknown) => void>();
function ask<T>(message: (id: number) => FromWorker): Promise<T> {
  const id = ++asked;
  return new Promise<T>((resolve) => {
    waiting.set(id, resolve as (value: unknown) => void);
    post(message(id));
  });
}
function installLocalFonts(): void {
  (globalThis as { queryLocalFonts?: unknown }).queryLocalFonts = async (options?: { postscriptNames?: string[] }) => {
    const fonts = await ask<readonly LocalFontInfo[] | null>((id) => ({ type: "localFonts", id, postscriptNames: options?.postscriptNames ?? null }));
    if (!fonts) throw new Error("the fonts on this computer cannot be read");
    return fonts.map((f) => ({
      postscriptName: f.postscriptName,
      fullName: f.fullName,
      family: f.family,
      blob: async () => {
        const data = await ask<ArrayBuffer | null>((id) => ({ type: "localFontData", id, index: f.index }));
        if (!data) throw new Error("the font cannot be read");
        return new Blob([data]);
      },
    }));
  };
}

const reply = (id: number, value: unknown, transfer: Transferable[] = []) => post({ type: "reply", id, value }, transfer);
const fail = (id: number, e: unknown) => post({ type: "reply", id, value: null, error: e instanceof Error ? e.message : String(e) });

scope.onmessage = (event: MessageEvent<ToWorker>) => {
  const m = event.data;
  switch (m.type) {
    case "load": {
      if (m.localFonts) installLocalFonts();
      try {
        doc = PdfDocument.load(m.data);
        reply(m.id, info(doc));
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        fail(m.id, e);
      }
      return;
    }
    case "unlock": {
      const ok = doc!.unlock(m.password);
      reply(m.id, { ok, info: info(doc!) });
      return;
    }
    case "start": {
      similar = m.similar;
      const d = doc!;
      loadPredefined(predefinedResources(d)).then(
        () => {
          session = new EditSession(d);
          session.similar = similar;
          session.subscribe(publish);
          reply(m.id, session.getSnapshot());
        },
        (e: unknown) => fail(m.id, e),
      );
      return;
    }
    case "render": {
      try {
        const data = timed("rewrite", () => doc!.rewrite());
        reply(m.id, { data, revision: session?.getSnapshot().revision ?? 0 }, [data.buffer]);
      } catch (e) {
        // 書き出せない文書（カタログがないなど）は、描くものもない
        if (!(e instanceof PdfError)) throw e;
        fail(m.id, e);
      }
      return;
    }
    case "page": {
      if (!session) return;
      const view = viewOf(m.index);
      post({ type: "view", index: m.index, view: view && deliver(view, m.full) });
      return;
    }
    case "similar": {
      similar = m.value;
      if (session) session.similar = m.value;
      return;
    }
    case "call": {
      seq = m.seq;
      published = false;
      if (session) (session[m.method] as (...args: unknown[]) => void).apply(session, m.args);
      if (!published) post({ type: "ack", seq });
      return;
    }
    case "localFonts":
    case "localFontData": {
      const resolve = waiting.get(m.id);
      waiting.delete(m.id);
      resolve?.(m.type === "localFonts" ? m.fonts : m.data);
      return;
    }
  }
};
