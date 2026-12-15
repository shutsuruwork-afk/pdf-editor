type Paper = { getSnapshot(): { revision: number } };
type Press = { page: number; revision: number; device: string; time: number; x: number; y: number; count: number };

/** 続けて押したとみなす間隔（ms）と距離（CSS px）。文書ごとに直前の1回だけを覚える。 */
const MULTI_CLICK_MS = 450;
const MULTI_CLICK_DISTANCE = 5;
const previous = new WeakMap<Paper, Press>();

/**
 * 指を置いただけでは、字を押したのか、紙面を送る・拡大するのかは分からない。
 * ブラウザが指の操作を引き取ると pointerup の代わりに pointercancel が来る。
 * 取り消すまで仮に選ぶのではなく、離すまで選択の操作を一つも送らない。
 * なぞって離したときだけ最後の点も渡す。マウスとペンはこれまでどおりその場で押す。
 */
export function paperPress(
  target: HTMLElement,
  start: PointerEvent,
  paper: Paper,
  page: number | null,
  accept: (drag: PointerEvent | null, count: number) => void,
): void {
  // 余白や別ページでも、指を置いたら前の連打は一旦切る。紙面を送った後で同じ画面位置を
  // 押しても、そこに来た別の字をダブルタップで選んだことにはしない。
  const last = previous.get(paper);
  previous.delete(paper);
  const revision = paper.getSnapshot().revision;
  function press(drag: PointerEvent | null) {
    const { clientX: x, clientY: y, timeStamp: time, pointerType: device } = start;
    const again = last && last.page === page && last.revision === revision && last.device === device &&
      time - last.time < MULTI_CLICK_MS && Math.hypot(x - last.x, y - last.y) < MULTI_CLICK_DISTANCE;
    const count = again ? last.count + 1 : 1;
    if (page !== null) previous.set(paper, { page, revision, device, time, x, y, count });
    accept(drag, count);
  }
  if (start.pointerType !== "touch") return press(null);
  if (!start.isPrimary) return;
  const win = target.ownerDocument.defaultView;
  if (!win) return;

  // 2本目は別のページにも置ける。指を置いている間だけ、窓全体で確かめる。
  const pending = new AbortController();
  const options = { capture: true, signal: pending.signal };
  const cancel = () => pending.abort();
  let drag: PointerEvent | null = null;
  win.addEventListener("pointerdown", cancel, options);
  win.addEventListener("pointercancel", cancel, options);
  win.addEventListener("lostpointercapture", cancel, options);
  win.addEventListener("scroll", (ev) => {
    // 入力欄の中だけが動いても、紙面上の点は変わらない。
    const scroller = ev.target;
    if (scroller === win || scroller === target.ownerDocument || (scroller instanceof Element && scroller.contains(target))) cancel();
  }, options);
  win.addEventListener("resize", cancel, options);
  win.addEventListener("blur", cancel, { signal: pending.signal });
  win.addEventListener("pointermove", (ev) => {
    if (ev.pointerId === start.pointerId) drag = ev;
  }, options);
  win.addEventListener("pointerup", (ev) => {
    cancel();
    if (ev.pointerId !== start.pointerId || ev.pointerType !== "touch") return;
    if (target.isConnected && paper.getSnapshot().revision === revision) press(drag);
  }, options);
}
