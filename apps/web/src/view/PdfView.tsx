// ページの表示。文書のページ木の順（core が読んだもの）に並べ、各ページを pdf.js で描く。
// 描くのは保存したバイト列（見えているもの＝保存されるもの）。見えているあたりのページだけを描き、
// 離れたページの画素は捨てる（ページ数が多くてもメモリが増え続けないように）。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PdfRef } from "@pdf-editor/core";
import type { Opened, PDFDocumentProxy } from "./pdfjs";

type PdfJs = typeof import("./pdfjs");

export interface ViewPage {
  /** ページのオブジェクト。pdf.js のページと突き合わせるのに使う。 */
  ref: PdfRef | null;
}

/** 表示する1ページ。index は pdf.js でのページ番号（0始まり）、null なら pdf.js では描けない。大きさは回転後の pt。 */
interface Slot {
  index: number | null;
  width: number;
  height: number;
}

/** 拡大の上限：実寸（1pt = 1/72 インチ、CSS では 96/72 px） */
const MAX_SCALE = 96 / 72;
/** 1枚の canvas の画素数の上限（ブラウザの制限とメモリを考えて） */
const MAX_CANVAS_PIXELS = 2 ** 24;
const GAP = 16;

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; pdfjs: PdfJs; pdf: PDFDocumentProxy; slots: Slot[] };

export function PdfView({ data, password, pages }: { data: Uint8Array; password: string; pages: ViewPage[] }) {
  const [state, setState] = useState<State>({ status: "loading" });
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let opened: Opened | null = null;
    setState({ status: "loading" });
    (async () => {
      const pdfjs = await import("./pdfjs");
      if (cancelled) return;
      opened = pdfjs.open(data, password);
      const pdf = await opened.promise;
      const slots = await layout(pdf, pages);
      if (!cancelled) setState({ status: "ready", pdfjs, pdf, slots });
    })().catch((err: unknown) => {
      if (!cancelled) setState({ status: "error", message: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      cancelled = true;
      void opened?.destroy();
    };
  }, [data, password, pages]);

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
    body = state.slots.map((slot, i) => (
      <PageSlot key={i} pdfjs={state.pdfjs} pdf={state.pdf} slot={slot} number={i + 1} scale={scale} />
    ));
  }
  return (
    <div ref={box} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: GAP }}>
      {body}
    </div>
  );
}

/** 文書のページを pdf.js のページと、ページのオブジェクトで突き合わせる（ページの数え方が食い違っても取り違えない）。 */
async function layout(pdf: PDFDocumentProxy, pages: ViewPage[]): Promise<Slot[]> {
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
    if (!page) return { index: null, width: 612, height: 792 };
    const viewport = page.getViewport({ scale: 1 });
    return { index, width: viewport.width, height: viewport.height };
  });
}

function PageSlot({ pdfjs, pdf, slot, number, scale }: { pdfjs: PdfJs; pdf: PDFDocumentProxy; slot: Slot; number: number; scale: number }) {
  const holder = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [status, setStatus] = useState<"pending" | "rendered" | "error">("pending");
  const cssWidth = slot.width * scale;
  const cssHeight = slot.height * scale;

  useEffect(() => {
    // 画面の上下1画面分までに入ったら描き、出たら捨てる
    const io = new IntersectionObserver(([e]) => setNear(e!.isIntersecting), { rootMargin: "100% 0px" });
    io.observe(holder.current!);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    const el = holder.current!;
    if (!near || slot.index === null) {
      el.replaceChildren();
      setStatus("pending");
      return;
    }
    let stopped = false;
    let cancel = () => {};
    // 描き直し（大きさが変わったとき）は、変化が落ち着くまで少し待つ。それまでは前の画を伸び縮みさせて見せる。
    const timer = setTimeout(
      async () => {
        try {
          const page = await pdf.getPage(slot.index! + 1);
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
          el.replaceChildren(canvas);
          setStatus("rendered");
        } catch (err) {
          if (!stopped && !pdfjs.isCancelled(err)) setStatus("error");
        }
      },
      el.childElementCount > 0 ? 150 : 0,
    );
    return () => {
      stopped = true;
      clearTimeout(timer);
      cancel();
    };
  }, [near, pdfjs, pdf, slot, scale, cssWidth, cssHeight]);

  const state = slot.index === null ? "missing" : status;
  return (
    <div
      role="img"
      aria-label={`${number} ページ`}
      data-page={number}
      data-state={state}
      style={{ position: "relative", width: cssWidth, height: cssHeight, background: "#fff", boxShadow: "0 1px 4px rgba(0,0,0,.3)", flex: "none" }}
    >
      <div ref={holder} style={{ width: "100%", height: "100%" }} />
      {(state === "missing" || state === "error") && (
        <p style={{ position: "absolute", inset: 0, margin: 0, display: "grid", placeItems: "center", color: "#a00" }}>
          {state === "missing" ? "このページは表示できません" : "このページを描けませんでした"}
        </p>
      )}
    </div>
  );
}
