// ページの表示。文書のページ木の順（core が読んだもの）に並べ、各ページを pdf.js で描く。
// 描くのは保存したバイト列（見えているもの＝保存されるもの）。見えているあたりのページだけを描き、
// 離れたページの画素は捨てる（ページ数が多くてもメモリが増え続けないように）。
// 同じ文書の新しい版（編集のあと）は、裏で読み込んで描き終えてから、ページごとに差し替える（画面を消さない）。
// 新しい版は、直しているページ（focus）を先に描き、見えているほかのページは、その後に描く（pdf.js は1ページずつ描く：
// 大きな文書で、直したページが、隣のページの描き直しを待っていた）。
// 取り消し・やり直しで文書が前の中身にそっくり戻ったら（編集の状態の content）、直しているページは、その中身を前に描いた
// 画を、描き直しを待たずに上に重ねて見せる（同じ中身・同じ大きさと倍率なら、描き直しと画素まで同じ）。描き直しが
// 届けば外す。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { paperDensity, watchPaperDensity } from "./paper-density";
import type { Opened, PDFDocumentProxy, Reader } from "./pdfjs";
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
  /** 今見えているページの画を描いたバイト列（まだ描いていなければ null） */
  readonly shown?: () => Uint8Array | null;
  /** この枠が、描いたバイト列（shown）の何ページ目か（0 から。続きのページがあると、元のページの番号とは違う） */
  readonly index?: number;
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
  /**
   * 直しているページで、描き終えた版の画にまだ替えないあいだ true（その版を頼んだ後に打った字を映している・続けて
   * 打っている）。替えずに待ち、新しい版が来たら捨てる
   */
  hold?: (revision: number) => boolean;
  /**
   * 今の（data より先の版かもしれない）文書の、続きのページのある元のページと、そのページの数（元のページも数える）。
   * 編集の状態と一緒に、描くバイト列より先に届く：足されたページの枠を、描き直しを待たずに出し、なくなったページの
   * 枠を、すぐに外す。なければ、pages のとおり
   */
  divided?: readonly (readonly [page: number, sheets: number])[];
  /** 元のページ page（0 から）の sheet 枚目（0 は元のページ）の上に重ねるもの（キャレットや選択） */
  overlay?: (page: number, sheet: number, geometry: PageGeometry) => React.ReactNode;
  /** 直しているページ（0 から）。新しい版では、このページを先に描く */
  focus?: number | null;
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

export function PdfView({ data, password, pages, source, revision = 0, content = revision, ahead = null, hold, divided, overlay, focus = null, onDocument }: PdfViewProps) {
  const [state, setState] = useState<State>({ status: "loading" });
  // 画面の画素比（窓を別の画面へ動かす・ブラウザの拡大）。変われば、近くの紙をその画素比で描き直す（文書は読み直さない）
  const density = useSyncExternalStore(watchPaperDensity, paperDensity);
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
  // 同じ読み手の印を全ページで使う。表に印を残しても、古い pdf.js の文書は生かさない。
  const paperOwner = useMemo(() => Symbol(), [ready?.pdf]);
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
    // 枠は、元のページと、その何枚目かで見分ける：続きのページが増え・減りしても、ほかのページの枠（と画）は、そのまま
    body = framesNow(state.slots, divided).map((slot) => (
      <PageSlot key={`${slot.page}.${slot.sheet}`} pdfjs={state.pdfjs} pdf={state.pdf} data={state.data} openSide={openSide} slot={slot} scale={scale} density={density} revision={state.revision} content={state.content}
        ahead={focus === slot.page ? ahead : null} hold={hold} pictures={pictures} owner={paperOwner} overlay={overlay} focus={focused} first={first.current} />
    ));
  }
  return (
    <div ref={box} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: GAP }}>
      {body}
    </div>
  );
}

/**
 * 今の文書のページの枠：描いたバイト列のページ（slots）を、今の文書の続きのページの数（divided）に合わせる。もうない
 * 続きのページの枠は外し、まだ描いたバイト列にない続きのページは、元のページのすぐ後ろ（前の続きのページの後ろ）に、
 * 元のページと同じ大きさの枠を足す（provisional）
 */
function framesNow(slots: readonly Slot[], divided: PdfViewProps["divided"]): readonly Slot[] {
  if (!divided) return slots;
  const want = new Map(divided);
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

/** 前に描いた画を覚えておく数と、その画素の合計の上限（直しているページの画だけを覚える） */
const PICTURES = 3;
const PICTURE_PIXELS = 2 ** 24;

/** 重ねて見せる、前に描いた画の置き方（ページの画と同じ所・同じ大きさ） */
const PAPER_STYLE = "display:block;width:100%;height:100%";
const COVER_STYLE = PAPER_STYLE + ";position:absolute;inset:0";

/**
 * 前に描いたページの画（canvas そのもの。写さない）を、ページ・描き方（pdf.js でのページ番号・倍率・画素の比・大きさ・
 * 向き）・中身の版ごとに、少しだけ覚える。古いものから捨て、画面に出ていない canvas の画素は捨てるときに手放す
 */
class Pictures {
  /** page は枠（元のページの番号.何枚目か） */
  private list: { page: string; key: string; content: number; canvas: HTMLCanvasElement; revision: number; owner: symbol }[] = [];
  keep(page: string, key: string, content: number, canvas: HTMLCanvasElement, revision: number, owner: symbol): void {
    const same = (p: { page: string; key: string; content: number }) => p.page === page && p.key === key && p.content === content;
    for (const p of this.list) if (same(p) && p.canvas !== canvas) release(p.canvas);
    this.list = this.list.filter((p) => !same(p) && p.canvas !== canvas);
    this.list.push({ page, key, content, canvas, revision, owner });
    let pixels = this.list.reduce((n, p) => n + p.canvas.width * p.canvas.height, 0);
    while (this.list.length > PICTURES || (this.list.length > 1 && pixels > PICTURE_PIXELS)) {
      const old = this.list.shift()!;
      pixels -= old.canvas.width * old.canvas.height;
      release(old.canvas);
    }
  }
  find(page: string, key: string, content: number): HTMLCanvasElement | null {
    return this.list.find((p) => p.page === page && p.key === key && p.content === content)?.canvas ?? null;
  }
  /** 同じ版を開いたまま、同じ寸法へ戻る。確認した画そのものだけを、表示用に引き取る。 */
  takeViewport(page: string, key: string, content: number, revision: number, owner: symbol): HTMLCanvasElement | null {
    const at = this.list.findIndex((p) =>
      p.page === page && p.key === key && p.content === content && p.revision === revision && p.owner === owner &&
      !p.canvas.isConnected && p.canvas.width > 0 && p.canvas.height > 0);
    return at < 0 ? null : this.list.splice(at, 1)[0]!.canvas;
  }
  /** ページ page の画を忘れる（page がなければ、すべて） */
  clear(page?: string): void {
    for (const p of this.list) if (page === undefined || p.page === page) release(p.canvas);
    this.list = this.list.filter((p) => page !== undefined && p.page !== page);
  }
}

/** 画面に出ていない canvas の画素を手放す（出ているものは、そのまま） */
function release(canvas: HTMLCanvasElement): void {
  if (!canvas.isConnected) canvas.width = canvas.height = 0;
}

/** 画の画素の比（画面の画素の比。canvas の画素数の上限を超えるなら下げる）。描くときと、前の画を探すときに使う */
const ratioOf = (density: number, cssWidth: number, cssHeight: number) => Math.min(density, Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)));

interface PageSlotProps {
  pdfjs: PdfJs;
  /** 画面の画素比（paperDensity） */
  density: number;
  pdf: PDFDocumentProxy;
  /** pdf のバイト列 */
  data: Uint8Array;
  /** 下地（画面に出さない画）を描くバイト列を開く */
  openSide: (data: Uint8Array) => Opened | null;
  slot: Slot;
  scale: number;
  revision: number;
  /** revision の中身の版 */
  content: number;
  /** 文書の今の版と中身（直しているページだけ。ほかは null） */
  ahead: Ahead | null;
  hold: PdfViewProps["hold"];
  pictures: Pictures;
  owner: symbol;
  overlay: PdfViewProps["overlay"];
  /** 直しているページ（元のページ。0 から）：その続きのページの枠も、先に描く */
  focus: { readonly current: number | null };
  first: FirstDrawn;
}

/**
 * 1ページの枠（画と、その上の層）。props が変わらなければ描き直さない：編集の状態が変わるたびに画面全体が描き直され、
 * 200ページの本では、行を押すだけで全ページの枠を作り直していた（監査 #53）。上の層（PageOverlay）は、自分のページに
 * 関わる状態だけを自分で見る
 */
const PageSlot = memo(function PageSlot({ pdfjs, pdf, data, openSide, slot, scale, density, revision, content, ahead, hold, pictures, owner, overlay, focus, first }: PageSlotProps) {
  // 枠の名前：元のページは、その番号（1 から）。続きのページは「元のページの番号.何枚目か」（元のページの番号は、
  // 続きのページが増えても変わらない）
  const number = slot.sheet === 0 ? `${slot.page + 1}` : `${slot.page + 1}.${slot.sheet}`;
  const label = slot.sheet === 0 ? `${slot.page + 1} ページ` : `${slot.page + 1} ページの続き（${slot.sheet}）`;
  const holder = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [status, setStatus] = useState<"pending" | "rendered" | "error">("pending");
  /** 今見えている画の版 */
  const [rendered, setRendered] = useState<number | null>(null);
  /** 今見えている画を描いた文書と倍率、その画（canvas）・版・中身の版と描き方 */
  const drawn = useRef<{ pdf: PDFDocumentProxy; data: Uint8Array; scale: number; canvas: HTMLCanvasElement; revision: number; content: number; key: string; owner: symbol } | null>(null);
  const cssWidth = slot.width * scale;
  const cssHeight = slot.height * scale;
  const { index } = slot;
  // 描き方：これが同じで中身が同じなら、同じ画素に描ける
  const key = `${index} ${scale} ${ratioOf(density, cssWidth, cssHeight)} ${cssWidth} ${cssHeight} ${slot.transform.join(" ")}`;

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
    const focused = focus.current === slot.page;
    if (!near || index === null) {
      el.replaceChildren();
      cover.current = null;
      drawn.current = null;
      pictures.clear(number);
      setStatus("pending");
      setRendered(null);
      // 直しているページが見えていなければ、ほかのページは待たない
      if (focused) first.done(revision);
      return;
    }
    const show = (canvas: HTMLCanvasElement) => {
      // 直しているページの前の画は覚えておく（取り消し・やり直し、同じ寸法に戻ったときに使う）。
      const before = drawn.current;
      if (before && focus.current === slot.page) pictures.keep(number, before.key, before.content, before.canvas, before.revision, before.owner);
      el.replaceChildren(canvas);
      cover.current = null;
      drawn.current = { pdf, data, scale, canvas, revision, content, key, owner };
      covering.current();
      setStatus("rendered");
      setRendered(revision);
      if (focused) first.done(revision);
    };
    // 開いたままの同じ紙の、確定済みの画だけ。寸法が戻ったとき、同じ画なら台を作り直さない。
    const current = drawn.current;
    if (focused && current?.owner === owner && current.revision === revision && current.content === content &&
        ahead?.revision === revision && ahead.content === content && !hold?.(revision)) {
      if (current.key === key) {
        setStatus("rendered");
        first.done(revision);
        return;
      }
      const returned = pictures.takeViewport(number, key, content, revision, owner);
      if (returned) {
        returned.style.cssText = PAPER_STYLE;
        show(returned);
        return;
      }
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
        const ratio = ratioOf(density, cssWidth, cssHeight);
        const viewport = page.getViewport({ scale: scale * ratio });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        canvas.style.cssText = PAPER_STYLE;
        const task = page.render({ canvas, viewport });
        cancel = () => task.cancel();
        await task.promise;
        if (stopped) return;
        performance.measure("page-render", { start: started, end: performance.now() });
        // 直しているページは、映しているあいだに古くなった版の画に替えない（描き直しを頼んだ後に打った字の映しの下で、
        // 紙が前の版に替わって見える）。新しい版が来れば、この画は捨てる（stopped）
        while (focus.current === slot.page && hold?.(revision)) {
          await new Promise((r) => setTimeout(r, 16));
          if (stopped) return;
        }
        show(canvas);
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
    // data は pdf と一緒に替わる。ahead は寸法が変わった時点でだけ見て、入力の状態が変わるたびに描かない。
  }, [near, pdfjs, pdf, index, scale, density, cssWidth, cssHeight, revision, content, key, pictures, owner, number, slot.page, focus, first, hold]);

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
        const viewport = page.getViewport({ scale: scale * ratioOf(density, cssWidth, cssHeight) });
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
  }, [openSide, index, key, scale, density, cssWidth, cssHeight]);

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
          shown: () => drawn.current?.data ?? null,
          ...(index !== null ? { index } : {}),
          drawAlike,
        })}
    </div>
  );
});
