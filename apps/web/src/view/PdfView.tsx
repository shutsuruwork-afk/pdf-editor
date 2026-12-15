// ページの表示。文書のページ木の順（core が読んだもの）に並べ、各ページを pdf.js で描く。
// 描くのは保存したバイト列（見えているもの＝保存されるもの）。見えているあたりのページだけを描き、
// 離れたページの画素は捨てる（ページ数が多くてもメモリが増え続けないように）。
// 同じ文書の新しい版（編集のあと）は、裏で読み込んで描き終えてから、ページごとに差し替える（画面を消さない）。
// 新しい版は、直しているページ（focus）を先に描き、見えているほかのページは、その後に描く（pdf.js は1ページずつ描く：
// 大きな文書で、直したページが、隣のページの描き直しを待っていた）。
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { PaintWindow } from "./paint-window";
import { paperDensity, watchPaperDensity } from "./paper-density";
import type { PaperFeed } from "./paper-feed";
import type { Opened, Reader } from "./pdfjs";
import { papers, type Layout, type PaperSource, type Slot, type ViewPage } from "./papers";
export type { ViewPage } from "./papers";
import { observeColumn } from "./column";
import { RecentPapers } from "./recent-papers";
import { timedAsync } from "../perf";
import type { FirstReader } from "./first-reader";

type PdfJs = typeof import("./pdfjs");

/** ページの上に重ねるものが使う、座標の対応 */
export interface PageGeometry {
  /** ユーザー空間の点 (x, y) → ページの枠の左上からの CSS px：(a·x + c·y + e, b·x + d·y + f) */
  readonly toView: readonly [number, number, number, number, number, number];
  /** 紙に割り当てた枠の幅。版と別に、拡大や窓の大きさの切り替えで変わる。 */
  readonly cssWidth?: number;
  /** 今見えているページの画の版（まだ描いていなければ null） */
  readonly rendered: number | null;
  /** 今見えているページの画（pdf.js が描いた canvas。ページの枠いっぱいに伸ばしてある） */
  readonly canvas: () => HTMLCanvasElement | null;
  /** 今の画を下地にした層がある間だけ、次の画と層を同じ機会に差し替える。返った関数で解除する。 */
  readonly withPaper?: () => () => void;
}

/** 拡大の上限：実寸（1pt = 1/72 インチ、CSS では 96/72 px） */
const MAX_SCALE = 96 / 72;
/** 1枚の canvas の画素数の上限（ブラウザの制限とメモリを考えて） */
const MAX_CANVAS_PIXELS = 2 ** 24;
const GAP = 16;
const recent = new WeakMap<PaperSource, RecentPapers<HTMLCanvasElement>>();
const lost = new WeakSet<HTMLCanvasElement>();

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; pdfjs: PdfJs; opened: Opened; book: PaperSource; revision: number; scope: object };

export type PageBox=readonly [left:number,bottom:number,right:number,top:number];
export type PaperZoom="auto"|"width"|number;

export interface PdfViewProps {
  /** 同じ文書の表示用の書き出し（版付き）。文書を替えたら別のもの。 */
  feed: PaperFeed;
  firstReader?: FirstReader;
  password: string;
  pages: readonly ViewPage[];
  /** ページ（0 から）の上に重ねるもの（キャレットや選択） */
  overlay?: (page: number, geometry: PageGeometry) => React.ReactNode;
  /** 直しているページ（0 から）。新しい版では、このページを先に描く */
  focus?: number | null;
  /** 画面に出している版の文書（ページ一覧の縮小図に使う）。出していないあいだは null */
  onDocument?: (doc: ShownDocument | null) => void;
  zoom?: PaperZoom;
}

/** 画面に出している版の文書。pdf は次の版に差し替わると片づけられる（使うときは失敗を受け止める） */
export interface ShownDocument {
  readonly page: PaperSource["page"];
  /** The viewer supplies coordinates and the currently rendered paper, not a second reader. */
  readonly jump:(page:number,target?:PageBox)=>void;
  readonly paper:(page:number)=>HTMLElement|undefined;
  readonly revision: number;
  /** ページ（0 から）ごとの、pdf.js でのページ番号（0 から。描けないなら null）と、回転後の大きさ（pt） */
  readonly pages: readonly { readonly index: number | null; readonly width: number; readonly height: number }[];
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

// All placeholders keep their place and physical size. One visibility list
// watches the book; only nearby paper and the active input observe revisions.
type Edition = { density: number; zoom: PaperZoom; pdfjs: PdfJs; book: PaperSource; revision: number; overlay: PdfViewProps["overlay"] };
const CurrentEdition = createContext<Edition | null>(null);

// 画面の外は実寸の枠だけ残す。手前の紙と、離れても入力中の紙だけに描画や編集の状態を置く。
// Independent editor overlays subscribe to caret changes without rebuilding the paper.
export const PdfView = memo(function PdfView({ feed, firstReader, password, pages, overlay, focus = null, onDocument, zoom="auto" }: PdfViewProps) {
  const [state, setState] = useState<State>({ status: "loading" });
  const first = useRef(new FirstDrawn());
  // 直しているページは、描き方を決めるときに読む（変わっただけでは、描き直さない）
  const focused = useRef(focus);
  focused.current = focus;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const density = useSyncExternalStore(watchPaperDensity, paperDensity);

  // 文書（と開くための情報）をまたがない。一つの画面を離れたら解析用のワーカーも手放す。
  const scope = useMemo<{ reader?: Reader; layout?: Layout; pdfjs?: PdfJs }>(() => ({}), [feed, password]);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (focus !== null) scope.reader?.prepare();
  }, [scope, focus]);
  const current = state.status === "ready" && state.scope === scope ? state.opened : null;
  const shown = useRef<Opened | null>(null);
  useLayoutEffect(() => { shown.current = current; }, [current]);
  useEffect(() => () => {
    scope.reader?.close();
    scope.reader = undefined;
  }, [scope]);

  useEffect(() => feed.watch(({data, revision, sameTree}) => {
    let cancelled = false;
    let opened: Opened | null = null;
    // 同じ文書の次の版なら、読み込めるまで前の版を見せておく
    setState((s) => (s.status === "loading" || (s.status === "ready" && s.scope === scope) ? s : { status: "loading" }));
    (async () => {
      const pdfjs = scope.pdfjs ??= await import("./pdfjs");
      if (cancelled) return;
      const restart = () => setRetry((n) => n + 1);
      scope.reader ??= firstReader?.take(restart) ?? new pdfjs.Reader(restart);
      opened = scope.reader.open(data, password);
      const o = opened;
      const book = await timedAsync("pdfjs-open", async () => {
        const pdf = await o.promise;
        return papers(pdf, pages, scope.layout, () => {
          if (cancelled) return;
          scope.layout = undefined;
          setRetry(n => n + 1);
        }, sameTree === true && revision === 0 && retry === 0);
      });
      if (cancelled) return;
      scope.layout = book.reusable;
      const next: State = { status: "ready", pdfjs, opened, book, revision, scope };
      // 版替えの途中で次の版に追い越され、まだ表示していない読取器が破棄されてから
      // 画面に出ることがないよう、ここで前の読取器から引き取る。紙の描画は非同期のまま。
      if (shown.current) flushSync(() => setState(next));
      else setState(next);
    })().catch((err: unknown) => {
      void opened?.destroy();
      if (!cancelled) setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      cancelled = true;
      // 画面に出したものは、次の版に差し替わってから片づける（下の effect）
      if (shown.current !== opened) void opened?.destroy();
    };
  }), [feed, firstReader, password, pages, scope, retry]);

  useEffect(() => {
    if (!current) return;
    return () => void current.destroy();
  }, [current]);

  const ready = state.status === "ready" && state.scope === scope ? state : null;
  const slots = ready?.book.slots;
  const widest = useMemo(() => slots?.reduce((max, s) => Math.max(max, s.width), 0) ?? 0, [slots]);
  const scale=typeof zoom==="number"?MAX_SCALE*zoom:widest?Math.min(zoom==="width"?MAX_SCALE*2.5:MAX_SCALE,width/widest):0;
  const shownLayout=useRef({ready,scale});
  shownLayout.current={ready,scale};
  const paper=useCallback((page:number)=>box.current?.children[page] as HTMLElement|undefined,[]);
  const jump=useCallback((page:number,target?:PageBox)=>{
    const el=paper(page),{ready,scale}=shownLayout.current,slot=ready?.book.slots[page];
    if(!el||!slot)return;
    if(!target){el.scrollIntoView({block:"start",behavior:"instant"});return;}
    const m=slot.transform;
    const offset=Math.min(...[target[0],target[2]].flatMap(x=>[target[1],target[3]].map(y=>m[1]!*x+m[3]!*y+m[5]!)));
    window.scrollBy({top:el.getBoundingClientRect().top+offset*scale-window.innerHeight*.33,behavior:"instant"});
  },[paper]);
  useEffect(() => {
    if (!onDocument) return;
    if (!ready) return onDocument(null);
    onDocument({ page: ready.book.page, jump,paper,revision: ready.revision, pages: ready.book.slots });
  }, [onDocument, ready,jump,paper]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const paint = useMemo(() => new PaintWindow(), []);
  const [near, setNear] = useState<ReadonlySet<number>>(() => new Set());
  useLayoutEffect(() => {
    if (slots && width > 0 && scale > 0) return observeColumn(box.current!, false, setNear, paint.show);
  }, [slots, width, scale, paint]);
  const edition = useMemo<Edition | null>(() => ready && {
    density, zoom, pdfjs: ready.pdfjs, book: ready.book, revision: ready.revision, overlay,
  }, [density, ready, overlay, zoom]);
  // どこへでもすぐ移れるよう、混在した寸法も省かない。離れた紙をスクロールのたびに作り直さない。
  const places = useMemo(() => scale > 0 && slots?.map((s, i) => (
    <div key={i} data-page={i + 1} data-state={s.index === null ? "missing" : "pending"}
      role="img" aria-label={`${i + 1} ページ`} className="paper-place" style={{width:s.width*scale,height:s.height*scale}} />
  )), [slots, scale]);
  const frames = useMemo(() => {
    if (!slots || !places) return null;
    const shown = places.slice();
    const attach = (i: number) => {
      const slot = slots[i];
      if (slot) shown[i] = <PageSlot key={i} slot={slot} number={i + 1} scale={scale}
        near={near.has(i)} focus={focused} first={first.current} paint={paint} />;
    };
    for (const i of near) attach(i);
    if (focus !== null && !near.has(focus)) attach(focus);
    return shown;
  }, [places, slots, scale, near, focus, paint]);

  let body: React.ReactNode = null;
  if (state.status === "loading" || (state.status === "ready" && state.scope !== scope)) body = <p>表示を準備しています…</p>;
  else if (state.status === "error") body = <p role="alert">ページを表示できませんでした：{state.message}</p>;
  else if (width > 0) body = <CurrentEdition.Provider value={edition}>{frames}</CurrentEdition.Provider>;
  return (
    <div ref={box} style={{ display: "flex", flexDirection: "column", alignItems: "safe center", gap: GAP }}>
      {body}
    </div>
  );
});

interface PageSlotProps {
  paint: PaintWindow;
  near: boolean;
  slot: Slot;
  number: number;
  scale: number;
  /** 直しているページ（0 から） */
  focus: { readonly current: number | null };
  first: FirstDrawn;
}

const PageSlot = memo(function PageSlot({ paint, slot, number, scale, near, focus, first }: PageSlotProps) {
  const holder = useRef<HTMLDivElement>(null);
  const linked = useRef(0);
  const withPaper = useCallback(() => {
    linked.current++;
    return () => { linked.current--; };
  }, []);
  const { density, zoom, pdfjs, book, revision, overlay } = useContext(CurrentEdition)!;
  const [status, setStatus] = useState<"pending" | "rendered" | "error">("pending");
  /** 今見えている画の版 */
  const [rendered, setRendered] = useState<number | null>(null);
  /** 今見えている画を描いた文書と倍率 */
  const drawn = useRef<{ book: PaperSource; scale: number; ratio: number; density: number; zoom: PaperZoom } | null>(null);
  const cssWidth = slot.width * scale;
  const cssHeight = slot.height * scale;
  const { index } = slot;

  // 離れたら描画済みの画だけを外して同じ読取器の短い履歴へ返す。編集中は入力欄を残す。
  useLayoutEffect(() => {
    const el = holder.current!;
    if (!near) return;
    return () => {
      const last = drawn.current, previous = el.firstElementChild;
      if (last && previous instanceof HTMLCanvasElement) {
        previous.remove();
        let cache = recent.get(last.book);
        if (!cache) recent.set(last.book, cache = new RecentPapers());
        cache.put(number, previous, last.scale, last.ratio);
        drawn.current = null;
      }
    };
  }, [number, near]);

  useLayoutEffect(() => {
    const el = holder.current!;
    const focused = focus.current === number - 1;
    if (!near || index === null) {
      if (el.firstChild) el.replaceChildren();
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
    // 一回の倍率選択は待たない。連続するウィンドウの伸縮だけをまとめる。
    const ratio = Math.min(density, Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)));
    if (drawn.current?.book === book && drawn.current.scale === scale && drawn.current.ratio === ratio) {
      drawn.current.zoom = zoom;
      drawn.current.density = density;
      if (focused) first.done(revision);
      return;
    }
    // 画素比だけが変わったときは、寸法の連続した変化を待たない。
    const resized = drawn.current?.book === book && drawn.current.zoom === zoom && drawn.current.density === density;
    // 新しい版（前の版の画がある）で、ほかのページを直しているなら、そのページを描き終えるまで待つ
    const later = !resized && drawn.current !== null && drawn.current.book !== book && focus.current !== null && !focused;
    const draw = async () => {
      try {
        if (later) await Promise.race([first.wait(revision), new Promise((r) => setTimeout(r, FOCUS_WAIT))]);
        if (stopped) return;
        const started = performance.now();
        const page = await book.page(number - 1);
        if (stopped) return;
        if (!page) {
          if (focused) first.done(revision);
          return;
        }
        // Even on a hit, book.page above rechecks the identity and geometry.
        let canvas = recent.get(book)?.take(number, scale, ratio);
        const context = canvas?.getContext("2d");
        if (canvas && context && !lost.has(canvas) && !context.isContextLost?.()) {
          performance.measure("paper-return", { start: started, end: performance.now() });
        } else {
          const viewport = page.getViewport({ scale: scale * ratio });
          canvas = document.createElement("canvas");
          // A restored context may have already lost its pixels while detached.
          canvas.addEventListener("contextlost", event => lost.add(event.target as HTMLCanvasElement), { once: true });
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          canvas.style.cssText = "display:block;width:100%;height:100%";
          const task = page.render({ canvas, viewport });
          cancel = () => task.cancel();
          await task.promise;
          if (stopped) return;
          performance.measure("page-render", { start: started, end: performance.now() });
        }
        const commit = () => {
          canvas.dataset.paperRevision = String(revision);
          el.replaceChildren(canvas);
          drawn.current = { book, scale, ratio, density, zoom };
          setStatus("rendered");
          setRendered(revision);
        };
        // 紙だけ先に替えると、次の描画や入力が古い版を下地にした層を新しい画に重ねてしまう。
        // 画を使う層がある版替えだけ、一緒に反映する。初回・隣の紙・倍率の変更は待たせない。
        if (linked.current && drawn.current && drawn.current.book !== book) flushSync(commit);
        else commit();
        if (focused) first.done(revision);
      } catch (err) {
        if (focused) first.done(revision);
        if (!stopped && !pdfjs.isCancelled(err)) setStatus("error");
      }
    };
    let release: (() => void) | undefined;
    const submit = () => { release = paint.draw(number - 1, focused, draw); };
    const timer = resized ? setTimeout(submit, 150) : undefined;
    if (!resized) submit();
    return () => {
      stopped = true;
      clearTimeout(timer);
      release?.();
      cancel();
    };
  }, [paint, near, pdfjs, book, number, index, zoom, scale, cssWidth, cssHeight, density, revision, focus, first]);

  const state = index === null ? "missing" : status;
  const t = slot.transform;
  return (
    <div
      data-page={number}
      data-state={state}
      data-rendered-revision={rendered ?? undefined}
      className="paper-place" style={{width:cssWidth,height:cssHeight}}
    >
      <div ref={holder} role="img" aria-label={`${number} ページ`} style={{ width: "100%", height: "100%" }} />
      {(state === "missing" || state === "error") && (
        <p style={{ position: "absolute", inset: 0, margin: 0, display: "grid", placeItems: "center", color: "#a00" }}>
          {state === "missing" ? "このページは表示できません" : "このページを描けませんでした"}
        </p>
      )}
      {/* Only visible/near paper or the active input needs the editing subscription. */}
      {index !== null &&
        overlay?.(number - 1, {
          toView: [t[0]! * scale, t[1]! * scale, t[2]! * scale, t[3]! * scale, t[4]! * scale, t[5]! * scale],
          rendered, withPaper, cssWidth,
          canvas: () => {
            const canvas = holder.current?.firstElementChild;
            return canvas instanceof HTMLCanvasElement && !lost.has(canvas) ? canvas : null;
          },
        })}
    </div>
  );
});
