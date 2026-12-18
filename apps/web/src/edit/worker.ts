/// <reference lib="webworker" />
// 文書を持つ流れ（Web Worker）。文書の読み込み・字と行の解析・編集・書き出しを、すべてここで行う：どれも、大きな
// 文書・字や図形の多いページでは 0.1〜0.5 秒かかり、画面の流れで行うと、そのあいだ画面が固まる（入力にも応えない）。
// 編集の状態（EditSession）も、ここに置く。画面の流れ（client.ts）は、操作を送り、編集の状態とページの写しを受け取る。
import { DocumentEditor, OutlineTable, PdfDocument, PdfError, caretPalette, linePoint, loadPredefined, pageView, paragraphIndex, predefinedResources, sameViewLine, type CaretPalette, type EditableLine, type SimilarFit, type SimilarFontFile, type SimilarSamples } from "@pdf-editor/core";
import { setOnMeasure, timed, timedAsync } from "../perf";
import { saveFingerprint } from "../save-fingerprint";
import { deviceRecoveryKey, openRecovery, recoveryFingerprint, recoveryLimit, recoverySlot, sealRecovery, type RecoverySecret, type RecoverySlot } from "./recovery-slot";
import { lineKey, samePosition } from "./lines";
import { canChangePaper, type AiEdit, type AiEdited, type DocInfo, type FromWorker, type LocalFontInfo, type RecoveryState, type Rendered, type SentView, type ToWorker, type ViewData } from "./protocol";
import { surface } from "./text-only";
import type { FitAnswer, FitRequest } from "./similar-worker";
import { EditSession } from "./session";
import { copyMath } from "@pdf-editor/core";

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
let originalHash: Promise<Uint8Array> | undefined;
let session: EditSession | null = null;
let similar = true;
/** 行った操作の番号（画面が送った順）と、いま行っている操作で、編集の状態を送ったか */
let seq = 0;
let published = false;
/**
 * 画面に送ったページの写しと、それを作ったページの編集器（PageEditor）。編集器が作り直されたら（文書・読み方・覚えた
 * 隙間が変わった。版が変わらないこともある）、写しは古い
 */
const sent = new Map<number, { editor: object; view: ViewData; lines: ReadonlySet<number> }>();
/** 字形の輪郭の表（画面は、送った輪郭を番号で覚えている：同じ輪郭を送り直さない） */
const outlines = new OutlineTable();
/** ページごとに、画面に最後に送った写しの行と版（次の写しは、その行との違いで送る） */
const delivered = new Map<number, { version: number; lines: readonly EditableLine[] }>();
let versions = 0;

/** 写しを、前に送った写しとの違いにして送る形にする（full なら、すべての行） */
function deliver(view: ViewData, full = false): SentView {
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

import { hasAuthorSource } from "@pdf-editor/core";

/**
 * 文書の今のページ（ページ木の順）と、それぞれが、元のページの何枚目か。編集を始める前は、どれも元のページ。
 * ページ木が読めなければ null
 */
function pagesOf(d: PdfDocument): DocInfo["pages"] {
  try {
    const refs = d.getPages().map((p) => (p.ref ? { num: p.ref.num, gen: p.ref.gen } : null));
    const sheets = session?.editor.documentPages();
    // （編集器の数えたページと、ページ木のページは、同じ並び：編集器が、続きのページをページ木に足す）
    if (sheets && sheets.length === refs.length) return refs.map((ref, i) => ({ ref, ...sheets[i]! }));
    return refs.map((ref, page) => ({ ref, page, sheet: 0 }));
  } catch (e) {
    if (!(e instanceof PdfError)) throw e;
    return null;
  }
}

function info(d: PdfDocument): DocInfo {
  const pages = pagesOf(d);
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
 * ページの今の写し（読めないページは null）。字は、映し（Snapshot.echo）で描く行と、キャレット（選択が1点）の行と、
 * 字だけの続きのページの行の字だけ：画面が字を使うのは映し（打った字を先に映す予測も：predict.ts）だけで、大きなページ（1万字）の字を編集の
 * たびに送ると、受け取るだけで画面が固まる
 */
function viewOf(index: number): ViewData | null {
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
  // 同じ段落の次の行：打った語が折り返すとき、画面がその行へ移して映す（predict.ts の wrapToNext）
  const para = caret >= 0 ? paragraphIndex(page.paragraphs, caret) : -1;
  if (para >= 0 && paragraphIndex(page.paragraphs, caret + 1) === para && !only.includes(caret + 1)) only.push(caret + 1);
  // 字だけの続きのページ（ViewSheets.plain）の行：画面は、描き直しが届くまで、そのページを、行の字形から描く
  const sheets = page.sheets();
  if (sheets?.plain.some((x) => x)) {
    const have = new Set(only);
    sheets.lines.forEach((k, i) => {
      if (k > 0 && sheets.plain[k] && !have.has(i)) only.push(i);
    });
  }
  const known = sent.get(index);
  // 同じ編集器の写しに、要る行の字が入っていれば、送り直さない
  if (known && known.editor === page && only.every((l) => known.lines.has(l))) return known.view;
  // 映しの字を確かめて描けるか（text-only.ts）も、写しと一緒に決める（画面の流れで core の字を読まない）
  const view = timed("view", (): ViewData => ({ ...pageView(page, only, outlines), surface: surface(page, only) }));
  sent.set(index, { editor: page, view, lines: new Set(only) });
  return view;
}

/**
 * 似た書体の候補を手本に合わせる計算を、手伝いの worker（similar-worker.ts）に頼む（EditSession.fitAhead）。手伝いは、
 * 開いて少し後（warmUp と一緒）に起こしておく（スクリプトの読み込みを、頼むときに待たない）。起こせない・壊れたら
 * undefined（文書の worker が、書体にない字の1字目で合わせる）
 */
let fitter: { worker: Worker; next: number; waiting: Map<number, (fit: SimilarFit | null | undefined) => void> } | null = null;
/** 手伝いの worker（なければ起こす。起こせなければ null） */
function fitterOf(): NonNullable<typeof fitter> | null {
  if (fitter) return fitter;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./similar-worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
  const f = (fitter = { worker, next: 0, waiting: new Map<number, (fit: SimilarFit | null | undefined) => void>() });
  worker.onmessage = (e: MessageEvent<FitAnswer>) => {
    f.waiting.get(e.data.id)?.(e.data.fit);
    f.waiting.delete(e.data.id);
  };
  worker.onerror = worker.onmessageerror = () => {
    for (const done of f.waiting.values()) done(undefined);
    f.waiting.clear();
    worker.terminate();
    if (fitter === f) fitter = null;
  };
  return f;
}
function fitAhead(samples: SimilarSamples, fonts: readonly SimilarFontFile[]): Promise<SimilarFit | null | undefined> {
  const f = fitterOf();
  if (!f) return Promise.resolve(undefined);
  const id = ++f.next;
  return new Promise((resolve) => {
    f.waiting.set(id, resolve);
    f.worker.postMessage({ id, samples, fonts } satisfies FitRequest);
  });
}

/** キャレット（選択が1点）で打つ字の見本（画面が、打った字を先に映すのに使う）と、それを作った編集器・キャレット */
let lastPalette: { editor: object; line: number; index: number; palette: CaretPalette | null } | null = null;
function paletteOf(snapshot: ReturnType<EditSession["getSnapshot"]>): ReturnType<typeof caretPalette> {
  const sel = snapshot.selection;
  if (!sel || !samePosition(sel.anchor, sel.focus)) return null;
  const page = session!.page(sel.page);
  if (!page) return null;
  const { line, index } = sel.focus;
  if (lastPalette?.editor === page && lastPalette.line === line && lastPalette.index === index) return lastPalette.palette;
  const palette = timed("palette", () => typingPalette(page, line, index, outlines, session!.editor.encoders));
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
  offerRecovery(bytes);
  return bytes;
}

/**
 * 復旧用コピー（docs/recovery.md）。有効にした文書だけ：版が変わったら、前のコピーを編集の前に消し（EditSession の
 * recoveryBarrier）、手が止まったら今の版を暗号にして残す。残すバイト列は保存と同じ書き直し（rewrite）：画面を描くための
 * 書き出しがその版で済んでいれば、それを写して使う（同じ版を書き直さない：worker を余計に止めない）。
 */
type Armed = { slot: RecoverySlot; secret: RecoverySecret; fingerprint: Uint8Array<ArrayBuffer>; owner: EditSession; timer?: ReturnType<typeof setTimeout> };
let recovery: Armed | undefined;
let recoveryTicket = 0;
let lastRecoveryStatus: RecoveryState | undefined;
/** 手が止まってから残すまで（ms） */
const RECOVERY_IDLE = 650;
function recoveryStatus(state: RecoveryState): void {
  if (state === lastRecoveryStatus) return;
  lastRecoveryStatus = state;
  post({ type: "recoveryStatus", state });
}
/**
 * 今の版の書き直しを、手が止まったときの復旧用コピーのために写しておく（画面へ渡すと手放すため）。打つたびには
 * 暗号にも書き込みもしない：打っているあいだ worker を止めない
 */
let offered: { revision: number; bytes: Uint8Array<ArrayBuffer> } | undefined;
function offerRecovery(bytes: Uint8Array): void {
  const r = recovery;
  offered = r && !r.slot.hasPacket && r.owner.getSnapshot().dirty ? { revision: r.owner.getSnapshot().revision, bytes: bytes.slice() as Uint8Array<ArrayBuffer> } : undefined;
}
/** 先に打った字の取り寄せ中は、版がまだ変わっていなくても、その版を復旧用には残さない。 */
function recoveryCanWrite(r: Armed): boolean {
  return recovery === r && !r.owner.busy && r.owner.getSnapshot().dirty && !r.slot.hasPacket;
}

function seal(r: Armed, bytes: Uint8Array<ArrayBuffer>): void {
  const revision = r.owner.getSnapshot().revision;
  const stamp = r.slot.stamp;
  void sealRecovery(bytes, r.fingerprint, r.secret).then(
    (packet) => {
      if (!recoveryCanWrite(r) || r.owner.getSnapshot().revision !== revision) return;
      if (r.slot.writeIfCurrent(stamp, packet)) {
        clearTimeout(r.timer);
        recoveryStatus("ready");
      }
    },
    () => {
      if (recovery === r && r.slot.stamp === stamp) recoveryStatus("unavailable");
    },
  );
}
function scheduleRecovery(): void {
  const r = recovery;
  if (!r) return;
  clearTimeout(r.timer);
  if (!recoveryCanWrite(r)) return;
  const revision = r.owner.getSnapshot().revision;
  r.timer = setTimeout(() => {
    if (!recoveryCanWrite(r) || r.owner.getSnapshot().revision !== revision) return;
    try {
      const ready = offered?.revision === revision ? offered.bytes : undefined;
      offered = undefined;
      seal(r, ready ?? (timed("recovery-rewrite", () => doc!.rewrite()) as Uint8Array<ArrayBuffer>));
    } catch {
      recoveryStatus("unavailable");
    }
  }, RECOVERY_IDLE);
}
function endRecovery(): void {
  const r = recovery;
  if (!r) return;
  recovery = undefined;
  offered = undefined;
  clearTimeout(r.timer);
  r.owner.recoveryBarrier = undefined;
  try {
    r.slot.invalidate();
  } finally {
    r.slot.close();
  }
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
  const display = displayOf(snapshot.revision);
  post({ type: "snapshot", snapshot, views: out, stale, seq, ...(display ? { display, pages: pagesOf(doc!) } : {}) }, display ? [display.buffer] : []);
  post({ type: "palette", seq, palette: paletteOf(snapshot) });
  // キャレットの行の書体に似た書体を、先に読んでおく（答えを送ってから。読み込みは待たない）
  session!.readAhead();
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
/** 下ごしらえに使う、1ページの小さな文書（大きさ size の紙に、content を Helvetica /F1 で描いたもの） */
function warmPdf(size: readonly [number, number], content: string): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${size[0]} ${size[1]}] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`,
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
  return Uint8Array.from(pdf, (c) => c.charCodeAt(0));
}

function warmUp(): void {
  const lines = ["Warm up the editor so that the first character", "typed into a paragraph shows at once, as the", "rest of the typing does."];
  const text = lines.map((l, i) => `BT /F1 11 Tf 72 ${700 - 14 * i} Td (${l}) Tj ET`).join("\n");
  try {
    const editor = new DocumentEditor(PdfDocument.load(warmPdf([612, 792], `${text}\n0 0 1 rg 72 600 200 1 re f`)));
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
  // 続けて（流れを1度返してから）、ページが増える改行を
  setTimeout(warmPaging, 0);
}

/**
 * 下ごしらえ（2）：改行で後ろの行が、すぐ後ろに足したページへ移る編集（ページをまたぐ流れ）を、編集の状態の映しまで
 * 1度通す。初めて通る道は遅い（tracemonkey の最初のそういう改行で、core の編集と映しに 30〜50 ms 余計にかかった：
 * docs/backlog.md の B58）。本文の下の端まで行のある小さな紙の段落の、2行目の中ほどで改行し、取り消す
 */
function warmPaging(): void {
  const rows = ["Warm up the way a line break sends the lines", "that follow onto a page added after this one,", "so that the first such break shows at once as", "the rest of the editing does on this page."];
  const text = rows.map((l, i) => `BT /F1 10 Tf 20 ${170 - 12 * i} Td (${l}) Tj ET`).join("\n");
  try {
    const warm = new EditSession(PdfDocument.load(warmPdf([300, 200], `${text}\nBT /F1 10 Tf 20 20 Td (Other text at the foot of the body.) Tj ET`)));
    const line = warm.page(0)?.lines[1];
    if (!line) return;
    warm.press(0, linePoint(line, line.stops[10]!, line.baseline - line.ascent / 3), 1, "caret");
    warm.insert("\n");
    const page = warm.page(0);
    if (page) pageView(page, page.lines.map((_, i) => i));
    warm.undo();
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
const calls: Extract<ToWorker, { type: "call" }>[] = [];
/** 紙面を変えうる操作を行ってから、まだ「行い終えた」（settled）を知らせていない */
let unsettled = false;

function runCalls(): void {
  if (!session) {
    // 編集の状態がない（まだ始めていない）：行うものはない。答えだけ返す
    for (const m of calls.splice(0)) post({ type: "ack", seq: (seq = m.seq) });
    post({ type: "settled", seq });
    return;
  }
  const s = session;
  while (calls.length > 0 && !s.busy && !aiEditing) {
    const m = calls.shift()!;
    seq = m.seq;
    published = false;
    if (canChangePaper(m.method)) unsettled = true;
    (s[m.method] as (...args: unknown[]) => void).apply(s, m.args);
    if (s.busy) return void waitFor(s);
    if (!published) post({ type: "ack", seq });
  }
  if (!aiEditing && calls.length === 0) {
    for (const run of afterCalls.splice(0)) run();
    if (unsettled) post({ type: "settled", seq });
    unsettled = false;
  }
}

/**
 * つないだ AI の1回の依頼を、順に直す（EditSession.aiReplace：人が選んで打ち替えたのと同じ入口）。字形の取り寄せを
 * 待つあいだに届いた人の操作は、依頼を終えてから行う（1回の依頼の直しを、1つの取り消しの単位にまとめるため）
 */
let aiEditing = false;
/**
 * by：直接編集を頼んだ AI の名前。あれば、注意の要る直しは、戻して、そこから後を提案に回す（設計 §6。人が提案を反映する
 * ときは by を渡さない：人が見て選んだ直し）。proposals：人が反映する提案の番号（edits と同じ順）
 */
async function aiEdit(id: number, edits: readonly AiEdit[], proposals?: readonly number[], by?: string): Promise<void> {
  const s = session;
  if (!s) return fail(id, new Error("編集の準備ができていません。"));
  const blocked = s.aiBlocked();
  // 確かめる前の署名：人の画面に確かめを出して断る（人が押した後に、もう一度頼む）
  if (blocked === "signature") s.askSignatureFor(by);
  if (blocked) return reply(id, { applied: 0, revision: s.getSnapshot().revision, refused: { index: 0, code: blocked } } satisfies AiEdited);
  aiEditing = true;
  let applied = 0;
  let refused: AiEdited["refused"];
  let proposed: AiEdited["proposed"];
  const effects: { index: number; effect: NonNullable<ReturnType<EditSession["aiEffect"]>> }[] = [];
  const dirty = !!s.getSnapshot().dirty;
  try {
    for (const [index, e] of edits.entries()) {
      // 反映した提案は、帳面から外す（止まった所から後は残す）
      if (proposals && index > 0) s.dropProposals([proposals[index - 1]!], "applied");
      const before = s.getSnapshot();
      if ("field" in e) {
        // 記入欄：人が欄に入れたのと同じ入口（断る判定は core）。注意の要る記入はない
        let f = s.fill(e.field, e.value);
        if (f.status === "sent") {
          // 補う書体を取り寄せてから入れた：入れたかは版で、断った理由は知らせで
          while (s.busy) await s.busy;
          if (session !== s) return;
          const after = s.getSnapshot();
          f = after.revision !== before.revision ? { status: "filled", field: after.form?.find((x) => x.name === e.field)! } : { status: "refused", reason: "font", ...(after.notice && after.notice !== before.notice && { detail: after.notice.text }) };
        }
        if (f.status === "same") continue;
        if (f.status !== "filled") {
          refused = { index, code: f.status === "refused" ? f.reason : f.status, ...(f.status === "refused" && f.detail !== undefined && { reason: f.detail }) };
          break;
        }
        const effect = s.aiEffect();
        if (effect) effects.push({ index, effect });
        if (applied > 0) s.aiJoin();
        applied++;
        continue;
      }
      const r = s.aiReplace(e.page, e.find, e.replace, e.occurrence);
      if (r.status === "same") continue;
      if (r.status !== "sent") {
        refused = { index, code: r.status, ...("count" in r && { count: r.count }) };
        break;
      }
      while (s.busy) await s.busy;
      if (session !== s) return;
      const after = s.getSnapshot();
      if (after.revision === before.revision) {
        // 断った（知らせが変わった）か、文書に書けない直し（行の終わりの空白だけ…）
        refused = after.notice && after.notice !== before.notice ? { index, code: "refused", reason: after.notice.text } : { index, code: "unwritable" };
        break;
      }
      const caution = by ? s.aiCaution() : null;
      if (caution && s.aiRetract(applied > 0 || dirty)) {
        const put = s.propose(by!, edits.slice(index));
        if ("refused" in put) refused = { index: index + put.refused.index, code: put.refused.code, ...(put.refused.count !== undefined && { count: put.refused.count }) };
        else proposed = { index, request: put.request, ids: put.ids, reason: caution };
        break;
      }
      const effect = s.aiEffect();
      if (effect) effects.push({ index, effect });
      if (applied > 0) s.aiJoin();
      applied++;
    }
    if (proposals && !refused) s.dropProposals(proposals.slice(-1), "applied");
    s.aiFinish();
    reply(id, { applied, revision: s.getSnapshot().revision, ...(refused && { refused }), ...(proposed && { proposed }), ...(effects.length > 0 && { effects }) } satisfies AiEdited);
  } catch (e) {
    fail(id, e);
  } finally {
    aiEditing = false;
    runCalls();
  }
}

/** 溜めた操作を行い終えてから答える頼み（先に送った編集の後の文書を読む） */
const afterCalls: (() => void)[] = [];
function whenSettled(run: () => void): void {
  if (session && (calls.length > 0 || session.busy || aiEditing)) afterCalls.push(run);
  else run();
}

/** 取り寄せが済む（やり直す・知らせる）のを待って、その操作の答えを送り、溜めた操作を続ける */
function waitFor(s: EditSession): void {
  const settle = () => {
    if (session !== s) return;
    if (s.busy) return waitFor(s);
    if (!published) post({ type: "ack", seq });
    runCalls();
    // やり直しで出した編集の状態は busy のあいだに届く。その処理も後続の入力も済んでから復旧を再開する。
    scheduleRecovery();
  };
  void s.busy!.then(settle, settle);
}

const reply = (id: number, value: unknown, transfer: Transferable[] = []) => post({ type: "reply", id, value }, transfer);
const fail = (id: number, e: unknown) => post({ type: "reply", id, value: null, error: e instanceof Error ? e.message : String(e) });

scope.onmessage = (event: MessageEvent<ToWorker>) => {
  const m = event.data;
  lastMessage = performance.now();
  // 編集・取り消しで覚えたコードが捨てられたら、また手の空いたときに読む
  if (session) prepareWhenIdle();
  switch (m.type) {
    case "load": {
      if (m.localFonts) installLocalFonts();
      try {
        doc = PdfDocument.load(m.data);
        originalHash = undefined;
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
      timedAsync("edit-start", () => loadPredefined(timed("resources", () => predefinedResources(d)))).then(
        () => {
          session = new EditSession(d);
          session.similar = similar;
          session.toldSimilar = m.toldSimilar === true;
          session.fitAhead = fitAhead;
          session.subscribe(() => {
            publish();
            scheduleRecovery();
          });
          reply(m.id, session.getSnapshot());
          // 署名の中身の一致は、最初の状態を返してから確かめる（ファイル全体の要約値を計算するので、待たせない）
          setTimeout(() => session?.verifySignatures());
          setTimeout(warmUp, WARM_AFTER);
          if (similar) setTimeout(fitterOf, WARM_AFTER);
          prepareWhenIdle();
        },
        (e: unknown) => fail(m.id, e),
      );
      return;
    }
    case "recoveryEnable": {
      const owner = session, d = doc, ticket = ++recoveryTicket;
      if (recovery || !owner || !d || owner.getSnapshot().signature?.locked || d.isEncrypted || d.recovered || d.data.length > recoveryLimit || hasAuthorSource(d))
        return fail(m.id, new Error("このPDFには復旧用コピーを作れません。"));
      void (async () => {
        const [secret, fingerprint] = await Promise.all([deviceRecoveryKey(true), recoveryFingerprint(d.data as Uint8Array<ArrayBuffer>)]);
        const slot = await recoverySlot();
        try {
          if (ticket !== recoveryTicket || session !== owner || doc !== d || slot.hasPacket)
            throw new Error("別の復旧用コピーが残っています。先に取り出すか破棄してください。");
          const r: Armed = { slot, secret, fingerprint, owner };
          recovery = r;
          lastRecoveryStatus = undefined;
          owner.recoveryBarrier = {
            present: () => slot.hasPacket,
            invalidate: () => {
              timed("recovery-invalidate", () => slot.invalidate());
              recoveryStatus("waiting");
            },
          };
          scheduleRecovery();
          reply(m.id, true);
        } catch (e) {
          slot.close();
          throw e;
        }
      })().catch((e: unknown) => fail(m.id, e));
      return;
    }
    case "recoveryDisable": {
      recoveryTicket++;
      try {
        endRecovery();
        reply(m.id, true);
      } catch {
        fail(m.id, new Error("復旧用コピーを消せませんでした。"));
      }
      return;
    }
    case "recoveryRead":
    case "recoveryDiscard": {
      void (async () => {
        const slot = await recoverySlot();
        try {
          if (m.type === "recoveryDiscard") {
            slot.invalidate();
            return reply(m.id, true);
          }
          const packet = slot.read();
          if (!packet) return reply(m.id, null);
          const data = await openRecovery(packet, await recoveryFingerprint(m.source), "");
          reply(m.id, data, [data.buffer]);
        } finally {
          slot.close();
        }
      })().catch(() => fail(m.id, new Error("復旧用コピーか元のPDFを確認できません。")));
      return;
    }
    case "save":
    case "render": {
      // 字形が届く前（AI の直しの途中も）に保存すると、先に打った字がまだない版でも上書きに進んでしまう。描画の要求は待たせない。
      if (m.type === "save" && (session?.busy || calls.length > 0 || aiEditing)) {
        return reply(m.id, { pendingInput: true });
      }
      // 署名の生きている文書を直していなければ、書き直さない（書き直すと署名が検証できなくなる）。原本のバイト列を添える
      if (m.type === "save" && doc && session?.unchangedSigned()) {
        const original = doc.data.slice();
        return reply(m.id, { unchanged: true, original }, [original.buffer]);
      }
      try {
        const data = rewrite();
        const now = session?.getSnapshot();
        const rendered: Rendered = { data, revision: now?.revision ?? 0, content: now?.content ?? 0, pages: pagesOf(doc!) };
        reply(m.id, rendered, [data.buffer]);
      } catch (e) {
        // 書き出せない文書（カタログがないなど）は、描くものもない
        if (!(e instanceof PdfError)) throw e;
        fail(m.id, e);
      }
      return;
    }
    case "originalHash": {
      if (!doc) return fail(m.id, new Error("文書を開いていません。"));
      originalHash ??= saveFingerprint(doc.data);
      void originalHash.then(hash => reply(m.id, hash), error => {
        originalHash = undefined;
        fail(m.id, error);
      });
      return;
    }
    case "aiEdit": {
      whenSettled(() => void aiEdit(m.id, m.edits, undefined, m.by));
      return;
    }
    case "aiPropose": {
      whenSettled(() => {
        if (!session) return fail(m.id, new Error("編集の準備ができていません。"));
        // 提案は文書を変えない：確かめる前の署名でも帳面に載せる（反映するときに、人が確かめる）
        const blocked = session.aiBlocked();
        if (blocked && blocked !== "signature") return reply(m.id, { refused: { index: 0, code: blocked } });
        // 記入は、欄の書体にない字を補う書体を読んでから確かめる（文書は変えない）
        const s = session;
        void s.readyFills(m.edits).then(
          () => (session === s ? reply(m.id, s.propose(m.by, m.edits)) : fail(m.id, new Error("文書が替わりました。"))),
          (e) => fail(m.id, e),
        );
      });
      return;
    }
    case "proposalAccept": {
      whenSettled(() => {
        if (!session) return fail(m.id, new Error("編集の準備ができていません。"));
        const edits = session.proposalEdits(m.ids);
        void aiEdit(m.id, edits, edits.map((e) => e.id));
      });
      return;
    }
    case "proposalDrop": {
      whenSettled(() => {
        if (!session) return fail(m.id, new Error("編集の準備ができていません。"));
        const ids = m.request !== undefined ? session.pendingOf(m.request) : m.ids ?? [];
        session.dropProposals(ids, m.request !== undefined ? "withdrawn" : "dropped");
        reply(m.id, ids.length);
      });
      return;
    }
    case "proposalStates": {
      whenSettled(() => (session ? reply(m.id, session.proposalStates(m.ids)) : fail(m.id, new Error("編集の準備ができていません。"))));
      return;
    }
    case "aiUndo": {
      whenSettled(() => (session ? reply(m.id, session.aiUndo(m.revision)) : fail(m.id, new Error("編集の準備ができていません。"))));
      return;
    }
    case "fields": {
      whenSettled(() => {
        if (!session) return fail(m.id, new Error("編集の準備ができていません。"));
        try {
          reply(m.id, session.fields(m.page));
        } catch (e) {
          fail(m.id, e);
        }
      });
      return;
    }
    case "pageText": {
      whenSettled(() => {
        if (!session) return fail(m.id, new Error("編集の準備ができていません。"));
        try {
          reply(m.id, session.pageText(m.index));
        } catch (e) {
          fail(m.id, e);
        }
      });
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
    case "composing": {
      session?.readAheadComposing();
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
