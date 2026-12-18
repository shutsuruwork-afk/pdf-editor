// ページの表示。文書のページ木の順（core が読んだもの）に並べ、各ページを pdf.js で描く。
// 描くのは保存したバイト列（見えているもの＝保存されるもの）。見えているあたりのページだけを描き、
// 離れたページの画素は捨てる（ページ数が多くてもメモリが増え続けないように）。
// 同じ文書の新しい版（編集のあと）は、裏で読み込んで描き終えてから、ページごとに差し替える（画面を消さない）。
// 新しい版は、直しているページ（focus）を先に描き、見えているほかのページは、その後に描く（pdf.js は1ページずつ描く：
// 大きな文書で、直したページが、隣のページの描き直しを待っていた）。
// 取り消し・やり直しで文書が前の中身にそっくり戻ったら（編集の状態の content）、直しているページは、その中身を前に描いた
// 画を、描き直しを待たずに上に重ねて見せる（同じ中身・同じ大きさと倍率なら、描き直しと画素まで同じ）。描き直しが
// 届けば外す。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Opened, PDFDocumentProxy, Reader } from "./pdfjs";
import { timedAsync } from "../perf";
import { RecentPaper, releaseCanvas } from "./recent-paper";

type PdfJs = typeof import("./pdfjs");

export interface ViewPage {
  /** ページのオブジェクト（番号）。pdf.js のページと突き合わせるのに使う。 */
  readonly ref: { readonly num: number; readonly gen: number } | null;
}

/** ページの上に重ねるものが使う、座標の対応 */
export interface PageGeometry {
  /** ユーザー空間の点 (x, y) → ページの枠の左上からの CSS px：(a·x + c·y + e, b·x + d·y + f) */
  readonly toView: readonly [number, number, number, number, number, number];
  /** 今見えているページの画の版（まだ描いていなければ null） */
  readonly rendered: number | null;
  /** 今見えているページの画（pdf.js が描いた canvas。ページの枠いっぱいに伸ばしてある） */
  readonly canvas: () => HTMLCanvasElement | null;
  /** 今見えているページの画を描いたバイト列（まだ描いていなければ null） */
  readonly shown?: () => Uint8Array | null;
  /**
   * 別のバイト列（見えている版に変更を足したもの）のこのページを、今見えている画と同じ描き方（倍率・画素の大きさ）で、
   * 画面に出さずに描く（edit/row-ink.ts の下地）。ページの画の描き直しとは別の読み手で描く（取り合わない）。
   * 描けない・見えている画の描き方が替わった・cancel したら null
   */
  readonly drawAlike?: (data: Uint8Array) => { readonly promise: Promise<HTMLCanvasElement | null>; readonly cancel: () => void };
}

/** 表示する1ページ。index は pdf.js でのページ番号（0始まり）、null なら pdf.js では描けない。大きさは回転後の pt。 */
interface Slot {
  index: number | null;
  width: number;
  height: number;
  /** ユーザー空間 → 倍率 1 の表示（pt、左上が原点） */
  transform: readonly number[];
}

/** 拡大の上限：実寸（1pt = 1/72 インチ、CSS では 96/72 px） */
const MAX_SCALE = 96 / 72;
/** 1枚の canvas の画素数の上限（ブラウザの制限とメモリを考えて） */
const MAX_CANVAS_PIXELS = 2 ** 24;
const GAP = 16;

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; pdfjs: PdfJs; opened: Opened; pdf: PDFDocumentProxy; data: Uint8Array; slots: Slot[]; revision: number; content: number; scope: object };

/** 文書の今の中身（編集の状態の revision と content）。画面に出した版より新しく、前に描いた中身に戻ったときに使う */
export interface Ahead {
  readonly revision: number;
  readonly content: number;
}

export interface PdfViewProps {
  data: Uint8Array;
  password: string;
  pages: readonly ViewPage[];
  /** どの文書か。同じ source のまま data が変わったら、前の画を残したまま差し替える */
  source?: unknown;
  /** data の版。描き終えたページに data-rendered-revision として残す */
  revision?: number;
  /** data の中身の版（編集の状態の content：同じ値なら、同じ紙面に描ける）。なければ revision */
  content?: number;
  /**
   * 文書の今の版と中身（映し・予測があるあいだは null）。data より新しい版で、直しているページを、その中身で前に描いた画が
   * あれば、描き直しを待たずに見せる
   */
  ahead?: Ahead | null;
  /** ページ（0 から）の上に重ねるもの（キャレットや選択） */
  overlay?: (page: number, geometry: PageGeometry) => React.ReactNode;
  /** 直しているページ（0 から）。新しい版では、このページを先に描く */
  focus?: number | null;
  /** 今読んでいるページ（0 から）。近くにあるだけの紙面は、遠くへ移ったら覚えない。 */
  reading?: number;
  /** 画面に出している版の文書（ページ一覧の縮小図に使う）。出していないあいだは null */
  onDocument?: (doc: ShownDocument | null) => void;
}

/** 画面に出している版の文書。pdf は次の版に差し替わると片づけられる（使うときは失敗を受け止める） */
export interface ShownDocument {
  readonly pdf: PDFDocumentProxy;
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

export function PdfView({ data, password, pages, source, revision = 0, content = revision, ahead = null, overlay, focus = null, reading = -1, onDocument }: PdfViewProps) {
  const [state, setState] = useState<State>({ status: "loading" });
  const first = useRef(new FirstDrawn());
  // 直しているページは、描き方を決めるときに読む（変わっただけでは、描き直さない）
  const focused = useRef(focus);
  focused.current = focus;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  // 文書（と開くための情報）をまたがない。一つの画面を離れたら解析用のワーカーも手放す。
  // side は、画面に出さない画（下地）を描く別の読み手（ページの画の描き直しと、解析・描画のワーカーを取り合わない）
  const scope = useMemo<{ reader?: Reader; side?: Reader; generation: number }>(() => ({ generation: 0 }), [source, password]);
  // 前に描いた画は、文書（と開くための情報）をまたがない
  const pictures = useMemo(() => new Pictures(), [scope]);
  useEffect(() => () => pictures.clear(), [pictures]);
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
    scope.side?.close();
    scope.side = undefined;
  }, [scope]);

  useEffect(() => {
    let cancelled = false;
    // 読み手が壊れて読み直すとき、片づけた読み込みの失敗は、次の effect より先に届きうる。それで紙面と入力欄を
    // 消すと、読み直しのあいだに打った字を受け取れない（入力が欠ける）。読み直しを決めた時点で、この回の答えは捨てる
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
      const { pdf, slots } = await timedAsync("pdfjs-open", async () => {
        const pdf = await o.promise;
        return { pdf, slots: await layout(pdf, pages) };
      });
      if (stopped()) return;
      setState({ status: "ready", pdfjs, opened, pdf, data, slots, revision, content, scope });
    })().catch((err: unknown) => {
      void opened?.destroy();
      if (!stopped()) setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      cancelled = true;
      // 画面に出したものは、次の版に差し替わってから片づける（下の effect）
      if (shown.current !== opened) void opened?.destroy();
    };
  }, [data, password, pages, source, revision, content, scope, retry]);

  useEffect(() => {
    if (!current) return;
    return () => void current.destroy();
  }, [current]);

  const ready = state.status === "ready" && state.scope === scope ? state : null;
  const readyPdfjs = ready?.pdfjs;
  const shownPdf = ready?.pdf;
  const recent = useMemo(() => new RecentPaper(), [scope, shownPdf]);
  // 読んだ紙面を戻せるのは、入力の予測・取り消しの先読みの途中でなく、本当に編集の画と資料の画が同じときだけ。
  const settled = useRef<Ahead | null>(ahead);
  settled.current = ahead;
  useEffect(() => () => recent.clear(), [recent]);
  // 下地を描くバイト列を開く（文書ごとの別の読み手。壊れたら捨て、次に頼まれたときに起こし直す）
  const openSide = useCallback((bytes: Uint8Array): Opened | null => {
    if (!readyPdfjs || source === undefined) return null;
    const reader = (scope.side ??= new readyPdfjs.Reader(() => {
      if (scope.side === reader) scope.side = undefined;
    }, false));
    return reader.open(bytes, password);
  }, [readyPdfjs, scope, source, password]);
  useEffect(() => {
    if (!onDocument) return;
    if (!ready) return onDocument(null);
    onDocument({ pdf: ready.pdf, revision: ready.revision, pages: ready.slots.map(({ index, width, height }) => ({ index, width, height })) });
  }, [onDocument, ready]);

  useLayoutEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  let body: React.ReactNode = null;
  if (state.status === "loading" || (state.status === "ready" && state.scope !== scope)) body = <p>表示を準備しています…</p>;
  else if (state.status === "error") body = <p role="alert">ページを表示できませんでした：{state.message}</p>;
  else if (width > 0 && state.slots.length > 0) {
    // すべてのページに同じ倍率をかける（ページどうしの大きさの比を保つ）。いちばん幅の広いページを幅に合わせる。
    const widest = Math.max(...state.slots.map((s) => s.width));
    const scale = Math.min(MAX_SCALE, width / widest);
    body = state.slots.map((slot, i) => (
      <PageSlot key={i} pdfjs={state.pdfjs} pdf={state.pdf} data={state.data} openSide={openSide} slot={slot} number={i + 1} scale={scale} revision={state.revision} content={state.content}
        ahead={focus === i ? ahead : null} pictures={pictures} recent={recent} settled={settled} reading={i === reading} overlay={overlay} focus={focused} first={first.current} />
    ));
  }
  return (
    <div ref={box} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: GAP }}>
      {body}
    </div>
  );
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
    if (!page) return { index: null, width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] };
    const viewport = page.getViewport({ scale: 1 });
    return { index, width: viewport.width, height: viewport.height, transform: viewport.transform as number[] };
  });
}

/** 前に描いた画を覚えておく数と、その画素の合計の上限（直しているページの画だけを覚える） */
const PICTURES = 3;
const PICTURE_PIXELS = 2 ** 24;

/** 重ねて見せる、前に描いた画の置き方（ページの画と同じ所・同じ大きさ） */
const COVER_STYLE = "display:block;width:100%;height:100%;position:absolute;inset:0";

/**
 * 前に描いたページの画（canvas そのもの。写さない）を、ページ・描き方（pdf.js でのページ番号・倍率・画素の比・大きさ・
 * 向き）・中身の版ごとに、少しだけ覚える。古いものから捨て、画面に出ていない canvas の画素は捨てるときに手放す
 */
class Pictures {
  private list: { page: number; key: string; content: number; canvas: HTMLCanvasElement }[] = [];
  keep(page: number, key: string, content: number, canvas: HTMLCanvasElement): void {
    const same = (p: { page: number; key: string; content: number }) => p.page === page && p.key === key && p.content === content;
    for (const p of this.list) if (same(p) && p.canvas !== canvas) releaseCanvas(p.canvas);
    this.list = this.list.filter((p) => !same(p) && p.canvas !== canvas);
    this.list.push({ page, key, content, canvas });
    let pixels = this.list.reduce((n, p) => n + p.canvas.width * p.canvas.height, 0);
    while (this.list.length > PICTURES || (this.list.length > 1 && pixels > PICTURE_PIXELS)) {
      const old = this.list.shift()!;
      pixels -= old.canvas.width * old.canvas.height;
      releaseCanvas(old.canvas);
    }
  }
  find(page: number, key: string, content: number): HTMLCanvasElement | null {
    return this.list.find((p) => p.page === page && p.key === key && p.content === content)?.canvas ?? null;
  }
  /** ページ page の画を忘れる（page がなければ、すべて） */
  clear(page?: number): void {
    for (const p of this.list) if (page === undefined || p.page === page) releaseCanvas(p.canvas);
    this.list = this.list.filter((p) => page !== undefined && p.page !== page);
  }
}

/** 画の画素の比（画面の画素の比。canvas の画素数の上限を超えるなら下げる）。描くときと、前の画を探すときに使う */
const ratioOf = (cssWidth: number, cssHeight: number) => Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)));

interface PageSlotProps {
  pdfjs: PdfJs;
  pdf: PDFDocumentProxy;
  /** pdf のバイト列 */
  data: Uint8Array;
  /** 下地（画面に出さない画）を描くバイト列を開く */
  openSide: (data: Uint8Array) => Opened | null;
  slot: Slot;
  number: number;
  scale: number;
  revision: number;
  /** revision の中身の版 */
  content: number;
  /** 文書の今の版と中身（直しているページだけ。ほかは null） */
  ahead: Ahead | null;
  pictures: Pictures;
  recent: RecentPaper;
  settled: React.RefObject<Ahead | null>;
  reading: boolean;
  overlay: PdfViewProps["overlay"];
  /** 直しているページ（0 から） */
  focus: { readonly current: number | null };
  first: FirstDrawn;
}

/**
 * 1ページの枠（画と、その上の層）。props が変わらなければ描き直さない：編集の状態が変わるたびに画面全体が描き直され、
 * 200ページの本では、行を押すだけで全ページの枠を作り直していた（監査 #53）。上の層（PageOverlay）は、自分のページに
 * 関わる状態だけを自分で見る
 */
const PageSlot = memo(function PageSlot({ pdfjs, pdf, data, openSide, slot, number, scale, revision, content, ahead, pictures, recent, settled, reading, overlay, focus, first }: PageSlotProps) {
  const holder = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [status, setStatus] = useState<"pending" | "rendered" | "error">("pending");
  /** 今見えている画の版 */
  const [rendered, setRendered] = useState<number | null>(null);
  /** 今見えている画を描いた文書と倍率、その画（canvas）・版・中身の版と描き方 */
  const drawn = useRef<{ pdf: PDFDocumentProxy; data: Uint8Array; scale: number; canvas: HTMLCanvasElement; revision: number; content: number; key: string } | null>(null);
  // 一度読んだ、今の画そのものだけを覚える（版や倍率が替わって近くで描いた別の画は、読んだことにしない）。
  const readPaper = useRef<HTMLCanvasElement | null>(null);
  useLayoutEffect(() => {
    if (reading && drawn.current) readPaper.current = drawn.current.canvas;
  }, [reading, rendered]);
  const cssWidth = slot.width * scale;
  const cssHeight = slot.height * scale;
  const { index } = slot;
  // 描き方：これが同じで中身が同じなら、同じ画素に描ける
  const key = `${index} ${scale} ${ratioOf(cssWidth, cssHeight)} ${cssWidth} ${cssHeight} ${slot.transform.join(" ")}`;

  // 前に描いた画を上に重ねて見せる：文書の今の版（ahead）が、見えている画の版より新しく、その中身を同じ描き方で前に描いた
  // 画があるときだけ。描き直しが届いたら（ページの画を替えると一緒に外れる）、まだ要るなら重ね直す
  const cover = useRef<HTMLCanvasElement | null>(null);
  const covering = useRef(() => {});
  covering.current = () => {
    const el = holder.current;
    const shown = drawn.current;
    const want = el && shown && ahead && ahead.revision > shown.revision && ahead.content !== shown.content && shown.key === key
      ? pictures.find(number, key, ahead.content)
      : null;
    if (cover.current === want && (!want || want.parentNode === el)) return;
    if (cover.current && cover.current.parentNode === el && cover.current !== el!.firstElementChild) cover.current.remove();
    cover.current = null;
    if (!want || want === shown!.canvas) return;
    want.style.cssText = COVER_STYLE;
    el!.appendChild(want);
    cover.current = want;
  };
  useLayoutEffect(() => covering.current(), [ahead, key, rendered]);

  useEffect(() => {
    // 画面の上下1画面分までに入ったら描き、出たら捨てる
    const io = new IntersectionObserver(([e]) => setNear(e!.isIntersecting), { rootMargin: "100% 0px" });
    io.observe(holder.current!);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    const el = holder.current!;
    const focused = focus.current === number - 1;
    const current = settled.current?.revision === revision && settled.current.content === content;
    if (!near || index === null) {
      const prior = drawn.current;
      el.replaceChildren();
      cover.current = null;
      if (current && prior && readPaper.current === prior.canvas && prior.pdf === pdf && prior.key === key &&
          prior.revision === revision && prior.content === content) recent.keep(number, prior);
      drawn.current = null;
      readPaper.current = null;
      pictures.clear(number);
      setStatus("pending");
      setRendered(null);
      // 直しているページが見えていなければ、ほかのページは待たない
      if (focused) first.done(revision);
      return;
    }
    // 同じ画を同じ大きさの面に戻すだけ：縮小図は使わず、版・中身の印と座標も普通の紙面と同じ。
    const returned = !current || drawn.current ? null : recent.take(number, key, revision, content);
    if (returned) {
      el.replaceChildren(returned);
      drawn.current = { pdf, data, scale, canvas: returned, revision, content, key };
      setStatus("rendered");
      setRendered(revision);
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
    const draw = async () => {
      try {
        if (later) await Promise.race([first.wait(revision), new Promise((r) => setTimeout(r, FOCUS_WAIT))]);
        if (stopped) return;
        const started = performance.now();
        const page = await pdf.getPage(index + 1);
        if (stopped) return;
        const ratio = ratioOf(cssWidth, cssHeight);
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
        // 直しているページの前の画は覚えておく（取り消し・やり直しで、その中身に戻ったら見せる）
        const before = drawn.current;
        if (before && focus.current === number - 1) pictures.keep(number, before.key, before.content, before.canvas);
        el.replaceChildren(canvas);
        cover.current = null;
        drawn.current = { pdf, data, scale, canvas, revision, content, key };
        covering.current();
        setStatus("rendered");
        setRendered(revision);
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
      cancel();
    };
    // data は pdf と一緒に替わる
  }, [near, pdfjs, pdf, index, scale, cssWidth, cssHeight, revision, content, key, pictures, recent, settled, number, focus, first]);

  // 見えている画と同じ描き方で、別のバイト列のこのページを描く（PageGeometry.drawAlike）
  const drawAlike = useCallback((bytes: Uint8Array) => {
    let stopped = false;
    let stop = () => {};
    const shown = drawn.current;
    const promise = (async () => {
      if (!shown || shown.key !== key || index === null) return null;
      const opened = openSide(bytes);
      if (!opened) return null;
      stop = () => void opened.destroy();
      try {
        const pdf = await opened.promise;
        if (stopped) return null;
        const page = await pdf.getPage(index + 1);
        if (stopped) return null;
        const viewport = page.getViewport({ scale: scale * ratioOf(cssWidth, cssHeight) });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        if (canvas.width !== shown.canvas.width || canvas.height !== shown.canvas.height) return null;
        const task = page.render({ canvas, viewport });
        stop = () => {
          task.cancel();
          void opened.destroy();
        };
        await task.promise;
        return stopped || drawn.current?.key !== key ? null : canvas;
      } catch {
        return null;
      } finally {
        void opened.destroy();
      }
    })();
    return {
      promise,
      cancel: () => {
        stopped = true;
        stop();
      },
    };
  }, [openSide, index, key, scale, cssWidth, cssHeight]);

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
      {(state === "missing" || state === "error") && (
        <p style={{ position: "absolute", inset: 0, margin: 0, display: "grid", placeItems: "center", color: "#a00" }}>
          {state === "missing" ? "このページは表示できません" : "このページを描けませんでした"}
        </p>
      )}
      {index !== null &&
        overlay?.(number - 1, {
          toView: [t[0]! * scale, t[1]! * scale, t[2]! * scale, t[3]! * scale, t[4]! * scale, t[5]! * scale],
          rendered,
          canvas: () => (holder.current?.firstElementChild instanceof HTMLCanvasElement ? holder.current.firstElementChild : null),
          shown: () => drawn.current?.data ?? null,
          drawAlike,
        })}
    </div>
  );
});
