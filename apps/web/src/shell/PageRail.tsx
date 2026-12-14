// 左のページ一覧：紙面と同じページを小さく並べ、今読んでいるページを示す。押すとそのページへ移る。
// 縮小図は、打っているあいだは描き直さない（打つ手と画面の描き直しを邪魔しない）。手が止まってから、
// 一覧に見えている分だけを、なるべく紙面に描いてある画を縮めて作る。紙面にまだ描いていないページだけを pdf.js で描く。
// 描き直す前の縮小図は薄く見せ（data-thumb-state="stale"）、描けなかったページは灰色にする（"failed"）。前の版の画を
// 今の版のように見せない。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ShownDocument } from "../view/PdfView";

/** 縮小図の幅（CSS px） */
const THUMB = 104;
/** 最後の変更から、縮小図を描き直すまで待つ時間（ms） */
const SETTLE = 1500;

interface Thumb {
  /** 描いた版（まだなら -1） */
  revision: number;
  /** その版を描けなかった */
  failed?: boolean;
}

type ThumbState = "current" | "stale" | "failed";

export function PageRail({ doc, current, onGo }: { doc: ShownDocument | null; current: number; onGo: (page: number) => void }) {
  const rail = useRef<HTMLElement>(null);
  const [pages, setPages] = useState<ShownDocument["pages"]>([]);
  useEffect(() => {
    if (doc) setPages(doc.pages);
  }, [doc]);

  // 今のページが一覧の外に出たら、一覧の方を動かす（画面全体は動かさない）
  useLayoutEffect(() => {
    const el = rail.current;
    const item = el?.querySelector<HTMLElement>(`[data-thumb="${current + 1}"]`);
    if (!el || !item) return;
    const top = item.offsetTop - el.offsetTop;
    if (top < el.scrollTop) el.scrollTop = top - 8;
    else if (top + item.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = top + item.offsetHeight - el.clientHeight + 8;
  }, [current]);

  // 縮小図を描く：版が変わって手が止まったら、一覧に見えている分を描き直す
  const drawn = useRef(new Map<number, Thumb>());
  const visible = useRef(new Set<number>());
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const el = rail.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const n = Number((e.target as HTMLElement).dataset.thumb) - 1;
          if (e.isIntersecting) visible.current.add(n);
          else visible.current.delete(n);
        }
        setTick((t) => t + 1);
      },
      { root: el, rootMargin: "50% 0px" },
    );
    for (const item of el.querySelectorAll("[data-thumb]")) io.observe(item);
    return () => io.disconnect();
  }, [pages]);

  // 最後に版が変わった時刻（最初の版は待たずに描く）
  const changedAt = useRef(0);
  const lastRevision = useRef<number | null>(null);
  if (doc && lastRevision.current !== doc.revision) {
    if (lastRevision.current !== null) changedAt.current = performance.now();
    lastRevision.current = doc.revision;
  }
  useEffect(() => {
    if (!doc) return;
    let stopped = false;
    let cancel = () => {};
    const item = (n: number) => rail.current?.querySelector<HTMLElement>(`[data-thumb="${n + 1}"]`) ?? null;
    const mark = (n: number, thumb: Thumb) => {
      drawn.current.set(n, thumb);
      const el = item(n);
      if (el) el.dataset.thumbState = thumb.failed ? "failed" : "current";
    };
    // 今の版をまだ描いていない縮小図は、古い画だと分かるようにする
    for (const el of rail.current?.querySelectorAll<HTMLElement>("[data-thumb]") ?? []) {
      const n = Number(el.dataset.thumb) - 1;
      const thumb = drawn.current.get(n);
      const state: ThumbState = !thumb || thumb.revision < doc.revision ? "stale" : thumb.failed ? "failed" : "current";
      el.dataset.thumbState = state;
    }
    const pass = async () => {
      for (const n of [...visible.current].sort((a, b) => a - b)) {
        if (stopped) return;
        if ((drawn.current.get(n)?.revision ?? -1) >= doc.revision) continue;
        const target = rail.current?.querySelector<HTMLCanvasElement>(`[data-thumb="${n + 1}"] canvas`);
        const info = doc.pages[n];
        if (!target || !info) continue;
        // 紙面の枠は、文書のページの並びの順（続きのページの枠は data-page が「番号.何枚目か」）
        const slot = document.querySelectorAll<HTMLElement>("main [data-page]")[n];
        const shown = slot?.querySelector<HTMLCanvasElement>("canvas");
        // 紙面に今の版が描いてあれば、それを縮める
        if (slot && shown && slot.dataset.renderedRevision === String(doc.revision)) {
          copy(shown, target);
          mark(n, { revision: doc.revision });
          continue;
        }
        // pdf.js では描けないページ：前の版の画を残さず、灰色にする（紙面も描けないと示している）
        if (info.index === null) {
          blank(target);
          mark(n, { revision: doc.revision, failed: true });
          continue;
        }
        // 紙面の近くにあるページ（描いている・描き終えた）は、紙面の画を待つ。同じページを二度描かない
        if (slot && (slot.dataset.state === "rendered" || near(slot))) continue;
        try {
          const page = await doc.pdf.getPage(info.index + 1);
          if (stopped) return;
          const scale = (THUMB * Math.min(window.devicePixelRatio || 1, 2)) / info.width;
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          const task = page.render({ canvas, viewport });
          cancel = () => task.cancel();
          await task.promise;
          if (stopped) return;
          copy(canvas, target);
          mark(n, { revision: doc.revision });
        } catch {
          // 次の版に差し替わって片づけられた（次の版で描く）
          if (stopped) return;
          // 描けなかった：前の版の画を残さず、灰色にする。次の版でまた描いてみる
          blank(target);
          mark(n, { revision: doc.revision, failed: true });
        }
        // 1枚ごとに主の流れを空ける
        await new Promise((r) => setTimeout(r, 0));
      }
      // 紙面が描き終えるのを待ったページは、少ししてから描く
      if (!stopped && [...visible.current].some((n) => (drawn.current.get(n)?.revision ?? -1) < doc.revision)) {
        retry = setTimeout(() => setTick((t) => t + 1), 1000);
      }
    };
    let retry: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => void pass(), Math.max(200, changedAt.current + SETTLE - performance.now()));
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(retry);
      cancel();
    };
  }, [doc, tick]);

  return (
    <nav className="page-rail" ref={rail} aria-label="ページ一覧">
      {pages.map((p, i) => {
        const height = Math.round((THUMB * p.height) / p.width);
        return (
          <button
            type="button"
            key={i}
            data-thumb={i + 1}
            aria-current={i === current ? "page" : undefined}
            aria-label={`${i + 1} ページへ移る`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onGo(i)}
          >
            <canvas width={THUMB} height={height} style={{ width: THUMB, height }} aria-hidden="true" />
            <span aria-hidden="true">{i + 1}</span>
          </button>
        );
      })}
    </nav>
  );
}

/** 紙面がそのページを描く範囲（見えている所の上下1画面分）にあるか */
function near(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom > -window.innerHeight && r.top < 2 * window.innerHeight;
}

function copy(from: HTMLCanvasElement, to: HTMLCanvasElement) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.round(THUMB * ratio);
  const height = Math.round((width * from.height) / from.width);
  if (to.width !== width || to.height !== height) {
    to.width = width;
    to.height = height;
  }
  const g = to.getContext("2d");
  if (!g) return;
  g.imageSmoothingQuality = "high";
  g.fillStyle = "#fff";
  g.fillRect(0, 0, width, height);
  g.drawImage(from, 0, 0, width, height);
}

/** 描けなかったページの縮小図：前の画を消して灰色にする */
function blank(to: HTMLCanvasElement) {
  const g = to.getContext("2d");
  if (!g) return;
  g.fillStyle = "#e4e2dd";
  g.fillRect(0, 0, to.width, to.height);
}

/** 今読んでいるページ（0 から）：画面の上から 3 分の 1 の高さにあるページ */
export function useCurrentPage(count: number, doc: unknown): number {
  const [current, setCurrent] = useState(0);
  useEffect(() => {
    if (count === 0) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const slots = document.querySelectorAll<HTMLElement>("main [data-page]");
      if (slots.length === 0) return;
      const line = window.innerHeight / 3;
      // ページは上から順に並ぶ：線より上で始まる最後のページ
      let lo = 0;
      let hi = slots.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (slots[mid]!.getBoundingClientRect().top <= line) lo = mid;
        else hi = mid - 1;
      }
      setCurrent(lo);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    schedule();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [count, doc]);
  return current;
}

/** 左の一覧を出せる広さか（狭い画面では、紙面に場所を譲る） */
export function useWide(min = 1000): boolean {
  const query = `(min-width: ${min}px)`;
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return wide;
}
