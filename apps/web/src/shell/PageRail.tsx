// 左のページ一覧：紙面と同じページを小さく並べ、今読んでいるページを示す。押すとそのページへ移る。
// 縮小図は、打っているあいだは描き直さない（打つ手と画面の描き直しを邪魔しない）。手が止まってから、
// 一覧に見えている分だけを、なるべく紙面に描いてある画を縮めて作る。紙面にまだ描いていないページだけを pdf.js で描く。
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ShownDocument } from "../view/PdfView";

/** 縮小図の幅（CSS px） */
const THUMB = 104;
/** 最後の変更から、縮小図を描き直すまで待つ時間（ms） */
const SETTLE = 1500;

interface Thumb {
  /** 描いた版（まだなら -1） */
  revision: number;
}

export const PageRail = memo(function PageRail({ doc, current, onGo }: { doc: ShownDocument | null; current: number; onGo: (page: number) => void }) {
  const rail = useRef<HTMLElement>(null);
  const [pages, setPages] = useState<ShownDocument["pages"]>([]);
  useEffect(() => {
    setPages(doc?.pages ?? []);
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
  // 同じ版でも、再試行や枠の照合し直しで文書が切り替わる。昔の成功・失敗の印は引き継がない。
  useEffect(() => {
    drawn.current.clear();
  }, [doc?.read]);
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
    return () => {
      io.disconnect();
      visible.current.clear();
    };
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
    const pass = async () => {
      for (const n of [...visible.current].sort((a, b) => a - b)) {
        if (stopped) return;
        if ((drawn.current.get(n)?.revision ?? -1) >= doc.revision) continue;
        const target = rail.current?.querySelector<HTMLCanvasElement>(`[data-thumb="${n + 1}"] canvas`);
        const info = doc.pages[n];
        if (!target || !info) continue;
        const slot = document.querySelector<HTMLElement>(`[data-page="${n + 1}"]`);
        const shown = slot?.querySelector<HTMLCanvasElement>('[role="img"] canvas');
        // 紙面に今の版が描いてあれば、それを縮める
        if (slot && shown && slot.dataset.renderedRevision === String(doc.revision)) {
          if (copy(shown, target)) drawn.current.set(n, { revision: doc.revision });
          continue;
        }
        // 紙面に描いてあるはずのページ（近くにある）は、紙面が描き終えるのを待つ
        if (info.index === null || slot?.dataset.state === "error") {
          clearPicture(target);
          drawn.current.set(n, { revision: doc.revision });
          continue;
        }
        // 紙面の近くにあるページ（描いている・描き終えた）は、紙面の画を待つ。同じページを二度描かない
        if (slot && (slot.dataset.state === "rendered" || near(slot))) continue;
        try {
          const page = await doc.read(info.index);
          if (stopped || !page) return;
          const scale = (THUMB * Math.min(window.devicePixelRatio || 1, 2)) / info.width;
          const viewport = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          const task = page.render({ canvas, viewport });
          cancel = () => task.cancel();
          await task.promise;
          if (stopped) return;
          if (copy(canvas, target)) drawn.current.set(n, { revision: doc.revision });
        } catch {
          // 次の版に差し替わって片づけられた（次の版で描く）・描けないページ（白いままにする）
          if (stopped) return;
          clearPicture(target);
          drawn.current.set(n, { revision: doc.revision });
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

  const items = useMemo(() => pages.map((p, i) => {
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
  }), [pages, current, onGo]);
  return (
    <nav className="page-rail" ref={rail} aria-label="ページ一覧">
      {items}
    </nav>
  );
});

/** 紙面がそのページを描く範囲（見えている所の上下1画面分）にあるか */
function near(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  return r.bottom > -window.innerHeight && r.top < 2 * window.innerHeight;
}

/** 前の版の縮小図を残さない。描画面自体が取れないときも、大きさを設定し直すと白紙に戻る。 */
function clearPicture(canvas: HTMLCanvasElement) {
  canvas.width = canvas.width;
}

function copy(from: HTMLCanvasElement, to: HTMLCanvasElement): boolean {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.round(THUMB * ratio);
  const height = Math.round((width * from.height) / from.width);
  if (to.width !== width || to.height !== height) {
    to.width = width;
    to.height = height;
  }
  try {
    const g = to.getContext("2d");
    if (g) {
      g.imageSmoothingQuality = "high";
      g.fillStyle = "#fff";
      g.fillRect(0, 0, width, height);
      g.drawImage(from, 0, 0, width, height);
      return true;
    }
  } catch {
    // 描画面を使えるようになれば、次の見直しで写し直す。
  }
  clearPicture(to);
  return false;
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
