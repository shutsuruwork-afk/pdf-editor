// ページの表示。文書のページ木の順（core が読んだもの）に並べ、各ページを pdf.js で描く。
// 描くのは保存したバイト列（見えているもの＝保存されるもの）。見えているあたりのページだけを描き、
// 離れたページの画素は捨てる（ページ数が多くてもメモリが増え続けないように）。
// 同じ文書の新しい版（編集のあと）は、裏で読み込んで描き終えてから、ページごとに差し替える（画面を消さない）。
// 新しい版は、直しているページ（focus）を先に描き、見えているほかのページは、その後に描く（pdf.js は1ページずつ描く：
// 大きな文書で、直したページが、隣のページの描き直しを待っていた）。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Opened, PDFDocumentProxy } from "./pdfjs";
import { timedAsync } from "../perf";

type PdfJs = typeof import("./pdfjs");

export interface ViewPage {
  /** ページのオブジェクト（番号）。pdf.js のページと突き合わせるのに使う。 */
  readonly ref: { readonly num: number; readonly gen: number } | null;
  /**
   * 元のページ（0 から）と、その何枚目か：0 は元のページ、1 からは、編集で収まらなくなった分を載せた続きのページ
   * （元のページの番号は、続きのページが増えても変わらない）
   */
  readonly page: number;
  readonly sheet: number;
}

/** ページの上に重ねるものが使う、座標の対応 */
export interface PageGeometry {
  /** ユーザー空間の点 (x, y) → ページの枠の左上からの CSS px：(a·x + c·y + e, b·x + d·y + f) */
  readonly toView: readonly [number, number, number, number, number, number];
  /** 今見えているページの画の版（まだ描いていなければ null） */
  readonly rendered: number | null;
  /** 今見えているページの画（pdf.js が描いた canvas。ページの枠いっぱいに伸ばしてある） */
  readonly canvas: () => HTMLCanvasElement | null;
}

/** 表示する1ページ。index は pdf.js でのページ番号（0始まり）、null なら pdf.js では描けない。大きさは回転後の pt。 */
interface Slot {
  index: number | null;
  /** 元のページ（0 から）と、その何枚目か（ViewPage） */
  page: number;
  sheet: number;
  width: number;
  height: number;
  /** ユーザー空間 → 倍率 1 の表示（pt、左上が原点） */
  transform: readonly number[];
  /**
   * 編集で足されたばかりで、描くバイト列には、まだないページ（PdfViewProps.ahead）：枠だけを先に出す（元のページと
   * 同じ大きさ・同じ向き）。画は、描き直しが届いてから。重ねるもの（overlay）は、すぐに置く
   */
  provisional?: boolean;
}

/** 拡大の上限：実寸（1pt = 1/72 インチ、CSS では 96/72 px） */
const MAX_SCALE = 96 / 72;
/** 1枚の canvas の画素数の上限（ブラウザの制限とメモリを考えて） */
const MAX_CANVAS_PIXELS = 2 ** 24;
const GAP = 16;

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; pdfjs: PdfJs; opened: Opened; pdf: PDFDocumentProxy; slots: Slot[]; revision: number; source: unknown };

export interface PdfViewProps {
  data: Uint8Array;
  password: string;
  pages: readonly ViewPage[];
  /** どの文書か。同じ source のまま data が変わったら、前の画を残したまま差し替える */
  source?: unknown;
  /** data の版。描き終えたページに data-rendered-revision として残す */
  revision?: number;
  /**
   * 今の（data より先の版かもしれない）文書の、続きのページのある元のページと、そのページの数（元のページも数える）。
   * 編集の状態と一緒に、描くバイト列より先に届く：足されたページの枠を、描き直しを待たずに出し、なくなったページの
   * 枠を、すぐに外す。なければ、pages のとおり
   */
  ahead?: readonly (readonly [page: number, sheets: number])[];
  /** 元のページ page（0 から）の sheet 枚目（0 は元のページ）の上に重ねるもの（キャレットや選択） */
  overlay?: (page: number, sheet: number, geometry: PageGeometry) => React.ReactNode;
  /** 直しているページ（元のページ。0 から）。新しい版では、このページ（続きのページも）を先に描く */
  focus?: number | null;
}

/** 版ごとの、直しているページを描き終えた（描かないと決まった）ことの知らせ */
class FirstDrawn {
  private readonly waits = new Map<number, { promise: Promise<void>; resolve: () => void }>();
  private of(revision: number) {
    let w = this.waits.get(revision);
    if (!w) {
      let resolve = () => {};
      const promise = new Promise<void>((r) => (resolve = r));
      w = { promise, resolve };
      this.waits.set(revision, w);
      // 古い版の知らせは捨てる
      for (const k of this.waits.keys()) if (k < revision - 8) this.waits.delete(k);
    }
    return w;
  }
  wait(revision: number): Promise<void> {
    return this.of(revision).promise;
  }
  done(revision: number): void {
    this.of(revision).resolve();
  }
}

/** 直しているページを待つ長さの上限（ms）：描けないまま止まっても、ほかのページは描く */
const FOCUS_WAIT = 1500;

export function PdfView({ data, password, pages, source, revision = 0, ahead, overlay, focus = null }: PdfViewProps) {
  const [state, setState] = useState<State>({ status: "loading" });
  const first = useRef(new FirstDrawn());
  // 直しているページは、描き方を決めるときに読む（変わっただけでは、描き直さない）
  const focused = useRef(focus);
  focused.current = focus;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let opened: Opened | null = null;
    let shown = false;
    // 同じ文書の次の版なら、読み込めるまで前の版を見せておく
    setState((s) => (s.status === "ready" && source !== undefined && s.source === source ? s : { status: "loading" }));
    (async () => {
      const pdfjs = await import("./pdfjs");
      if (cancelled) return;
      opened = pdfjs.open(data, password);
      const o = opened;
      const { pdf, slots } = await timedAsync("pdfjs-open", async () => {
        const pdf = await o.promise;
        return { pdf, slots: await layout(pdf, pages) };
      });
      if (cancelled) return;
      shown = true;
      setState({ status: "ready", pdfjs, opened, pdf, slots, revision, source });
    })().catch((err: unknown) => {
      if (!cancelled) setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      cancelled = true;
      // 画面に出したものは、次の版に差し替わってから片づける（下の effect）
      if (!shown) void opened?.destroy();
    };
  }, [data, password, pages, source, revision]);

  const current = state.status === "ready" ? state.opened : null;
  useEffect(() => {
    if (!current) return;
    return () => void current.destroy();
  }, [current]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  let body: React.ReactNode = null;
  if (state.status === "loading") body = <p>表示を準備しています…</p>;
  else if (state.status === "error") body = <p role="alert">ページを表示できませんでした：{state.message}</p>;
  else if (width > 0 && state.slots.length > 0) {
    // すべてのページに同じ倍率をかける（ページどうしの大きさの比を保つ）。いちばん幅の広いページを幅に合わせる。
    const widest = Math.max(...state.slots.map((s) => s.width));
    const scale = Math.min(MAX_SCALE, width / widest);
    // 枠は、元のページと、その何枚目かで見分ける：続きのページが増え・減りしても、ほかのページの枠（と画）は、そのまま
    body = framesNow(state.slots, ahead).map((slot) => (
      <PageSlot key={`${slot.page}.${slot.sheet}`} pdfjs={state.pdfjs} pdf={state.pdf} slot={slot} scale={scale} revision={state.revision} overlay={overlay} focus={focused} first={first.current} />
    ));
  }
  return (
    <div ref={box} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: GAP }}>
      {body}
    </div>
  );
}

/**
 * 今の文書のページの枠：描いたバイト列のページ（slots）を、今の文書の続きのページの数（ahead）に合わせる。もうない
 * 続きのページの枠は外し、まだ描いたバイト列にない続きのページは、元のページのすぐ後ろ（前の続きのページの後ろ）に、
 * 元のページと同じ大きさの枠を足す（provisional）
 */
function framesNow(slots: readonly Slot[], ahead: PdfViewProps["ahead"]): readonly Slot[] {
  if (!ahead) return slots;
  const want = new Map(ahead);
  const count = (page: number) => want.get(page) ?? 1;
  if (slots.every((s) => s.sheet < count(s.page)) && [...want].every(([page, n]) => slots.filter((s) => s.page === page).length >= n)) return slots;
  const out: Slot[] = [];
  slots.forEach((slot, i) => {
    if (slot.sheet < count(slot.page)) out.push(slot);
    // その元のページの、最後の枠の後ろに、足りない分
    if (slots[i + 1]?.page === slot.page) return;
    const home = slots.find((s) => s.page === slot.page && s.sheet === 0) ?? slot;
    const have = new Set(slots.filter((s) => s.page === slot.page).map((s) => s.sheet));
    for (let k = 1; k < count(slot.page); k++) if (!have.has(k)) out.push({ ...home, index: null, sheet: k, provisional: true });
  });
  // 元のページの枠は、その何枚目かの順に
  return out.map((slot, i) => ({ slot, i })).sort((p, q) => (p.slot.page === q.slot.page ? p.slot.sheet - q.slot.sheet : p.i - q.i)).map((x) => x.slot);
}

/** 文書のページを pdf.js のページと、ページのオブジェクトで突き合わせる（ページの数え方が食い違っても取り違えない）。 */
async function layout(pdf: PDFDocumentProxy, pages: readonly ViewPage[]): Promise<Slot[]> {
  const loaded = await Promise.all(
    Array.from({ length: pdf.numPages }, (_, i) => pdf.getPage(i + 1).catch(() => null)),
  );
  const byRef = new Map<string, number>();
  loaded.forEach((p, i) => {
    if (p?.ref) byRef.set(`${p.ref.num} ${p.ref.gen}`, i);
  });
  return pages.map((p, i) => {
    const index = p.ref ? (byRef.get(`${p.ref.num} ${p.ref.gen}`) ?? null) : loaded[i] ? i : null;
    const page = index === null ? null : loaded[index];
    if (!page) return { index: null, page: p.page, sheet: p.sheet, width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] };
    const viewport = page.getViewport({ scale: 1 });
    return { index, page: p.page, sheet: p.sheet, width: viewport.width, height: viewport.height, transform: viewport.transform as number[] };
  });
}

interface PageSlotProps {
  pdfjs: PdfJs;
  pdf: PDFDocumentProxy;
  slot: Slot;
  scale: number;
  revision: number;
  overlay: PdfViewProps["overlay"];
  /** 直しているページ（元のページ。0 から） */
  focus: { readonly current: number | null };
  first: FirstDrawn;
}

function PageSlot({ pdfjs, pdf, slot, scale, revision, overlay, focus, first }: PageSlotProps) {
  // 枠の名前：元のページは、その番号（1 から）。続きのページは「元のページの番号.何枚目か」（元のページの番号は、
  // 続きのページが増えても変わらない）
  const number = slot.sheet === 0 ? `${slot.page + 1}` : `${slot.page + 1}.${slot.sheet}`;
  const label = slot.sheet === 0 ? `${slot.page + 1} ページ` : `${slot.page + 1} ページの続き（${slot.sheet}）`;
  const holder = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [status, setStatus] = useState<"pending" | "rendered" | "error">("pending");
  /** 今見えている画の版 */
  const [rendered, setRendered] = useState<number | null>(null);
  /** 今見えている画を描いた文書と倍率 */
  const drawn = useRef<{ pdf: PDFDocumentProxy; scale: number } | null>(null);
  const cssWidth = slot.width * scale;
  const cssHeight = slot.height * scale;
  const { index } = slot;

  useEffect(() => {
    // 画面の上下1画面分までに入ったら描き、出たら捨てる
    const io = new IntersectionObserver(([e]) => setNear(e!.isIntersecting), { rootMargin: "100% 0px" });
    io.observe(holder.current!);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    const el = holder.current!;
    // 直しているページ：元のページとその続きのページ（まだ画のない、足されたばかりの枠は数えない）
    const focused = focus.current === slot.page && !slot.provisional;
    if (!near || index === null) {
      el.replaceChildren();
      drawn.current = null;
      setStatus("pending");
      setRendered(null);
      // 直しているページが見えていなければ、ほかのページは待たない
      if (focused) first.done(revision);
      return;
    }
    let stopped = false;
    let cancel = () => {};
    // 大きさが変わったときの描き直しは、変化が落ち着くまで少し待つ（それまでは前の画を伸び縮みさせて見せる）。
    // 文書が変わったとき（編集のあと）は、すぐに描く。描き終えるまでは前の版の画が見えている。
    const resized = drawn.current !== null && drawn.current.pdf === pdf && drawn.current.scale !== scale;
    // 新しい版（前の版の画がある）で、ほかのページを直しているなら、そのページを描き終えるまで待つ
    const later = !resized && drawn.current !== null && drawn.current.pdf !== pdf && focus.current !== null && !focused;
    const timer = setTimeout(
      async () => {
        try {
          if (later) await Promise.race([first.wait(revision), new Promise((r) => setTimeout(r, FOCUS_WAIT))]);
          if (stopped) return;
          const started = performance.now();
          const page = await pdf.getPage(index + 1);
          if (stopped) return;
          const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)));
          const viewport = page.getViewport({ scale: scale * ratio });
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          canvas.style.cssText = "display:block;width:100%;height:100%";
          const task = page.render({ canvas, viewport });
          cancel = () => task.cancel();
          await task.promise;
          if (stopped) return;
          performance.measure("page-render", { start: started, end: performance.now() });
          el.replaceChildren(canvas);
          drawn.current = { pdf, scale };
          setStatus("rendered");
          setRendered(revision);
          if (focused) first.done(revision);
        } catch (err) {
          if (focused) first.done(revision);
          if (!stopped && !pdfjs.isCancelled(err)) setStatus("error");
        }
      },
      resized ? 150 : 0,
    );
    return () => {
      stopped = true;
      clearTimeout(timer);
      cancel();
    };
  }, [near, pdfjs, pdf, index, scale, cssWidth, cssHeight, revision, focus, first]);

  // 足されたばかりのページ（provisional）は、画を待っている
  const state = index === null ? (slot.provisional ? "pending" : "missing") : status;
  const t = slot.transform;
  return (
    <div
      data-page={number}
      data-state={state}
      data-rendered-revision={rendered ?? undefined}
      style={{ position: "relative", width: cssWidth, height: cssHeight, background: "#fff", boxShadow: "0 1px 4px rgba(0,0,0,.3)", flex: "none" }}
    >
      <div ref={holder} role="img" aria-label={label} style={{ width: "100%", height: "100%" }} />
      {(state === "missing" || state === "error") && (
        <p style={{ position: "absolute", inset: 0, margin: 0, display: "grid", placeItems: "center", color: "#a00" }}>
          {state === "missing" ? "このページは表示できません" : "このページを描けませんでした"}
        </p>
      )}
      {(index !== null || slot.provisional) &&
        overlay?.(slot.page, slot.sheet, {
          toView: [t[0]! * scale, t[1]! * scale, t[2]! * scale, t[3]! * scale, t[4]! * scale, t[5]! * scale],
          rendered,
          canvas: () => (holder.current?.firstElementChild instanceof HTMLCanvasElement ? holder.current.firstElementChild : null),
        })}
    </div>
  );
}
