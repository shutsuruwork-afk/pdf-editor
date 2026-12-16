/// <reference lib="webworker" />
import { recoverySlot, recoveryFingerprint, recoveryKey, deviceRecoveryKey, sealRecovery, openRecovery, type RecoverySecret, type RecoverySlot } from "./recovery-slot";
// 文書を持つ流れ（Web Worker）。文書の読み込み・字と行の解析・編集・書き出しを、すべてここで行う：どれも、大きな
// 文書・字や図形の多いページでは 0.1〜0.5 秒かかり、画面の流れで行うと、そのあいだ画面が固まる（入力にも応えない）。
// 編集の状態（EditSession）も、ここに置く。画面の流れ（client.ts）は、操作を送り、編集の状態とページの写しを受け取る。
import { DocumentEditor, PdfDocument, PdfError, createBlankPdf, caretPalette, loadPredefined, pageView, predefinedResources, sameViewLine, type CaretPalette, type EditableLine, type PageViewData, type TextSavePlan } from "@pdf-editor/core";
import { setOnMeasure, timed } from "../perf";
import { lineKey, samePosition } from "./lines";
import { canChangePaper, type DocInfo, type FromWorker, type LocalFontInfo, type PreparedSave, type SentView, type ToWorker } from "./protocol";
import { PageMarks } from "./page-marks";
import { PaperTransfer } from "./paper-transfer";
import { EditSession, type Snapshot } from "./session";
import { packSnapshot } from "./snapshot-update";
import { DisplayOutlines } from "./display-outlines";
import { findChunk } from "./find-pages";
import { copyMath,locatePaperMatch } from "@pdf-editor/core";

// 画面に見せる打鍵の見本だけ。正式な編集は EditSession がページ全体で行う。
import { typingPalette } from "./typing-palette";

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
const marks=new PageMarks();
const transfer=new PaperTransfer();
let password = "";
let candidate: { token: number; revision: number; plan: Extract<TextSavePlan, { status: "confirm" }> } | null = null;
/** 行った操作の番号（画面が送った順）と、いま行っている操作で、編集の状態を送ったか */
let seq = 0;
let published = false;
let lastPosted: Snapshot | null = null;
/**
 * 画面に送ったページの写しと、それを作ったページの編集器（PageEditor）。編集器が作り直されたら（文書・読み方・覚えた
 * 隙間が変わった。版が変わらないこともある）、写しは古い
 */
const sent = new Map<number, { editor: object; view: PageViewData; lines: ReadonlySet<number> }>();
/** 字形の輪郭の表（画面は、送った輪郭を番号で覚えている：同じ輪郭を送り直さない） */
const outlines = new DisplayOutlines();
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

import { hasAuthorSource, paperFrames } from "@pdf-editor/core";

function info(d: PdfDocument): DocInfo {
  let pages: DocInfo["pages"] = null;
  try {
    pages = paperFrames(d);
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
  }
  const security = d.security;
  return {
    version: d.version ?? null,
    ...(hasAuthorSource(d) && { authorSource: true }),
    pages,
    recovered: d.recovered,
    isEncrypted: d.isEncrypted,
    securityError: d.securityError ?? null,
    needsPassword: d.needsPassword,
    security: security ? { revisionNumber: security.revisionNumber, isOwner: security.isOwner } : null,
  };
}

/**
 * ページの今の写し（読めないページは null）。字は、映し（Snapshot.echo）で描く行と、キャレット（選択が1点）の行の
 * 字だけ：画面が字を使うのは映し（打った字を先に映す予測も：predict.ts）だけで、大きなページ（1万字）の字を編集の
 * たびに送ると、受け取るだけで画面が固まる
 */
function viewOf(index: number): PageViewData | null {
  const page = session!.page(index);
  if (!page) {
    sent.delete(index);
    return null;
  }
  const { echo, selection } = session!.getSnapshot();
  const fresh = echo?.page === index ? echo.fresh : null;
  const only = fresh ? page.lines.flatMap((l, i) => (fresh.has(lineKey(l)) ? [i] : [])) : [];
  const caret = selection?.page === index && samePosition(selection.anchor, selection.focus) ? selection.focus.line : -1;
  if (caret >= 0 && !only.includes(caret)) only.push(caret);
  const known = sent.get(index);
  // 同じ編集器の写しに、要る行の字が入っていれば、送り直さない
  if (known && known.editor === page && only.every((l) => known.lines.has(l))) return known.view;
  if (!session!.getSnapshot().readOnly && known?.editor !== page) {
    for (const run of page.text.runs) void outlines.prepare(run.font);
  }
  const view = timed("view", () => pageView(page, only, outlines));
  sent.set(index, { editor: page, view, lines: new Set(only) });
  return view;
}

/** キャレット（選択が1点）で打つ字の見本（画面が、打った字を先に映すのに使う）と、それを作った編集器・キャレット */
let pendingPalette: number | undefined;
let lastPalette: { editor: object; line: number; index: number; palette: CaretPalette | null } | null = null;
function paletteOf(snapshot: ReturnType<EditSession["getSnapshot"]>): ReturnType<typeof caretPalette> {
  const sel = snapshot.selection;
  if (!sel || !samePosition(sel.anchor, sel.focus)) return null;
  const page = session!.page(sel.page);
  if (!page) return null;
  const { line, index } = sel.focus;
  if (lastPalette?.editor === page && lastPalette.line === line && lastPalette.index === index) return lastPalette.palette;
  const palette = timed("palette", () => outlines.restrict(typingPalette(page, line, index, outlines, session!.editor.encoders)));
  lastPalette = { editor: page, line, index, palette };
  return palette;
}

// 書き出しの計算が往復を待つより短ければ、状態と一緒に渡す。送るのは新しい版ごとに1回。
// 大きい・時間のかかる・暗号化した文書は、従来どおり画面から頼まれてから書く。
const BUNDLE_LIMIT = 256 * 1024;
const BUNDLE_MS = 4; // 60 Hz の1こまの約1/4。重い書き出しで入力の答えを待たせない。
let cheap = false;
let written = 0;
function rewrite(): Uint8Array {
  const start = performance.now();
  const bytes = timed("rewrite", () => doc!.rewrite());
  cheap = !doc!.isEncrypted && !doc!.recovered && bytes.byteLength <= BUNDLE_LIMIT && performance.now() - start < BUNDLE_MS;
  return bytes;
}

function displayOf(revision: number): Uint8Array | undefined {
  if (revision === written) return;
  written = revision;
  if (!cheap) return;
  try {
    return rewrite();
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    // 先には渡せなかった。通常の書き出しを通して画面に理由を伝える。
    cheap = false;
    return;
  }
}

/**
 * 編集の状態が変わった：画面に送る。送った写しのうち古くなったものは、キャレット・映しのあるページなら今の写しを
 * 一緒に送り、ほかは古いと知らせる（画面が要るときに取り直す）
 */
function publish(): void {
  transfer.changed();
  marks.changed();
  const snapshot = session!.getSnapshot();
  if(candidate?.revision!==snapshot.revision)candidate=null;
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
  const display = displayOf(snapshot.revision);
  post({ type: "snapshot", ...packSnapshot(snapshot, lastPosted), views: out, stale, seq, display }, display ? [display.buffer] : []);
  lastPosted = snapshot;
  // A palette is a hint for a later key, never the edit itself. In a
  // burst, let queued commands consume the current state before preparing
  // another hint. Never consume outlines until we are sending the answer.
  if (pendingPalette !== undefined) scope.clearTimeout(pendingPalette);
  pendingPalette = undefined;
  const sendPalette = () => {
    pendingPalette = undefined;
    if (session?.getSnapshot() === snapshot) post({ type: "palette", seq, palette: paletteOf(snapshot) });
  };
  // 書き出しが別の依頼で来る版では、次の字を試す組版でその依頼をふさがない。
  // 待つのは予測の見本だけ。実際の編集とその答えは先に通る。
  if (snapshot.echo && snapshot.selection) pendingPalette = scope.setTimeout(sendPalette, display ? 0 : 16);
  else sendPalette();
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

/**
 * 最初の1字の編集を待たせないための下ごしらえ：はじめて通る処理（読み込み・行の推定・段落の組み直し・書き戻し・確かめ）
 * は、2度目以降の2〜3倍かかる（手紙で 1字目 61ms、2字目から 21〜28ms）。編集を始めて手が空いたら、小さな見本の文書
 * （利用者の文書とは別のもの）で何度か編集して、処理を温めておく。利用者の文書・編集の状態には触れない
 */
const WARM_AFTER = 300;
function warmUp(): void {
  const lines = ["Warm up the editor so that the first character", "typed into a paragraph shows at once, as the", "rest of the typing does."];
  const text = lines.map((l, i) => `BT /F1 11 Tf 72 ${700 - 14 * i} Td (${l}) Tj ET`).join("\n");
  const content = `${text}\n0 0 1 rg 72 600 200 1 re f`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.7\n";
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  try {
    const editor = new DocumentEditor(PdfDocument.load(Uint8Array.from(pdf, (c) => c.charCodeAt(0))));
    for (let k = 0; k < 3; k++) {
      const page = editor.page(0);
      const r = page.edit({ line: 0, index: 0 }, { line: 0, index: 0 }, "m");
      pageView(editor.page(0), [0, 1, 2]);
      if (!r.changed) break;
    }
    editor.undo();
    editor.page(0);
  } catch {
    // 下ごしらえが失敗しても、編集には関わらない
  }
}

/**
 * 手が空いたときの下ごしらえ（core の DocumentEditor.prepare）：まだ読んでいないページの、使っているコードを1ページずつ
 * 読む。書体にない字を打った1字目で、すべてのページを読む時間（166 ページの文書で 0.8 秒）を待たせない。画面からの
 * 頼みごとが IDLE ms ないときだけ、1ページ読んでは流れを返す（打鍵が来れば、そのページを読み終えたところで答える）
 */
const IDLE = 1000;
let lastMessage = 0;
let preparing = false;
function prepareWhenIdle(): void {
  if (preparing || !session) return;
  preparing = true;
  const step = () => {
    const wait = lastMessage + IDLE - performance.now();
    if (wait > 0) {
      setTimeout(step, wait);
      return;
    }
    let more = false;
    try {
      more = session?.editor.prepare() ?? false;
    } catch {
      // 下ごしらえが失敗しても、編集には関わらない（字形を足すときに、同じ読み方をもう一度する）
      more = false;
    }
    if (more) setTimeout(step, 0);
    else preparing = false;
  };
  setTimeout(step, IDLE);
}

/**
 * 画面が送った EditSession の操作（届いた順）。書体にない字の字形を取り寄せている間（EditSession.busy）は行わずに
 * 溜め、やり直しが済んでから順に行う：先に後の字を入れると、取り寄せた後のやり直しが、版が進んだために捨てられ、
 * 打った字が黙って消える。待っている操作の答え（snapshot・ack）は、やり直しの後に送る
 */
type FindLocation = Extract<ToWorker, { type: "findLocation" }>;
type PlaceProof = {
  readonly key: string;
  readonly boxes: ReturnType<typeof locatePaperMatch>["boxes"];
};
type OrderedAction = Extract<ToWorker, { type: "call" }> |
  { readonly type: "selectPaper"; readonly request: FindLocation; readonly proof?: PlaceProof };
const calls: OrderedAction[] = [];

function runCalls(): void {
  if (!session) {
    // 編集の状態がない（まだ始めていない）：行うものはない。答えだけ返す
    for (const m of calls.splice(0)) {
      if (m.type === "call") post({ type: "ack", seq: (seq = m.seq) });
      else fail(m.request.id, new Error("まだ編集の準備ができていません。"));
    }
    return;
  }
  const s = session;
  while (calls.length > 0 && !s.busy) {
    const m = calls.shift()!;
    if (m.type === "selectPaper") {
      findLocation(m.request, m.proof);
      continue;
    }
    seq = m.seq;
    published = false;
    if (canChangePaper(m.method)) candidate = null;
    (s[m.method] as (...args: unknown[]) => void).apply(s, m.args);
    if (s.busy) return void waitFor(s);
    if (!published || canChangePaper(m.method)) post({ type: "ack", seq });
  }
}

/** 取り寄せが済む（やり直す・知らせる）のを待って、その操作の答えを送り、溜めた操作を続ける */
function waitFor(s: EditSession): void {
  const settle = () => {
    if (session !== s) return;
    if (s.busy) return waitFor(s);
    post({ type: "ack", seq });
    runCalls();
  };
  void s.busy!.then(settle, settle);
}

const reply = (id: number, value: unknown, transfer: Transferable[] = []) => post({ type: "reply", id, value }, transfer);
const fail = (id: number, e: unknown) => post({ type: "reply", id, value: null, error: e instanceof Error ? e.message : String(e) });

const sameBox = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((n, i) => n === b[i]);

// A search-place proof is created only while this exact source edition is
// still available. Only a unique match at unchanged paper coordinates can
// carry a plain selection through earlier editing; no replacement authority
// or irreversible action is ever carried to the new edition.
function proveSearchPlace(m: FindLocation): PlaceProof | undefined {
  const s = session;
  if (!s || !m.keepPlace || s.getSnapshot().revision !== m.revision) return;
  try {
    const page = s.editor.doc.getPages()[m.hit.page]?.ref;
    const only = findChunk(s.editor, m.hit.page, m.query, 2);
    const hit = only.matches[0];
    if (!page || only.total !== 1 || !hit || hit.from !== m.hit.from || hit.to !== m.hit.to || !sameBox(hit.box, m.hit.box)) return;
    const old = locatePaperMatch(s.editor, hit, m.query, true);
    if (old.writable && old.selection && old.boxes.length > 0) return { key: page.num + ":" + page.gen, boxes: old.boxes };
  } catch {
    // The strict revision-bound path may still answer a normal selection.
  }
}

function findLocation(m: FindLocation, proof?: PlaceProof): void {
  try {
    const s = session;
    if (!s) throw Error("まだ編集の準備ができていません。");
    const revision = s.getSnapshot().revision;
    const stale = () => new Error("文書の版が変わりました。検索し直してください。");
    let hit = m.hit;
    if (revision !== m.revision) {
      if (!proof || !m.select) throw stale();
      const page = s.editor.doc.getPages()[hit.page]?.ref;
      if (!page || page.num + ":" + page.gen !== proof.key) throw stale();
      const only = findChunk(s.editor, hit.page, m.query, 2);
      const matched = only.matches[0];
      if (only.total !== 1 || !matched || !sameBox(matched.box, hit.box)) throw stale();
      hit = matched;
    }
    const found = locatePaperMatch(s.editor, hit, m.query, m.select);
    if (revision !== m.revision && (!found.writable || !found.selection || found.boxes.length !== proof!.boxes.length ||
        !found.boxes.every((box, i) => sameBox(box, proof!.boxes[i]!)))) throw stale();
    if (m.select && found.selection && found.writable) s.pickMatch(hit.page, found.selection.from, found.selection.to);
    reply(m.id, { revision, boxes: found.boxes, writable: found.writable, selection: m.select && found.selection ?
      { page: hit.page, anchor: found.selection.from, focus: found.selection.to } : undefined });
  } catch (e) { fail(m.id, e); }
}

type Armed = { slot:RecoverySlot; secret:RecoverySecret; fingerprint:Uint8Array<ArrayBuffer>; owner:EditSession; timer?:ReturnType<typeof setTimeout> };
let recovery:Armed|undefined;
let recoveryTicket=0;
let lastRecoveryStatus:string|undefined;
function recoveryStatus(state: "waiting"|"ready"|"unavailable") {
  if(state===lastRecoveryStatus)return;
  lastRecoveryStatus=state;
  post({type:"recoveryStatus",state});
}
function scheduleRecovery(): void {
  const r=recovery;
  if(!r)return;
  clearTimeout(r.timer);
  const rev=r.owner.getSnapshot().revision;
  if(!r.owner.getSnapshot().dirty || r.slot.hasPacket)return;
  const stamp=r.slot.stamp;
  r.timer=setTimeout(()=>{
    if(recovery!==r || r.slot.stamp!==stamp || r.owner.getSnapshot().revision!==rev)return;
    try {
      const p=timed("recovery-prepare",()=>r.owner.prepareSave(""));
      if(p.status!=="ready"){recoveryStatus("unavailable");return;}
      void sealRecovery(p.bytes as Uint8Array<ArrayBuffer>,r.fingerprint,r.secret).then(packet=>{
        if(recovery!==r || r.owner.getSnapshot().revision!==rev)return;
        if(r.slot.writeIfCurrent(stamp,packet))recoveryStatus("ready");
      }).catch(()=>{if(recovery===r && r.slot.stamp===stamp)recoveryStatus("unavailable");});
    }catch{recoveryStatus("unavailable");}
  },650);
}

scope.onmessage = (event: MessageEvent<ToWorker>) => {
  const m = event.data;
  lastMessage = performance.now();
  // 編集・取り消しで覚えたコードが捨てられたら、また手の空いたときに読む
  if (session) prepareWhenIdle();
  switch (m.type) {
    case "recoveryEnable": {
      const owner=session,d=doc,ticket=++recoveryTicket;
      if(recovery||!owner||!d||owner.getSnapshot().readOnly||d.isEncrypted||d.recovered||d.data.length>32*1024*1024||info(d).authorSource)
        return fail(m.id,new Error("このPDFには復旧用コピーを作れません。"));
      void (async ()=>{
        const [secret,fingerprint]=await Promise.all([m.passphrase ? recoveryKey(m.passphrase) : deviceRecoveryKey(true),recoveryFingerprint(d.data as Uint8Array<ArrayBuffer>)]);
        const slot=await recoverySlot();
        try{
          if(ticket!==recoveryTicket||session!==owner||doc!==d||slot.hasPacket)
            throw new Error("別の復旧用コピーが残っています。先に確認するか破棄してください。");
          const r:Armed={slot,secret,fingerprint,owner};
          recovery=r;lastRecoveryStatus=undefined;
          owner.recoveryBarrier={
            present:()=>slot.hasPacket,
            invalidate:()=>{
              if(slot.hasPacket)timed("recovery-invalidate",()=>slot.invalidate());
              else slot.invalidate();
              recoveryStatus("waiting");
            },
          };
          scheduleRecovery();
          reply(m.id,true);
        }catch(e){slot.close();throw e;}
      })().catch(e=>fail(m.id,e));
      return;
    }
    case "recoveryDisable": {
      recoveryTicket++;
      try{
        if(recovery){
          const r=recovery;
          r.slot.invalidate();r.slot.close();
          clearTimeout(r.timer);r.owner.recoveryBarrier=undefined;recovery=undefined;
        }
        reply(m.id,true);
      }catch{fail(m.id,new Error("復旧用コピーを消せませんでした。"));}
      return;
    }
    case "recoveryRead":
    case "recoveryDiscard": {
      void (async ()=>{
        const slot=await recoverySlot();
        try{
          if(m.type==="recoveryDiscard"){slot.invalidate();reply(m.id,true);return;}
          const packet=slot.read();
          if(!packet){reply(m.id,null);return;}
          const data=await openRecovery(packet,await recoveryFingerprint(m.source),m.passphrase);
          reply(m.id,data,[data.buffer]);
        }finally{slot.close();}
      })().catch(()=>fail(m.id,new Error("復旧用コピー、元のPDF、または合言葉を確認できません。")));
      return;
    }
    case "findPaper": {
      try {
        if (!session || session.getSnapshot().revision !== m.revision) throw Error("文書の版が変わりました。");
        reply(m.id, findChunk(session.editor, m.page, m.query, m.limit));
      } catch (e) { fail(m.id, e); }
      return;
    }
    case "findLocation": {
      // A highlight does not move the real selection; an explicit selection does.
      // Resolve its source edition at the same ordered boundary as a paper click.
      if (m.select) {
        const proof = session?.busy || calls.length > 0 ? proveSearchPlace(m) : undefined;
        calls.push({ type: "selectPaper", request: m, proof });
        runCalls();
      } else findLocation(m);
      return;
    }
    case "cancelFindSelection": {
      const i = calls.findIndex(x => x.type === "selectPaper" && x.request.id === m.id);
      if (i >= 0) {
        calls.splice(i, 1);
        fail(m.id, new Error("検索選択を取り消しました。"));
      }
      return;
    }
    case "pageMarks": {
      if(!session)return fail(m.id,new Error("PDFを開き直してください。"));
      if(m.command.action==="prepare")transfer.close();
      marks.run(session,m.command).then(
        v=>reply(m.id,v,v?[v.before.buffer,v.after.buffer]:[]),
        e=>fail(m.id,e),
      );
      return;
    }
    case "paperTransfer": {
      if (!session) return fail(m.id,new Error("文書を開き直してください。"));
      if(m.command.action==="issue")marks.close();
      transfer.run(session,m.command).then(
        v=>reply(m.id,v,v && "before" in v ? [v.before.buffer,v.after.buffer]:[]),
        e=>fail(m.id,e),
      );
      return;
    }
    case "blank": {
      const bytes = createBlankPdf();
      reply(m.id, bytes, [bytes.buffer]);
      return;
    }
    case "load": {
      transfer.close();marks.close();
      if (m.localFonts) installLocalFonts();
      try {
        doc = PdfDocument.load(m.data);
        password="";candidate=null;
        reply(m.id, info(doc));
      } catch (e) {
        if (!(e instanceof PdfError)) throw e;
        fail(m.id, e);
      }
      return;
    }
    case "unlock": {
      const ok = doc!.unlock(m.password);
      if(ok)password=m.password;
      reply(m.id, { ok, info: info(doc!) });
      return;
    }
    case "start": {
      transfer.close();marks.close();
      similar = m.similar;
      const d = doc!;
      loadPredefined(predefinedResources(d)).then(
        () => {
          try { session = new EditSession(d, outlines.forDisplay); }
          catch { return fail(m.id,new Error("この文書の編集条件を確認できませんでした。")); }
          session.similar = similar;
          session.subscribe(() => { publish(); scheduleRecovery(); });
          reply(m.id, session.getSnapshot());
          setTimeout(warmUp, WARM_AFTER);
          prepareWhenIdle();
        },
        (e: unknown) => fail(m.id, e),
      );
      return;
    }
    case "cancelSave": {
      if (candidate?.token === m.token) candidate = null;
      return;
    }
    case "save": {
      if (session?.busy || calls.length) {
        candidate = null;
        return fail(m.id, new Error("入力の処理中だったため、まだ保存していません。入力を確認して、もう一度保存してください。"));
      }
      const previous = candidate;
      candidate = null;
      if (!session) return fail(m.id, new Error("まだ編集の準備ができていません。"));
      const revision = session.editor.revision;
      const answer = (value: PreparedSave) => reply(m.id, value, value.status === "ready" ? [value.data.buffer] : []);
      if (m.accept !== undefined) {
        if (!previous || previous.token !== m.accept || revision !== previous.revision) {
          return fail(m.id, new Error("確認した版が変わりました。もう一度保存してください。"));
        }
        const { plan } = previous;
        return answer({ status: "ready", revision, audit: plan.audit, removed: plan.removed.length, data: plan.acceptNotices() });
      }
      try {
        const plan = session.prepareSave(password);
        const audit = plan.audit;
        if (plan.status === "blocked") return answer({ status: "blocked", revision, audit, removed: 0 });
        const removed = plan.removed.length;
        if (plan.status === "confirm") {
          candidate = { token: m.id, revision, plan };
          return answer({ status: "confirm", revision, audit, removed, token: m.id });
        }
        return answer({ status: "ready", revision, audit, removed, data: plan.bytes });
      } catch (e) {
        fail(m.id, e);
      }
      return;
    }
    case "render": {
      try {
        const started = performance.now();
        const data = rewrite();
        const writeMs = performance.now() - started;
        const revision = session?.getSnapshot().revision ?? 0;
        reply(m.id, { data, writeMs, revision, sameTree: revision === 0 && !doc!.recovered }, [data.buffer]);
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
    case "mathCopy": {
      const snap = session?.getSnapshot();
      const sel = snap?.selection;
      const r = m.range;
      if (!session || snap?.revision !== m.revision || r.kind === "text" &&
          (!sel || sel.page !== m.page || !samePosition(sel.anchor, r.anchor) || !samePosition(sel.focus, r.focus))) {
        reply(m.id, { status: "unavailable", reason: "selection" });
        return;
      }
      try {
        reply(m.id, copyMath(session.editor, m.page, r));
      } catch (e) {
        fail(m.id, e);
      }
      return;
    }
    case "similar": {
      similar = m.value;
      if (session) session.similar = m.value;
      return;
    }
    case "rendered": {
      session?.rendered(m.page, m.revision);
      return;
    }
    case "call": {
      calls.push(m);
      runCalls();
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
