// 外部画面へ移すなどで、CSS の寸法が同じでも、紙面を描く画素数は変わる。
export function paperDensity(): number {
  return typeof window === "undefined" ? 1 : window.devicePixelRatio || 1;
}

/** 一つの紙面だけで変更を監視し、別の画素比を監視し直す。 */
export function watchPaperDensity(changed: () => void): () => void {
  let known = paperDensity();
  let query: MediaQueryList | undefined;

  const unwatch = () => {
    if (query?.removeEventListener) query.removeEventListener("change", update);
    else query?.removeListener(update);
  };

  const watch = () => {
    query = window.matchMedia?.(`(resolution: ${known}dppx)`);
    if (query?.addEventListener) query.addEventListener("change", update);
    else query?.addListener(update);
  };

  function update() {
    const next = paperDensity();
    if (next === known) return;
    unwatch();
    known = next;
    watch();
    changed();
  }

  watch();
  window.addEventListener("resize", update);
  window.addEventListener("focus", update);
  return () => {
    unwatch();
    window.removeEventListener("resize", update);
    window.removeEventListener("focus", update);
  };
}
