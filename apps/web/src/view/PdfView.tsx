// ページの表示。文書のページ木の順（core が読んだもの）に並べ、各ページを pdf.js で描く。
// 描くのは保存したバイト列（見えているもの＝保存されるもの）。見えているあたりのページだけを描き、
// 離れたページの画素は捨てる（ページ数が多くてもメモリが増え続けないように）。
// 同じ文書の新しい版（編集のあと）は、裏で読み込んで描き終えてから、ページごとに差し替える（画面を消さない）。
// 新しい版は、直しているページ（focus）を先に描き、見えているほかのページは、その後に描く（pdf.js は1ページずつ描く：
// 大きな文書で、直したページが、隣のページの描き直しを待っていた）。
import { flushSync } from "react-dom";
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Opened, Reader } from "./pdfjs";
import { offerGround } from "./ground";
import { timedAsync } from "../perf";

import { checkedReader, layout, samePaper, type Layout, type ReadPage, type Slot, type ViewPage } from "./layout";
export type { ViewPage } from "./layout";

type PdfJs = typeof import("./pdfjs");

/** ページの上に重ねるものが使う、座標の対応 */
export interface PageGeometry {
  /** ユーザー空間の点 (x, y) → ページの枠の左上からの CSS px：(a·x + c·y + e, b·x + d·y + f) */
  readonly toView: readonly [number, number, number, number, number, number];
  /** 今見えているページの画の版（まだ描いていなければ null） */
  readonly rendered: number | null;
  /** 今見えているページの画（pdf.js が描いた canvas。ページの枠いっぱいに伸ばしてある） */
  readonly canvas: () => HTMLCanvasElement | null;
}

/** 拡大の上限：実寸（1pt = 1/72 インチ、CSS では 96/72 px） */
const MAX_SCALE = 96 / 72;
/** 1枚の canvas の画素数の上限（ブラウザの制限とメモリを考えて） */
const MAX_CANVAS_PIXELS = 2 ** 24;
const GAP = 16;

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; pdfjs: PdfJs; opened: Opened; read: ReadPage; slots: readonly Slot[]; revision: number; scope: object };

/** 枠は全ページにあるが、版が変わったら今の版を受け取るのは、画を持つ（または編集中の）ページだけ。 */
const Edition = createContext<Extract<State, { status: "ready" }> | null>(null);
const Focus = createContext<number | null>(null);

export interface PdfViewProps {
  data: Uint8Array;
  password: string;
  pages: readonly ViewPage[];
  /** 文字だけの編集。同じ pages は同じページ木・寸法を表す。用紙や並びを変えるときは使わない */
  fixedSheets?: boolean;
  /** どの文書か。同じ source のまま data が変わったら、前の画を残したまま差し替える */
  source?: unknown;
  /** data の版。描き終えたページに data-rendered-revision として残す */
  revision?: number;
  /** 確定済みで、書き出しを待っている変更も含む版。古い描画を後から入れない */
  wantedRevision?: number;
  /** ページ（0 から）の上に重ねるもの（キャレットや選択） */
  overlay?: (page: number, geometry: PageGeometry) => React.ReactNode;
  /** 直しているページ（0 から）。新しい版では、このページを先に描く */
  focus?: number | null;
  /** 画面に出している版の文書（ページ一覧の縮小図に使う）。出していないあいだは null */
  onDocument?: (doc: ShownDocument | null) => void;
}

/** 画面に出している版の文書。read の読む文書は次の版に差し替わると片づけられる（使うときは失敗を受け止める） */
export interface ShownDocument {
  readonly read: ReadPage;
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

export function PdfView({ data, password, pages, source, fixedSheets = false, revision = 0, wantedRevision = revision, overlay, focus = null, onDocument }: PdfViewProps) {
  const [state, setState] = useState<State>({ status: "loading" });
  const first = useRef(new FirstDrawn());
  const wanted = useRef(wantedRevision);
  useLayoutEffect(() => {
    wanted.current = wantedRevision;
  }, [wantedRevision]);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  // 文書（と開くための情報）をまたがない。一つの画面を離れたら解析用のワーカーも手放す。
  const scope = useMemo<{ reader?: Reader; layout?: Layout; generation: number }>(() => ({ generation: 0 }), [source, password]);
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

  useEffect(() => {
    let cancelled = false;
    // 片づけの応答がなく読み直すとき、取り消された読み込みが、次の effect より先に失敗しうる。
    // この失敗で紙面と入力欄を消すと、再試行中に押した字を受け取れない。
    const generation = scope.generation;
    const stopped = () => cancelled || generation !== scope.generation;
    let opened: Opened | null = null;
    // 同じ文書の次の版なら、読み込めるまで前の版を見せておく
    setState((s) => (s.status === "ready" && source !== undefined && s.scope === scope ? s : { status: "loading" }));
    (async () => {
      const pdfjs = await import("./pdfjs");
      if (stopped()) return;
      if (source !== undefined) scope.reader ??= new pdfjs.Reader(() => {
        scope.generation++;
        setRetry((n) => n + 1);
      });
      opened = (scope.reader ?? pdfjs).open(data, password);
      const o = opened;
      const { pdf, known, plan } = await timedAsync("pdfjs-open", async () => {
        const pdf = await o.promise;
        const known = source !== undefined && fixedSheets && revision > 0 ? scope.layout : undefined;
        const plan = samePaper(known, pages, pdf.numPages) ? known : await layout(pdf, pages);
        return { pdf, known, plan };
      });
      if (stopped()) return;
      const present = (arrangement: Layout, read: ReadPage) => {
        if (stopped()) return;
        scope.layout = arrangement;
        const commit = () => setState({ status: "ready", pdfjs, opened: o, read, slots: arrangement.slots, revision, scope });
        // 同じ枠なら、画の要るページだけにその場で知らせる。
        if (known === arrangement) flushSync(commit);
        else commit();
      };
      const read: ReadPage = (index) => pdf.getPage(index + 1);
      if (known !== plan) return present(plan, read);
      present(plan, checkedReader(pdf, plan, () => {
        if (stopped()) return;
        scope.layout = undefined;
        void layout(pdf, pages).then((corrected) => present(corrected, read), (err: unknown) => {
          if (!stopped()) setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
        });
      }));
    })().catch((err: unknown) => {
      void opened?.destroy();
      if (!stopped()) setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      cancelled = true;
      // 画面に出したものは、次の版に差し替わってから片づける（下の effect）
      if (shown.current !== opened) void opened?.destroy();
    };
  }, [data, password, pages, source, fixedSheets, revision, scope, retry]);

  useEffect(() => {
    if (!current) return;
    return () => void current.destroy();
  }, [current]);

  const ready = state.status === "ready" && state.scope === scope ? state : null;
  useEffect(() => {
    if (!onDocument) return;
    if (!ready) return onDocument(null);
    onDocument({ read: ready.read, revision: ready.revision, pages: ready.slots });
  }, [onDocument, ready]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const slots = ready?.slots;
  const frames = useMemo(() => {
    if (!slots?.length || width <= 0) return null;
    // すべてのページに同じ倍率をかける（ページどうしの大きさの比を保つ）。いちばん幅の広いページを幅に合わせる。
    const widest = slots.reduce((w, s) => Math.max(w, s.width), 0);
    const scale = Math.min(MAX_SCALE, width / widest);
    return slots.map((slot, i) => (
      <PageSlot key={i} slot={slot} number={i + 1} scale={scale} overlay={overlay} active={focus === i}
        first={first.current} wanted={wanted} />
    ));
  }, [slots, width, overlay, focus]);

  let body: React.ReactNode;
  if (ready) body = <Edition.Provider value={ready}><Focus.Provider value={focus}>{frames}</Focus.Provider></Edition.Provider>;
  else if (state.status === "error") body = <p role="alert">ページを表示できませんでした：{state.message}</p>;
  else body = <p>表示を準備しています…</p>;
  return (
    <div ref={box} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: GAP }}>
      {body}
    </div>
  );
}

interface PageSlotProps {
  slot: Slot;
  number: number;
  scale: number;
  wanted: { readonly current: number };
  overlay: PdfViewProps["overlay"];
  /** ページを画面の外へ送っても、編集中の入力欄は手放さない（IMEを含む） */
  active: boolean;
  first: FirstDrawn;
}

const PageSlot = memo(function PageSlot({ slot, number, scale, overlay, active, first, wanted }: PageSlotProps) {
  const holder = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [status, setStatus] = useState<"pending" | "rendered" | "error">("pending");
  /** 今見えている画の版 */
  const [rendered, setRendered] = useState<number | null>(null);
  const cssWidth = slot.width * scale;
  const cssHeight = slot.height * scale;
  const { index } = slot;

  useEffect(() => {
    // 画面の上下1画面分までに入ったら描き、出たら捨てる
    const io = new IntersectionObserver(([e]) => setNear(e!.isIntersecting), { rootMargin: "100% 0px" });
    io.observe(holder.current!);
    return () => io.disconnect();
  }, []);

  const state = index === null ? "missing" : status;
  const t = slot.transform;
  return (
    <div
      data-page={number}
      data-state={state}
      data-rendered-revision={rendered ?? undefined}
      style={{ position: "relative", width: cssWidth, height: cssHeight, background: "#fff", boxShadow: "0 1px 4px rgba(0,0,0,.3)", flex: "none" }}
    >
      <div ref={holder} role="img" aria-label={`${number} ページ`} style={{ width: "100%", height: "100%" }} />
      {(near || active || rendered !== null) &&
        <Painter holder={holder} near={near} index={index} number={number} scale={scale} cssWidth={cssWidth} cssHeight={cssHeight}
          wanted={wanted} first={first} setStatus={setStatus} setRendered={setRendered} />}
      {(state === "missing" || state === "error") && (
        <p style={{ position: "absolute", inset: 0, margin: 0, display: "grid", placeItems: "center", color: "#a00" }}>
          {state === "missing" ? "このページは表示できません" : "このページを描けませんでした"}
        </p>
      )}
      {index !== null && (near || active || rendered !== null) &&
        overlay?.(number - 1, {
          toView: [t[0]! * scale, t[1]! * scale, t[2]! * scale, t[3]! * scale, t[4]! * scale, t[5]! * scale],
          rendered,
          canvas: () => (holder.current?.firstElementChild instanceof HTMLCanvasElement ? holder.current.firstElementChild : null),
        })}
    </div>
  );
});

interface PaintProps extends Pick<PageSlotProps, "number" | "scale" | "first" | "wanted"> {
  holder: { readonly current: HTMLDivElement | null };
  near: boolean;
  index: number | null;
  cssWidth: number;
  cssHeight: number;
  setStatus: (status: "pending" | "rendered" | "error") => void;
  setRendered: (revision: number | null) => void;
}

function Painter({ holder, near, index, number, scale, cssWidth, cssHeight, wanted, first, setStatus, setRendered }: PaintProps) {
  const { pdfjs, read, revision } = useContext(Edition)!;
  // 親の layout effect より先に子の描画が始まる。版と一緒に変わったときも、今の選択を読む。
  const focus = useContext(Focus);
  /** 今見えている画を描いた文書と倍率 */
  const drawn = useRef<{ read: ReadPage; scale: number } | null>(null);
  useLayoutEffect(() => {
    const el = holder.current!;
    const focused = focus === number - 1;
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
    let retire = () => {};
    // 大きさが変わったときの描き直しは、変化が落ち着くまで少し待つ（それまでは前の画を伸び縮みさせて見せる）。
    // 文書が変わったとき（編集のあと）は、すぐに描く。描き終えるまでは前の版の画が見えている。
    const resized = drawn.current !== null && drawn.current.read === read && drawn.current.scale !== scale;
    // 新しい版（前の版の画がある）で、ほかのページを直しているなら、そのページを描き終えるまで待つ
    const later = !resized && drawn.current !== null && drawn.current.read !== read && focus !== null && !focused;
    const draw = async () => {
      try {
        if (later) await Promise.race([first.wait(revision), new Promise((r) => setTimeout(r, FOCUS_WAIT))]);
        if (stopped) return;
        const started = performance.now();
        const page = await read(index);
        if (stopped || !page) return;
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
        // 離れた用紙に戻ったとき、空いた所にも古い版を新たに差し込まない。
        if (revision < wanted.current) {
          if (focused) first.done(revision);
          return;
        }
        performance.measure("page-render", { start: started, end: performance.now() });
        const publish = () => {
          retire = offerGround(canvas, (text) => pdfjs.withoutFirstLine(page, viewport, text));
          el.replaceChildren(canvas);
          drawn.current = { read, scale };
          setStatus("rendered");
          setRendered(revision);
        };
        // 新しい画と古い映しが1こまでも重ならないよう、差し替えと、その版に合わせた重ね直しは一緒に行う。
        if (drawn.current && drawn.current.read !== read) flushSync(publish);
        else publish();
        if (focused) first.done(revision);
      } catch (err) {
        if (focused) first.done(revision);
        if (!stopped && !pdfjs.isCancelled(err)) setStatus("error");
      }
    };
    const timer = resized ? setTimeout(draw, 150) : undefined;
    if (!resized) void draw();
    return () => {
      stopped = true;
      clearTimeout(timer);
      retire();
      cancel();
    };
    // focus は描き始めに読むだけ。キャレットを動かすたびに紙面を描き直さない。
  }, [near, pdfjs, read, index, scale, cssWidth, cssHeight, revision, first, wanted, number, holder, setStatus, setRendered]);

  return null;
}
