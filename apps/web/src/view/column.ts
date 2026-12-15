// Both sheets and their thumbnails are vertical, ordered, non-overlapping
// rows. Observe the window, not every row on every frame, even at rest.
type Row = { readonly top: number; readonly bottom: number };

export function visibleRange(count: number, row: (i: number) => Row, top: number, bottom: number) {
  let lo = 0, hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (row(mid).bottom <= top) lo = mid + 1;
    else hi = mid;
  }
  const first = lo;
  while (lo < count && row(lo).top < bottom) lo++;
  return { first, end: lo };
}

/** Use actual row positions so mixed paper sizes, rotation, gaps, and zoom
 * need no duplicated layout arithmetic. No React update within a window. */
export function observeColumn(
  column: HTMLElement, rail: boolean, changed: (near: Set<number>) => void,
  visible?: (first: number, end: number) => void,
) {
  let frame = 0, first = -1, end = -1;
  const measure = () => {
    frame = 0;
    const viewport = rail ? column.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
    const margin = rail ? 150 : window.innerHeight;
    const rows = column.children;
    const next = visibleRange(rows.length, i => rows[i]!.getBoundingClientRect(),
      viewport.top - margin, viewport.bottom + margin);
    // スクロールしても予備の範囲が同じことがある。今見えるのはそのうちのどれか。
    if (visible) {
      let a = next.first, b = next.end;
      while (a < b && rows[a]!.getBoundingClientRect().bottom <= viewport.top) a++;
      while (a < b && rows[b - 1]!.getBoundingClientRect().top >= viewport.bottom) b--;
      visible(a, b);
    }
    if (first === next.first && end === next.end) return;
    ({ first, end } = next);
    const near = new Set<number>();
    for (let i = first; i < end; i++) near.add(i);
    changed(near);
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
  const scroller = rail ? column : window;
  const resize = new ResizeObserver(schedule);
  resize.observe(column);
  scroller.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  measure();
  return () => {
    cancelAnimationFrame(frame);
    scroller.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    resize.disconnect();
  };
}
